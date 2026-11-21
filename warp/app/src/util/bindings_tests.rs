use warpui::App;
use warpui::keymap::{EditableBinding, Keystroke, Trigger};
use warpui::platform::OperatingSystem;

use crate::terminal;
use crate::util::bindings::{keybinding_name_to_display_string, trigger_to_keystroke};
use crate::workspace::WorkspaceAction;

#[test]
fn test_keybinding_name_to_display_string() {
    App::test((), |mut app| async move {
        app.update(|ctx| {
            ctx.register_editable_bindings([
                EditableBinding::new(
                    "workspace:show_settings",
                    "Open settings",
                    WorkspaceAction::ShowSettings,
                )
                .with_key_binding("cmd-,"),
                EditableBinding::new(
                    "workspace:toggle_resource_center",
                    "Toggle Resource Center",
                    WorkspaceAction::ToggleResourceCenter,
                ),
            ]);

            let displayed_keybinding = if OperatingSystem::get().is_mac() {
                "⌘,"
            } else {
                "Logo ,"
            };
            assert_eq!(
                Some(displayed_keybinding),
                keybinding_name_to_display_string("workspace:show_settings", ctx).as_deref()
            );

            assert_eq!(
                None,
                keybinding_name_to_display_string("workspace:toggle_resource_center", ctx)
            );

            ctx.set_custom_trigger(
                "workspace:show_settings".to_owned(),
                Trigger::Keystrokes(vec![Keystroke::parse("cmd-shift-<").unwrap()]),
            );

            let displayed_keybinding = if OperatingSystem::get().is_mac() {
                "⇧⌘<"
            } else {
                "Shift Logo <"
            };
            assert_eq!(
                Some(displayed_keybinding),
                keybinding_name_to_display_string("workspace:show_settings", ctx).as_deref()
            );

            ctx.set_custom_trigger(
                "workspace:toggle_resource_center".to_owned(),
                Trigger::Keystrokes(vec![Keystroke::parse("cmd-alt-/").unwrap()]),
            );

            let expected_keybinding = if OperatingSystem::get().is_mac() {
                "⌥⌘/"
            } else {
                "Alt Logo /"
            };
            assert_eq!(
                Some(expected_keybinding),
                keybinding_name_to_display_string("workspace:toggle_resource_center", ctx)
                    .as_deref()
            );
        });
    });
}

#[test]
fn test_orchestration_cycle_bindings_are_editable() {
    App::test((), |mut app| async move {
        app.update(terminal::init);

        app.update(|ctx| {
            let next = ctx
                .editable_bindings()
                .find(|binding| binding.name == "terminal:cycle_next_orchestration_child_agent")
                .and_then(|binding| trigger_to_keystroke(binding.trigger));
            let previous = ctx
                .editable_bindings()
                .find(|binding| binding.name == "terminal:cycle_previous_orchestration_child_agent")
                .and_then(|binding| trigger_to_keystroke(binding.trigger));

            assert_eq!(next, Keystroke::parse("ctrl-alt-]").ok());
            assert_eq!(previous, Keystroke::parse("ctrl-alt-[").ok());
        });
    });
}

#[test]
fn test_toggle_maximize_pane_binding_is_editable() {
    App::test((), |mut app| async move {
        app.update(crate::pane_group::init);

        app.update(|ctx| {
            use crate::pane_group::TOGGLE_MAXIMIZE_PANE_BINDING_NAME;

            // The toggle-maximize-pane action is registered as an editable binding so
            // it can be assigned a shortcut in Settings → Keyboard shortcuts.
            assert!(
                ctx.editable_bindings()
                    .any(|binding| binding.name == TOGGLE_MAXIMIZE_PANE_BINDING_NAME),
                "{TOGGLE_MAXIMIZE_PANE_BINDING_NAME} should be registered as an editable binding"
            );

            // It ships with a mac-only default shortcut (cmd-shift-enter) via its custom
            // action; other platforms have no default until the user assigns one. Either
            // way, whatever resolves here is what the pane header menu item surfaces.
            let default = keybinding_name_to_display_string(TOGGLE_MAXIMIZE_PANE_BINDING_NAME, ctx);
            if OperatingSystem::get().is_mac() {
                assert_eq!(Some("⇧⌘⏎"), default.as_deref());
            } else {
                assert_eq!(None, default);
            }

            // A reassigned shortcut resolves to its display string on every platform.
            ctx.set_custom_trigger(
                TOGGLE_MAXIMIZE_PANE_BINDING_NAME.to_owned(),
                Trigger::Keystrokes(vec![Keystroke::parse("cmd-shift-M").unwrap()]),
            );

            let displayed_keybinding = if OperatingSystem::get().is_mac() {
                "⇧⌘M"
            } else {
                "Shift Logo M"
            };
            assert_eq!(
                Some(displayed_keybinding),
                keybinding_name_to_display_string(TOGGLE_MAXIMIZE_PANE_BINDING_NAME, ctx)
                    .as_deref()
            );
        });
    });
}

#[test]
fn test_terminal_page_scroll_bindings_are_editable() {
    App::test((), |mut app| async move {
        app.update(terminal::init);

        app.update(|ctx| {
            let page_up = ctx
                .editable_bindings()
                .find(|binding| binding.name == "terminal:scroll_up_one_page")
                .and_then(|binding| trigger_to_keystroke(binding.trigger));
            let page_down = ctx
                .editable_bindings()
                .find(|binding| binding.name == "terminal:scroll_down_one_page")
                .and_then(|binding| trigger_to_keystroke(binding.trigger));

            assert_eq!(page_up, Keystroke::parse("pageup").ok());
            assert_eq!(page_down, Keystroke::parse("pagedown").ok());
        });
    });
}

#[test]
fn test_markdown_display_mode_toggle_is_rebound_in_both_directions() {
    use crate::notebooks::file::TOGGLE_MARKDOWN_DISPLAY_MODE_BINDING_NAME;

    App::test((), |mut app| async move {
        app.update(crate::code::view::init);
        app.update(crate::notebooks::file::init);

        app.update(|ctx| {
            let toggle_keystrokes = |ctx: &warpui::AppContext| {
                ctx.editable_bindings()
                    .filter(|binding| binding.name == TOGGLE_MARKDOWN_DISPLAY_MODE_BINDING_NAME)
                    .map(|binding| trigger_to_keystroke(binding.trigger))
                    .collect::<Vec<_>>()
            };

            // The rendered and raw panes each register one direction of the toggle.
            let default = Keystroke::parse("cmdorctrl-e").ok();
            assert_eq!(vec![default.clone(), default], toggle_keystrokes(ctx));

            ctx.set_custom_trigger(
                TOGGLE_MARKDOWN_DISPLAY_MODE_BINDING_NAME.to_owned(),
                Trigger::Keystrokes(vec![Keystroke::parse("cmd-shift-M").unwrap()]),
            );

            let custom = Keystroke::parse("cmd-shift-M").ok();
            assert_eq!(vec![custom.clone(), custom], toggle_keystrokes(ctx));
        });
    });
}

#[cfg(feature = "terminal_only")]
#[test]
fn terminal_only_hides_ai_and_side_panel_bindings() {
    use crate::util::bindings::{BindingGroup, CommandBinding, is_binding_hidden};

    let binding = |name: &str, group: Option<BindingGroup>| CommandBinding {
        name: name.to_owned(),
        group,
        ..CommandBinding::placeholder(String::new())
    };
    let ai_page = binding("workspace:show_ai_settings_page", None);
    let ai_search = binding(
        "input:toggle_natural_language_command_search",
        Some(BindingGroup::WarpAi),
    );
    let warpify = binding("terminal:warpify_subshell", None);
    let command_search = binding("workspace:show_command_search", None);
    assert!(is_binding_hidden(&ai_page));
    assert!(is_binding_hidden(&ai_search));
    assert!(!is_binding_hidden(&warpify));
    assert!(!is_binding_hidden(&command_search));

    // Code editor, code review and notebook bindings go, while the terminal input editor's keep
    for name in [
        "code_review:show_find_bar",
        "code_view:save_as",
        "notebookview:reload_file",
        "editor:find",
        "editor_view:go_to_line",
    ] {
        let is_hidden = is_binding_hidden(&binding(name, None));
        assert!(is_hidden, "{name} should be hidden");
    }
    for name in [
        "editor_view:backspace",
        "editor_view:select_all",
        "editor:delete_word_left",
    ] {
        let is_hidden = is_binding_hidden(&binding(name, None));
        assert!(!is_hidden, "{name} should show");
    }
}
