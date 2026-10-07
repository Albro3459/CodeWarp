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

        #[wasm_bindgen(js_name = "warpPanelStoreApiKey", catch)]
        pub fn store_api_key(provider: &str, key: &str) -> Result<(), JsValue>;

        #[wasm_bindgen(js_name = "warpPanelGenerateCommands", catch)]
        pub fn generate_commands(
            prompt: &str,
            context_json: Option<String>,
        ) -> Result<js_sys::Promise, JsValue>;
    }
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
/// `window.warpPanelGenerateCommands(prompt, contextJson)`, which resolves to a JSON array of
/// `{command, description, parameters: [{id, description}]}` or rejects with an error code
/// (`bad_prompt`, `rate_limited`, `provider_error`, or anything else for a generic error).
pub async fn generate_commands_in_host(
    prompt: String,
    ai_execution_context: Option<crate::ai_assistant::execution_context::WarpAiExecutionContext>,
) -> Result<
    Vec<crate::ai_assistant::AIGeneratedCommand>,
    crate::ai_assistant::GenerateCommandsFromNaturalLanguageError,
> {
    use crate::ai_assistant::{AIGeneratedCommand, GenerateCommandsFromNaturalLanguageError as Error};

    let context_json = ai_execution_context.and_then(|context| context.to_json_string());
    let promise = ffi::generate_commands(&prompt, context_json).map_err(|_| Error::Other)?;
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
                c.parameters.into_iter().map(|p| (p.id, p.description)).collect(),
            )
        })
        .collect())
}

/// Hands an AI provider API key to the embedding host app, which stores it (VS Code:
/// SecretStorage). Returns false if the host doesn't provide `window.warpPanelStoreApiKey`.
pub fn store_api_key_in_host(provider: &str, key: &str) -> bool {
    ffi::store_api_key(provider, key).is_ok()
}

/// Asks the embedding host app (e.g. the VS Code panel) to open its settings file, since the web
/// build keeps settings in localStorage rather than a file. Returns false if the host doesn't
/// provide `window.warpPanelOpenSettingsFile`.
pub fn open_settings_file_in_host() -> bool {
    ffi::open_settings_file_in_host().is_ok()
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
