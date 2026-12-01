//! Browser-backed oi-kit inference and the panel's in-memory ranking session.
use std::{borrow::Cow, cell::RefCell, collections::HashSet, rc::Rc, sync::Arc};

use anyhow::{anyhow, bail, Context, Result};
use async_trait::async_trait;
use oi_kit_agent::{
    inference::{InferenceEffect, InferenceRunner},
    machine::{MachineSession, StateMachine, Step},
    operation::{Emitter, MachineEffect},
    tool::ToolOperation,
};
use oi_kit_provider_types::{
    base::{MessageStream, Provider},
    conversation::{message::Message, token_usage::ProviderUsage, Conversation},
    errors::ProviderError,
    formats::openai,
    images::ImageFormat,
    model::ModelConfig,
};
use rmcp::{
    handler::server::router::tool::{AsyncTool, ToolBase},
    model::{ErrorData, Tool},
};
use schemars::JsonSchema;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use wasm_bindgen::prelude::*;

use crate::{js_error, prompts};

#[wasm_bindgen]
extern "C" {
    pub type RankingHost;

    #[wasm_bindgen(method, catch)]
    async fn complete(this: &RankingHost, phase: &str, body: &str) -> Result<JsValue, JsValue>;

    #[wasm_bindgen(method, catch, js_name = extractCards)]
    async fn extract_cards(this: &RankingHost, selector: &str) -> Result<JsValue, JsValue>;
}

struct Host {
    browser: RankingHost,
    error: RefCell<Option<JsValue>>,
}

impl Host {
    fn new(browser: RankingHost) -> Rc<Self> {
        Rc::new(Self {
            browser,
            error: RefCell::new(None),
        })
    }

    fn text(&self, value: Result<JsValue, JsValue>) -> Result<String> {
        value
            .map_err(|error| {
                // Preserve the native DOMException, including timeout and abort names.
                self.error.replace(Some(error));
                anyhow!("Browser host operation failed")
            })?
            .as_string()
            .context("Browser host must return a string")
    }

    fn error(&self, error: anyhow::Error) -> JsValue {
        self.error
            .take()
            .unwrap_or_else(|| wasm_bindgen::JsError::new(&error.to_string()).into())
    }

    async fn extract(&self, selector: &str) -> Result<Extraction> {
        let value = self.text(self.browser.extract_cards(selector).await)?;
        let extraction: Extraction = serde_json::from_str(&value)?;
        let ids: HashSet<_> = extraction.results.iter().map(|card| card.id).collect();
        if ids.is_empty()
            || ids.len() != extraction.results.len()
            || extraction
                .results
                .iter()
                .any(|card| card.text.trim().is_empty())
            || extraction
                .query
                .as_ref()
                .is_some_and(|query| query.trim().is_empty())
        {
            bail!("Invalid card extraction");
        }
        Ok(extraction)
    }
}

enum Phase {
    Detect,
    Rank,
    Refine { context: String },
}

impl Phase {
    fn config(&self) -> (&'static str, &'static str) {
        match self {
            Self::Detect => ("detect", prompts::DETECT),
            Self::Rank => ("rank", prompts::RANKING),
            Self::Refine { .. } => ("refine", prompts::REFINEMENT),
        }
    }
}

struct BrowserProvider {
    host: Rc<Host>,
    phase: Phase,
}

#[async_trait(?Send)]
impl Provider for BrowserProvider {
    fn get_name(&self) -> &str {
        "browser-openai-compatible"
    }

    async fn stream(
        &self,
        model: &ModelConfig,
        _: &str,
        messages: &[Message],
        tools: &[Tool],
    ) -> Result<MessageStream, ProviderError> {
        // The transport is a single cancellable completion. Adapt it to oi-kit's
        // stream contract without moving the provider protocol into JavaScript.
        let complete = async {
            let (phase, prompt) = self.phase.config();
            let mut formatted = vec![json!({"role": "system", "content": prompt})];
            if let Phase::Refine { context } = &self.phase {
                formatted.push(json!({"role": "user", "content": context}));
            }
            formatted.extend(openai::format_messages(messages, &ImageFormat::OpenAi));
            let mut body =
                json!({"model": model.model_name, "temperature": 0, "messages": formatted});
            if tools.is_empty() {
                body["response_format"] = json!({"type": "json_object"});
            } else {
                body["tools"] = json!(openai::format_tools(tools)?);
                body["tool_choice"] =
                    json!({"type": "function", "function": {"name": ExtractCards::name()}});
            }
            let response = self
                .host
                .text(self.host.browser.complete(phase, &body.to_string()).await)?;
            let payload: Value =
                serde_json::from_str(&response).context("Invalid provider JSON")?;
            let call_count = payload
                .pointer("/choices/0/message/tool_calls")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            if tools.is_empty() && call_count != 0 {
                bail!("Model requested a tool during a text-only turn");
            }
            if !tools.is_empty() && call_count != 1 {
                bail!("Model must request exactly one card extraction");
            }
            let message = openai::response_to_message(&payload)?;
            if message.metadata.output_token_limit_reached {
                bail!("Model response was truncated");
            }
            let mut usage = ProviderUsage::new(
                model.model_name.clone(),
                openai::get_usage(&payload["usage"]),
            );
            openai::record_response_metadata(&mut usage, &payload);
            Ok::<_, anyhow::Error>((Some(message), Some(usage)))
        };
        let reply = complete
            .await
            .map_err(|error| ProviderError::RequestFailed(error.to_string()))?;
        Ok(Box::pin(futures::stream::once(async move { Ok(reply) })))
    }
}

#[derive(Default, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ExtractArgs {
    /// CSS selector that matches exactly the repeated search-result cards.
    selector: String,
}

#[derive(Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Card {
    id: u32,
    text: String,
}

#[derive(Serialize, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Extraction {
    query: Option<String>,
    results: Vec<Card>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Order {
    order: Vec<u32>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RefinementReply {
    reply: String,
    order: Option<Vec<u32>>,
}

struct Turn {
    conversation: Conversation,
    host: Rc<Host>,
}

impl MachineSession for Turn {
    fn id(&self) -> &str {
        "single-page-ranking"
    }
    fn conversation(&self) -> Option<&Conversation> {
        Some(&self.conversation)
    }
}

impl Turn {
    fn last(&self) -> Result<&Message> {
        self.conversation
            .last()
            .context("oi-kit returned no message")
    }
}

struct ExtractCards;

impl ToolBase for ExtractCards {
    type Parameter = ExtractArgs;
    type Output = Extraction;
    type Error = ErrorData;

    fn name() -> Cow<'static, str> {
        "extract_cards".into()
    }
}

impl AsyncTool<Turn> for ExtractCards {
    async fn invoke(turn: &Turn, args: ExtractArgs) -> Result<Extraction, ErrorData> {
        let selector = args.selector.trim();
        if selector.is_empty() || selector.encode_utf16().count() > 500 {
            return Err(ErrorData::invalid_params("Invalid card selector", None));
        }
        turn.host
            .extract(selector)
            .await
            .map_err(|error| ErrorData::internal_error(error.to_string(), None))
    }
}

fn requested_selector(message: &Message) -> Result<String> {
    let mut requests = message
        .content
        .iter()
        .filter_map(|part| part.as_tool_request());
    let request = requests
        .next()
        .context("Model did not request card extraction")?;
    let call = request
        .tool_call
        .as_ref()
        .map_err(|err| anyhow!("{}", err.message))?;
    if requests.next().is_some()
        || call.name != ExtractCards::name()
        || request.id.is_empty()
        || request.was_executed_externally()
    {
        bail!("Model must request exactly one card extraction");
    }
    let selector = call
        .arguments
        .as_ref()
        .and_then(|args| args.get("selector"))
        .and_then(Value::as_str)
        .context("Missing card selector")?;
    Ok(selector.trim().to_owned())
}

fn extraction_from(message: &Message) -> Result<Extraction> {
    let response = message
        .content
        .iter()
        .find_map(|part| part.as_tool_response())
        .context("oi-kit returned no extraction tool response")?;
    let result = response
        .tool_result
        .as_ref()
        .map_err(|error| anyhow!("{}", error.message))?;
    if result.is_error == Some(true) {
        let text = result
            .content
            .iter()
            .find_map(|part| part.as_text())
            .map(|part| part.text.as_str());
        bail!("{}", text.unwrap_or("Card extraction failed"));
    }
    let value = result
        .structured_content
        .as_ref()
        .context("Missing structured card extraction")?;
    Ok(serde_json::from_value(value.clone())?)
}

fn repair_order(order: Vec<u32>, extraction: &Extraction) -> Result<(Vec<u32>, bool)> {
    let mut remaining: HashSet<_> = extraction.results.iter().map(|card| card.id).collect();
    let received = order.len();
    let mut repaired: Vec<_> = order
        .into_iter()
        .filter(|id| remaining.remove(id))
        .collect();
    if repaired.is_empty() {
        bail!("Model ranking did not include any known result IDs.");
    }
    let changed = repaired.len() != received || !remaining.is_empty();
    repaired.extend(
        extraction
            .results
            .iter()
            .map(|card| card.id)
            .filter(|id| remaining.contains(id)),
    );
    Ok((repaired, changed))
}

fn parse_reply<T: DeserializeOwned>(message: &Message) -> Result<T> {
    let text = message
        .content
        .iter()
        .find_map(|part| part.as_text())
        .context("Provider returned no message content")?
        .trim();
    let json = text
        .strip_prefix("```")
        .and_then(|text| text.strip_suffix("```"))
        .map(|text| {
            if text
                .get(..4)
                .is_some_and(|tag| tag.eq_ignore_ascii_case("json"))
            {
                &text[4..]
            } else {
                text
            }
        })
        .unwrap_or(text);
    Ok(serde_json::from_str(json)?)
}

#[derive(Default)]
struct Effect(Option<Message>);

impl From<Message> for Effect {
    fn from(message: Message) -> Self {
        Self(Some(message))
    }
}

impl InferenceEffect for Effect {
    fn record_usage(_: ProviderUsage) -> Self {
        Self::default()
    }
}

impl MachineEffect for Effect {
    fn ensure_message_ids(&mut self) {
        self.0 = self.0.take().map(Message::with_generated_id_if_missing);
    }
}

#[allow(clippy::arc_with_non_send_sync)] // oi-kit's WASM APIs use Arc.
fn machine(
    model: &str,
    phase: Phase,
    host: Rc<Host>,
    cancel: CancellationToken,
) -> StateMachine<'static, Turn, Effect> {
    let mut steps = Vec::new();
    if matches!(phase, Phase::Detect) {
        steps.push(Step::Operation(Arc::new(
            ToolOperation::new().with_async_tool::<ExtractCards>(),
        )));
    }
    steps.push(Step::Inference(Arc::new(InferenceRunner::new(
        Arc::new(BrowserProvider { host, phase }),
        ModelConfig::new(model),
    ))));
    StateMachine::new(steps, cancel)
}

async fn step(
    machine: &StateMachine<'_, Turn, Effect>,
    turn: &mut Turn,
    emit: &Emitter,
) -> Result<()> {
    let result = machine.step(turn, emit).await?;
    let mut messages = result
        .effects
        .into_iter()
        .filter_map(|effect| effect.0)
        .peekable();
    if messages.peek().is_none() {
        bail!("oi-kit returned no message");
    }
    for message in messages {
        if let Some(error) = message.error() {
            bail!("{}", error.message);
        }
        turn.conversation.push(message);
    }
    Ok(())
}

async fn infer_once(model: &str, phase: Phase, turn: &mut Turn) -> Result<()> {
    let cancel = CancellationToken::new();
    let (tx, _rx) = mpsc::unbounded_channel();
    let runner = machine(model, phase, turn.host.clone(), cancel.clone());
    step(&runner, turn, &Emitter::new(tx, cancel)).await
}

async fn detect(model: &str, snapshot: Value, host: Rc<Host>) -> Result<(String, Extraction)> {
    let mut turn = Turn {
        conversation: Conversation::new_unvalidated([
            Message::user().with_text(json!({"page": snapshot}).to_string())
        ]),
        host,
    };
    let cancel = CancellationToken::new();
    let (tx, _rx) = mpsc::unbounded_channel();
    let runner = machine(model, Phase::Detect, turn.host.clone(), cancel.clone());
    let emit = Emitter::new(tx, cancel);
    // Cap detection at one model request and one validated, read-only tool call.
    step(&runner, &mut turn, &emit).await?;
    let selector = requested_selector(turn.last()?)?;
    step(&runner, &mut turn, &emit).await?;
    Ok((selector, extraction_from(turn.last()?)?))
}

struct RankedSearch {
    selector: String,
    extraction: Extraction,
    order: Vec<u32>,
    conversation: Conversation,
}

impl RankedSearch {
    fn context(&self) -> String {
        json!({
            "query": self.extraction.query,
            "results": self.extraction.results,
            "order": self.order,
        })
        .to_string()
    }

    async fn verify(&self, host: &Host) -> Result<()> {
        if host.extract(&self.selector).await? != self.extraction {
            bail!("The query or results changed. Rank the active tab again.");
        }
        Ok(())
    }

    async fn start(model: &str, host: Rc<Host>, snapshot: Value) -> Result<(Self, bool)> {
        let (selector, extraction) = detect(model, snapshot, host.clone()).await?;
        let (order, repaired) = if extraction.query.is_some() {
            let mut turn = Turn {
                conversation: Conversation::new_unvalidated([
                    Message::user().with_text(serde_json::to_string(&extraction)?)
                ]),
                host: host.clone(),
            };
            infer_once(model, Phase::Rank, &mut turn).await?;
            let Order { order } = parse_reply(turn.last()?)
                .context("Invalid ranking response (expected only an order array)")?;
            repair_order(order, &extraction)?
        } else {
            (
                extraction.results.iter().map(|card| card.id).collect(),
                false,
            )
        };
        let ranked = Self {
            selector,
            extraction,
            order,
            conversation: Conversation::default(),
        };
        if ranked.extraction.query.is_some() {
            ranked.verify(&host).await?;
        }
        Ok((ranked, repaired))
    }

    async fn refine(&mut self, model: &str, host: Rc<Host>, question: String) -> Result<String> {
        if question.trim().is_empty() {
            bail!("Refinement needs a message.");
        }
        self.verify(&host).await?;
        // Stage the turn so failed, stale or cancelled responses never enter chat history.
        let mut turn = Turn {
            conversation: self.conversation.clone(),
            host: host.clone(),
        };
        turn.conversation.push(Message::user().with_text(question));
        infer_once(
            model,
            Phase::Refine {
                context: self.context(),
            },
            &mut turn,
        )
        .await?;
        let mut answer: RefinementReply = parse_reply(turn.last()?)
            .context("Invalid refinement response (expected reply and optional order)")?;
        answer.reply = answer.reply.trim().to_owned();
        if answer.reply.is_empty() {
            bail!("Model returned an empty reply.");
        }
        let (order, repaired) = match answer.order {
            Some(order) => {
                let (order, repaired) = repair_order(order, &self.extraction)?;
                (Some(order), repaired)
            }
            None => (None, false),
        };
        self.verify(&host).await?;
        let output =
            json!({"reply": answer.reply, "order": order, "repaired": repaired}).to_string();
        if let Some(order) = order {
            self.order = order;
        }
        // Replay the validated, user-visible answer rather than provider metadata or reasoning.
        *turn
            .conversation
            .messages_mut()
            .last_mut()
            .expect("validated assistant answer") = Message::assistant().with_text(answer.reply);
        self.conversation = turn.conversation;
        Ok(output)
    }
}

#[wasm_bindgen]
pub struct RankingSession {
    model: String,
    ranked: Option<RankedSearch>,
}

#[wasm_bindgen]
impl RankingSession {
    #[wasm_bindgen(constructor)]
    pub fn new(model: String) -> Self {
        Self {
            model,
            ranked: None,
        }
    }

    pub async fn rank(
        &mut self,
        browser: RankingHost,
        snapshot: String,
    ) -> Result<String, JsValue> {
        self.ranked = None;
        let host = Host::new(browser);
        let snapshot = serde_json::from_str(&snapshot).map_err(js_error)?;
        let (ranked, repaired) = RankedSearch::start(&self.model, host.clone(), snapshot)
            .await
            .map_err(|error| host.error(error))?;
        let output =
            json!({"extraction": ranked.extraction, "order": ranked.order, "repaired": repaired})
                .to_string();
        self.ranked = Some(ranked);
        Ok(output)
    }

    pub async fn refine(
        &mut self,
        browser: RankingHost,
        message: String,
    ) -> Result<String, JsValue> {
        let host = Host::new(browser);
        let ranked = self
            .ranked
            .as_mut()
            .ok_or_else(|| js_error("Rank a page before refining results."))?;
        ranked
            .refine(&self.model, host.clone(), message)
            .await
            .map_err(|error| host.error(error))
    }
}
