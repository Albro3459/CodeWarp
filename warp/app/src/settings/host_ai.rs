//! Settings for embedded (`remote_tty`) builds, read by the embedding host app (the VS Code
//! panel) from Warp's stored settings, so Warp's settings UI and settings file are the one place
//! to configure the panel. The host answers AI requests through OpenRouter with these.

use std::collections::HashMap;

use settings::macros::define_settings_group;
use settings::{RespectUserSyncSetting, SupportedPlatforms, SyncToCloud};

/// Reasoning effort choices for the expanded AI Command Search stage (OpenRouter's values).
pub const HOST_AI_EFFORT_CHOICES: [&str; 4] = ["minimal", "low", "medium", "high"];

/// How OpenRouter picks among the hosts serving a model (its `provider.sort`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostAiPriority {
    /// OpenRouter's default load balancing (no `provider.sort`).
    Balanced,
    Latency,
    Price,
    Throughput,
}

impl HostAiPriority {
    pub const ALL: [Self; 4] = [Self::Balanced, Self::Latency, Self::Price, Self::Throughput];

    /// The stored setting value (and OpenRouter's `provider.sort` value, except `Balanced`).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Balanced => "balanced",
            Self::Latency => "latency",
            Self::Price => "price",
            Self::Throughput => "throughput",
        }
    }

    pub fn from_setting(value: &str) -> Self {
        Self::ALL
            .into_iter()
            .find(|priority| priority.as_str() == value)
            .unwrap_or(Self::Balanced)
    }
}

define_settings_group!(HostAiSettings, settings: [
    fast_model: HostAiFastModel {
        type: String,
        default: "deepseek/deepseek-v4.1-flash".to_owned(),
        supported_platforms: SupportedPlatforms::ALL,
        sync_to_cloud: SyncToCloud::Globally(RespectUserSyncSetting::Yes),
        surface: settings::SettingSurfaces::GUI,
        private: false,
        toml_path: "host.ai.fast_model",
        description: "OpenRouter model for the first, fast AI Command Search suggestions.",
    },
    expanded_model: HostAiExpandedModel {
        type: String,
        default: "anthropic/claude-sonnet-5.5".to_owned(),
        supported_platforms: SupportedPlatforms::ALL,
        sync_to_cloud: SyncToCloud::Globally(RespectUserSyncSetting::Yes),
        surface: settings::SettingSurfaces::GUI,
        private: false,
        toml_path: "host.ai.expanded_model",
        description: "OpenRouter model that adds more AI Command Search suggestions once typing pauses. Empty: fast suggestions only.",
    },
    expanded_effort: HostAiExpandedEffort {
        type: String,
        default: "low".to_owned(),
        supported_platforms: SupportedPlatforms::ALL,
        sync_to_cloud: SyncToCloud::Globally(RespectUserSyncSetting::Yes),
        surface: settings::SettingSurfaces::GUI,
        private: false,
        toml_path: "host.ai.expanded_effort",
        description: "Reasoning effort for the expanded model: minimal, low, medium or high.",
    },
    fast_priority: HostAiFastPriority {
        type: String,
        default: "latency".to_owned(),
        supported_platforms: SupportedPlatforms::ALL,
        sync_to_cloud: SyncToCloud::Globally(RespectUserSyncSetting::Yes),
        surface: settings::SettingSurfaces::GUI,
        private: false,
        toml_path: "host.ai.fast_priority",
        description: "Which OpenRouter hosts serve the fast model first: balanced, latency, price or throughput.",
    },
    expanded_priority: HostAiExpandedPriority {
        type: String,
        default: "latency".to_owned(),
        supported_platforms: SupportedPlatforms::ALL,
        sync_to_cloud: SyncToCloud::Globally(RespectUserSyncSetting::Yes),
        surface: settings::SettingSurfaces::GUI,
        private: false,
        toml_path: "host.ai.expanded_priority",
        description: "Which OpenRouter hosts serve the expanded model first: balanced, latency, price or throughput.",
    },
    private_routing: HostAiPrivateRouting {
        type: bool,
        default: true,
        supported_platforms: SupportedPlatforms::ALL,
        sync_to_cloud: SyncToCloud::Globally(RespectUserSyncSetting::Yes),
        surface: settings::SettingSurfaces::GUI,
        private: false,
        toml_path: "host.ai.private_routing",
        description: "Only send AI requests to OpenRouter hosts that don't train on or retain them (zero data retention).",
    },
    recent_commands_in_context: HostAiRecentCommandsInContext {
        type: u32,
        default: 0,
        supported_platforms: SupportedPlatforms::ALL,
        sync_to_cloud: SyncToCloud::Globally(RespectUserSyncSetting::Yes),
        surface: settings::SettingSurfaces::GUI,
        private: false,
        toml_path: "host.ai.recent_commands_in_context",
        description: "How many of your most recent commands to send with AI Command Search requests. Only used while private routing is on.",
    },
    next_command: HostAiNextCommand {
        type: bool,
        default: false,
        supported_platforms: SupportedPlatforms::ALL,
        sync_to_cloud: SyncToCloud::Globally(RespectUserSyncSetting::Yes),
        surface: settings::SettingSurfaces::GUI,
        private: false,
        toml_path: "host.ai.next_command",
        description: "Also suggest the next command after commands that succeed (after a failed command the fast model always suggests a fix). Sends recent commands and their output, so it only runs while private routing is on.",
    },
    prompt_suggestions: HostAiPromptSuggestions {
        type: bool,
        default: false,
        supported_platforms: SupportedPlatforms::ALL,
        sync_to_cloud: SyncToCloud::Globally(RespectUserSyncSetting::Yes),
        surface: settings::SettingSurfaces::GUI,
        private: false,
        toml_path: "host.ai.prompt_suggestions",
        description: "After a command, the fast model may suggest a task for a CLI coding agent, shown as a chip above the input. Sends the command and its output, so it only runs while private routing is on.",
    },
    prompt_suggestions_agent: HostAiPromptSuggestionsAgent {
        type: String,
        default: "claude".to_owned(),
        supported_platforms: SupportedPlatforms::ALL,
        sync_to_cloud: SyncToCloud::Globally(RespectUserSyncSetting::Yes),
        surface: settings::SettingSurfaces::GUI,
        private: false,
        toml_path: "host.ai.prompt_suggestions_agent",
        description: "Command that starts the CLI coding agent for an accepted prompt suggestion; the prompt is added as its last argument (e.g. \"claude\", \"codex\", \"gemini -i\").",
    },
    local_model: HostAiLocalModel {
        type: String,
        default: String::new(),
        supported_platforms: SupportedPlatforms::ALL,
        sync_to_cloud: SyncToCloud::Globally(RespectUserSyncSetting::Yes),
        surface: settings::SettingSurfaces::GUI,
        private: false,
        toml_path: "host.ai.local_model",
        description: "Model id on a local OpenAI-compatible server such as LM Studio. When set, every AI request goes to that server instead of OpenRouter, so terminal context stays on this machine.",
    },
    local_server: HostAiLocalServer {
        type: String,
        default: "http://127.0.0.1:1234/v1".to_owned(),
        supported_platforms: SupportedPlatforms::ALL,
        sync_to_cloud: SyncToCloud::Globally(RespectUserSyncSetting::Yes),
        surface: settings::SettingSurfaces::GUI,
        private: false,
        toml_path: "host.ai.local_server",
        description: "Base URL of the local model server's OpenAI-compatible API (LM Studio's default is http://127.0.0.1:1234/v1).",
    },
    settings_sync: HostSettingsSync {
        type: bool,
        default: true,
        supported_platforms: SupportedPlatforms::ALL,
        sync_to_cloud: SyncToCloud::Never,
        surface: settings::SettingSurfaces::GUI,
        private: false,
        toml_path: "host.settings_sync",
        description: "Sync Warp's settings and keybindings across machines with VS Code Settings Sync. Each machine keeps its own choice of this setting.",
    },
    history_sync: HostHistorySync {
        type: bool,
        default: false,
        supported_platforms: SupportedPlatforms::ALL,
        sync_to_cloud: SyncToCloud::Globally(RespectUserSyncSetting::Yes),
        surface: settings::SettingSurfaces::GUI,
        private: false,
        toml_path: "host.history_sync",
        description: "Sync your newest commands (up to 500) across machines with VS Code Settings Sync. Commands starting with a space aren't synced.",
    },
    memory_warning_gb: HostMemoryWarningGb {
        type: f32,
        default: 3.5,
        supported_platforms: SupportedPlatforms::ALL,
        sync_to_cloud: SyncToCloud::Globally(RespectUserSyncSetting::Yes),
        surface: settings::SettingSurfaces::GUI,
        private: false,
        toml_path: "host.memory_warning_gb",
        description: "Warn when a VS Code process (the extension host, a window or a webview) uses more than this many GB of memory; VS Code crashes a process when its JavaScript heap reaches about 4 GB. 0 turns the warning off.",
    },
    keys_to_host: HostKeysToHost {
        type: HashMap<String, String>,
        default: HashMap::default(),
        supported_platforms: SupportedPlatforms::ALL,
        sync_to_cloud: SyncToCloud::Globally(RespectUserSyncSetting::Yes),
        surface: settings::SettingSurfaces::GUI,
        private: false,
        toml_path: "host.keys_to_host",
        description: "Keys that go to the host app (VS Code) instead of Warp, mapped to the host command they run, e.g. \"cmd+shift+p\" = \"workbench.action.showCommands\". Added to the host's defaults; an empty command removes a default.",
    }
]);
