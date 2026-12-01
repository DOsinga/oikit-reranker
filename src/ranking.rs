//! The live workflow. Chrome supplies inference transport and a read-only DOM
//! capability; oi-kit schedules the inference and tool steps in WASM.
use std::{borrow::Cow, cell::RefCell, collections::HashSet, sync::Arc};

use anyhow::{anyhow, bail, Context, Result};
use async_trait::async_trait;
use oi_kit_agent::{
    machine::{MachineSession, StateMachine, Step},
    operation::{
        applied, ConversationEffect, Emitter, Inference, InferenceInput, Operation, OperationResult,
    },
    tool::ToolOperation,
};
use oi_kit_provider_types::conversation::{message::Message, Conversation};
use rmcp::{
    handler::server::router::tool::{AsyncTool, ToolBase},
    model::{CallToolRequestParams, ErrorData},
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    pub type RankingHost;

    #[wasm_bindgen(method, catch, js_name = selectCards)]
    async fn select_cards(this: &RankingHost) -> Result<JsValue, JsValue>;

    #[wasm_bindgen(method, catch, js_name = extractCards)]
    async fn extract_cards(this: &RankingHost, selector: &str) -> Result<JsValue, JsValue>;

    #[wasm_bindgen(method, catch, js_name = rankCards)]
    async fn rank_cards(this: &RankingHost, input: &str) -> Result<JsValue, JsValue>;

    #[wasm_bindgen(method, catch, js_name = refineCards)]
    async fn refine_cards(this: &RankingHost, input: &str) -> Result<JsValue, JsValue>;
}

#[derive(Default, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ExtractArgs {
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

#[derive(Serialize)]
struct Ranking {
    extraction: Extraction,
    order: Option<Vec<u32>>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ChatTurn {
    question: String,
    reply: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Refinement {
    #[serde(skip_serializing)]
    selector: String,
    extraction: Extraction,
    order: Vec<u32>,
    history: Vec<ChatTurn>,
    message: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct RefinementReply {
    reply: String,
    order: Option<Vec<u32>>,
}

struct Session {
    conversation: Conversation,
    host: RankingHost,
    host_error: RefCell<Option<JsValue>>,
    refinement: Option<Refinement>,
}

impl MachineSession for Session {
    fn id(&self) -> &str {
        "single-page-ranking"
    }

    fn conversation(&self) -> Option<&Conversation> {
        Some(&self.conversation)
    }
}

impl Session {
    fn new(host: RankingHost, refinement: Option<Refinement>) -> Self {
        Self {
            conversation: Conversation::new_unvalidated([
                Message::user().with_text("Check the active search results.")
            ]),
            host,
            host_error: RefCell::new(None),
            refinement,
        }
    }

    fn last(&self) -> Result<&Message> {
        self.conversation
            .last()
            .context("oi-kit returned no message")
    }

    fn current_extraction(&self) -> Result<Extraction> {
        extraction_from(self.last()?)
    }

    fn model_text(&self) -> Result<&str> {
        self.last()?
            .content
            .iter()
            .find_map(|part| part.as_text())
            .context("oi-kit returned no model response")
    }

    fn js_error(&self, error: anyhow::Error) -> JsValue {
        self.host_error
            .take()
            .unwrap_or_else(|| js_error(&error.to_string()))
    }

    fn host_string(&self, value: Result<JsValue, JsValue>) -> Result<String> {
        value
            .map_err(|error| {
                // Preserve DOMException names (e.g. TimeoutError) for the panel.
                self.host_error.replace(Some(error));
                anyhow!("Browser host operation failed")
            })?
            .as_string()
            .context("Browser host must return a string")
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

impl AsyncTool<Session> for ExtractCards {
    async fn invoke(session: &Session, args: ExtractArgs) -> Result<Extraction, ErrorData> {
        let extract = async {
            if args.selector.trim().is_empty() {
                bail!("Missing card selector");
            }
            let value = session.host_string(session.host.extract_cards(&args.selector).await)?;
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
        };
        extract
            .await
            .map_err(|error| ErrorData::internal_error(error.to_string(), None))
    }
}

fn extract_request(id: &str, selector: &str) -> Message {
    let args = json!({ "selector": selector });
    let request = CallToolRequestParams::new(ExtractCards::name()).with_arguments(
        args.as_object()
            .expect("tool arguments are an object")
            .clone(),
    );
    Message::assistant().with_tool_request(id, Ok(request))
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
    let value = result
        .structured_content
        .as_ref()
        .context("Missing structured card extraction")?;
    Ok(serde_json::from_value(value.clone())?)
}

fn validate_order(order: &[u32], extraction: &Extraction) -> Result<()> {
    let mut ids: HashSet<_> = extraction.results.iter().map(|card| card.id).collect();
    if order.len() != ids.len() || !order.iter().all(|id| ids.remove(id)) {
        bail!("Model ranking must include every result ID exactly once.");
    }
    Ok(())
}

fn require_current(expected: &Extraction, actual: &Extraction) -> Result<()> {
    if actual != expected {
        bail!("The query or results changed. Rank the active tab again.");
    }
    Ok(())
}

#[derive(Clone, Copy)]
enum BrowserInference {
    Select,
    Rank,
    Refine,
}

impl Operation<Session> for BrowserInference {
    fn name(&self) -> &'static str {
        match self {
            Self::Select => "select_cards",
            Self::Rank => "rank_cards",
            Self::Refine => "refine_cards",
        }
    }
}

#[async_trait(?Send)]
impl Inference<Session> for BrowserInference {
    fn applies(&self, conversation: &Conversation) -> bool {
        match self {
            Self::Select => conversation.messages().len() == 1,
            Self::Rank | Self::Refine => conversation.last().is_some_and(Message::is_tool_response),
        }
    }

    async fn infer(
        &self,
        session: &Session,
        _: &Conversation,
        _: InferenceInput,
        _: &Emitter,
    ) -> Result<OperationResult> {
        match self {
            Self::Select => {
                let selector = session.host_string(session.host.select_cards().await)?;
                applied([extract_request("initial-extraction", &selector).into()])
            }
            Self::Rank => {
                let extraction = session.current_extraction()?;
                let input = serde_json::to_string(&extraction)?;
                let returned = session.host_string(session.host.rank_cards(&input).await)?;
                applied([Message::assistant().with_text(returned).into()])
            }
            Self::Refine => {
                let input = serde_json::to_string(
                    session
                        .refinement
                        .as_ref()
                        .context("Missing chat context")?,
                )?;
                let returned = session.host_string(session.host.refine_cards(&input).await)?;
                applied([Message::assistant().with_text(returned).into()])
            }
        }
    }
}

async fn append_step(
    machine: &StateMachine<'_, Session>,
    session: &mut Session,
    emit: &Emitter,
) -> Result<()> {
    let result = machine.step(session, emit).await?;
    let mut effects = result.effects.into_iter();
    let (Some(ConversationEffect::AppendMessage(message)), None) = (effects.next(), effects.next())
    else {
        bail!("Expected one oi-kit message effect");
    };
    session.conversation.messages_mut().push(message);
    Ok(())
}

#[allow(clippy::arc_with_non_send_sync)] // oi-kit accepts Arc on single-threaded WASM.
fn ranking_machine(
    inferences: &[BrowserInference],
    cancel: CancellationToken,
) -> StateMachine<'static, Session> {
    let mut steps = vec![Step::Operation(Arc::new(
        ToolOperation::new().with_async_tool::<ExtractCards>(),
    ))];
    steps.extend(
        inferences
            .iter()
            .map(|step| Step::Inference(Arc::new(*step))),
    );
    StateMachine::new(steps, cancel)
}

async fn rank_page(session: &mut Session) -> Result<Ranking> {
    let cancel = CancellationToken::new();
    let machine = ranking_machine(
        &[BrowserInference::Select, BrowserInference::Rank],
        cancel.clone(),
    );
    let (tx, _rx) = mpsc::unbounded_channel();
    let emit = Emitter::new(tx, cancel);

    append_step(&machine, session, &emit).await?;
    let selector = session
        .conversation
        .last()
        .and_then(|message| {
            message
                .content
                .iter()
                .find_map(|part| part.as_tool_request())
        })
        .and_then(|request| request.tool_call.as_ref().ok())
        .and_then(|call| call.arguments.as_ref()?.get("selector")?.as_str())
        .context("oi-kit did not request card extraction")?
        .to_owned();
    append_step(&machine, session, &emit).await?;
    let extraction = session.current_extraction()?;
    if extraction.query.is_none() {
        return Ok(Ranking {
            extraction,
            order: None,
        });
    }

    append_step(&machine, session, &emit).await?;
    let order: Vec<u32> = serde_json::from_str(session.model_text()?)?;
    validate_order(&order, &extraction)?;

    // Re-read the live page with the same tool before returning an order.
    let current = reread(&machine, session, &emit, "verify-extraction", &selector).await?;
    require_current(&extraction, &current)?;
    Ok(Ranking {
        extraction,
        order: Some(order),
    })
}

async fn reread(
    machine: &StateMachine<'_, Session>,
    session: &mut Session,
    emit: &Emitter,
    id: &str,
    selector: &str,
) -> Result<Extraction> {
    session
        .conversation
        .messages_mut()
        .push(extract_request(id, selector));
    append_step(machine, session, emit).await?;
    session.current_extraction()
}

async fn refine(session: &mut Session) -> Result<RefinementReply> {
    let context = session
        .refinement
        .as_ref()
        .context("Missing chat context")?;
    if context.message.trim().is_empty() || context.extraction.query.is_none() {
        bail!("Refinement needs a message and a ranked search query.");
    }
    validate_order(&context.order, &context.extraction)?;
    let selector = context.selector.clone();

    let cancel = CancellationToken::new();
    let machine = ranking_machine(&[BrowserInference::Refine], cancel.clone());
    let (tx, _rx) = mpsc::unbounded_channel();
    let emit = Emitter::new(tx, cancel);

    let current = reread(&machine, session, &emit, "check-chat-page", &selector).await?;
    require_current(
        &session
            .refinement
            .as_ref()
            .expect("session has chat context")
            .extraction,
        &current,
    )?;

    append_step(&machine, session, &emit).await?;
    let mut answer: RefinementReply = serde_json::from_str(session.model_text()?)
        .context("Invalid refinement response (expected reply and optional order)")?;
    if answer.reply.trim().is_empty() {
        bail!("Model returned an empty reply.");
    }
    answer.reply = answer.reply.trim().to_owned();
    if let Some(order) = &answer.order {
        validate_order(order, &current)?;
    }

    let updated = reread(&machine, session, &emit, "verify-chat-page", &selector).await?;
    require_current(&current, &updated)?;
    Ok(answer)
}

#[wasm_bindgen]
pub async fn rerank_page(host: RankingHost) -> Result<String, JsValue> {
    let mut session = Session::new(host, None);
    let outcome = rank_page(&mut session)
        .await
        .map_err(|error| session.js_error(error))?;
    serde_json::to_string(&outcome).map_err(|error| js_error(&error.to_string()))
}

#[wasm_bindgen]
pub async fn refine_page(host: RankingHost, input: String) -> Result<String, JsValue> {
    let context: Refinement =
        serde_json::from_str(&input).map_err(|error| js_error(&error.to_string()))?;
    let mut session = Session::new(host, Some(context));
    let outcome = refine(&mut session)
        .await
        .map_err(|error| session.js_error(error))?;
    serde_json::to_string(&outcome).map_err(|error| js_error(&error.to_string()))
}

fn js_error(message: &str) -> JsValue {
    wasm_bindgen::JsError::new(message).into()
}
