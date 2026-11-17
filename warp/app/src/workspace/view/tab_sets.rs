//! Tab sets for hosts that show one thread's tabs at a time, like T3's Warp panel. The shown set
//! lives in the Workspace's own tab fields, so the rest of the tab code sees one plain tab list.

use std::collections::HashMap;
use std::mem;

use warpui::{
    AppContext, EntityId, SingletonEntity as _, ViewAsRef as _, ViewContext, ViewHandle, WindowId,
};

use super::Workspace;
use crate::PaneViewLocator;
use crate::pane_group::{self, PaneGroup};
use crate::settings_view::pane_manager::SettingsPaneManager;
use crate::tab::TabData;
use crate::undo_close::UndoCloseStack;
use crate::workspace::WorkspaceRegistry;
use crate::workspace::tab_group::{TabGroup, TabGroupId};

#[derive(Default)]
pub(super) struct TabSets {
    /// The host's key for the tabs in `Workspace::tabs`. None until the host first shows a
    /// thread, and always None for hosts without threads.
    shown_key: Option<String>,
    hidden: HashMap<String, TabSet>,
}

impl TabSets {
    pub(super) fn shown_key(&self) -> Option<&str> {
        self.shown_key.as_deref()
    }

    fn hidden_key_of(&self, pane_group_id: EntityId) -> Option<&str> {
        self.hidden
            .iter()
            .find(|(_, set)| {
                set.tabs
                    .iter()
                    .any(|tab| tab.pane_group.id() == pane_group_id)
            })
            .map(|(key, _)| key.as_str())
    }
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
        let previous_key = self.tab_sets.shown_key.replace(key.clone());
        UndoCloseStack::handle(ctx).update(ctx, |stack, _| {
            stack.set_shown_tab_set(Some(key.clone()));
        });
        let Some(shown_key) = previous_key else {
            return;
        };
        if shown_key == key {
            return;
        }

        self.clear_tab_ui_state(ctx);
        let mut set = self.tab_sets.hidden.remove(&key).unwrap_or_default();
        self.swap_tab_set(&mut set);
        Self::park_terminal_views(&set, ctx);
        self.tab_sets.hidden.insert(shown_key, set);

        // Same as startup: a new tab added to an empty list goes first, with no group, color or
        // directory carried over from the hidden thread
        if self.tabs.is_empty() {
            self.add_terminal_tab(false /* hide_homepage */, ctx);
        }
        // The Workspace holds focus when the shown tab won't take it, as with a one-time modal
        // open, so keys never stay with the hidden thread's pane
        ctx.focus_self();
        self.activate_tab(self.active_tab_index, ctx);
        ctx.dispatch_global_action("workspace:save_app", ());
    }

    /// Readies a parked set's terminal views for being hidden.
    fn park_terminal_views(set: &TabSet, ctx: &mut ViewContext<Self>) {
        let window_id = ctx.window_id();
        for tab in &set.tabs {
            let pane_group_id = tab.pane_group.id();
            let terminal_views: Vec<_> = {
                let pane_group = tab.pane_group.as_ref(ctx);
                pane_group
                    .terminal_pane_ids()
                    .filter_map(|pane_id| pane_group.terminal_view_from_pane_id(pane_id, ctx))
                    .collect()
            };
            for terminal_view in terminal_views {
                // Terminal managers create terminal views with no parent until they render.
                // Without one, focus they take while hidden never reaches
                // `refocus_if_hidden_tab_set_focused`
                if !ctx
                    .view_ancestors(window_id, terminal_view.id())
                    .contains(&pane_group_id)
                {
                    ctx.record_view_parent(window_id, terminal_view.id(), pane_group_id);
                }
                // A terminal with its context menu open refuses focus when shown again
                terminal_view.update(ctx, |terminal_view, ctx| {
                    terminal_view
                        .close_context_menu(ctx, false /* should_redetermine_focus */);
                });
            }
        }
    }

    /// Moves focus back to the shown tabs when a view in a hidden set takes it, as a split pane
    /// does when its neighbor's shell exits or a shell prints while it starts. Keys would
    /// otherwise reach another thread's shell.
    pub(super) fn refocus_if_hidden_tab_set_focused(
        &mut self,
        focused_view_id: EntityId,
        ctx: &mut ViewContext<Self>,
    ) {
        if self.tab_sets.hidden.is_empty() {
            return;
        }
        let ancestors = ctx.view_ancestors(ctx.window_id(), focused_view_id);
        let is_hidden = self
            .tab_sets
            .hidden
            .values()
            .flat_map(|set| &set.tabs)
            .any(|tab| ancestors.contains(&tab.pane_group.id()));
        if is_hidden {
            // Focusing the Workspace focuses the shown active tab
            ctx.focus_self();
        }
    }

    /// Returns the key of the hidden tab set holding the pane group. Returns None while the
    /// Workspace is being updated, since its own updates only reach the shown tabs.
    pub(crate) fn hidden_tab_set_key(
        window_id: WindowId,
        pane_group_id: EntityId,
        ctx: &AppContext,
    ) -> Option<String> {
        let workspace = WorkspaceRegistry::as_ref(ctx).get(window_id, ctx)?;
        ctx.try_view(&workspace)?
            .tab_sets
            .hidden_key_of(pane_group_id)
            .map(ToOwned::to_owned)
    }

    /// Handles an event from a pane group in a hidden set. Returns false when the caller should
    /// handle it as usual, as for every shown pane group.
    pub(super) fn handle_hidden_tab_set_event(
        &mut self,
        pane_group: &ViewHandle<PaneGroup>,
        event: &pane_group::Event,
        ctx: &mut ViewContext<Self>,
    ) -> bool {
        let Some(key) = self
            .tab_sets
            .hidden_key_of(pane_group.id())
            .map(ToOwned::to_owned)
        else {
            return false;
        };
        match event {
            pane_group::Event::Exited { add_to_undo_stack } => {
                self.close_hidden_tab(&key, pane_group, *add_to_undo_stack, ctx);
            }
            // A notification shows. A click on one focuses its pane through `self.tabs`, which
            // finds nothing
            pane_group::Event::SendNotification { .. } | pane_group::Event::ShowToast { .. } => {
                return false;
            }
            // These update state keyed by the pane group. `AppStateChanged` also saves and
            // recomputes the shown thread's session from its own active tab, which is harmless
            pane_group::Event::AppStateChanged
            | pane_group::Event::RepoChanged
            | pane_group::Event::RemoteRepoNavigated { .. } => return false,
            // The rest act on the shown tabs, like session and title updates, or come from user
            // input, which can't reach a hidden pane
            _ => {}
        }
        true
    }

    /// Returns the window's Settings pane, the one pane a window keeps a single copy of. One in a
    /// hidden set closes, since only the host switches threads, and the caller opens a new one.
    pub(super) fn settings_pane_to_focus(
        &mut self,
        ctx: &mut ViewContext<Self>,
    ) -> Option<PaneViewLocator> {
        let locator = SettingsPaneManager::as_ref(ctx).find_pane(ctx.window_id())?;
        let Some(key) = self
            .tab_sets
            .hidden_key_of(locator.pane_group_id)
            .map(ToOwned::to_owned)
        else {
            return Some(locator);
        };
        self.close_hidden_pane(&key, locator, ctx);
        None
    }

    /// Closes a pane in a hidden set with no undo entry.
    fn close_hidden_pane(
        &mut self,
        key: &str,
        locator: PaneViewLocator,
        ctx: &mut ViewContext<Self>,
    ) {
        let Some(pane_group) = self.tab_sets.hidden.get(key).and_then(|set| {
            set.tabs
                .iter()
                .find(|tab| tab.pane_group.id() == locator.pane_group_id)
                .map(|tab| tab.pane_group.clone())
        }) else {
            return;
        };
        if pane_group.as_ref(ctx).visible_pane_count() <= 1 {
            self.close_hidden_tab(key, &pane_group, false /* add_to_undo_stack */, ctx);
            return;
        }
        pane_group.update(ctx, |pane_group, ctx| {
            pane_group.close_pane(locator.pane_id, ctx)
        });
        // `close_pane` keeps the pane for undo
        UndoCloseStack::handle(ctx).update(ctx, |stack, ctx| {
            stack.discard_closed_pane(locator.pane_id, ctx);
        });
    }

    /// Closes a hidden set's tab whose shell exited. `remove_tab` would open a tab in the shown
    /// set when its last tab goes.
    fn close_hidden_tab(
        &mut self,
        key: &str,
        pane_group: &ViewHandle<PaneGroup>,
        add_to_undo_stack: bool,
        ctx: &mut ViewContext<Self>,
    ) {
        let Some(set) = self.tab_sets.hidden.get_mut(key) else {
            return;
        };
        let Some(index) = set
            .tabs
            .iter()
            .position(|tab| tab.pane_group.id() == pane_group.id())
        else {
            return;
        };
        let tab = set.tabs.remove(index);
        set.tab_mru_order.retain(|id| *id != pane_group.id());
        if let Some(group_id) = tab.group_id
            && !set.tabs.iter().any(|tab| tab.group_id == Some(group_id))
        {
            set.tab_groups.remove(&group_id);
        }
        // The same neighbor `remove_tab` activates
        set.active_tab_index = if index < set.active_tab_index {
            set.active_tab_index - 1
        } else {
            set.active_tab_index.min(set.tabs.len().saturating_sub(1))
        };
        // The next show opens a fresh tab
        if set.tabs.is_empty() {
            self.tab_sets.hidden.remove(key);
        }

        let working_directories_model = self.working_directories_model.clone();
        pane_group.update(ctx, |pane_group, ctx| {
            pane_group.detach_panes_for_close(&working_directories_model, ctx);
        });
        if add_to_undo_stack {
            let handle = ctx.handle();
            let tab_set = Some(key.to_owned());
            UndoCloseStack::handle(ctx).update(ctx, |stack, ctx| {
                stack.handle_tab_closed(handle, index, tab, tab_set, ctx);
            });
        }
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
