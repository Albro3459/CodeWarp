use warp_core::features::FeatureFlag;
use warpui::{App, EntityId, SingletonEntity as _, TypedActionView as _, ViewContext, ViewHandle};

use super::super::tests::{initialize_app, mock_workspace};
use super::Workspace;
use crate::pane_group::{self, Direction, PaneGroup, SettingsPane, TabBarHoverIndex};
use crate::settings_view::SettingsSection;
use crate::settings_view::pane_manager::SettingsPaneManager;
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

            workspace.switch_tab_set("a".to_string(), ctx);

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
            workspace.switch_tab_set("a".to_string(), ctx);
            let a_tabs = tab_ids(workspace);

            workspace.switch_tab_set("b".to_string(), ctx);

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
            workspace.switch_tab_set("a".to_string(), ctx);
            let a_tabs = tab_ids(workspace);
            let a_mru = workspace.tab_mru_order().to_vec();

            workspace.switch_tab_set("b".to_string(), ctx);
            assert!(workspace.tab_groups.is_empty());
            let b_tabs = tab_ids(workspace);

            workspace.switch_tab_set("a".to_string(), ctx);
            assert_eq!(tab_ids(workspace), a_tabs);
            assert_eq!(workspace.active_tab_index, 1);
            assert_eq!(workspace.active_tab_pane_group().id(), a_tabs[1]);
            assert_eq!(workspace.tab_mru_order(), a_mru);
            assert!(workspace.tab_groups.contains_key(&group_id));
            assert_eq!(workspace.tabs[2].group_id, Some(group_id));

            workspace.switch_tab_set("b".to_string(), ctx);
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
                workspace.switch_tab_set(key.to_string(), ctx);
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
            workspace.switch_tab_set("a".to_string(), ctx);
            workspace.switch_tab_set("b".to_string(), ctx);
            open_tabs(workspace, 2, ctx);
            workspace.activate_tab(0, ctx);
            workspace.hovered_tab_index = Some(TabBarHoverIndex::OverTab(1));
            let b_tabs = tab_ids(workspace);

            workspace.switch_tab_set("b".to_string(), ctx);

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
            workspace.switch_tab_set("a".to_string(), ctx);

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

            workspace.switch_tab_set("b".to_string(), ctx);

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

        let key = app.update(|ctx| Workspace::show_thread("a".to_string(), ctx));
        assert_eq!(key, Err("a".to_string()));

        let workspace = mock_workspace(&mut app);
        let startup_tabs = workspace.read(&app, |workspace, _| tab_ids(workspace));
        app.update(|ctx| Workspace::show_thread("a".to_string(), ctx))
            .unwrap();
        app.update(|ctx| Workspace::show_thread("a".to_string(), ctx))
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
            workspace.switch_tab_set("a".to_string(), ctx);
            open_tabs(workspace, 2, ctx);
            let a_closed = tab_ids(workspace)[1];
            workspace.remove_tab(1, true, true, ctx);

            workspace.switch_tab_set("b".to_string(), ctx);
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
            workspace.switch_tab_set("a".to_string(), ctx)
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
            workspace.switch_tab_set("a".to_string(), ctx);
            open_tabs(workspace, 3, ctx);
            workspace.activate_tab(0, ctx);
            workspace.activate_tab(2, ctx);
            workspace.activate_tab(1, ctx);
            workspace.switch_tab_set("b".to_string(), ctx);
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
            workspace.switch_tab_set("a".to_string(), ctx);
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
            workspace.switch_tab_set("a".to_string(), ctx);
            workspace.switch_tab_set("b".to_string(), ctx);
            (hidden_pane_group(workspace, "a", 0), tab_ids(workspace))
        });

        exit(&mut app, &exiting);

        workspace.update(&mut app, |workspace, ctx| {
            assert!(!workspace.tab_sets.hidden.contains_key("a"));
            assert_eq!(tab_ids(workspace), shown_tabs);

            workspace.switch_tab_set("a".to_string(), ctx);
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
            workspace.switch_tab_set("a".to_string(), ctx);
            let split = workspace.active_tab_pane_group().clone();
            let closed_pane = split.update(ctx, |pane_group, ctx| {
                pane_group.add_terminal_pane(Direction::Right, None, ctx)
            });
            workspace.switch_tab_set("b".to_string(), ctx);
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
            workspace.switch_tab_set("a".to_string(), ctx)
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
            workspace.switch_tab_set("a".to_string(), ctx);
            workspace.switch_tab_set("b".to_string(), ctx);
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
            workspace.switch_tab_set("a".to_string(), ctx);
            workspace.switch_tab_set("b".to_string(), ctx);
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

#[test]
fn test_hidden_set_notification_shows_and_its_click_leaves_shown_tabs_alone() {
    App::test((), |mut app| async move {
        initialize_app(&mut app);
        let workspace = mock_workspace(&mut app);

        let (hidden, shown_tabs) = workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), ctx);
            workspace.switch_tab_set("b".to_string(), ctx);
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

        // What a click on the toast dispatches
        workspace.update(&mut app, |workspace, ctx| {
            workspace.handle_action(
                &WorkspaceAction::FocusPane(PaneViewLocator {
                    pane_group_id: hidden.id(),
                    pane_id,
                }),
                ctx,
            );
            assert_eq!(tab_ids(workspace), shown_tabs);
            assert_eq!(workspace.active_tab_index, 1);
            assert_eq!(hidden_tab_ids(workspace, "a"), [hidden.id()]);
        });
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
            workspace.switch_tab_set("a".to_string(), ctx);
            workspace.open_settings_pane(None, None, ctx);
            assert_eq!(workspace.tab_count(), 2);
            let a_settings = workspace.active_tab_pane_group().id();
            workspace.switch_tab_set("b".to_string(), ctx);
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
            workspace.switch_tab_set("a".to_string(), ctx)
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
            workspace.switch_tab_set("a".to_string(), ctx);
            let split = workspace.active_tab_pane_group().clone();
            let window_id = ctx.window_id();
            split.update(ctx, |pane_group, ctx| {
                let pane = SettingsPane::new(SettingsSection::default(), None, window_id, ctx);
                pane_group.add_pane_with_direction(Direction::Right, pane, true, ctx);
            });
            workspace.switch_tab_set("b".to_string(), ctx);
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
            workspace.switch_tab_set("a".to_string(), ctx)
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
            workspace.switch_tab_set("a".to_string(), ctx);
            workspace.switch_tab_set("b".to_string(), ctx);
            closed
        });
        assert!(!can_reopen(&app));

        workspace.update(&mut app, |workspace, ctx| {
            workspace.switch_tab_set("a".to_string(), ctx)
        });
        assert!(can_reopen(&app));
        reopen(&mut app);
        workspace.read(&app, |workspace, _| {
            assert!(tab_ids(workspace).contains(&closed));
        });
    });
}
