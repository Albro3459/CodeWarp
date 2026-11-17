//! Tab sets for hosts that show one thread's tabs at a time, like T3's Warp panel. The shown set
//! lives in the Workspace's own tab fields, so the rest of the tab code sees one plain tab list.

use std::collections::HashMap;
use std::mem;

use warpui::{AppContext, EntityId, SingletonEntity as _, ViewContext};

use super::Workspace;
use crate::tab::TabData;
use crate::workspace::WorkspaceRegistry;
use crate::workspace::tab_group::{TabGroup, TabGroupId};

#[derive(Default)]
pub(super) struct TabSets {
    /// The host's key for the tabs in `Workspace::tabs`. None until the host first shows a
    /// thread, and always None for hosts without threads.
    shown_key: Option<String>,
    hidden: HashMap<String, TabSet>,
}

/// A hidden thread's tabs, kept live as they were when it was last shown.
#[derive(Default)]
struct TabSet {
    tabs: Vec<TabData>,
    active_tab_index: usize,
    tab_mru_order: Vec<EntityId>,
    tab_groups: HashMap<TabGroupId, TabGroup>,
}

impl Workspace {
    /// Shows the thread `key` in the window's Workspace. Hands the key back when no Workspace
    /// exists yet, as while the page starts.
    #[cfg_attr(
        not(all(target_family = "wasm", feature = "remote_tty")),
        allow(dead_code)
    )]
    pub(crate) fn show_thread(key: String, ctx: &mut AppContext) -> Result<(), String> {
        // The web build has one window
        let Some((_, workspace)) = WorkspaceRegistry::as_ref(ctx)
            .all_workspaces(ctx)
            .into_iter()
            .next()
        else {
            return Err(key);
        };
        workspace.update(ctx, |workspace, ctx| workspace.switch_tab_set(key, ctx));
        Ok(())
    }

    /// Shows the tabs of the thread `key` and hides the shown ones, keeping their shells. A key
    /// never shown before gets one new tab. The first call adopts the open tabs under its key.
    fn switch_tab_set(&mut self, key: String, ctx: &mut ViewContext<Self>) {
        let Some(shown_key) = self.tab_sets.shown_key.replace(key.clone()) else {
            return;
        };
        if shown_key == key {
            return;
        }

        self.clear_tab_ui_state(ctx);
        let mut set = self.tab_sets.hidden.remove(&key).unwrap_or_default();
        self.swap_tab_set(&mut set);
        self.tab_sets.hidden.insert(shown_key, set);

        // Same as startup: a new tab added to an empty list goes first, with no group, color or
        // directory carried over from the hidden thread
        if self.tabs.is_empty() {
            self.add_terminal_tab(false /* hide_homepage */, ctx);
        }
        self.activate_tab(self.active_tab_index, ctx);
        ctx.dispatch_global_action("workspace:save_app", ());
    }

    // Swaps instead of removing tabs: `remove_tab` opens a new tab when the last one leaves
    fn swap_tab_set(&mut self, set: &mut TabSet) {
        mem::swap(&mut self.tabs, &mut set.tabs);
        mem::swap(&mut self.active_tab_index, &mut set.active_tab_index);
        mem::swap(&mut self.tab_mru_order, &mut set.tab_mru_order);
        mem::swap(&mut self.tab_groups, &mut set.tab_groups);
    }

    /// Closes menus, renames, drags and other state that points at the shown tabs by index or id.
    fn clear_tab_ui_state(&mut self, ctx: &mut ViewContext<Self>) {
        self.cancel_tab_rename(ctx);
        self.cancel_pane_rename(ctx);
        self.cancel_tab_group_rename(ctx);
        if self.is_palette_open() {
            self.close_palette(false /* focus_active_tab */, None, ctx);
        }
        self.close_tab_bar_overflow_menu(ctx);
        self.show_tab_right_click_menu = None;
        self.show_tab_group_right_click_menu = None;
        self.show_tab_selection_right_click_menu = None;
        self.hide_move_to_group_sidecar(ctx);
        self.hovered_tab_index = None;
        self.tab_fixed_width = None;
        self.vertical_tabs_panel.clear_detail_sidecar();
        self.clear_tab_multi_selection(ctx);
        // It holds tab indices, so confirming it after the switch would close the wrong tabs
        if self
            .current_workspace_state
            .is_close_session_confirmation_dialog_open
        {
            self.current_workspace_state
                .is_close_session_confirmation_dialog_open = false;
            ctx.notify();
        }

        // A drag cut off by the switch would come back still dragging
        self.current_workspace_state.is_tab_being_dragged = false;
        for tab in &mut self.tabs {
            tab.detached = false;
            tab.draggable_state = Default::default();
        }
        for group in self.tab_groups.values_mut() {
            group.draggable_state = Default::default();
        }
    }
}

#[cfg(test)]
#[path = "tab_sets_tests.rs"]
mod tests;
