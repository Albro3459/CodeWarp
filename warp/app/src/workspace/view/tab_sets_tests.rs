use std::cell::RefCell;
use std::time::Duration;

use serde_json::{Value, json};
use warp_core::features::FeatureFlag;
use warpui::r#async::Timer;
use warpui::platform::WindowStyle;
use warpui::{
    App, AppContext, EntityId, SingletonEntity as _, TypedActionView as _, ViewContext, ViewHandle,
};

use super::super::tests::{initialize_app, mock_workspace};
use super::{SavedTabSet, SavedTabSets, Workspace, host_layout};
use crate::GlobalResourceHandles;
use crate::antivirus::AntivirusInfo;
use crate::app_state::{LeafContents, LeafSnapshot, PaneNodeSnapshot, get_app_state};
use crate::editor::InteractionState;
use crate::pane_group::{self, Direction, PaneGroup, PaneId, SettingsPane, TabBarHoverIndex};
use crate::root_view::NewWorkspaceSource;
use crate::settings_view::SettingsSection;
use crate::settings_view::pane_manager::SettingsPaneManager;
use crate::system::SystemInfo;
use crate::terminal::model::block::SerializedBlock;
use crate::terminal::model::terminal_model::ExitReason;
use crate::terminal::view::BlockNotification;
use crate::undo_close::UndoCloseStack;
use crate::view_components::ToastFlavor;
use crate::workspace::PaneViewLocator;
use crate::workspace::action::{TabContextMenuAnchor, WorkspaceAction};
use crate::workspace::tab_group::TabGroup;

fn tab_ids(workspace: &Workspace) -> Vec<EntityId> {
    workspace
        .tabs
        .iter()
        .map(|tab| tab.pane_group.id())
        .collect()
}

/// Opens tabs until the workspace has `count`.
fn open_tabs(workspace: &mut Workspace, count: usize, ctx: &mut ViewContext<Workspace>) {
    while workspace.tab_count() < count {
        workspace.add_terminal_tab(false, ctx);
    }
}

fn hidden_tab_ids(workspace: &Workspace, key: &str) -> Vec<EntityId> {
    workspace.tab_sets.hidden[key]
        .tabs
        .iter()
        .map(|tab| tab.pane_group.id())
        .collect()
}

fn hidden_pane_group(workspace: &Workspace, key: &str, index: usize) -> ViewHandle<PaneGroup> {
    workspace.tab_sets.hidden[key].tabs[index]
        .pane_group
        .clone()
}

fn can_reopen(app: &App) -> bool {
    app.read(|ctx| UndoCloseStack::as_ref(ctx).can_reopen())
}

fn reopen(app: &mut App) {
    UndoCloseStack::handle(app).update(app, |stack, ctx| stack.undo_close(ctx));
}

fn focused_view(app: &App, workspace: &ViewHandle<Workspace>) -> Option<EntityId> {
    app.read(|ctx| ctx.focused_view_id(workspace.window_id(ctx)))
}

fn exit(app: &mut App, pane_group: &ViewHandle<PaneGroup>) {
    pane_group.update(app, |_, ctx| {
        ctx.emit(pane_group::Event::Exited {
            add_to_undo_stack: true,
        });
    });
}

#[test]
fn test_first_switch_adopts_open_tabs() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        workspace.update(&mut app, |workspace, ctx| {
            open_tabs(workspace, 2, ctx);
            workspace.activate_tab(0, ctx);
            let open = tab_ids(workspace);

            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);

            assert_eq!(tab_ids(workspace), open);
            assert_eq!(workspace.active_tab_index, 0);
            assert_eq!(workspace.tab_sets.shown_key.as_deref(), Some("a"));
            assert!(workspace.tab_sets.hidden.is_empty());
        });
    });
}

#[test]
fn test_new_key_gets_one_new_tab() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        workspace.update(&mut app, |workspace, ctx| {
            open_tabs(workspace, 2, ctx);
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            let a_tabs = tab_ids(workspace);

            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);

            assert_eq!(workspace.tab_count(), 1);
            assert_eq!(workspace.active_tab_index, 0);
            let b_tab = workspace.active_tab_pane_group().id();
            assert!(!a_tabs.contains(&b_tab));
            assert_eq!(workspace.tab_mru_order(), [b_tab]);
            assert_eq!(workspace.tab_sets.shown_key.as_deref(), Some("b"));
            assert_eq!(workspace.tab_sets.hidden["a"].tabs.len(), 2);
        });
    });
}

#[test]
fn test_switching_back_restores_tabs_and_active_tab() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        workspace.update(&mut app, |workspace, ctx| {
            open_tabs(workspace, 3, ctx);
            let group = TabGroup::new();
            let group_id = group.id;
            workspace.tab_groups.insert(group_id, group);
            workspace.tabs[2].group_id = Some(group_id);
            workspace.activate_tab(1, ctx);
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            let a_tabs = tab_ids(workspace);
            let a_mru = workspace.tab_mru_order().to_vec();

            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);
            assert!(workspace.tab_groups.is_empty());
            let b_tabs = tab_ids(workspace);

            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            assert_eq!(tab_ids(workspace), a_tabs);
            assert_eq!(workspace.active_tab_index, 1);
            assert_eq!(workspace.active_tab_pane_group().id(), a_tabs[1]);
            assert_eq!(workspace.tab_mru_order(), a_mru);
            assert!(workspace.tab_groups.contains_key(&group_id));
            assert_eq!(workspace.tabs[2].group_id, Some(group_id));

            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);
            assert_eq!(tab_ids(workspace), b_tabs);
        });
    });
}

#[test]
fn test_switching_never_leaves_tabs_empty() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        workspace.update(&mut app, |workspace, ctx| {
            for key in ["a", "b", "c", "a", "c", "d", "b"] {
                workspace.switch_tab_set(key.to_string(), Default::default(), ctx);
                assert!(!workspace.tabs.is_empty(), "no tabs after showing {key}");
                assert!(workspace.active_tab_index < workspace.tab_count());
            }
            assert_eq!(workspace.tab_sets.hidden.len(), 3);
        });
    });
}

#[test]
fn test_showing_the_shown_key_does_nothing() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);
            open_tabs(workspace, 2, ctx);
            workspace.activate_tab(0, ctx);
            workspace.hovered_tab_index = Some(TabBarHoverIndex::OverTab(1));
            let b_tabs = tab_ids(workspace);

            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);

            assert_eq!(tab_ids(workspace), b_tabs);
            assert_eq!(workspace.active_tab_index, 0);
            assert_eq!(
                workspace.hovered_tab_index,
                Some(TabBarHoverIndex::OverTab(1))
            );
            assert_eq!(workspace.tab_sets.hidden.len(), 1);
        });
    });
}

#[test]
fn test_switching_clears_per_tab_state() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        workspace.update(&mut app, |workspace, ctx| {
            open_tabs(workspace, 2, ctx);
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);

            workspace.rename_tab_internal(1, "renaming", ctx);
            workspace.hovered_tab_index = Some(TabBarHoverIndex::OverTab(1));
            workspace.tab_fixed_width = Some(120.);
            workspace.show_tab_bar_overflow_menu = true;
            workspace.show_tab_right_click_menu =
                Some((1, TabContextMenuAnchor::VerticalTabsKebab));
            workspace.show_tab_selection_right_click_menu =
                Some((0, TabContextMenuAnchor::VerticalTabsKebab));
            workspace.current_workspace_state.is_palette_open = true;
            workspace.current_workspace_state.is_tab_being_dragged = true;
            workspace
                .current_workspace_state
                .is_close_session_confirmation_dialog_open = true;
            workspace.tabs[0].in_multi_selection = true;
            workspace.tabs[0].detached = true;

            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);

            assert!(!workspace.current_workspace_state.is_tab_being_renamed());
            assert_eq!(workspace.hovered_tab_index, None);
            assert_eq!(workspace.tab_fixed_width, None);
            assert!(!workspace.show_tab_bar_overflow_menu);
            assert!(workspace.show_tab_right_click_menu.is_none());
            assert!(workspace.show_tab_selection_right_click_menu.is_none());
            assert!(!workspace.is_palette_open());
            assert!(!workspace.current_workspace_state.is_tab_being_dragged);
            assert!(
                !workspace
                    .current_workspace_state
                    .is_close_session_confirmation_dialog_open
            );

            let parked = &workspace.tab_sets.hidden["a"].tabs;
            assert!(!parked[0].in_multi_selection);
            assert!(!parked[0].detached);
        });
    });
}

#[test]
fn test_key_shown_before_the_workspace_exists_is_handed_back() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);

        let key =
            app.update(|ctx| Workspace::show_thread("a".to_string(), Default::default(), ctx));
        assert_eq!(key, Err(("a".to_string(), Default::default())));

        let workspace = mock_workspace(&mut app);
        let startup_tabs = workspace.read(&app, |workspace, _| tab_ids(workspace));
        app.update(|ctx| Workspace::show_thread("a".to_string(), Default::default(), ctx))
            .unwrap();
        app.update(|ctx| Workspace::show_thread("a".to_string(), Default::default(), ctx))
            .unwrap();

        workspace.read(&app, |workspace, _| {
            assert_eq!(tab_ids(workspace), startup_tabs);
            assert_eq!(workspace.tab_sets.shown_key.as_deref(), Some("a"));
            assert!(workspace.tab_sets.hidden.is_empty());
        });
    });
}

#[test]
fn test_reopen_only_restores_tabs_closed_in_the_shown_thread() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        let (a_closed, b_closed) = workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            open_tabs(workspace, 2, ctx);
            let a_closed = tab_ids(workspace)[1];
            workspace.remove_tab(1, true, true, ctx);

            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);
            open_tabs(workspace, 2, ctx);
            (a_closed, tab_ids(workspace)[1])
        });
        assert!(!can_reopen(&app));
        reopen(&mut app);
        workspace.read(&app, |workspace, _| assert_eq!(workspace.tab_count(), 2));

        workspace.update(&mut app, |workspace, ctx| {
            workspace.remove_tab(1, true, true, ctx)
        });
        assert!(can_reopen(&app));
        reopen(&mut app);
        workspace.read(&app, |workspace, _| {
            assert!(tab_ids(workspace).contains(&b_closed));
            assert!(!tab_ids(workspace).contains(&a_closed));
        });
        assert!(!can_reopen(&app));

        workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx)
        });
        assert!(can_reopen(&app));
        reopen(&mut app);
        workspace.read(&app, |workspace, _| {
            assert!(tab_ids(workspace).contains(&a_closed));
        });
        assert!(!can_reopen(&app));
    });
}

#[test]
fn test_keyless_host_reopens_any_closed_tab() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        let closed = workspace.update(&mut app, |workspace, ctx| {
            open_tabs(workspace, 3, ctx);
            let closed = tab_ids(workspace)[2];
            workspace.remove_tab(2, true, true, ctx);
            closed
        });
        assert!(can_reopen(&app));
        reopen(&mut app);
        workspace.read(&app, |workspace, _| {
            assert_eq!(tab_ids(workspace)[2], closed);
            assert!(workspace.tab_sets.shown_key().is_none());
        });
        assert!(!can_reopen(&app));
    });
}

#[test]
fn test_exit_in_hidden_set_removes_only_its_tab() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        let (exiting, a_active, shown_tabs) = workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            open_tabs(workspace, 3, ctx);
            workspace.activate_tab(0, ctx);
            workspace.activate_tab(2, ctx);
            workspace.activate_tab(1, ctx);
            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);
            open_tabs(workspace, 2, ctx);
            workspace.activate_tab(0, ctx);
            let a_tabs = hidden_tab_ids(workspace, "a");
            (
                hidden_pane_group(workspace, "a", 0),
                a_tabs[1],
                tab_ids(workspace),
            )
        });
        let focused = focused_view(&app, &workspace);

        exit(&mut app, &exiting);

        workspace.read(&app, |workspace, _| {
            let set = &workspace.tab_sets.hidden["a"];
            assert_eq!(set.tabs.len(), 2);
            assert!(!hidden_tab_ids(workspace, "a").contains(&exiting.id()));
            assert_eq!(set.tabs[set.active_tab_index].pane_group.id(), a_active);
            assert!(!set.tab_mru_order.contains(&exiting.id()));
            assert_eq!(set.tab_mru_order[0], a_active);

            assert_eq!(tab_ids(workspace), shown_tabs);
            assert_eq!(workspace.active_tab_index, 0);
        });
        assert_eq!(focused_view(&app, &workspace), focused);
        assert!(!can_reopen(&app));

        workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            assert_eq!(workspace.active_tab_pane_group().id(), a_active);
        });
        assert!(can_reopen(&app));
        reopen(&mut app);
        workspace.read(&app, |workspace, _| {
            assert!(tab_ids(workspace).contains(&exiting.id()));
        });
    });
}

#[test]
fn test_exit_of_a_hidden_sets_last_tab_drops_the_set() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        let (exiting, shown_tabs) = workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);
            (hidden_pane_group(workspace, "a", 0), tab_ids(workspace))
        });

        exit(&mut app, &exiting);

        workspace.update(&mut app, |workspace, ctx| {
            assert!(!workspace.tab_sets.hidden.contains_key("a"));
            assert_eq!(tab_ids(workspace), shown_tabs);

            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            assert_eq!(workspace.tab_count(), 1);
            assert_ne!(tab_ids(workspace)[0], exiting.id());
        });
        reopen(&mut app);
        workspace.read(&app, |workspace, _| {
            assert!(tab_ids(workspace).contains(&exiting.id()));
            assert_eq!(workspace.tab_count(), 2);
        });
    });
}

#[test]
fn test_split_pane_exit_in_hidden_set_keeps_focus_on_shown_tab() {
    let _undo_closed_panes = FeatureFlag::UndoClosedPanes.override_enabled(true);
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        let (split, closed_pane) = workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            let split = workspace.active_tab_pane_group().clone();
            let closed_pane = split.update(ctx, |pane_group, ctx| {
                pane_group.add_terminal_pane(Direction::Right, None, ctx)
            });
            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);
            (split, closed_pane)
        });
        let focused = focused_view(&app, &workspace);
        assert!(focused.is_some());

        split.update(&mut app, |pane_group, ctx| {
            pane_group.close_pane(closed_pane.into(), ctx)
        });

        assert_eq!(focused_view(&app, &workspace), focused);
        assert!(!can_reopen(&app));
        workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx)
        });
        assert!(can_reopen(&app));
    });
}

#[test]
fn test_hidden_terminal_taking_focus_gives_it_back() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        let hidden_terminal = workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);
            let pane_group = hidden_pane_group(workspace, "a", 0);
            let pane_group = pane_group.as_ref(ctx);
            pane_group
                .terminal_view_from_pane_id(pane_group.focused_pane_id(ctx), ctx)
                .expect("hidden tab has a terminal")
        });
        let focused = focused_view(&app, &workspace);
        assert!(focused.is_some());

        // A shell that prints while it starts focuses its terminal, shown or not
        hidden_terminal.update(&mut app, |_, ctx| ctx.focus_self());

        assert_eq!(focused_view(&app, &workspace), focused);
    });
}

#[test]
fn test_hidden_set_title_and_session_updates_are_ignored() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        let hidden = workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);
            let hidden = hidden_pane_group(workspace, "a", 0);
            let shown = workspace.active_tab_pane_group().clone();
            for event in [
                pane_group::Event::PaneTitleUpdated,
                pane_group::Event::ActiveSessionChanged,
                pane_group::Event::TerminalViewStateChanged,
                pane_group::Event::PaneFocused,
            ] {
                assert!(workspace.handle_hidden_tab_set_event(&hidden, &event, ctx));
                assert!(!workspace.handle_hidden_tab_set_event(&shown, &event, ctx));
            }
            hidden
        });
        let shown_tabs = workspace.update(&mut app, |workspace, _| {
            workspace
                .current_workspace_state
                .is_theme_creator_modal_open = true;
            tab_ids(workspace)
        });
        let focused = focused_view(&app, &workspace);

        hidden.update(&mut app, |_, ctx| {
            ctx.emit(pane_group::Event::PaneTitleUpdated);
            ctx.emit(pane_group::Event::ActiveSessionChanged);
            ctx.emit(pane_group::Event::PaneFocused);
        });

        workspace.read(&app, |workspace, _| {
            // A shown `PaneFocused` closes every modal
            assert!(
                workspace
                    .current_workspace_state
                    .is_theme_creator_modal_open
            );
            assert_eq!(tab_ids(workspace), shown_tabs);
            assert_eq!(workspace.active_tab_index, 0);
        });
        assert_eq!(focused_view(&app, &workspace), focused);
    });
}

thread_local! {
    /// Keys the host was asked to show, or None for a host without `warpPanelOpenThread`.
    static OPENED_THREADS: RefCell<Option<Vec<String>>> = const { RefCell::new(None) };
}

/// Stands in for the host's `warpPanelOpenThread` hook.
pub(super) fn open_thread_in_host(key: &str) -> bool {
    OPENED_THREADS.with(|opened| match opened.borrow_mut().as_mut() {
        Some(keys) => {
            keys.push(key.to_owned());
            true
        }
        None => false,
    })
}

/// Gives the host the open thread hook, for the rest of the test's thread.
fn add_open_thread_hook() {
    OPENED_THREADS.with(|opened| *opened.borrow_mut() = Some(Vec::new()));
}

fn opened_threads() -> Vec<String> {
    OPENED_THREADS.with(|opened| opened.borrow().clone().unwrap_or_default())
}

/// Opens threads "a", with a split whose new right pane has focus, and "b", which is shown.
/// Returns the split and its left pane.
fn hide_split_thread(
    workspace: &mut Workspace,
    ctx: &mut ViewContext<Workspace>,
) -> (ViewHandle<PaneGroup>, PaneId) {
    workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
    let split = workspace.active_tab_pane_group().clone();
    let left_pane = split.read(ctx, |pane_group, ctx| pane_group.focused_pane_id(ctx));
    split.update(ctx, |pane_group, ctx| {
        pane_group.add_terminal_pane(Direction::Right, None, ctx);
    });
    workspace.switch_tab_set("b".to_string(), Default::default(), ctx);
    (split, left_pane)
}

fn focused_pane(app: &App, pane_group: &ViewHandle<PaneGroup>) -> PaneId {
    pane_group.read(app, |pane_group, ctx| pane_group.focused_pane_id(ctx))
}

#[test]
fn test_hidden_set_notification_click_asks_host_to_open_its_thread() {
    App::test((), |mut app| async move {
        add_open_thread_hook();
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        let (notified, notified_pane, shown_tabs) = workspace.update(&mut app, |workspace, ctx| {
            let (split, left_pane) = hide_split_thread(workspace, ctx);
            open_tabs(workspace, 2, ctx);
            workspace.activate_tab(0, ctx);
            (split, left_pane, tab_ids(workspace))
        });
        assert_ne!(focused_pane(&app, &notified), notified_pane);
        let locator = PaneViewLocator {
            pane_group_id: notified.id(),
            pane_id: notified_pane,
        };

        // Other ways to a pane leave the host alone
        workspace.update(&mut app, |workspace, ctx| {
            workspace.focus_pane(locator, ctx);
            workspace.handle_action(&WorkspaceAction::FocusPane(locator), ctx);
        });
        assert!(opened_threads().is_empty());

        // What a click on the toast dispatches. A browser notification's click reaches
        // `focus_notified_pane` through the root view
        workspace.update(&mut app, |workspace, ctx| {
            workspace.handle_action(&WorkspaceAction::FocusNotifiedPane(locator), ctx);
            assert_eq!(tab_ids(workspace), shown_tabs);
            assert_eq!(workspace.active_tab_index, 0);
        });
        assert_eq!(opened_threads(), ["a"]);

        // A notification from the shown thread focuses its pane, and the host shows its thread
        // again in case it went to one without Warp
        workspace.update(&mut app, |workspace, ctx| {
            let pane_group = workspace.tabs[1].pane_group.clone();
            let pane_id = pane_group.as_ref(ctx).focused_pane_id(ctx);
            workspace.handle_action(
                &WorkspaceAction::FocusNotifiedPane(PaneViewLocator {
                    pane_group_id: pane_group.id(),
                    pane_id,
                }),
                ctx,
            );
            assert_eq!(workspace.active_tab_index, 1);
            assert!(workspace.tab_sets.pane_to_focus.is_none());
        });
        assert_eq!(opened_threads(), ["a", "b"]);

        workspace.update(&mut app, |workspace, ctx| {
            workspace.handle_action(&WorkspaceAction::FocusNotifiedPane(locator), ctx);
        });
        assert_eq!(opened_threads(), ["a", "b", "a"]);

        // The host answers by showing the thread, which focuses the notified pane
        workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            assert_eq!(workspace.active_tab_pane_group().id(), notified.id());
            assert!(workspace.tab_sets.pane_to_focus.is_none());
        });
        assert_eq!(focused_pane(&app, &notified), notified_pane);
        let notified_terminal = notified.read(&app, |pane_group, ctx| {
            pane_group
                .terminal_view_from_pane_id(notified_pane, ctx)
                .expect("notified pane is a terminal")
                .id()
        });
        let focused = focused_view(&app, &workspace).expect("a view has focus");
        let window_id = app.read(|ctx| workspace.window_id(ctx));
        app.read(|ctx| {
            assert!(
                focused == notified_terminal
                    || ctx
                        .view_ancestors(window_id, focused)
                        .contains(&notified_terminal)
            );
        });
    });
}

#[test]
fn test_notified_pane_is_focused_only_if_its_thread_is_shown_next() {
    App::test((), |mut app| async move {
        add_open_thread_hook();
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        let (notified, notified_pane) = workspace.update(&mut app, hide_split_thread);
        let right_pane = focused_pane(&app, &notified);

        // The host shows another thread instead, as T3 does for a thread it doesn't know
        workspace.update(&mut app, |workspace, ctx| {
            workspace.focus_notified_pane(
                PaneViewLocator {
                    pane_group_id: notified.id(),
                    pane_id: notified_pane,
                },
                ctx,
            );
            workspace.switch_tab_set("c".to_string(), Default::default(), ctx);
            assert!(workspace.tab_sets.pane_to_focus.is_none());
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
        });
        assert_eq!(opened_threads(), ["a"]);
        assert_eq!(focused_pane(&app, &notified), right_pane);
    });
}

#[test]
fn test_notification_click_for_an_unloaded_pane_opens_its_thread() {
    App::test((), |mut app| async move {
        add_open_thread_hook();
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        workspace.update(&mut app, |workspace, ctx| {
            show(workspace, &SEVEN_THREADS[..2], ctx);
            let pane_group = hidden_pane_group(workspace, "t0", 0);
            let locator = PaneViewLocator {
                pane_group_id: pane_group.id(),
                pane_id: pane_group.as_ref(ctx).focused_pane_id(ctx),
            };
            show(workspace, &SEVEN_THREADS[2..], ctx);
            assert_eq!(unloaded_keys(workspace), ["t0"]);

            workspace.focus_notified_pane(locator, ctx);
            assert_eq!(workspace.tab_sets.shown_key(), Some("t6"));

            // Restored, the thread has new pane groups, and the old one belongs to none
            show(workspace, &["t0", "t1"], ctx);
            assert!(
                !workspace
                    .tab_sets
                    .unloaded_pane_groups
                    .values()
                    .any(|key| key == "t0")
            );
            workspace.focus_notified_pane(locator, ctx);
            assert_eq!(workspace.tab_sets.shown_key(), Some("t1"));
        });
        assert_eq!(opened_threads(), ["t0"]);
    });
}

#[test]
fn test_hidden_set_notification_shows_and_its_click_leaves_shown_tabs_alone() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        let (hidden, shown_tabs) = workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);
            open_tabs(workspace, 2, ctx);
            workspace.activate_tab(1, ctx);
            (hidden_pane_group(workspace, "a", 0), tab_ids(workspace))
        });
        let pane_id = hidden.read(&app, |pane_group, ctx| pane_group.focused_pane_id(ctx));

        hidden.update(&mut app, |_, ctx| {
            ctx.emit(pane_group::Event::SendNotification {
                notification: BlockNotification {
                    title: "Password".to_string(),
                    body: "sudo is waiting".to_string(),
                    trigger: None,
                },
                pane_id,
            });
            ctx.emit(pane_group::Event::ShowToast {
                message: "Build finished".to_string(),
                flavor: ToastFlavor::Default,
                pane_id: Some(pane_id),
            });
        });
        workspace.read(&app, |workspace, ctx| {
            assert!(workspace.toast_stack.as_ref(ctx).has_toasts());
        });

        // What a click on the toast dispatches, in a host without `warpPanelOpenThread`
        workspace.update(&mut app, |workspace, ctx| {
            workspace.handle_action(
                &WorkspaceAction::FocusNotifiedPane(PaneViewLocator {
                    pane_group_id: hidden.id(),
                    pane_id,
                }),
                ctx,
            );
            assert_eq!(tab_ids(workspace), shown_tabs);
            assert_eq!(workspace.active_tab_index, 1);
            assert_eq!(hidden_tab_ids(workspace, "a"), [hidden.id()]);
            assert!(workspace.tab_sets.pane_to_focus.is_none());
        });
        assert!(opened_threads().is_empty());
    });
}

fn settings_pane(app: &App, workspace: &ViewHandle<Workspace>) -> Option<PaneViewLocator> {
    app.read(|ctx| SettingsPaneManager::as_ref(ctx).find_pane(workspace.window_id(ctx)))
}

#[test]
fn test_settings_tab_in_hidden_set_moves_to_shown_set() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        let a_settings = workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            workspace.open_settings_pane(None, None, ctx);
            assert_eq!(workspace.tab_count(), 2);
            let a_settings = workspace.active_tab_pane_group().id();
            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);
            a_settings
        });
        assert_eq!(
            settings_pane(&app, &workspace).map(|locator| locator.pane_group_id),
            Some(a_settings)
        );

        let b_settings = workspace.update(&mut app, |workspace, ctx| {
            workspace.open_settings_pane(None, None, ctx);
            assert_eq!(workspace.tab_count(), 2);
            assert_eq!(workspace.tab_sets.shown_key(), Some("b"));
            assert!(!hidden_tab_ids(workspace, "a").contains(&a_settings));
            assert_eq!(workspace.tab_sets.hidden["a"].tabs.len(), 1);
            workspace.active_tab_pane_group().id()
        });
        assert_ne!(b_settings, a_settings);
        assert_eq!(
            settings_pane(&app, &workspace).map(|locator| locator.pane_group_id),
            Some(b_settings)
        );

        workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx)
        });
        assert!(!can_reopen(&app));
    });
}

#[test]
fn test_settings_split_in_hidden_set_moves_to_shown_set() {
    let _undo_closed_panes = FeatureFlag::UndoClosedPanes.override_enabled(true);
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        let split = workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            let split = workspace.active_tab_pane_group().clone();
            let window_id = ctx.window_id();
            split.update(ctx, |pane_group, ctx| {
                let pane = SettingsPane::new(SettingsSection::default(), None, window_id, ctx);
                pane_group.add_pane_with_direction(Direction::Right, pane, true, ctx);
            });
            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);
            split
        });
        let a_settings = settings_pane(&app, &workspace).expect("settings pane is registered");
        assert_eq!(a_settings.pane_group_id, split.id());

        workspace.update(&mut app, |workspace, ctx| {
            workspace.open_settings_pane(None, None, ctx);
            assert_eq!(workspace.tab_count(), 2);
            assert_eq!(hidden_tab_ids(workspace, "a"), [split.id()]);
        });
        split.read(&app, |pane_group, _| {
            assert!(!pane_group.has_pane_id(a_settings.pane_id));
            assert_eq!(pane_group.visible_pane_count(), 1);
        });
        let b_settings = settings_pane(&app, &workspace).expect("settings pane is registered");
        assert_ne!(b_settings.pane_group_id, split.id());

        assert!(!can_reopen(&app));
        workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx)
        });
        assert!(!can_reopen(&app));
    });
}

#[test]
fn test_tabs_closed_before_the_first_key_reopen_under_it() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        let closed = workspace.update(&mut app, |workspace, ctx| {
            open_tabs(workspace, 2, ctx);
            let closed = tab_ids(workspace)[1];
            workspace.remove_tab(1, true, true, ctx);
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);
            closed
        });
        assert!(!can_reopen(&app));

        workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx)
        });
        assert!(can_reopen(&app));
        reopen(&mut app);
        workspace.read(&app, |workspace, _| {
            assert!(tab_ids(workspace).contains(&closed));
        });
    });
}

const PANE_A1: &str = "000000000000000000000000000000a1";
const PANE_A2: &str = "000000000000000000000000000000a2";
const PANE_B: &str = "000000000000000000000000000000b1";
const PANE_C: &str = "000000000000000000000000000000c1";

fn window_json(pane_ids: &[&str], active_tab_index: usize) -> Value {
    let tabs: Vec<Value> = pane_ids
        .iter()
        .map(|pane_id| {
            json!({
                "customTitle": format!("tab {pane_id}"),
                "root": { "terminal": { "uuid": pane_id, "cwd": "/tmp" } },
            })
        })
        .collect();
    json!({ "tabs": tabs, "activeTabIndex": active_tab_index })
}

/// A layout saved while thread `a` was shown, with `b` live and `c` unloaded, handed back with
/// `active_group` as the shown thread.
fn three_thread_layout(active_group: &str) -> String {
    let mut c = window_json(&[PANE_C], 0);
    c["unloaded"] = json!(true);
    json!({
        "session": {
            "windows": [window_json(&[PANE_A1, PANE_A2], 1)],
            "activeWindowIndex": 0,
            "groups": {
                "a": window_json(&[PANE_A1, PANE_A2], 1),
                "b": window_json(&[PANE_B], 0),
                "c": c,
            },
            "activeGroup": active_group,
        },
        "blocks": {},
    })
    .to_string()
}

/// Opens the window the way the page does at startup, from the host's saved layout.
fn start_from_layout(app: &mut App, json: &str) -> ViewHandle<Workspace> {
    let loaded = host_layout::load(json).unwrap();
    if let Some(tab_sets) = loaded.tab_sets {
        tab_sets.keep_for_workspace();
    }
    let global_resource_handles = GlobalResourceHandles::mock(app);
    let active_window_id = app.read(|ctx| ctx.windows().active_window());
    let source = match loaded.app_state {
        Some(app_state) => NewWorkspaceSource::Restored {
            window_snapshot: app_state.windows.into_iter().next().unwrap(),
            block_lists: app_state.block_lists,
        },
        None => NewWorkspaceSource::Empty {
            previous_active_window: active_window_id,
            shell: None,
        },
    };
    let (_, workspace) = app.add_window(WindowStyle::NotStealFocus, |ctx| {
        Workspace::new(global_resource_handles, None, source, ctx)
    });
    workspace
}

fn node_pane_ids(node: &PaneNodeSnapshot) -> Vec<String> {
    match node {
        PaneNodeSnapshot::Branch(branch) => branch
            .children
            .iter()
            .flat_map(|(_, child)| node_pane_ids(child))
            .collect(),
        PaneNodeSnapshot::Leaf(LeafSnapshot {
            contents: LeafContents::Terminal(terminal),
            ..
        }) => vec![hex::encode(&terminal.uuid)],
        PaneNodeSnapshot::Leaf(_) => Vec::new(),
    }
}

fn pane_ids(workspace: &Workspace, ctx: &AppContext) -> Vec<String> {
    workspace
        .tabs
        .iter()
        .flat_map(|tab| node_pane_ids(&tab.pane_group.as_ref(ctx).snapshot(ctx)))
        .collect()
}

/// Every pane id in a saved window, in tab order.
fn json_pane_ids(window: &Value) -> Vec<String> {
    window["tabs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tab| tab["root"]["terminal"]["uuid"].as_str().unwrap().to_owned())
        .collect()
}

fn saved_layout(app: &App) -> Value {
    let json = app.read(|ctx| {
        host_layout::to_json(&get_app_state(ctx), Workspace::saved_tab_sets(ctx).as_ref())
    });
    serde_json::from_str(&json.unwrap()).unwrap()
}

#[test]
fn test_startup_restores_only_the_active_group() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = start_from_layout(&mut app, &three_thread_layout("b"));

        workspace.read(&app, |workspace, ctx| {
            assert_eq!(pane_ids(workspace, ctx), [PANE_B]);
            assert_eq!(workspace.tab_sets.shown_key.as_deref(), Some("b"));
            assert!(workspace.tab_sets.hidden.is_empty());
            let mut unloaded: Vec<_> = workspace.tab_sets.unloaded.keys().cloned().collect();
            unloaded.sort();
            assert_eq!(unloaded, ["a", "c"]);
        });

        // Undo knows the shown thread, so a tab closed now reopens here
        workspace.update(&mut app, |workspace, ctx| {
            open_tabs(workspace, 2, ctx);
            workspace.remove_tab(1, true, true, ctx);
        });
        assert!(can_reopen(&app));
    });
}

#[test]
fn test_showing_the_startup_key_first_changes_nothing() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = start_from_layout(&mut app, &three_thread_layout("b"));
        let startup_tabs = workspace.read(&app, |workspace, _| tab_ids(workspace));

        app.update(|ctx| Workspace::show_thread("b".to_string(), Default::default(), ctx))
            .unwrap();

        workspace.read(&app, |workspace, _| {
            assert_eq!(tab_ids(workspace), startup_tabs);
            assert!(workspace.tab_sets.hidden.is_empty());
            assert_eq!(workspace.tab_sets.unloaded.len(), 2);
        });
    });
}

#[test]
fn test_showing_an_unloaded_thread_restores_its_tabs() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = start_from_layout(&mut app, &three_thread_layout("b"));

        workspace.update(&mut app, |workspace, ctx| {
            let b_tabs = tab_ids(workspace);
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);

            assert_eq!(pane_ids(workspace, ctx), [PANE_A1, PANE_A2]);
            assert_eq!(workspace.active_tab_index, 1);
            assert_eq!(
                workspace
                    .active_tab_pane_group()
                    .as_ref(ctx)
                    .custom_title(ctx),
                Some(format!("tab {PANE_A2}"))
            );
            assert!(!workspace.tab_sets.unloaded.contains_key("a"));
            assert_eq!(hidden_tab_ids(workspace, "b"), b_tabs);

            // Live from now on: switching back brings the same tabs
            let a_tabs = tab_ids(workspace);
            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            assert_eq!(tab_ids(workspace), a_tabs);
        });
    });
}

/// The commands of the restored blocks in the shown tabs' terminals, by tab.
fn restored_commands(workspace: &Workspace, ctx: &AppContext) -> Vec<Vec<String>> {
    workspace
        .tabs
        .iter()
        .map(|tab| {
            let pane_group = tab.pane_group.as_ref(ctx);
            pane_group
                .terminal_pane_ids()
                .filter_map(|pane_id| pane_group.terminal_view_from_pane_id(pane_id, ctx))
                .flat_map(|terminal_view| {
                    let model = terminal_view.as_ref(ctx).model.lock();
                    model
                        .block_list()
                        .blocks()
                        .iter()
                        .filter(|block| block.is_restored())
                        .map(|block| block.command_to_string())
                        .collect::<Vec<_>>()
                })
                .collect()
        })
        .collect()
}

#[test]
fn test_blocks_shown_with_an_unloaded_thread_reach_its_panes() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = start_from_layout(&mut app, &three_thread_layout("b"));
        let block = |command: &str| {
            let block = SerializedBlock::new_for_test(command.into(), b"out".to_vec());
            serde_json::from_str::<Value>(&block.to_text_json().unwrap()).unwrap()
        };
        // An unreadable block, as from another build, is skipped
        let blocks = json!({
            (PANE_A1): [block("echo a1"), { "id": 1 }, block("ls a1")],
            (PANE_A2): [block("echo a2")],
            (PANE_B): [block("echo b")],
        });
        let blocks = host_layout::block_lists(&blocks.to_string()).unwrap();

        // `b` is shown, so its blocks are left alone
        app.update(|ctx| Workspace::show_thread("b".to_string(), blocks.clone(), ctx))
            .unwrap();
        workspace.read(&app, |workspace, ctx| {
            assert_eq!(restored_commands(workspace, ctx), [Vec::<String>::new()]);
        });

        app.update(|ctx| Workspace::show_thread("a".to_string(), blocks.clone(), ctx))
            .unwrap();
        workspace.read(&app, |workspace, ctx| {
            assert_eq!(pane_ids(workspace, ctx), [PANE_A1, PANE_A2]);
            assert_eq!(
                restored_commands(workspace, ctx),
                [vec!["echo a1", "ls a1"], vec!["echo a2"]]
            );
        });

        // `b` is live, so its tabs stay as they were
        app.update(|ctx| Workspace::show_thread("b".to_string(), blocks, ctx))
            .unwrap();
        workspace.read(&app, |workspace, ctx| {
            assert_eq!(pane_ids(workspace, ctx), [PANE_B]);
            assert_eq!(restored_commands(workspace, ctx), [Vec::<String>::new()]);
        });
    });
}

#[test]
fn test_missing_active_group_starts_with_one_new_tab() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = start_from_layout(&mut app, &three_thread_layout("new"));

        workspace.read(&app, |workspace, ctx| {
            assert_eq!(workspace.tab_count(), 1);
            let pane_ids = pane_ids(workspace, ctx);
            assert!(![PANE_A1, PANE_A2, PANE_B, PANE_C].contains(&pane_ids[0].as_str()));
            assert_eq!(workspace.tab_sets.shown_key.as_deref(), Some("new"));
            assert_eq!(workspace.tab_sets.unloaded.len(), 3);
        });
    });
}

#[test]
fn test_stage_1_file_loads_under_the_current_key() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let layout = json!({
            "session": {
                "windows": [window_json(&[PANE_A1, PANE_A2], 0)],
                "activeWindowIndex": 0,
                "activeGroup": "a",
            },
        });
        let workspace = start_from_layout(&mut app, &layout.to_string());

        let a_tabs = workspace.read(&app, |workspace, ctx| {
            assert_eq!(pane_ids(workspace, ctx), [PANE_A1, PANE_A2]);
            assert_eq!(workspace.tab_sets.shown_key.as_deref(), Some("a"));
            assert!(workspace.tab_sets.unloaded.is_empty());
            tab_ids(workspace)
        });
        app.update(|ctx| Workspace::show_thread("a".to_string(), Default::default(), ctx))
            .unwrap();
        workspace.read(&app, |workspace, _| assert_eq!(tab_ids(workspace), a_tabs));
    });
}

#[test]
fn test_layout_without_a_shown_thread_loads_as_before() {
    let layout = json!({
        "session": {
            "windows": [window_json(&[PANE_A1], 0)],
            "activeWindowIndex": 0,
        },
    });
    let loaded = host_layout::load(&layout.to_string()).unwrap();
    assert!(loaded.tab_sets.is_none());
    assert_eq!(loaded.app_state.unwrap().windows[0].tabs.len(), 1);
}

#[test]
fn test_save_writes_every_thread_to_groups_and_the_shown_one_to_windows() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = start_from_layout(&mut app, &three_thread_layout("b"));
        // `b` shown with two tabs, `a` restored and now hidden, `c` never shown
        let shown_pane_ids = workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);
            open_tabs(workspace, 2, ctx);
            pane_ids(workspace, ctx)
        });

        let layout = saved_layout(&app);

        assert_eq!(layout["activeGroup"], "b");
        assert_eq!(layout["windows"].as_array().unwrap().len(), 1);
        assert_eq!(json_pane_ids(&layout["windows"][0]), shown_pane_ids);
        assert_eq!(layout["groups"]["b"], layout["windows"][0]);
        assert_eq!(json_pane_ids(&layout["groups"]["a"]), [PANE_A1, PANE_A2]);
        assert_eq!(layout["groups"]["a"]["activeTabIndex"], 1);
        assert_eq!(json_pane_ids(&layout["groups"]["c"]), [PANE_C]);
        assert_eq!(layout["groups"]["c"]["unloaded"], true);
        assert!(layout["groups"]["a"].get("unloaded").is_none());
        assert!(layout["groups"]["b"].get("unloaded").is_none());
        assert_eq!(layout["groups"].as_object().unwrap().len(), 3);
    });
}

#[test]
fn test_keyless_host_saves_no_groups() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        mock_workspace(&mut app);

        let layout = saved_layout(&app);

        assert!(layout.get("groups").is_none());
        assert!(layout.get("activeGroup").is_none());
        assert_eq!(layout["windows"].as_array().unwrap().len(), 1);
    });
}

#[test]
fn test_save_then_load_round_trips() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = start_from_layout(&mut app, &three_thread_layout("b"));
        workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            workspace.activate_tab(0, ctx);
            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);
        });
        let saved = saved_layout(&app);

        let loaded = host_layout::load(&json!({ "session": saved }).to_string()).unwrap();
        let tab_sets = loaded.tab_sets.unwrap();
        let hidden = tab_sets
            .unloaded
            .into_iter()
            .map(|(key, snapshot)| SavedTabSet {
                is_unloaded: key == "c",
                key,
                snapshot,
            })
            .collect();
        let reloaded = host_layout::to_json(
            &loaded.app_state.unwrap(),
            Some(&SavedTabSets {
                shown_key: tab_sets.shown_key,
                hidden,
            }),
        );

        assert_eq!(
            serde_json::from_str::<Value>(&reloaded.unwrap()).unwrap(),
            saved
        );
        assert_eq!(saved["groups"]["a"]["activeTabIndex"], 0);
    });
}

#[test]
fn test_unloaded_restore_focuses_its_active_tab() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = start_from_layout(&mut app, &three_thread_layout("b"));

        let active_tab = workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            workspace.active_tab_pane_group().id()
        });

        let focused = focused_view(&app, &workspace).unwrap();
        let window_id = app.read(|ctx| workspace.window_id(ctx));
        let ancestors = app.read(|ctx| ctx.view_ancestors(window_id, focused));
        assert!(ancestors.contains(&active_tab));
    });
}

#[test]
fn test_save_keeps_hidden_threads_when_the_shown_one_has_no_terminal() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        let a_pane_ids = workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            let a_pane_ids = pane_ids(workspace, ctx);
            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);
            workspace.open_settings_pane(None, None, ctx);
            workspace.remove_tab(0, false, true, ctx);
            assert_eq!(workspace.tab_count(), 1);
            assert!(pane_ids(workspace, ctx).is_empty());
            a_pane_ids
        });

        let layout = saved_layout(&app);

        assert_eq!(layout["activeGroup"], "b");
        assert!(layout["windows"].as_array().unwrap().is_empty());
        assert_eq!(json_pane_ids(&layout["groups"]["a"]), a_pane_ids);
        assert!(layout["groups"].get("b").is_none());
    });
}

/// Shows each thread in turn.
fn show(workspace: &mut Workspace, keys: &[&str], ctx: &mut ViewContext<Workspace>) {
    for key in keys {
        workspace.switch_tab_set(key.to_string(), Default::default(), ctx);
    }
}

/// Seven threads, so the first unloads.
const SEVEN_THREADS: [&str; 7] = ["t0", "t1", "t2", "t3", "t4", "t5", "t6"];

fn hidden_pane_ids(workspace: &Workspace, key: &str, ctx: &AppContext) -> Vec<String> {
    workspace.tab_sets.hidden[key]
        .tabs
        .iter()
        .flat_map(|tab| node_pane_ids(&tab.pane_group.as_ref(ctx).snapshot(ctx)))
        .collect()
}

fn unloaded_pane_ids(workspace: &Workspace, key: &str) -> Vec<String> {
    workspace.tab_sets.unloaded[key]
        .tabs
        .iter()
        .flat_map(|tab| node_pane_ids(&tab.root))
        .collect()
}

fn unloaded_keys(workspace: &Workspace) -> Vec<String> {
    let mut keys: Vec<_> = workspace.tab_sets.unloaded.keys().cloned().collect();
    keys.sort();
    keys
}

fn has_only_terminals(node: &PaneNodeSnapshot) -> bool {
    match node {
        PaneNodeSnapshot::Branch(branch) => branch
            .children
            .iter()
            .all(|(_, child)| has_only_terminals(child)),
        PaneNodeSnapshot::Leaf(leaf) => matches!(leaf.contents, LeafContents::Terminal(_)),
    }
}

#[test]
fn test_seventh_live_thread_unloads_the_least_recently_shown() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        workspace.update(&mut app, |workspace, ctx| {
            show(workspace, &SEVEN_THREADS[..6], ctx);
            assert_eq!(workspace.tab_sets.hidden.len(), 5);
            assert!(workspace.tab_sets.unloaded.is_empty());

            // Showing t0 again leaves t1 as the thread shown longest ago
            show(workspace, &["t0"], ctx);
            let t1_pane_ids = hidden_pane_ids(workspace, "t1", ctx);
            show(workspace, &["t6"], ctx);

            assert_eq!(unloaded_keys(workspace), ["t1"]);
            assert_eq!(workspace.tab_sets.hidden.len(), 5);
            assert!(workspace.tab_sets.hidden.contains_key("t0"));
            assert_eq!(unloaded_pane_ids(workspace, "t1"), t1_pane_ids);
        });
        // The host learns which threads are unloaded from the saved layout
        let layout = saved_layout(&app);
        assert_eq!(layout["groups"]["t1"]["unloaded"], true);
        assert!(layout["groups"]["t0"].get("unloaded").is_none());
    });
}

#[test]
fn test_coming_back_restores_the_same_panes() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        workspace.update(&mut app, |workspace, ctx| {
            show(workspace, &["t0"], ctx);
            open_tabs(workspace, 2, ctx);
            workspace
                .active_tab_pane_group()
                .update(ctx, |pane_group, ctx| {
                    pane_group.add_terminal_pane(Direction::Right, None, ctx);
                });
            workspace.activate_tab(0, ctx);
            let t0_pane_ids = pane_ids(workspace, ctx);
            assert_eq!(t0_pane_ids.len(), 3);

            show(workspace, &SEVEN_THREADS[1..], ctx);
            assert_eq!(unloaded_keys(workspace), ["t0"]);

            show(workspace, &["t0"], ctx);
            assert_eq!(pane_ids(workspace, ctx), t0_pane_ids);
            assert_eq!(workspace.active_tab_index, 0);
            assert!(!workspace.tab_sets.unloaded.contains_key("t0"));
        });
    });
}

#[test]
fn test_unloading_discards_the_threads_undo_entries() {
    let _undo_closed_panes = FeatureFlag::UndoClosedPanes.override_enabled(true);
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        let (split, closed_pane) = workspace.update(&mut app, |workspace, ctx| {
            show(workspace, &["t0"], ctx);
            open_tabs(workspace, 2, ctx);
            workspace.remove_tab(1, true, true, ctx);
            let split = workspace.active_tab_pane_group().clone();
            let closed_pane = split.update(ctx, |pane_group, ctx| {
                pane_group.add_terminal_pane(Direction::Right, None, ctx)
            });
            (split, closed_pane)
        });
        split.update(&mut app, |pane_group, ctx| {
            pane_group.close_pane(closed_pane.into(), ctx)
        });
        assert!(can_reopen(&app));

        workspace.update(&mut app, |workspace, ctx| {
            show(workspace, &["t1"], ctx);
            open_tabs(workspace, 2, ctx);
            workspace.remove_tab(1, true, true, ctx);
            show(workspace, &SEVEN_THREADS[2..], ctx);
            assert_eq!(unloaded_keys(workspace), ["t0"]);
        });
        // Ended right away: the pane group never sees the stack's `DiscardPane`
        split.read(&app, |pane_group, _| {
            assert!(!pane_group.has_pane_id(closed_pane.into()));
        });

        workspace.update(&mut app, |workspace, ctx| show(workspace, &["t1"], ctx));
        assert!(can_reopen(&app));
        workspace.update(&mut app, |workspace, ctx| show(workspace, &["t0"], ctx));
        assert!(!can_reopen(&app));
    });
}

#[test]
fn test_unloaded_snapshot_keeps_only_terminal_panes() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        let t0_pane_ids = workspace.update(&mut app, |workspace, ctx| {
            show(workspace, &["t0"], ctx);
            let t0_pane_ids = pane_ids(workspace, ctx);
            let window_id = ctx.window_id();
            workspace
                .active_tab_pane_group()
                .update(ctx, |pane_group, ctx| {
                    let pane = SettingsPane::new(SettingsSection::default(), None, window_id, ctx);
                    pane_group.add_pane_with_direction(Direction::Right, pane, true, ctx);
                });
            show(workspace, &SEVEN_THREADS[1..], ctx);
            t0_pane_ids
        });
        // Unloading frees the window's one Settings pane
        assert!(settings_pane(&app, &workspace).is_none());

        workspace.update(&mut app, |workspace, ctx| {
            let snapshot = &workspace.tab_sets.unloaded["t0"];
            assert!(
                snapshot
                    .tabs
                    .iter()
                    .all(|tab| has_only_terminals(&tab.root))
            );
            assert_eq!(unloaded_pane_ids(workspace, "t0"), t0_pane_ids);

            show(workspace, &["t0"], ctx);
            assert_eq!(workspace.tab_count(), 1);
            assert_eq!(
                workspace
                    .active_tab_pane_group()
                    .as_ref(ctx)
                    .visible_pane_count(),
                1
            );
            workspace.open_settings_pane(None, None, ctx);
        });
        assert!(settings_pane(&app, &workspace).is_some());
    });
}

#[test]
fn test_shown_set_never_unloads() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        workspace.update(&mut app, |workspace, ctx| {
            let keys: Vec<String> = (0..12).map(|index| format!("t{index}")).collect();
            for key in keys.iter().chain(keys.iter().rev()) {
                workspace.switch_tab_set(key.clone(), Default::default(), ctx);
                assert!(!workspace.tab_sets.unloaded.contains_key(key));
                assert!(!workspace.tab_sets.hidden.contains_key(key));
                assert!(workspace.tab_sets.hidden.len() <= 5);
            }
            assert_eq!(workspace.tab_sets.hidden.len(), 5);
            assert_eq!(workspace.tab_sets.unloaded.len(), 6);
        });
    });
}

#[cfg(feature = "remote_tty")]
#[test]
fn test_unloading_disconnects_every_terminal() {
    use warpui::ModelHandle;

    use crate::terminal::remote_tty::TerminalManager;

    let _undo_closed_panes = FeatureFlag::UndoClosedPanes.override_enabled(true);
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        let (split, closed_pane) = workspace.update(&mut app, |workspace, ctx| {
            show(workspace, &["t0"], ctx);
            let split = workspace.active_tab_pane_group().clone();
            let closed_pane = split.update(ctx, |pane_group, ctx| {
                pane_group.add_terminal_pane(Direction::Right, None, ctx)
            });
            (split, closed_pane)
        });
        split.update(&mut app, |pane_group, ctx| {
            pane_group.close_pane(closed_pane.into(), ctx)
        });
        let t0_managers = split.read(&app, |pane_group, ctx| pane_group.terminal_managers(ctx));
        assert_eq!(t0_managers.len(), 2);

        let t1_managers = workspace.update(&mut app, |workspace, ctx| {
            show(workspace, &SEVEN_THREADS[1..], ctx);
            hidden_pane_group(workspace, "t1", 0)
                .as_ref(ctx)
                .terminal_managers(ctx)
        });

        fn is_disconnected(
            manager: &ModelHandle<Box<dyn crate::terminal::TerminalManager>>,
            ctx: &AppContext,
        ) -> bool {
            manager
                .as_ref(ctx)
                .as_any()
                .downcast_ref::<TerminalManager>()
                .expect("remote_tty panes have remote terminal managers")
                .is_disconnected(ctx)
        }
        app.read(|ctx| {
            assert!(
                t0_managers
                    .iter()
                    .all(|manager| is_disconnected(manager, ctx))
            );
            assert!(
                !t1_managers
                    .iter()
                    .any(|manager| is_disconnected(manager, ctx))
            );
        });
    });
}

#[test]
fn test_unloading_frees_the_threads_views() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        let (pane_group, terminal_view, terminal_manager, focus_state) =
            workspace.update(&mut app, |workspace, ctx| {
                show(workspace, &["t0"], ctx);
                let pane_group = workspace.active_tab_pane_group();
                let terminal_view = {
                    let pane_group = pane_group.as_ref(ctx);
                    pane_group
                        .terminal_view_from_pane_id(pane_group.focused_pane_id(ctx), ctx)
                        .expect("the tab has a terminal")
                };
                let terminal_manager = pane_group.as_ref(ctx).terminal_managers(ctx).remove(0);
                // Freed only when the views' subscriptions to settings models go with them
                let focus_state = pane_group.as_ref(ctx).focus_state_handle().downgrade();
                (
                    pane_group.downgrade(),
                    terminal_view.downgrade(),
                    terminal_manager.downgrade(),
                    focus_state,
                )
            });

        workspace.update(&mut app, |workspace, ctx| {
            show(workspace, &SEVEN_THREADS[1..], ctx);
            assert_eq!(unloaded_keys(workspace), ["t0"]);
        });

        app.read(|ctx| {
            assert!(pane_group.upgrade(ctx).is_none(), "pane group still held");
            assert!(
                terminal_view.upgrade(ctx).is_none(),
                "terminal view still held"
            );
            assert!(
                terminal_manager.upgrade(ctx).is_none(),
                "terminal manager still held"
            );
            assert!(focus_state.upgrade(ctx).is_none(), "focus state still held");
        });
    });
}

/// Also registers what the exit banner of a shell that never bootstrapped reads.
fn initialize_app_for_exits(app: &mut App) {
    initialize_app(app);
    app.add_singleton_model(AntivirusInfo::new);
    app.add_singleton_model(SystemInfo::new);
}

fn terminal_pane_ids(pane_group: &ViewHandle<PaneGroup>, app: &App) -> Vec<PaneId> {
    pane_group.read(app, |pane_group, _| {
        pane_group.terminal_pane_ids().collect()
    })
}

/// Ends the pane's shell the way the host does when it closes the pane's thread.
async fn close_thread(app: &mut App, pane_group: &ViewHandle<PaneGroup>, pane_id: PaneId) {
    let terminal_view = pane_group.read(app, |pane_group, ctx| {
        pane_group
            .terminal_view_from_pane_id(pane_id, ctx)
            .expect("the pane is a terminal")
    });
    terminal_view.read(app, |terminal_view, _| {
        terminal_view.model.lock().exit(ExitReason::ThreadClosed);
    });
    for _ in 0..300 {
        if terminal_view.read(app, |terminal_view, _| terminal_view.is_thread_closed()) {
            return;
        }
        Timer::after(Duration::from_millis(10)).await;
    }
    panic!("the terminal never saw its thread close");
}

async fn close_thread_of_tabs(app: &mut App, pane_groups: &[ViewHandle<PaneGroup>]) {
    for pane_group in pane_groups {
        for pane_id in terminal_pane_ids(pane_group, app) {
            close_thread(app, pane_group, pane_id).await;
        }
    }
}

fn tabs(workspace: &Workspace) -> Vec<ViewHandle<PaneGroup>> {
    workspace
        .tabs
        .iter()
        .map(|tab| tab.pane_group.clone())
        .collect()
}

#[test]
fn test_thread_closed_keeps_the_shown_pane_and_opens_no_tab() {
    App::test((), |mut app| async move {
        initialize_app_for_exits(&mut app);
        let workspace = mock_workspace(&mut app);

        let (tab, shown_tabs) = workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            (
                workspace.active_tab_pane_group().clone(),
                tab_ids(workspace),
            )
        });
        let pane_id = terminal_pane_ids(&tab, &app)[0];

        close_thread(&mut app, &tab, pane_id).await;

        workspace.read(&app, |workspace, _| {
            assert_eq!(tab_ids(workspace), shown_tabs);
        });
        tab.read(&app, |pane_group, ctx| {
            assert_eq!(pane_group.visible_pane_count(), 1);
            let terminal_view = pane_group.terminal_view_from_pane_id(pane_id, ctx).unwrap();
            let terminal_view = terminal_view.as_ref(ctx);
            assert!(terminal_view.model.lock().is_read_only());
            let editor = terminal_view.input().as_ref(ctx).editor();
            assert!(matches!(
                editor.as_ref(ctx).interaction_state(ctx),
                InteractionState::Disabled
            ));
        });
        assert!(!can_reopen(&app));
    });
}

#[test]
fn test_thread_closed_closes_hidden_panes_and_drops_the_emptied_set() {
    let _undo_closed_panes = FeatureFlag::UndoClosedPanes.override_enabled(true);
    App::test((), |mut app| async move {
        initialize_app_for_exits(&mut app);
        let workspace = mock_workspace(&mut app);

        let (a_tabs, b_tabs) = workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            workspace
                .active_tab_pane_group()
                .update(ctx, |pane_group, ctx| {
                    pane_group.add_terminal_pane(Direction::Right, None, ctx);
                });
            open_tabs(workspace, 2, ctx);
            let a_tabs = tabs(workspace);
            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);
            (a_tabs, tab_ids(workspace))
        });
        let split_panes = terminal_pane_ids(&a_tabs[0], &app);
        assert_eq!(split_panes.len(), 2);

        close_thread(&mut app, &a_tabs[0], split_panes[0]).await;
        workspace.read(&app, |workspace, _| {
            assert_eq!(hidden_tab_ids(workspace, "a").len(), 2);
        });
        a_tabs[0].read(&app, |pane_group, _| {
            assert!(!pane_group.has_pane_id(split_panes[0]));
            assert_eq!(pane_group.visible_pane_count(), 1);
        });

        close_thread(&mut app, &a_tabs[0], split_panes[1]).await;
        workspace.read(&app, |workspace, _| {
            assert_eq!(hidden_tab_ids(workspace, "a"), [a_tabs[1].id()]);
        });

        close_thread_of_tabs(&mut app, &a_tabs[1..]).await;
        workspace.read(&app, |workspace, _| {
            assert!(!workspace.tab_sets.hidden.contains_key("a"));
            assert_eq!(tab_ids(workspace), b_tabs);
        });

        workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            assert_eq!(workspace.tab_count(), 1);
            assert!(!a_tabs.iter().any(|tab| tab.id() == tab_ids(workspace)[0]));
        });
        assert!(!can_reopen(&app));
    });
}

#[test]
fn test_thread_closed_split_pane_in_hidden_set_keeps_focus_on_shown_tab() {
    let _undo_closed_panes = FeatureFlag::UndoClosedPanes.override_enabled(true);
    App::test((), |mut app| async move {
        initialize_app_for_exits(&mut app);
        let workspace = mock_workspace(&mut app);

        let (split, shown_terminal) = workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            let split = workspace.active_tab_pane_group().clone();
            split.update(ctx, |pane_group, ctx| {
                pane_group.add_terminal_pane(Direction::Right, None, ctx);
            });
            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);
            let shown = workspace.active_tab_pane_group().as_ref(ctx);
            let shown_terminal = shown
                .terminal_view_from_pane_id(shown.focused_pane_id(ctx), ctx)
                .expect("the shown tab has a terminal");
            (split, shown_terminal.id())
        });
        let focused = focused_view(&app, &workspace).expect("a view has focus");
        // The split's focused pane, so closing it moves the split's focus to the other one
        let closed_pane = split.read(&app, |pane_group, ctx| pane_group.focused_pane_id(ctx));

        close_thread(&mut app, &split, closed_pane).await;

        split.read(&app, |pane_group, _| {
            assert!(!pane_group.has_pane_id(closed_pane));
            assert_eq!(pane_group.visible_pane_count(), 1);
        });
        assert_eq!(focused_view(&app, &workspace), Some(focused));
        // Keys go to the focused view, inside the shown thread's terminal
        let window_id = app.read(|ctx| workspace.window_id(ctx));
        let ancestors = app.read(|ctx| ctx.view_ancestors(window_id, focused));
        assert!(focused == shown_terminal || ancestors.contains(&shown_terminal));
        assert!(!ancestors.contains(&split.id()));
    });
}

#[test]
fn test_thread_closed_drops_the_threads_undo_entries() {
    let _undo_closed_panes = FeatureFlag::UndoClosedPanes.override_enabled(true);
    App::test((), |mut app| async move {
        initialize_app_for_exits(&mut app);
        let workspace = mock_workspace(&mut app);

        let split = workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);
            open_tabs(workspace, 2, ctx);
            workspace.remove_tab(1, true, true, ctx);

            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            open_tabs(workspace, 2, ctx);
            workspace.remove_tab(1, true, true, ctx);
            let split = workspace.active_tab_pane_group().clone();
            split.update(ctx, |pane_group, ctx| {
                pane_group.add_terminal_pane(Direction::Right, None, ctx);
            });
            split
        });
        let [shown_pane, closed_pane] = terminal_pane_ids(&split, &app)[..] else {
            panic!("the split has two terminals");
        };
        split.update(&mut app, |pane_group, ctx| {
            pane_group.close_pane(closed_pane, ctx)
        });
        assert!(can_reopen(&app));

        // A closed pane's exit stays with its terminal. The thread's shown pane drops it
        close_thread(&mut app, &split, closed_pane).await;
        assert!(can_reopen(&app));
        close_thread(&mut app, &split, shown_pane).await;

        assert!(!can_reopen(&app));
        split.read(&app, |pane_group, _| {
            assert!(!pane_group.has_pane_id(closed_pane));
            assert!(pane_group.has_pane_id(shown_pane));
        });
        workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("b".to_string(), Default::default(), ctx)
        });
        assert!(can_reopen(&app));
    });
}

#[test]
fn test_tab_with_a_pane_opened_after_the_thread_closed_survives() {
    let _undo_closed_panes = FeatureFlag::UndoClosedPanes.override_enabled(true);
    App::test((), |mut app| async move {
        initialize_app_for_exits(&mut app);
        let workspace = mock_workspace(&mut app);

        let a_tabs = workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            open_tabs(workspace, 2, ctx);
            tabs(workspace)
        });
        close_thread_of_tabs(&mut app, &a_tabs).await;
        let dead_pane = terminal_pane_ids(&a_tabs[0], &app)[0];

        let new_pane = workspace.update(&mut app, |workspace, ctx| {
            assert_eq!(tab_ids(workspace).len(), 2);
            let new_pane = a_tabs[0].update(ctx, |pane_group, ctx| {
                pane_group.add_terminal_pane(Direction::Right, None, ctx)
            });
            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);
            assert_eq!(hidden_tab_ids(workspace, "a"), [a_tabs[0].id()]);
            new_pane
        });
        a_tabs[0].read(&app, |pane_group, _| {
            assert_eq!(pane_group.visible_pane_count(), 1);
            assert!(pane_group.has_pane_id(new_pane.into()));
            assert!(!pane_group.has_pane_id(dead_pane));
        });

        workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            assert_eq!(tab_ids(workspace), [a_tabs[0].id()]);
        });
        assert!(!can_reopen(&app));
    });
}

#[test]
fn test_switching_away_from_a_closed_thread_drops_it_without_starting_a_shell() {
    App::test((), |mut app| async move {
        initialize_app_for_exits(&mut app);
        let workspace = mock_workspace(&mut app);

        let t5_tabs = workspace.update(&mut app, |workspace, ctx| {
            show(workspace, &SEVEN_THREADS[..6], ctx);
            open_tabs(workspace, 2, ctx);
            tabs(workspace)
        });
        close_thread_of_tabs(&mut app, &t5_tabs).await;

        workspace.update(&mut app, |workspace, ctx| {
            assert_eq!(tab_ids(workspace).len(), 2);
            assert_eq!(workspace.tab_sets.hidden.len(), 5);
            let t0_tabs = hidden_tab_ids(workspace, "t0");

            // Parking t5 makes six hidden sets. Pruning it first leaves five, so t0, the set
            // shown longest ago, stays live
            show(workspace, &["t6"], ctx);
            assert!(!workspace.tab_sets.hidden.contains_key("t5"));
            assert!(workspace.tab_sets.unloaded.is_empty());
            assert_eq!(workspace.tab_sets.hidden.len(), 5);
            assert_eq!(hidden_tab_ids(workspace, "t0"), t0_tabs);

            show(workspace, &["t0"], ctx);
            assert_eq!(tab_ids(workspace), t0_tabs);
        });
        assert!(!can_reopen(&app));
    });
}

/// Types `chars` the way the platform does, through the window's event callback, so the keys go
/// through the elements Warp last laid out.
fn type_chars(app: &mut App, workspace: &ViewHandle<Workspace>, chars: &str) {
    let window_id = app.read(|ctx| workspace.window_id(ctx));
    app.update(|ctx| {
        let window = ctx
            .windows()
            .platform_window(window_id)
            .expect("window should exist");
        (window.callbacks().event_callback)(
            warpui::event::Event::TypedCharacters {
                chars: chars.to_owned(),
            },
            ctx,
        );
    });
}

fn active_input_text(app: &App, workspace: &ViewHandle<Workspace>) -> String {
    workspace.read(app, |workspace, ctx| {
        workspace
            .get_active_input_view_handle(ctx)
            .expect("there should be an active input")
            .as_ref(ctx)
            .buffer_text(ctx)
    })
}

#[test]
fn test_keys_typed_before_the_next_frame_go_to_the_shown_thread() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);
        workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), Default::default(), ctx);
            workspace.switch_tab_set("b".to_string(), Default::default(), ctx);
        });
        type_chars(&mut app, &workspace, "b");
        assert_eq!(active_input_text(&app, &workspace), "b");

        // From here, the window lays out only when it's built, like a real one on its next frame.
        app.update(|ctx| ctx.defer_unit_test_scene_builds());
        for (key, typed) in [("a", "a"), ("b", "bb"), ("a", "aa")] {
            workspace.update(&mut app, |workspace, ctx| {
                workspace.switch_tab_set(key.to_string(), Default::default(), ctx);
            });
            type_chars(&mut app, &workspace, key);
            assert_eq!(
                active_input_text(&app, &workspace),
                typed,
                "a key right after showing {key} goes to its input"
            );
        }
    });
}

#[test]
fn test_keys_typed_before_the_next_frame_go_to_the_new_tab() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);
        workspace.update(&mut app, |workspace, ctx| {
            open_tabs(workspace, 2, ctx);
            workspace.activate_tab(0, ctx);
        });
        type_chars(&mut app, &workspace, "0");

        app.update(|ctx| ctx.defer_unit_test_scene_builds());
        for (tab, typed) in [(1, "1"), (0, "00"), (1, "11")] {
            workspace.update(&mut app, |workspace, ctx| workspace.activate_tab(tab, ctx));
            type_chars(&mut app, &workspace, &tab.to_string());
            assert_eq!(
                active_input_text(&app, &workspace),
                typed,
                "a key right after activating tab {tab} goes to its input"
            );
        }
    });
}
