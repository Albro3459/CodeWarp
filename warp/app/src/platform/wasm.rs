use js_sys::ReferenceError;
use thiserror::Error;
pub use warp_web_event_bus::{WarpEvent, emit_event};
use wasm_bindgen::{JsCast, JsValue};

/// This function should be called early in application initialization to ensure that
/// static variables are initialized.
pub(super) fn init() {
    unsafe {
        unsafe extern "C" {
            /// __wasm_call_ctors is a function defined by the `wasm-ld` linker, and is used to
            /// initialize static variables.
            ///
            /// It should be called once at runtime before other code is executed.
            fn __wasm_call_ctors();
        }

        __wasm_call_ctors();
    }
}

mod ffi {
    use wasm_bindgen::prelude::*;

    #[wasm_bindgen]
    extern "C" {
        #[wasm_bindgen(js_name = "warpUserHandoff", catch)]
        pub fn user_handoff() -> Result<Option<String>, JsValue>;

        #[wasm_bindgen(js_name = "warpPanelOpenSettingsFile", catch)]
        pub fn open_settings_file_in_host() -> Result<(), JsValue>;

        #[wasm_bindgen(js_name = "warpPanelOpenKeybindingsFile", catch)]
        pub fn open_keybindings_file_in_host() -> Result<(), JsValue>;

        #[wasm_bindgen(js_name = "warpPanelSettingsFileOpen", catch)]
        pub fn settings_file_open() -> Result<bool, JsValue>;

        #[wasm_bindgen(js_name = "warpPanelRequestSettings", catch)]
        pub fn request_settings(page: &str) -> Result<(), JsValue>;

        #[wasm_bindgen(js_name = "warpPanelStoreApiKey", catch)]
        pub fn store_api_key(provider: &str, key: &str) -> Result<(), JsValue>;

        #[wasm_bindgen(js_name = "warpPanelCommandHistory", catch)]
        pub fn command_history() -> Result<Option<String>, JsValue>;

        #[wasm_bindgen(js_name = "warpPanelSession", catch)]
        pub fn session() -> Result<Option<String>, JsValue>;

        #[wasm_bindgen(js_name = "warpPanelSaveSession", catch)]
        pub fn save_session(json: &str) -> Result<(), JsValue>;

        #[wasm_bindgen(js_name = "warpPanelSaveBlock", catch)]
        pub fn save_block(pane_uuid: &str, json: &str) -> Result<(), JsValue>;

        #[wasm_bindgen(js_name = "warpPanelWorkflows", catch)]
        pub fn workflows() -> Result<Option<String>, JsValue>;

        #[wasm_bindgen(js_name = "warpPanelRecordCommand", catch)]
        pub fn record_command(kind: &str, json: &str) -> Result<(), JsValue>;

        #[wasm_bindgen(js_name = "warpPanelConfirm", catch)]
        pub fn confirm(
            message: &str,
            detail: &str,
            confirm_label: &str,
        ) -> Result<js_sys::Promise, JsValue>;

        #[wasm_bindgen(js_name = "warpPanelGenerateCommands", catch)]
        pub fn generate_commands(
            prompt: &str,
            context_json: Option<String>,
            stage: &str,
        ) -> Result<js_sys::Promise, JsValue>;

        #[wasm_bindgen(js_name = "warpPanelNextCommand", catch)]
        pub fn next_command(request_json: &str) -> Result<js_sys::Promise, JsValue>;

        #[wasm_bindgen(js_name = "warpPanelPromptSuggestion", catch)]
        pub fn prompt_suggestion(request_json: &str) -> Result<js_sys::Promise, JsValue>;

        #[wasm_bindgen(js_name = "warpPanelAgentConversations", catch)]
        pub fn agent_conversations() -> Result<js_sys::Promise, JsValue>;

        #[wasm_bindgen(js_name = "warpPanelAgentConversationSummary", catch)]
        pub fn agent_conversation_summary(
            agent: &str,
            id: &str,
            on_text: &js_sys::Function,
        ) -> Result<js_sys::Promise, JsValue>;

        #[wasm_bindgen(js_name = "warpPanelOpenAgentConversation", catch)]
        pub fn open_agent_conversation(
            agent: &str,
            id: &str,
            mode: &str,
        ) -> Result<js_sys::Promise, JsValue>;

        #[wasm_bindgen(js_name = "warpPanelTrashAgentConversation", catch)]
        pub fn trash_agent_conversation(agent: &str, id: &str) -> Result<js_sys::Promise, JsValue>;

        #[wasm_bindgen(js_name = "warpPanelAgentConversationSeen", catch)]
        pub fn agent_conversation_seen(agent: &str, id: &str) -> Result<(), JsValue>;

        #[wasm_bindgen(js_name = "warpPanelResolvePaths", catch)]
        pub fn resolve_paths(cwd: &str, candidates_json: &str) -> Result<js_sys::Promise, JsValue>;

        #[wasm_bindgen(js_name = "warpPanelOpenFile", catch)]
        pub fn open_file(path: &str, line: Option<u32>, column: Option<u32>)
        -> Result<(), JsValue>;

        #[wasm_bindgen(js_name = "warpPanelRevealFile", catch)]
        pub fn reveal_file(path: &str) -> Result<(), JsValue>;

        #[wasm_bindgen(js_name = "warpPanelBell", catch)]
        pub fn bell() -> Result<(), JsValue>;
    }
}

/// Lists recent coding-agent conversations (Claude Code, Codex, Gemini CLI) from anywhere on the
/// machine via the host's `window.warpPanelAgentConversations()`, which resolves to a JSON array
/// of `{agent, id, title, cwd, updatedAt, unread}` (`updatedAt` in milliseconds since the epoch;
/// `unread`: its latest turn finished after it was last seen).
/// Resolves to None if the host doesn't provide it or fails.
pub async fn agent_conversations_from_host() -> Option<String> {
    let promise = ffi::agent_conversations().ok()?;
    wasm_bindgen_futures::JsFuture::from(promise)
        .await
        .ok()?
        .as_string()
}

/// An update to a conversation summary streamed by the host.
pub enum AgentConversationSummaryUpdate {
    /// The summary so far (the whole text, not a delta).
    Text(String),
    Error(String),
}

/// Streams an AI summary of a coding-agent conversation from the host's
/// `window.warpPanelAgentConversationSummary(agent, id, onText)`, which calls `onText` with the
/// summary so far and resolves when it's complete (or rejects with an error message).
pub fn agent_conversation_summary_from_host(
    agent: &str,
    id: &str,
) -> futures::channel::mpsc::UnboundedReceiver<AgentConversationSummaryUpdate> {
    use wasm_bindgen::closure::Closure;

    let (tx, rx) = futures::channel::mpsc::unbounded();
    let text_tx = tx.clone();
    let on_text = Closure::<dyn FnMut(String)>::new(move |text: String| {
        let _ = text_tx.unbounded_send(AgentConversationSummaryUpdate::Text(text));
    });
    match ffi::agent_conversation_summary(agent, id, on_text.as_ref().unchecked_ref()) {
        Ok(promise) => wasm_bindgen_futures::spawn_local(async move {
            if let Err(err) = wasm_bindgen_futures::JsFuture::from(promise).await {
                let message = err
                    .as_string()
                    .unwrap_or_else(|| "summary failed".to_owned());
                let _ = tx.unbounded_send(AgentConversationSummaryUpdate::Error(message));
            }
            // Dropping the callback and both senders ends the stream.
            drop(on_text);
        }),
        Err(_) => {
            let _ = tx.unbounded_send(AgentConversationSummaryUpdate::Error(
                "not supported by the host".to_owned(),
            ));
        }
    }
    rx
}

/// Asks the host to open a coding-agent conversation. Claude Code conversations open in the host
/// (VS Code: the Claude Code extension's editor tab) and this resolves to None; for agents that
/// resume in a terminal it resolves to the command to run in a new Warp tab.
/// Tells the host a conversation was seen in the Warp pane it runs in, so the host's own unread
/// state for it (from the agent's session file) is cleared too.
pub fn agent_conversation_seen_in_host(agent: &str, id: &str) {
    let _ = ffi::agent_conversation_seen(agent, id);
}

/// `mode`: "default" (the host's choice), "editor" (the host's editor tab, e.g. the Claude Code
/// extension) or "terminal" (resume the agent's CLI: the host returns the command).
pub async fn open_agent_conversation_in_host(agent: &str, id: &str, mode: &str) -> Option<String> {
    let promise = ffi::open_agent_conversation(agent, id, mode).ok()?;
    wasm_bindgen_futures::JsFuture::from(promise)
        .await
        .ok()?
        .as_string()
}

/// Asks the host to move a conversation's session file to the Trash.
pub async fn trash_agent_conversation_in_host(agent: &str, id: &str) -> Result<(), String> {
    let promise = ffi::trash_agent_conversation(agent, id)
        .map_err(|_| "not supported by the host".to_owned())?;
    wasm_bindgen_futures::JsFuture::from(promise)
        .await
        .map(|_| ())
        .map_err(|err| err.as_string().unwrap_or_else(|| "failed".to_owned()))
}

#[derive(serde::Deserialize)]
struct HostGeneratedCommand {
    command: String,
    description: String,
    #[serde(default)]
    parameters: Vec<HostCommandParameter>,
}

#[derive(serde::Deserialize)]
struct HostCommandParameter {
    id: String,
    description: String,
}

/// Generates commands for AI Command Search (`#`) via the embedding host app's
/// `window.warpPanelGenerateCommands(prompt, contextJson, stage)`, which resolves to a JSON array of
/// `{command, description, parameters: [{id, description}]}` or rejects with an error code
/// (`bad_prompt`, `rate_limited`, `provider_error`, or anything else for a generic error).
/// `stage` is `"fast"` for the first quick suggestions or `"expanded"` for additional ones that
/// don't repeat the fast stage's.
pub async fn generate_commands_in_host(
    prompt: String,
    ai_execution_context: Option<crate::ai_assistant::execution_context::WarpAiExecutionContext>,
    stage: &str,
) -> Result<
    Vec<crate::ai_assistant::AIGeneratedCommand>,
    crate::ai_assistant::GenerateCommandsFromNaturalLanguageError,
> {
    use crate::ai_assistant::{
        AIGeneratedCommand, GenerateCommandsFromNaturalLanguageError as Error,
    };

    let context_json = ai_execution_context.and_then(|context| context.to_json_string());
    let promise = ffi::generate_commands(&prompt, context_json, stage).map_err(|_| Error::Other)?;
    let result = wasm_bindgen_futures::JsFuture::from(promise)
        .await
        .map_err(|err| match err.as_string().as_deref() {
            Some("bad_prompt") => Error::BadPrompt,
            Some("rate_limited") => Error::RateLimited,
            Some("provider_error") => Error::AiProviderError,
            _ => Error::Other,
        })?;
    let json = result.as_string().ok_or(Error::Other)?;
    let commands: Vec<HostGeneratedCommand> =
        serde_json::from_str(&json).map_err(|_| Error::Other)?;
    Ok(commands
        .into_iter()
        .map(|c| {
            AIGeneratedCommand::new(
                c.command,
                c.description,
                c.parameters
                    .into_iter()
                    .map(|p| (p.id, p.description))
                    .collect(),
            )
        })
        .collect())
}

/// Predicts the next command via the embedding host app's
/// `window.warpPanelNextCommand(requestJson)`, which gets Warp's next-command request as JSON and
/// resolves to the suggested command, or to null/empty when it has none.
pub async fn next_command_in_host(request_json: String) -> Result<Option<String>, String> {
    let promise = ffi::next_command(&request_json).map_err(|err| format!("{err:?}"))?;
    let result = wasm_bindgen_futures::JsFuture::from(promise)
        .await
        .map_err(|err| err.as_string().unwrap_or_else(|| format!("{err:?}")))?;
    Ok(result
        .as_string()
        .map(|command| command.trim().to_owned())
        .filter(|command| !command.is_empty()))
}

/// Suggests a prompt for a CLI coding agent via the embedding host app's
/// `window.warpPanelPromptSuggestion(requestJson)`, which gets Warp's prompt suggestion request
/// as JSON and resolves to the prompt, or to null/empty when it has none.
pub async fn prompt_suggestion_in_host(request_json: String) -> Result<Option<String>, String> {
    let promise = ffi::prompt_suggestion(&request_json).map_err(|err| format!("{err:?}"))?;
    let result = wasm_bindgen_futures::JsFuture::from(promise)
        .await
        .map_err(|err| err.as_string().unwrap_or_else(|| format!("{err:?}")))?;
    Ok(result
        .as_string()
        .map(|prompt| prompt.trim().to_owned())
        .filter(|prompt| !prompt.is_empty()))
}

/// Asks the embedding host app to confirm an action with a modal dialog
/// (`window.warpPanelConfirm(message, detail, confirmLabel)`, resolving to a boolean). Resolves
/// to false if the host doesn't provide it or the user cancels.
pub async fn confirm_in_host(message: &str, detail: &str, confirm_label: &str) -> bool {
    let Ok(promise) = ffi::confirm(message, detail, confirm_label) else {
        return false;
    };
    wasm_bindgen_futures::JsFuture::from(promise)
        .await
        .ok()
        .and_then(|value| value.as_bool())
        .unwrap_or(false)
}

/// Hands an AI provider API key to the embedding host app, which stores it (VS Code:
/// SecretStorage). Returns false if the host doesn't provide `window.warpPanelStoreApiKey`.
pub fn store_api_key_in_host(provider: &str, key: &str) -> bool {
    ffi::store_api_key(provider, key).is_ok()
}

/// A file path in terminal output that exists, as resolved by the host.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostResolvedPath {
    pub absolute_path: String,
    #[serde(default)]
    pub is_dir: bool,
}

/// Resolves possible file paths found in terminal output via the host's
/// `window.warpPanelResolvePaths(cwd, candidatesJson)`: relative paths against `cwd`, `~` to the
/// home directory. Resolves to one entry per candidate, in order: the path if it exists, else
/// None. All None if the host doesn't provide it or fails.
pub async fn resolve_paths_in_host(
    cwd: String,
    candidates: Vec<String>,
) -> Vec<Option<HostResolvedPath>> {
    let unresolved = || candidates.iter().map(|_| None).collect();
    let Ok(candidates_json) = serde_json::to_string(&candidates) else {
        return unresolved();
    };
    let Ok(promise) = ffi::resolve_paths(&cwd, &candidates_json) else {
        return unresolved();
    };
    let Some(json) = wasm_bindgen_futures::JsFuture::from(promise)
        .await
        .ok()
        .and_then(|value| value.as_string())
    else {
        return unresolved();
    };
    match serde_json::from_str::<Vec<Option<HostResolvedPath>>>(&json) {
        Ok(resolved) if resolved.len() == candidates.len() => resolved,
        _ => unresolved(),
    }
}

/// Opens a file in the host's editor (VS Code), at `line`/`column` (1-based) if given.
/// Returns false if the host doesn't provide `window.warpPanelOpenFile`.
pub fn open_file_in_host(path: &str, line: Option<u32>, column: Option<u32>) -> bool {
    ffi::open_file(path, line, column).is_ok()
}

/// Reveals a file or directory in the host's file explorer (VS Code's Explorer).
/// Returns false if the host doesn't provide `window.warpPanelRevealFile`.
pub fn reveal_file_in_host(path: &str) -> bool {
    ffi::reveal_file(path).is_ok()
}

/// Plays the terminal bell through the host's `window.warpPanelBell()`.
/// Returns false if the host doesn't provide it.
pub fn ring_bell_in_host() -> bool {
    ffi::bell().is_ok()
}

/// Asks the embedding host app (e.g. the VS Code panel) to open its settings file, since the web
/// build keeps settings in localStorage rather than a file. Returns false if the host doesn't
/// provide `window.warpPanelOpenSettingsFile`.
pub fn open_settings_file_in_host() -> bool {
    ffi::open_settings_file_in_host().is_ok()
}

/// Asks the embedding host app to open its keybindings file, since the web build keeps
/// keybindings in localStorage. Returns false if the host doesn't provide
/// `window.warpPanelOpenKeybindingsFile`.
pub fn open_keybindings_file_in_host() -> bool {
    ffi::open_keybindings_file_in_host().is_ok()
}

/// Whether the host has its settings or keybindings file open in an editor. If so, it asks the
/// user to close the file and then reopens settings at `page` (a [`SettingsSection`] slug), so
/// settings always open showing what the file says. Returns true if the host took over.
///
/// [`SettingsSection`]: crate::settings_view::SettingsSection
pub fn settings_pane_held_by_host(page: Option<&str>) -> bool {
    host_has_function("warpPanelSettingsFileOpen")
        && matches!(ffi::settings_file_open(), Ok(true))
        && ffi::request_settings(page.unwrap_or_default()).is_ok()
}

/// Whether the host page defines `window[name]` as a function, for UI that only works with
/// that hook.
pub fn host_has_function(name: &str) -> bool {
    js_sys::Reflect::get(&js_sys::global(), &JsValue::from_str(name))
        .is_ok_and(|value| value.is_function())
}

#[derive(Debug, Clone, Error)]
pub enum AuthHandoffError {
    #[error("The host page doesn't support user handoff")]
    Unsupported,
    #[error("Unexpected handoff error: {0:?}")]
    Unexpected(JsValue),
}

/// Fetch the user's Firebase refresh token from the host React app.
pub fn user_handoff() -> Result<Option<String>, AuthHandoffError> {
    ffi::user_handoff().map_err(|err| {
        if ReferenceError::instanceof(&err) {
            AuthHandoffError::Unsupported
        } else {
            AuthHandoffError::Unexpected(err)
        }
    })
}

/// Command history persisted by the embedding host app (VS Code: a SQLite `commands` table in the
/// extension's storage, mirroring desktop Warp's), since the web build has no local database.
/// Rows mirror `persistence::model::Command`; timestamps are RFC 3339, session ids decimal strings.
#[cfg(feature = "remote_tty")]
/// Local workflow files (`~/.warp/workflows` and the workspace's `.warp/workflows`), read by the
/// host app since the web build has no file system, and parsed here like desktop Warp does.
pub mod host_workflows {
    use serde::Deserialize;

    use crate::workflows::workflow::Workflow;

    #[derive(Deserialize)]
    struct WorkflowFile {
        name: String,
        text: String,
    }

    /// Every workflow in the host's files; a file can hold several YAML documents.
    pub fn load() -> Vec<Workflow> {
        let Some(json) = super::ffi::workflows().ok().flatten() else {
            return Vec::new();
        };
        let files: Vec<WorkflowFile> = serde_json::from_str(&json).unwrap_or_default();
        files
            .into_iter()
            .flat_map(|file| {
                let parsed: Result<Vec<Workflow>, _> =
                    serde_yaml::Deserializer::from_str(&file.text)
                        .map(Workflow::deserialize)
                        .collect();
                parsed.unwrap_or_else(|error| {
                    log::warn!("Failed to parse workflow file {}: {error}", file.name);
                    Vec::new()
                })
            })
            .collect()
    }
}

pub mod host_history {
    use chrono::{DateTime, Local};
    use serde::{Deserialize, Serialize};

    use crate::persistence::{FinishedCommandMetadata, StartedCommandMetadata};
    use crate::terminal::history::{PersistedCommand, ShellHost};
    use crate::terminal::shell::ShellType;

    #[derive(Serialize, Deserialize)]
    struct Row {
        #[serde(default)]
        id: i32,
        command: String,
        exit_code: Option<i32>,
        start_ts: Option<String>,
        completed_ts: Option<String>,
        pwd: Option<String>,
        shell: Option<String>,
        username: Option<String>,
        hostname: Option<String>,
        session_id: Option<String>,
        git_branch: Option<String>,
        workflow_command: Option<String>,
        #[serde(default)]
        is_agent_executed: bool,
    }

    #[derive(Serialize)]
    struct Finished {
        session_id: String,
        start_ts: String,
        completed_ts: String,
        exit_code: i32,
    }

    fn parse_ts(ts: Option<String>) -> Option<DateTime<Local>> {
        ts.and_then(|ts| DateTime::parse_from_rfc3339(&ts).ok())
            .map(|ts| ts.with_timezone(&Local))
    }

    /// Persisted commands from the host, newest first (like desktop's sqlite load).
    pub fn load() -> Vec<PersistedCommand> {
        let Some(json) = super::ffi::command_history().ok().flatten() else {
            return Vec::new();
        };
        let rows: Vec<Row> = serde_json::from_str(&json).unwrap_or_default();
        rows.into_iter()
            .map(|row| PersistedCommand {
                id: row.id,
                command: row.command,
                exit_code: row.exit_code.map(Into::into),
                start_ts: parse_ts(row.start_ts),
                completed_ts: parse_ts(row.completed_ts),
                pwd: row.pwd,
                shell_host: match (row.shell, row.username, row.hostname) {
                    (Some(shell), Some(user), Some(hostname)) => {
                        ShellType::from_name(&shell).map(|shell_type| ShellHost {
                            shell_type,
                            user,
                            hostname,
                        })
                    }
                    _ => None,
                },
                session_id: row
                    .session_id
                    .and_then(|id| id.parse::<u64>().ok())
                    .map(Into::into),
                git_branch: row.git_branch,
                workflow_id: None,
                workflow_command: row.workflow_command,
                is_agent_executed: row.is_agent_executed,
            })
            .collect()
    }

    pub fn record_started(metadata: &StartedCommandMetadata) {
        let row = Row {
            id: 0,
            command: metadata.command.clone(),
            exit_code: None,
            start_ts: metadata.start_ts.map(|ts| ts.to_rfc3339()),
            completed_ts: None,
            pwd: metadata.pwd.clone(),
            shell: metadata.shell.clone(),
            username: metadata.username.clone(),
            hostname: metadata.hostname.clone(),
            session_id: metadata.session_id.map(|id| id.as_u64().to_string()),
            git_branch: metadata.git_branch.clone(),
            workflow_command: metadata.workflow_command.clone(),
            is_agent_executed: metadata.is_agent_executed,
        };
        if let Ok(json) = serde_json::to_string(&row) {
            let _ = super::ffi::record_command("started", &json);
        }
    }

    pub fn record_finished(metadata: &FinishedCommandMetadata) {
        let finished = Finished {
            session_id: metadata.session_id.as_u64().to_string(),
            start_ts: metadata.start_ts.to_rfc3339(),
            completed_ts: metadata.completed_ts.to_rfc3339(),
            exit_code: metadata.exit_code.value(),
        };
        if let Ok(json) = serde_json::to_string(&finished) {
            let _ = super::ffi::record_command("finished", &json);
        }
    }
}

/// Tabs restored across panel reloads and VS Code windows, like desktop Warp's session
/// restoration, which keeps them in SQLite: the embedding host stores the latest layout (tabs,
/// splits, titles, each terminal's directory) and recent blocks per terminal pane in its own SQLite
/// file (VS Code: `sessionStore.js`), and hands back the latest at startup.
#[cfg(feature = "remote_tty")]
pub mod host_session {
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::sync::Arc;

    use serde::{Deserialize, Serialize};

    use crate::ai::blocklist::SerializedBlockListItem;
    use crate::app_state::{
        AppState, BranchSnapshot, LeafContents, LeafSnapshot, PaneFlex, PaneNodeSnapshot, PaneUuid,
        SplitDirection, TabSnapshot, TerminalPaneSnapshot, WindowSnapshot,
    };
    use crate::tab::SelectedTabColor;
    use crate::terminal::model::block::SerializedBlock;

    #[derive(Serialize, Deserialize, PartialEq)]
    #[serde(rename_all = "camelCase")]
    struct Session {
        windows: Vec<Window>,
        active_window_index: Option<usize>,
    }

    #[derive(Serialize, Deserialize, PartialEq)]
    #[serde(rename_all = "camelCase")]
    struct Window {
        tabs: Vec<Tab>,
        active_tab_index: usize,
        #[serde(default)]
        vertical_tabs_panel_open: bool,
    }

    #[derive(Serialize, Deserialize, PartialEq)]
    #[serde(rename_all = "camelCase")]
    struct Tab {
        custom_title: Option<String>,
        #[serde(default)]
        selected_color: SelectedTabColor,
        #[serde(default)]
        pinned: bool,
        root: Node,
    }

    /// A pane tree node; only terminal panes are kept (others reopen from VS Code itself).
    #[derive(Serialize, Deserialize, PartialEq)]
    #[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
    enum Node {
        Branch {
            vertical: bool,
            children: Vec<Child>,
        },
        Terminal {
            /// The pane's id in hex; its blocks are stored under it.
            uuid: String,
            cwd: Option<String>,
            #[serde(default)]
            is_focused: bool,
            #[serde(default)]
            is_active: bool,
            #[serde(default)]
            custom_vertical_tabs_title: Option<String>,
        },
    }

    #[derive(Serialize, Deserialize, PartialEq)]
    struct Child {
        flex: f32,
        node: Node,
    }

    #[derive(Deserialize)]
    struct Stored {
        session: Session,
        #[serde(default)]
        blocks: HashMap<String, Vec<SerializedBlock>>,
    }

    thread_local! {
        /// The last layout sent, so unchanged layouts aren't sent again.
        static LAST_SAVED: RefCell<Option<String>> = const { RefCell::new(None) };
    }

    /// The tabs to restore, with their panes' blocks; None if the host has none.
    pub fn load() -> Option<AppState> {
        let json = super::ffi::session().ok().flatten()?;
        let stored: Stored = match serde_json::from_str(&json) {
            Ok(stored) => stored,
            Err(err) => {
                log::warn!("Ignoring unreadable saved tabs: {err}");
                return None;
            }
        };
        let block_lists = stored
            .blocks
            .into_iter()
            .filter_map(|(uuid, blocks)| {
                let uuid = hex::decode(uuid).ok()?;
                let items = blocks
                    .into_iter()
                    .map(|block| SerializedBlockListItem::Command {
                        block: Box::new(block),
                    })
                    .collect();
                Some((PaneUuid(uuid), items))
            })
            .collect();
        let windows: Vec<WindowSnapshot> = stored
            .session
            .windows
            .into_iter()
            .filter_map(window_snapshot)
            .collect();
        if windows.is_empty() {
            return None;
        }
        let active_window_index = stored
            .session
            .active_window_index
            .filter(|index| *index < windows.len());
        Some(AppState {
            windows,
            active_window_index,
            block_lists: Arc::new(block_lists),
            running_mcp_servers: Vec::new(),
        })
    }

    /// Sends the current layout to the host if it changed since the last save.
    pub fn save(app_state: &AppState) {
        let session = Session {
            windows: app_state.windows.iter().filter_map(window).collect(),
            active_window_index: app_state.active_window_index,
        };
        // Nothing to restore: e.g. the page is still starting, or every tab was closed (then the
        // panel opens a fresh tab anyway).
        if session.windows.is_empty() {
            return;
        }
        let Ok(json) = serde_json::to_string(&session) else {
            return;
        };
        let changed = LAST_SAVED.with(|last| {
            let mut last = last.borrow_mut();
            if last.as_deref() == Some(json.as_str()) {
                return false;
            }
            *last = Some(json.clone());
            true
        });
        if changed {
            let _ = super::ffi::save_session(&json);
        }
    }

    /// How often the layout is checked for changes; the panel can close (window closed, VS Code
    /// quit) without warning, so this bounds what's lost.
    const AUTOSAVE_INTERVAL: std::time::Duration = std::time::Duration::from_secs(2);

    /// Saves the layout every [`AUTOSAVE_INTERVAL`] (only sent when it changed), on top of the
    /// window events desktop Warp saves on.
    pub struct Autosave;

    impl Autosave {
        pub fn new(ctx: &mut warpui::ModelContext<Self>) -> Self {
            Self::schedule(ctx);
            Self
        }

        fn schedule(ctx: &mut warpui::ModelContext<Self>) {
            ctx.spawn(
                warpui::r#async::Timer::after(AUTOSAVE_INTERVAL),
                |_, _, ctx| {
                    ctx.dispatch_global_action("workspace:save_app", &());
                    Self::schedule(ctx);
                },
            );
        }
    }

    impl warpui::Entity for Autosave {
        type Event = ();
    }

    impl warpui::SingletonEntity for Autosave {}

    /// Sends a finished block of a terminal pane to the host.
    pub fn save_block(pane_uuid: &[u8], block: &SerializedBlock) {
        if let Some(json) = block.to_text_json() {
            let _ = super::ffi::save_block(&hex::encode(pane_uuid), &json);
        }
    }

    fn window(snapshot: &WindowSnapshot) -> Option<Window> {
        if snapshot.quake_mode {
            return None;
        }
        let mut active_tab_index = snapshot.active_tab_index;
        let mut tabs = Vec::new();
        for (index, tab) in snapshot.tabs.iter().enumerate() {
            match self::tab(tab) {
                Some(tab) => tabs.push(tab),
                None if index < snapshot.active_tab_index => active_tab_index -= 1,
                None => {}
            }
        }
        if tabs.is_empty() {
            return None;
        }
        Some(Window {
            active_tab_index: active_tab_index.min(tabs.len() - 1),
            tabs,
            vertical_tabs_panel_open: snapshot.vertical_tabs_panel_open,
        })
    }

    fn tab(snapshot: &TabSnapshot) -> Option<Tab> {
        Some(Tab {
            custom_title: snapshot.custom_title.clone(),
            selected_color: snapshot.selected_color,
            pinned: snapshot.pinned,
            root: node(&snapshot.root)?,
        })
    }

    fn node(snapshot: &PaneNodeSnapshot) -> Option<Node> {
        match snapshot {
            PaneNodeSnapshot::Branch(BranchSnapshot {
                direction,
                children,
            }) => {
                let mut children: Vec<Child> = children
                    .iter()
                    .filter_map(|(flex, child)| {
                        Some(Child {
                            flex: flex.0,
                            node: node(child)?,
                        })
                    })
                    .collect();
                match children.len() {
                    0 => None,
                    1 => children.pop().map(|child| child.node),
                    _ => Some(Node::Branch {
                        vertical: *direction == SplitDirection::Vertical,
                        children,
                    }),
                }
            }
            PaneNodeSnapshot::Leaf(LeafSnapshot {
                is_focused,
                custom_vertical_tabs_title,
                contents: LeafContents::Terminal(terminal),
            }) => Some(Node::Terminal {
                uuid: hex::encode(&terminal.uuid),
                cwd: terminal.cwd.clone(),
                is_focused: *is_focused,
                is_active: terminal.is_active,
                custom_vertical_tabs_title: custom_vertical_tabs_title.clone(),
            }),
            PaneNodeSnapshot::Leaf(_) => None,
        }
    }

    fn window_snapshot(window: Window) -> Option<WindowSnapshot> {
        let tabs: Vec<TabSnapshot> = window.tabs.into_iter().filter_map(tab_snapshot).collect();
        if tabs.is_empty() {
            return None;
        }
        Some(WindowSnapshot {
            active_tab_index: window.active_tab_index.min(tabs.len() - 1),
            tabs,
            team_uid: None,
            bounds: None,
            fullscreen_state: Default::default(),
            quake_mode: false,
            universal_search_width: None,
            warp_ai_width: None,
            voltron_width: None,
            warp_drive_index_width: None,
            left_panel_open: false,
            vertical_tabs_panel_open: window.vertical_tabs_panel_open,
            left_panel_width: None,
            right_panel_width: None,
            agent_management_filters: None,
            tab_groups: Vec::new(),
        })
    }

    fn tab_snapshot(tab: Tab) -> Option<TabSnapshot> {
        Some(TabSnapshot {
            custom_title: tab.custom_title,
            root: node_snapshot(tab.root)?,
            default_directory_color: None,
            selected_color: tab.selected_color,
            left_panel: None,
            right_panel: None,
            group_id: None,
            pinned: tab.pinned,
        })
    }

    fn node_snapshot(node: Node) -> Option<PaneNodeSnapshot> {
        match node {
            Node::Branch { vertical, children } => {
                let children: Vec<(PaneFlex, PaneNodeSnapshot)> = children
                    .into_iter()
                    .filter_map(|child| Some((PaneFlex(child.flex), node_snapshot(child.node)?)))
                    .collect();
                if children.is_empty() {
                    return None;
                }
                Some(PaneNodeSnapshot::Branch(BranchSnapshot {
                    direction: if vertical {
                        SplitDirection::Vertical
                    } else {
                        SplitDirection::Horizontal
                    },
                    children,
                }))
            }
            Node::Terminal {
                uuid,
                cwd,
                is_focused,
                is_active,
                custom_vertical_tabs_title,
            } => Some(PaneNodeSnapshot::Leaf(LeafSnapshot {
                is_focused,
                custom_vertical_tabs_title,
                contents: LeafContents::Terminal(TerminalPaneSnapshot {
                    uuid: hex::decode(uuid).ok()?,
                    cwd,
                    shell_launch_data: None,
                    is_active,
                    is_read_only: false,
                    input_config: None,
                    llm_model_override: None,
                    active_profile_id: None,
                    conversation_ids_to_restore: Vec::new(),
                    active_conversation_id: None,
                }),
            })),
        }
    }
}

/// Re-reads settings and keybindings from localStorage when the host calls
/// `window.warpPanelReloadSettings()` after changing them (e.g. the user edited the panel's
/// settings.toml), so they apply without reloading the page.
#[cfg(feature = "remote_tty")]
pub mod host_settings {
    use settings::SettingsManager;
    use warpui::{AppContext, SingletonEntity as _};
    use wasm_bindgen::closure::Closure;

    pub struct Reload;

    impl Reload {
        pub fn new(ctx: &mut warpui::ModelContext<Self>) -> Self {
            let (tx, rx) = futures::channel::mpsc::unbounded::<()>();
            let reload = Closure::<dyn Fn()>::new(move || {
                let _ = tx.unbounded_send(());
            });
            let _ = js_sys::Reflect::set(
                &gloo::utils::window(),
                &"warpPanelReloadSettings".into(),
                reload.as_ref(),
            );
            // The hook lives for the lifetime of the page.
            reload.forget();
            ctx.spawn_stream_local(rx, |_, (), ctx| reload_all(ctx), |_, _| {});
            Self
        }
    }

    /// Like desktop's settings.toml hot reload (`reload_all_public_settings`), which reads TOML
    /// keys; the web build stores settings under their storage keys.
    fn reload_all(ctx: &mut AppContext) {
        SettingsManager::handle(ctx).update(ctx, |manager, ctx| {
            let defaults: Vec<(String, String)> = manager.default_values().collect();
            for (key, default) in defaults {
                let (value, explicitly_set) = match manager.read_local_setting_value(&key, ctx) {
                    Ok(Some(value)) => (value, true),
                    _ => (default, false),
                };
                if let Err(err) = manager.load_setting(&key, value, explicitly_set, ctx) {
                    log::warn!("Failed to reload setting {key}: {err}");
                }
            }
        });
        crate::keyboard::reload_custom_keybindings(ctx);
    }

    impl warpui::Entity for Reload {
        type Event = ();
    }

    impl warpui::SingletonEntity for Reload {}

    /// `window.warpPanelCloseSettings()` closes the settings tab, which the host calls when it
    /// opens the settings file, and `window.warpPanelOpenSettingsPage(slug)` reopens it once the
    /// file is closed.
    pub struct PaneHooks;

    enum PaneRequest {
        Close,
        Open(String),
    }

    impl PaneHooks {
        pub fn new(ctx: &mut warpui::ModelContext<Self>) -> Self {
            let (tx, rx) = futures::channel::mpsc::unbounded::<PaneRequest>();
            let close_tx = tx.clone();
            let close = Closure::<dyn Fn()>::new(move || {
                let _ = close_tx.unbounded_send(PaneRequest::Close);
            });
            let open = Closure::<dyn Fn(Option<String>)>::new(move |slug: Option<String>| {
                let _ = tx.unbounded_send(PaneRequest::Open(slug.unwrap_or_default()));
            });
            let window = gloo::utils::window();
            let _ = js_sys::Reflect::set(&window, &"warpPanelCloseSettings".into(), close.as_ref());
            let _ = js_sys::Reflect::set(
                &window,
                &"warpPanelOpenSettingsPage".into(),
                open.as_ref(),
            );
            // The hooks live for the lifetime of the page.
            close.forget();
            open.forget();
            ctx.spawn_stream_local(
                rx,
                |_, request, ctx| {
                    let workspaces = crate::workspace::WorkspaceRegistry::as_ref(ctx).all_workspaces(ctx);
                    match request {
                        PaneRequest::Close => {
                            for (_, workspace) in workspaces {
                                workspace.update(ctx, |workspace, ctx| {
                                    workspace.close_settings_pane(ctx)
                                });
                            }
                        }
                        PaneRequest::Open(slug) => {
                            let active = ctx.windows().active_window();
                            let workspace = workspaces
                                .iter()
                                .find(|(window_id, _)| Some(*window_id) == active)
                                .or(workspaces.first());
                            if let Some((_, workspace)) = workspace {
                                workspace.update(ctx, |workspace, ctx| {
                                    workspace.open_settings_pane_from_host(&slug, ctx)
                                });
                            }
                        }
                    }
                },
                |_, _| {},
            );
            Self
        }
    }

    impl warpui::Entity for PaneHooks {
        type Event = ();
    }

    impl warpui::SingletonEntity for PaneHooks {}
}
