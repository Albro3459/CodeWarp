//! Settings for embedded (`remote_tty`) builds, read by the embedding host app (the VS Code
//! panel) from Warp's stored settings, so Warp's settings UI and settings file are the one place
//! to configure the panel. The host answers AI requests through OpenRouter with these.

use std::collections::HashMap;

use settings::macros::define_settings_group;
use settings::{RespectUserSyncSetting, SupportedPlatforms, SyncToCloud};

/// Reasoning effort choices for the expanded AI Command Search stage (OpenRouter's values).
pub const HOST_AI_EFFORT_CHOICES: [&str; 4] = ["minimal", "low", "medium", "high"];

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
