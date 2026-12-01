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

struct Session {
    conversation: Conversation,
    host: RankingHost,
    host_error: RefCell<Option<JsValue>>,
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

#[derive(Clone, Copy)]
enum BrowserInference {
    Select,
    Rank,
}

impl Operation<Session> for BrowserInference {
    fn name(&self) -> &'static str {
        match self {
            Self::Select => "select_cards",
            Self::Rank => "rank_cards",
        }
    }
}

#[async_trait(?Send)]
impl Inference<Session> for BrowserInference {
    fn applies(&self, conversation: &Conversation) -> bool {
        match self {
            Self::Select => conversation.messages().len() == 1,
            Self::Rank => conversation.last().is_some_and(Message::is_tool_response),
        }
    }

    async fn infer(
        &self,
        session: &Session,
        conversation: &Conversation,
        _: InferenceInput,
        _: &Emitter,
    ) -> Result<OperationResult> {
        match self {
            Self::Select => {
                let selector = session.host_string(session.host.select_cards().await)?;
                applied([extract_request("initial-extraction", &selector).into()])
            }
            Self::Rank => {
                let extraction =
                    extraction_from(conversation.last().context("Missing extraction response")?)?;
                let input = serde_json::to_string(&extraction)?;
                let returned = session.host_string(session.host.rank_cards(&input).await)?;
                let order: Vec<u32> = serde_json::from_str(&returned)?;
                let mut ids: HashSet<_> = extraction.results.iter().map(|card| card.id).collect();
                if order.len() != ids.len() || !order.iter().all(|id| ids.remove(id)) {
                    bail!("Model ranking must include every result ID exactly once.");
                }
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
async fn rank_page(session: &mut Session) -> Result<Ranking> {
    let cancel = CancellationToken::new();
    let machine = StateMachine::new(
        vec![
            Step::Operation(Arc::new(
                ToolOperation::new().with_async_tool::<ExtractCards>(),
            )),
            Step::Inference(Arc::new(BrowserInference::Select)),
            Step::Inference(Arc::new(BrowserInference::Rank)),
        ],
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
    let extraction = extraction_from(
        session
            .conversation
            .last()
            .context("Missing extraction response")?,
    )?;
    if extraction.query.is_none() {
        return Ok(Ranking {
            extraction,
            order: None,
        });
    }

    append_step(&machine, session, &emit).await?;
    let order = session
        .conversation
        .last()
        .and_then(|message| message.content.iter().find_map(|part| part.as_text()))
        .context("oi-kit returned no ranking")?;
    let order = serde_json::from_str(order)?;

    // Verify against another live extraction, not the stale snapshot used when
    // selecting cards. This dispatches the exact same read-only tool.
    session
        .conversation
        .messages_mut()
        .push(extract_request("verify-extraction", &selector));
    append_step(&machine, session, &emit).await?;
    let current = extraction_from(
        session
            .conversation
            .last()
            .context("Missing verification response")?,
    )?;
    if current != extraction {
        bail!("The query or results changed. Inspect again.");
    }
    Ok(Ranking {
        extraction,
        order: Some(order),
    })
}

#[wasm_bindgen]
pub async fn rerank_page(host: RankingHost) -> Result<String, JsValue> {
    let mut session = Session {
        conversation: Conversation::new_unvalidated([
            Message::user().with_text("Rerank the active search results.")
        ]),
        host,
        host_error: RefCell::new(None),
    };
    let outcome = rank_page(&mut session).await.map_err(|error| {
        session
            .host_error
            .take()
            .unwrap_or_else(|| js_error(&error.to_string()))
    })?;
    serde_json::to_string(&outcome).map_err(|error| js_error(&error.to_string()))
}

fn js_error(message: &str) -> JsValue {
    wasm_bindgen::JsError::new(message).into()
}
