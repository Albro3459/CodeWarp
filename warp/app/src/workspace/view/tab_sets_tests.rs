use warpui::{App, EntityId, ViewContext};

use super::super::tests::{initialize_app, mock_workspace};
use super::Workspace;
use crate::pane_group::TabBarHoverIndex;
use crate::workspace::action::TabContextMenuAnchor;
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
