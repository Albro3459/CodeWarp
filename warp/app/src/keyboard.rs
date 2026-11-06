#[cfg(not(test))]
use std::env::var_os;

use anyhow::Context;
use itertools::Itertools;
use serde::{Deserialize, Serialize};
use vec1::{Vec1, vec1};
use warpui::AppContext;
use warpui::keymap::Keystroke;
#[cfg(not(test))]
use warpui::keymap::Trigger;
#[cfg(all(not(test), target_family = "wasm"))]
use warpui_extras::user_preferences::{UserPreferences as _, local_storage::LocalStoragePreferences};

/// Environment variable to disable saving keybindings to file (used in integration tests)
pub const DISABLE_SAVE_ENV_VAR: &str = "WARP_TEST_DISABLE_KEYBINDING_SAVE";
const REMOVED_KEYBINDING_SERIALIZATION: &str = "none";

#[derive(PartialEq, Debug)]
/// A type to encapsulate the valid states of a keybinding
/// provided by a user in their keybindings.yaml file
pub enum UserDefinedKeybinding {
    /// Keybinding we can normalize/parse and will be recognized
    Keystrokes(Vec1<Keystroke>),
    /// User chose to remove the keybinding for an action
    Removed,
}

impl UserDefinedKeybinding {
    pub fn keystroke(value: Keystroke) -> Self {
        UserDefinedKeybinding::Keystrokes(vec1![value])
    }
}

const KEYBINDINGS_FILE_NAME: &str = "keybindings.yaml";
/// The web build has no filesystem, so it keeps the keybindings file's text in localStorage under
/// this key.
#[cfg(all(not(test), target_family = "wasm"))]
const KEYBINDINGS_STORAGE_KEY: &str = "CustomKeybindings";

/// Load all stored custom keybindings into the UI framework so that they are used
#[cfg(not(test))]
pub fn load_custom_keybindings(app: &mut AppContext) {
    if let Some(keybindings) = read_custom_keybindings() {
        for (name, trigger) in keybindings.0 {
            let keybinding_type = UserDefinedKeybinding::try_from(trigger.clone());

            match keybinding_type {
                Ok(UserDefinedKeybinding::Removed) => {
                    app.set_custom_trigger(name, Trigger::Empty);
                }
                Ok(UserDefinedKeybinding::Keystrokes(keystrokes)) => {
                    app.set_custom_trigger(name, Trigger::Keystrokes(keystrokes.to_vec()));
                }
                Err(e) => {
                    log::warn!(
                        "Tried to load an unparsable keybinding of {trigger:?} for action: {name}. error: {e}"
                    );
                }
            }
        }
    }
}

/// Replaces the custom keybindings with the stored ones while the app runs, e.g. after the web host
/// changed them. Bindings that are no longer stored go back to their defaults.
#[cfg(all(not(test), target_family = "wasm"))]
pub fn reload_custom_keybindings(app: &mut AppContext) {
    use warpui::SingletonEntity as _;

    use crate::settings_view::keybindings::{KeybindingChangedEvent, KeybindingChangedNotifier};
    use crate::util::bindings::trigger_to_keystroke;

    let previous: Vec<&'static str> = app
        .editable_bindings()
        .filter(|binding| binding.original_trigger.is_some())
        .map(|binding| binding.name)
        .collect();
    for &name in &previous {
        app.remove_custom_trigger(name);
    }
    let stored = read_custom_keybindings().unwrap_or_default().0;
    load_custom_keybindings(app);

    // Views that show a binding's keys only update on this event
    let names = previous
        .into_iter()
        .map(str::to_owned)
        .chain(stored.into_keys())
        .unique();
    for binding_name in names {
        let new_trigger = app
            .editable_bindings()
            .find(|binding| binding.name == binding_name)
            .and_then(|binding| trigger_to_keystroke(binding.trigger));
        KeybindingChangedNotifier::handle(app).update(app, |_, ctx| {
            ctx.emit(KeybindingChangedEvent::BindingChanged {
                binding_name,
                new_trigger,
            })
        });
    }
}

/// Write a new custom keybinding to disk
/// using the name of the editable binding and the new keystrokes
/// if keystrokes is UserDefinedKeybinding::Removed
/// we write a special value to disk to save that state
#[cfg(not(test))]
pub fn write_custom_keybinding(name: String, keybinding: UserDefinedKeybinding) {
    // In tests, we don't want to write the actual keybindings file, since that could clobber the
    // user's current settings, so we no-op
    if var_os(DISABLE_SAVE_ENV_VAR).is_some() {
        return;
    }

    let mut map = read_custom_keybindings().unwrap_or_default();

    map.0.insert(name, keybinding.into());
    save_custom_keybindings(map);
}

/// Remove a custom keybinding from disk.
#[cfg(not(test))]
pub fn remove_custom_keybinding<N>(name: N)
where
    N: AsRef<str>,
{
    // In tests, we don't want to write the actual keybindings file, since that could clobber the
    // users current settings, so we no-op
    if var_os(DISABLE_SAVE_ENV_VAR).is_some() {
        return;
    }

    let mut map = read_custom_keybindings().unwrap_or_default();

    map.0.remove(name.as_ref());
    save_custom_keybindings(map);
}

pub fn keybinding_file_path() -> std::path::PathBuf {
    warp_core::paths::config_local_dir().join(KEYBINDINGS_FILE_NAME)
}

/// Save the custom keybindings map to disk (localStorage on the web).
#[cfg(not(test))]
// Allow unused variables when no local filesystem exists as the arg is unused.
#[cfg_attr(not(feature = "local_fs"), allow(unused_variables))]
fn save_custom_keybindings(map: CustomKeybindings) {
    cfg_if::cfg_if! {
        if #[cfg(feature = "local_fs")] {
            let file = match crate::util::file::create_file(keybinding_file_path()) {
                Ok(f) => f,
                Err(e) => {
                    log::warn!("Unable to open file for storing custom keybindings: {e}");
                    return;
                }
            };
            let writer = std::io::BufWriter::new(file);

            if let Err(e) = serde_yaml::to_writer(writer, &map) {
                log::warn!("Unable to serialize custom keybindings to file: {e}");
            }
        } else if #[cfg(target_family = "wasm")] {
            let yaml = match serde_yaml::to_string(&map) {
                Ok(yaml) => yaml,
                Err(e) => {
                    log::warn!("Unable to serialize custom keybindings: {e}");
                    return;
                }
            };
            if let Err(e) = LocalStoragePreferences.write_value(KEYBINDINGS_STORAGE_KEY, yaml) {
                log::warn!("Unable to store custom keybindings: {e}");
            }
        } else {
            log::warn!("TODO: need to implement keybindings support without a filesystem");
        }
    }
}

/// Read the stored custom keybindings from disk (localStorage on the web) into a map of Editable
/// Binding Name -> Trigger
///
/// Returns `None` if the file can't be read or the deserialization fails
#[cfg(not(test))]
fn read_custom_keybindings() -> Option<CustomKeybindings> {
    #[cfg(target_family = "wasm")]
    let parsed = {
        let yaml = LocalStoragePreferences
            .read_value(KEYBINDINGS_STORAGE_KEY)
            .ok()
            .flatten()?;
        serde_yaml::from_str(&yaml)
    };
    #[cfg(not(target_family = "wasm"))]
    let parsed = {
        let file = std::fs::File::open(keybinding_file_path()).ok()?;
        serde_yaml::from_reader(std::io::BufReader::new(file))
    };

    match parsed {
        Ok(map) => Some(map),
        Err(e) => {
            log::warn!("Unable to deserialize stored keybindings: {e}");
            None
        }
    }
}

// For tests, we don't want to read or write from the filesystem.
//
// Unit tests are run with #[cfg(test)] enabled, so we can define custom no-op implementations
#[cfg(test)]
pub fn load_custom_keybindings(_: &mut AppContext) {}
#[cfg(test)]
pub fn write_custom_keybinding(_: String, _: UserDefinedKeybinding) {}
#[cfg(test)]
pub fn remove_custom_keybinding<N>(_: N)
where
    N: AsRef<str>,
{
}

/// Struct that represents the full custom keybindings file for (de-)serialization
///
/// The file format is a top-level YAML map of (Editable Binding Name) -> Keybinding
/// Since many of the editable bindings have a `:` character in their name, the name will need to
/// be quoted in most cases.
/// The format of the keybinding is the normalized version that we use internally, with multiple
/// keystrokes separated by whitespace, if necessary.
///
/// For example:
/// ---
/// "editor:delete_all_left": cmd-shift-A
/// "editor:delete_all_right": cmd-shift-D escape
#[derive(Serialize, Deserialize, Default)]
#[cfg(not(test))]
struct CustomKeybindings(std::collections::HashMap<String, PersistedTrigger>);

/// The normalized version of a keystroke or series of keystrokes that is written into the
/// keybindings file. If there are multiple keystrokes, each is separated by a space
#[derive(Serialize, Deserialize, Debug, PartialEq, Clone)]
struct PersistedTrigger(String);

impl From<UserDefinedKeybinding> for PersistedTrigger {
    fn from(keybinding: UserDefinedKeybinding) -> Self {
        match keybinding {
            UserDefinedKeybinding::Keystrokes(keystrokes) => {
                PersistedTrigger(keystrokes.iter().map(Keystroke::normalized).join(" "))
            }
            UserDefinedKeybinding::Removed => {
                PersistedTrigger(REMOVED_KEYBINDING_SERIALIZATION.to_string())
            }
        }
    }
}

impl TryFrom<PersistedTrigger> for UserDefinedKeybinding {
    type Error = anyhow::Error;
    fn try_from(trigger: PersistedTrigger) -> anyhow::Result<Self> {
        if trigger.0 == REMOVED_KEYBINDING_SERIALIZATION {
            return Ok(UserDefinedKeybinding::Removed);
        }

        let mut keystrokes: Vec<Keystroke> = Vec::new();

        for keystroke in trigger.0.split_whitespace() {
            let parsed_keystroke: Keystroke = Keystroke::parse(keystroke).context(format!(
                "Failed to parse keystroke \"{}\" in trigger \"{}\"",
                keystroke, trigger.0,
            ))?;
            keystrokes.push(parsed_keystroke);
        }

        let parsed_keystrokes: Vec1<Keystroke> = Vec1::try_from(keystrokes).context(format!(
            "No valid keystrokes were found in trigger: {}",
            trigger.0
        ))?;

        Ok(UserDefinedKeybinding::Keystrokes(parsed_keystrokes))
    }
}

#[cfg(test)]
#[path = "keyboard_tests.rs"]
mod tests;
