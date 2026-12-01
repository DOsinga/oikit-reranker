use std::{borrow::Cow, sync::Arc};

use oi_kit_agent::{
    machine::{MachineSession, StateMachine, Step},
    operation::{ConversationEffect, Emitter},
    tool::ToolOperation,
};
use oi_kit_provider_types::conversation::{message::Message, Conversation};
use rmcp::{
    handler::server::router::tool::{SyncTool, ToolBase},
    model::{CallToolRequestParams, ErrorData},
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use wasm_bindgen::prelude::*;

#[derive(Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum ListTag {
    Ul,
    Ol,
}

#[derive(Deserialize, JsonSchema)]
struct List {
    tag: ListTag,
    item_ids: Vec<u32>,
    child_count: usize,
}

#[derive(Default, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct Query {
    lists: Vec<List>,
    // v1 semantics: one main landmark, direct li children with heading links.
    replay: Option<ListTag>,
}

#[derive(Serialize, JsonSchema)]
struct Match {
    shape: ListTag,
    item_ids: Vec<u32>,
}

struct FindResults;

#[derive(Clone)]
struct Session(Conversation);

impl MachineSession for Session {
    fn id(&self) -> &str {
        "page-spike"
    }

    fn conversation(&self) -> Option<&Conversation> {
        Some(&self.0)
    }
}

impl ToolBase for FindResults {
    type Parameter = Query;
    type Output = Option<Match>;
    type Error = ErrorData;

    fn name() -> Cow<'static, str> {
        "find_results".into()
    }
}

impl SyncTool<Session> for FindResults {
    fn invoke(_: &Session, input: Query) -> Result<Option<Match>, ErrorData> {
        if input.lists.len() > 32
            || input
                .lists
                .iter()
                .any(|list| list.child_count > 100 || list.item_ids.len() > list.child_count)
        {
            return Err(ErrorData::invalid_params(
                "Snapshot exceeds spike limits",
                None,
            ));
        }
        let mut candidates = input.lists.into_iter().filter(|list| {
            input.replay.as_ref().is_none_or(|tag| tag == &list.tag)
                && list.item_ids.len() >= 3
                && list.item_ids.len() * 4 >= list.child_count * 3
        });
        Ok(match (candidates.next(), candidates.next()) {
            (Some(list), None) => Some(Match {
                shape: list.tag,
                item_ids: list.item_ids,
            }),
            _ => None,
        })
    }
}

/// Dispatch one fixed, read-only tool request through the oi-kit state machine.
/// The spike intentionally does not use an inference provider.
#[wasm_bindgen]
#[allow(clippy::arc_with_non_send_sync)] // oi-kit uses Arc on WASM as part of its public API.
pub async fn query_results(input: String) -> Result<String, JsValue> {
    if input.len() > 32_768 {
        return Err(JsValue::from_str("Snapshot too large"));
    }
    let args = serde_json::from_str(&input).map_err(js_error)?;
    let call = CallToolRequestParams::new("find_results").with_arguments(args);
    let session = Session(Conversation::new_unvalidated([
        Message::user().with_text("Find the result list in this snapshot."),
        Message::assistant().with_tool_request("page-query", Ok(call)),
    ]));
    let cancel = CancellationToken::new();
    let machine = StateMachine::<_, ConversationEffect>::new(
        vec![Step::Operation(Arc::new(
            ToolOperation::new().with_sync_tool::<FindResults>(),
        ))],
        cancel.clone(),
    );
    let (tx, _rx) = mpsc::unbounded_channel();
    let step = machine
        .step(&session, &Emitter::new(tx, cancel))
        .await
        .map_err(js_error)?;
    let Some(ConversationEffect::AppendMessage(message)) = step.effects.first() else {
        return Err(JsValue::from_str("oi-kit returned no tool response"));
    };
    let result = message
        .content
        .iter()
        .find_map(|item| item.as_tool_response())
        .ok_or_else(|| JsValue::from_str("Missing tool response"))?
        .tool_result
        .as_ref()
        .map_err(|err| js_error(&err.message))?;
    serde_json::to_string(
        result
            .structured_content
            .as_ref()
            .unwrap_or(&serde_json::Value::Null),
    )
    .map_err(js_error)
}

fn js_error(err: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&err.to_string())
}

#[cfg(target_arch = "wasm32")]
mod prompts;
#[cfg(target_arch = "wasm32")]
mod ranking;
