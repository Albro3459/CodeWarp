//! Tab sets for hosts that show one thread's tabs at a time, like T3's Warp panel. The shown set
//! lives in the Workspace's own tab fields, so the rest of the tab code sees one plain tab list.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::mem;
use std::sync::Arc;

use warp_core::features::FeatureFlag;
use warpui::{
    AppContext, EntityId, SingletonEntity as _, ViewAsRef as _, ViewContext, ViewHandle, WindowId,
};

use super::Workspace;
use crate::PaneViewLocator;
use crate::app_state::{TabGroupSnapshot, TabSnapshot};
use crate::pane_group::{self, PaneGroup, PaneId};
use crate::settings_view::pane_manager::SettingsPaneManager;
use crate::tab::TabData;
use crate::undo_close::UndoCloseStack;
use crate::workspace::WorkspaceRegistry;
use crate::workspace::tab_group::{TabGroup, TabGroupId};
use host_layout::BlockLists;

/// How many hidden threads keep their views and sockets. Past it, the one shown longest ago
/// unloads.
const MAX_HIDDEN_LIVE_THREADS: usize = 5;

#[derive(Default)]
pub(super) struct TabSets {
    /// The host's key for the tabs in `Workspace::tabs`. None until the host first shows a
    /// thread or its saved layout names one, and always None for hosts without threads.
    shown_key: Option<String>,
    hidden: HashMap<String, TabSet>,
    /// Counts switches, to order hidden sets by when they were last shown.
    switch_count: u64,
    /// Threads with no views or sockets of their own, restored when shown. At startup that's
    /// every thread but the shown one.
    unloaded: HashMap<String, TabSetSnapshot>,
    /// The thread of each pane group an unload dropped, so a click on a notification it sent still
    /// opens its thread
    unloaded_pane_groups: HashMap<EntityId, String>,
    /// A hidden pane the user asked to see, as by clicking its notification, with its thread's
    /// key. The host shows the thread, and the next switch focuses the pane if it goes there.
    pane_to_focus: Option<(String, PaneViewLocator)>,
    /// A pane the host asked to focus by its session UUID, with its thread's key, kept until that
    /// thread is shown. The UUID still finds the pane after an unload or a page reload.
    pane_uuid_to_focus: Option<(String, Vec<u8>)>,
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
    /// `TabSets::switch_count` when the set was hidden.
    hidden_at: u64,
}

impl TabSet {
    /// Like `Workspace::snapshot` for the shown tabs, without the side panels, which the host
    /// doesn't keep.
    fn snapshot(&self, app: &AppContext) -> TabSetSnapshot {
        let tabs: Vec<TabSnapshot> = self
            .tabs
            .iter()
            .map(|tab| {
                let pane_group = tab.pane_group.as_ref(app);
                TabSnapshot {
                    custom_title: pane_group.custom_title(app),
                    root: pane_group.snapshot(app),
                    default_directory_color: tab.default_directory_color,
                    selected_color: tab.selected_color,
                    left_panel: None,
                    right_panel: None,
                    group_id: tab
                        .group_id
                        .filter(|_| FeatureFlag::GroupedTabs.is_enabled()),
                    pinned: FeatureFlag::PinnedTabs.is_enabled() && tab.pinned,
                }
            })
            .collect();
        let group_ids: HashSet<TabGroupId> = tabs.iter().filter_map(|tab| tab.group_id).collect();
        let tab_groups = self
            .tab_groups
            .values()
            .filter(|group| group_ids.contains(&group.id))
            .map(|group| TabGroupSnapshot {
                id: group.id,
                name: group.name.clone(),
                color: group.color,
                collapsed: group.collapsed,
                pinned: FeatureFlag::PinnedTabs.is_enabled() && group.pinned,
            })
            .collect();
        TabSetSnapshot {
            tabs,
            active_tab_index: self.active_tab_index,
            tab_groups,
        }
    }
}

/// A thread's tabs as data, with no views or sockets.
#[derive(Clone)]
pub(crate) struct TabSetSnapshot {
    pub tabs: Vec<TabSnapshot>,
    pub active_tab_index: usize,
    pub tab_groups: Vec<TabGroupSnapshot>,
}

/// The threads a page's saved layout brings back, beside the shown thread's tabs, which restore
/// like any window's.
pub(crate) struct StartupTabSets {
    pub shown_key: String,
    pub unloaded: HashMap<String, TabSetSnapshot>,
}

thread_local! {
    static STARTUP_TAB_SETS: RefCell<Option<StartupTabSets>> = const { RefCell::new(None) };
}

impl StartupTabSets {
    /// Keeps the threads for the first Workspace, which the page creates after loading.
    #[cfg_attr(
        not(all(target_family = "wasm", feature = "remote_tty")),
        allow(dead_code)
    )]
    pub(crate) fn keep_for_workspace(self) {
        STARTUP_TAB_SETS.with(|startup| *startup.borrow_mut() = Some(self));
    }
}

/// Every thread's tabs but the shown ones, for the host to save.
pub(crate) struct SavedTabSets {
    pub shown_key: String,
    pub hidden: Vec<SavedTabSet>,
}

pub(crate) struct SavedTabSet {
    pub key: String,
    pub snapshot: TabSetSnapshot,
    pub is_unloaded: bool,
}

impl Workspace {
    /// Shows the thread `key` in the window's Workspace. Hands the key and blocks back when no
    /// Workspace exists yet, as while the page starts.
    #[cfg_attr(
        not(all(target_family = "wasm", feature = "remote_tty")),
        allow(dead_code)
    )]
    pub(crate) fn show_thread(
        key: String,
        blocks: BlockLists,
        ctx: &mut AppContext,
    ) -> Result<(), (String, BlockLists)> {
        // The web build has one window
        let Some((_, workspace)) = WorkspaceRegistry::as_ref(ctx)
            .all_workspaces(ctx)
            .into_iter()
            .next()
        else {
            return Err((key, blocks));
        };
        workspace.update(ctx, |workspace, ctx| {
            workspace.switch_tab_set(key, blocks, ctx)
        });
        Ok(())
    }

    /// Focuses the pane with session UUID `uuid` in the thread `key` once that thread is shown.
    /// Hands them back when no Workspace exists yet, as while the page starts.
    #[cfg_attr(
        not(all(target_family = "wasm", feature = "remote_tty")),
        allow(dead_code)
    )]
    pub(crate) fn focus_thread_pane(
        key: String,
        uuid: Vec<u8>,
        ctx: &mut AppContext,
    ) -> Result<(), (String, Vec<u8>)> {
        let Some((_, workspace)) = WorkspaceRegistry::as_ref(ctx)
            .all_workspaces(ctx)
            .into_iter()
            .next()
        else {
            return Err((key, uuid));
        };
        workspace.update(ctx, |workspace, ctx| {
            // Newer than any click Warp handled itself
            workspace.tab_sets.pane_to_focus = None;
            if workspace.tab_sets.shown_key.as_deref() == Some(key.as_str()) {
                workspace.tab_sets.pane_uuid_to_focus = None;
                workspace.focus_pane_by_uuid(&uuid, ctx);
            } else {
                workspace.tab_sets.pane_uuid_to_focus = Some((key, uuid));
            }
        });
        Ok(())
    }

    /// Focuses the pane the host asked for if it's in the thread `key`, which was just shown.
    fn focus_requested_pane(&mut self, key: &str, ctx: &mut ViewContext<Self>) {
        if self
            .tab_sets
            .pane_uuid_to_focus
            .as_ref()
            .is_some_and(|(pane_key, _)| pane_key == key)
            && let Some((_, uuid)) = self.tab_sets.pane_uuid_to_focus.take()
        {
            self.focus_pane_by_uuid(&uuid, ctx);
        }
    }

    /// Focuses a shown pane by its session UUID. A pane closed since is gone, and nothing happens.
    fn focus_pane_by_uuid(&mut self, uuid: &[u8], ctx: &mut ViewContext<Self>) {
        let locator = self.tabs.iter().find_map(|tab| {
            tab.pane_group
                .as_ref(ctx)
                .find_terminal_pane_by_session_uuid(uuid)
                .map(|pane_id| PaneViewLocator {
                    pane_group_id: tab.pane_group.id(),
                    pane_id,
                })
        });
        if let Some(locator) = locator {
            self.focus_pane(locator, ctx);
        }
    }

    /// Sends a pane's notification to a host that takes them, with its thread and pane, so the
    /// host decides whether to show it. Returns false when the host doesn't take notifications,
    /// and the caller sends it as usual. A pane with no thread notifies nobody.
    #[cfg(all(target_family = "wasm", feature = "remote_tty"))]
    pub(super) fn send_notification_to_host(
        &self,
        pane_group: &ViewHandle<PaneGroup>,
        pane_id: PaneId,
        notification: &crate::terminal::view::BlockNotification,
        ctx: &AppContext,
    ) -> bool {
        use crate::platform::wasm::host_threads;

        if !host_threads::takes_notifications() {
            return false;
        }
        if let Some(json) = self.host_notification(pane_group, pane_id, notification, ctx) {
            host_threads::notify(&json);
        }
        true
    }

    #[cfg(all(target_family = "wasm", feature = "remote_tty"))]
    fn host_notification(
        &self,
        pane_group: &ViewHandle<PaneGroup>,
        pane_id: PaneId,
        notification: &crate::terminal::view::BlockNotification,
        ctx: &AppContext,
    ) -> Option<String> {
        use crate::terminal::view::NotificationsTrigger;

        let pane_group_id = pane_group.id();
        let shown_index = self
            .tabs
            .iter()
            .position(|tab| tab.pane_group.id() == pane_group_id);
        let thread_key = match shown_index {
            Some(_) => self.tab_sets.shown_key(),
            None => self.tab_sets.hidden_key_of(pane_group_id).or_else(|| {
                self.tab_sets
                    .unloaded_pane_groups
                    .get(&pane_group_id)
                    .map(String::as_str)
            }),
        }?;
        let group = pane_group.as_ref(ctx);
        let pane_uuid = group.terminal_session_uuid(pane_id)?;
        // A maximized pane covers the rest of its tab
        let pane_shown = shown_index == Some(self.active_tab_index)
            && !group.is_pane_hidden_for_close(pane_id)
            && (!group.is_focused_pane_maximized(ctx) || group.focused_pane_id(ctx) == pane_id);
        let kind = match notification.trigger {
            None => "shell",
            Some(NotificationsTrigger::NeedsAttention | NotificationsTrigger::PasswordPrompt) => {
                "needs-attention"
            }
            // Agent tasks can't finish under `terminal_only`, which the host builds with
            Some(
                NotificationsTrigger::LongRunningCommand(..)
                | NotificationsTrigger::AgentTaskCompleted(..),
            ) => "long-running",
        };
        let json = serde_json::json!({
            "threadKey": thread_key,
            "pane": hex::encode(pane_uuid),
            "kind": kind,
            "title": notification.title,
            "body": notification.body,
            "paneShown": pane_shown,
        });
        Some(json.to_string())
    }

    /// Takes the threads read from the host's saved layout, so the startup tabs belong to the
    /// shown thread and showing it again changes nothing.
    pub(super) fn take_startup_tab_sets(&mut self, ctx: &mut ViewContext<Self>) {
        let Some(startup) = STARTUP_TAB_SETS.with(|startup| startup.borrow_mut().take()) else {
            return;
        };
        UndoCloseStack::handle(ctx).update(ctx, |stack, _| {
            stack.set_shown_tab_set(Some(startup.shown_key.clone()));
        });
        self.tab_sets.shown_key = Some(startup.shown_key);
        self.tab_sets.unloaded = startup.unloaded;
    }

    /// Returns every hidden thread's tabs for the host's layout file, or None for hosts without
    /// threads.
    #[cfg_attr(
        not(all(target_family = "wasm", feature = "remote_tty")),
        allow(dead_code)
    )]
    pub(crate) fn saved_tab_sets(ctx: &AppContext) -> Option<SavedTabSets> {
        let (_, workspace) = WorkspaceRegistry::as_ref(ctx)
            .all_workspaces(ctx)
            .into_iter()
            .next()?;
        let tab_sets = &workspace.as_ref(ctx).tab_sets;
        let shown_key = tab_sets.shown_key.clone()?;
        let live = tab_sets.hidden.iter().map(|(key, set)| SavedTabSet {
            key: key.clone(),
            snapshot: set.snapshot(ctx),
            is_unloaded: false,
        });
        let unloaded = tab_sets.unloaded.iter().map(|(key, snapshot)| SavedTabSet {
            key: key.clone(),
            snapshot: snapshot.clone(),
            is_unloaded: true,
        });
        Some(SavedTabSets {
            shown_key,
            hidden: live.chain(unloaded).collect(),
        })
    }

    /// Shows the tabs of the thread `key` and hides the shown ones, keeping their shells. A key
    /// never shown before gets one new tab. The first call adopts the open tabs under its key.
    /// `blocks` are the earlier blocks of an unloaded thread's panes, and are dropped for others.
    fn switch_tab_set(&mut self, key: String, blocks: BlockLists, ctx: &mut ViewContext<Self>) {
        let previous_key = self.tab_sets.shown_key.replace(key.clone());
        UndoCloseStack::handle(ctx).update(ctx, |stack, _| {
            stack.set_shown_tab_set(Some(key.clone()));
        });
        let Some(shown_key) = previous_key else {
            self.focus_requested_pane(&key, ctx);
            return;
        };
        if shown_key == key {
            self.focus_requested_pane(&key, ctx);
            return;
        }

        self.clear_tab_ui_state(ctx);
        let mut set = self.tab_sets.hidden.remove(&key).unwrap_or_default();
        self.swap_tab_set(&mut set);
        Self::park_terminal_views(&set, ctx);
        self.tab_sets.switch_count += 1;
        set.hidden_at = self.tab_sets.switch_count;
        self.tab_sets.hidden.insert(shown_key.clone(), set);
        // Only once hidden: in the shown set, `remove_tab` would start a shell in the closed
        // thread when its last tab goes. Before the limit, so an emptied set isn't counted
        self.prune_thread_closed_panes(&shown_key, ctx);
        // Each switch hides one set, so at most one goes over the limit
        if self.tab_sets.hidden.len() > MAX_HIDDEN_LIVE_THREADS
            && let Some(key) = self
                .tab_sets
                .hidden
                .iter()
                .min_by_key(|(_, set)| set.hidden_at)
                .map(|(key, _)| key.clone())
        {
            self.unload_tab_set(key, ctx);
        }

        if let Some(snapshot) = self.tab_sets.unloaded.remove(&key) {
            self.tab_sets
                .unloaded_pane_groups
                .retain(|_, unloaded_key| *unloaded_key != key);
            self.restore_tab_set(&snapshot, blocks, ctx);
        }
        // Same as startup: a new tab added to an empty list goes first, with no group, color or
        // directory carried over from the hidden thread
        if self.tabs.is_empty() {
            self.add_terminal_tab(false /* hide_homepage */, ctx);
        }
        // The Workspace holds focus when the shown tab won't take it, as with a one-time modal
        // open, so keys never stay with the hidden thread's pane
        ctx.focus_self();
        self.activate_tab(self.active_tab_index, ctx);
        // Only for the next switch, so a host that doesn't show the thread leaves nothing behind.
        // A pane unloaded since is gone, and `focus_pane` finds nothing
        if let Some((pane_key, locator)) = self.tab_sets.pane_to_focus.take()
            && pane_key == key
        {
            self.focus_pane(locator, ctx);
        }
        self.focus_requested_pane(&key, ctx);
        ctx.dispatch_global_action("workspace:save_app", ());
    }

    /// Focuses the pane a clicked notification came from, and asks the host to show its thread,
    /// since the host may show another one without Warp. A pane in a hidden set is focused once
    /// its thread is shown, and a pane unloaded since only gets its thread shown. Hosts without
    /// the hook ignore it, like the VS Code panel, which has no threads.
    pub(crate) fn focus_notified_pane(
        &mut self,
        locator: PaneViewLocator,
        ctx: &mut ViewContext<Self>,
    ) {
        self.tab_sets.pane_uuid_to_focus = None;
        let hidden_key = self
            .tab_sets
            .hidden_key_of(locator.pane_group_id)
            .or_else(|| {
                self.tab_sets
                    .unloaded_pane_groups
                    .get(&locator.pane_group_id)
                    .map(String::as_str)
            })
            .map(ToOwned::to_owned);
        let Some(key) = hidden_key else {
            // Not for a pane that's gone, like one of a thread restored since its unload
            let is_shown = self
                .tabs
                .iter()
                .any(|tab| tab.pane_group.id() == locator.pane_group_id);
            if is_shown && let Some(key) = self.tab_sets.shown_key.clone() {
                open_thread_in_host(&key);
            }
            // The latest click wins over an earlier one for a hidden thread
            self.tab_sets.pane_to_focus = None;
            self.focus_pane(locator, ctx);
            return;
        };
        if open_thread_in_host(&key) {
            self.tab_sets.pane_to_focus = Some((key, locator));
        }
    }

    /// Opens an unloaded thread's tabs in the empty shown set. Its panes connect with their saved
    /// ids, so the host's daemon gives them back their shells, and start with `blocks`, their
    /// output from before the latest prompt.
    fn restore_tab_set(
        &mut self,
        snapshot: &TabSetSnapshot,
        blocks: BlockLists,
        ctx: &mut ViewContext<Self>,
    ) {
        self.restore_tabs(&snapshot.tabs, &snapshot.tab_groups, Arc::new(blocks), ctx);
        // Only the index: the caller's `activate_tab` updates the state `set_active_tab_index`
        // would, so this can't be called on its own
        if !self.tabs.is_empty() {
            self.active_tab_index = snapshot.active_tab_index.min(self.tabs.len() - 1);
        }
    }

    /// Keeps a hidden thread's tabs as a snapshot and drops its views and sockets. Its shells keep
    /// running in the host's daemon, and showing the thread again restores them by pane id.
    fn unload_tab_set(&mut self, key: String, ctx: &mut ViewContext<Self>) {
        let Some(set) = self.tab_sets.hidden.remove(&key) else {
            return;
        };
        // Only terminal panes, as a reload restores them. A Settings pane restored from here
        // would be the window's second
        if let Some(snapshot) = host_layout::terminal_tabs(&set.snapshot(ctx)) {
            self.tab_sets.unloaded.insert(key.clone(), snapshot);
            // Kept as long as the snapshot, which showing the thread removes
            for tab in &set.tabs {
                self.tab_sets
                    .unloaded_pane_groups
                    .insert(tab.pane_group.id(), key.clone());
            }
        }
        // Includes panes closed while their close can be undone, before the discard below
        // removes them from their pane groups
        let terminal_managers: Vec<_> = set
            .tabs
            .iter()
            .flat_map(|tab| tab.pane_group.as_ref(ctx).terminal_managers(ctx))
            .collect();
        // The thread's closed tabs and panes can't be reopened once it's unloaded. Discarding
        // them first ends their shells before their sockets close
        UndoCloseStack::handle(ctx).update(ctx, |stack, ctx| stack.discard_tab_set(&key, ctx));
        for terminal_manager in terminal_managers {
            terminal_manager.update(ctx, |terminal_manager, ctx| {
                terminal_manager.disconnect(ctx)
            });
        }
        // Not a `Closed` detach, which would end the shells
        let working_directories_model = self.working_directories_model.clone();
        for tab in &set.tabs {
            tab.pane_group.update(ctx, |pane_group, ctx| {
                pane_group.detach_panes_for_close(&working_directories_model, ctx);
            });
        }
    }

    /// Closes the hidden set's panes whose shells ended with their thread, with no undo entries. A
    /// tab goes once all its panes do, and the set once all its tabs do.
    fn prune_thread_closed_panes(&mut self, key: &str, ctx: &mut ViewContext<Self>) {
        let Some(set) = self.tab_sets.hidden.get(key) else {
            return;
        };
        let dead_panes: Vec<_> = set
            .tabs
            .iter()
            .flat_map(|tab| {
                let pane_group = tab.pane_group.as_ref(ctx);
                pane_group
                    .terminal_pane_ids()
                    // Left to the undo stack, and `close_hidden_pane` counts only visible panes
                    .filter(|pane_id| !pane_group.is_pane_hidden_for_close(*pane_id))
                    .filter(|pane_id| {
                        pane_group
                            .terminal_view_from_pane_id(*pane_id, ctx)
                            .is_some_and(|terminal_view| {
                                terminal_view.as_ref(ctx).is_thread_closed()
                            })
                    })
                    .map(|pane_id| PaneViewLocator {
                        pane_group_id: tab.pane_group.id(),
                        pane_id,
                    })
                    .collect::<Vec<_>>()
            })
            .collect();
        for locator in dead_panes {
            self.close_hidden_pane(key, locator, ctx);
        }
    }

    /// Handles a pane whose shell ended because the host closed its thread. A shown pane stays,
    /// with its output and exit banner, until its set is hidden.
    pub(super) fn handle_thread_closed(
        &mut self,
        pane_group: &ViewHandle<PaneGroup>,
        pane_id: PaneId,
        ctx: &mut ViewContext<Self>,
    ) {
        let pane_group_id = pane_group.id();
        let hidden_key = self
            .tab_sets
            .hidden_key_of(pane_group_id)
            .map(ToOwned::to_owned);
        // A closed pane's events stop, so the pane group is shown if it isn't hidden. The host
        // ends every shell of the thread, so its closed tabs and panes can't come back either
        if let Some(key) = hidden_key
            .clone()
            .or_else(|| self.tab_sets.shown_key.clone())
        {
            UndoCloseStack::handle(ctx).update(ctx, |stack, ctx| stack.discard_tab_set(&key, ctx));
        }
        if let Some(key) = hidden_key {
            let locator = PaneViewLocator {
                pane_group_id,
                pane_id,
            };
            self.close_hidden_pane(&key, locator, ctx);
        }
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
            // `handle_thread_closed` handles shown and hidden panes alike
            pane_group::Event::ThreadClosed { .. } => return false,
            // A notification shows, and a click on it asks the host to show its thread
            // (`focus_notified_pane`)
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

/// Asks the host to show the thread `key`. Returns false when the host can't.
#[cfg(all(target_family = "wasm", feature = "remote_tty", not(test)))]
fn open_thread_in_host(key: &str) -> bool {
    crate::platform::wasm::host_threads::open_thread(key)
}

#[cfg(not(any(all(target_family = "wasm", feature = "remote_tty"), test)))]
fn open_thread_in_host(_key: &str) -> bool {
    false
}

#[cfg(test)]
use tests::open_thread_in_host;

#[path = "host_layout.rs"]
pub(crate) mod host_layout;

#[cfg(test)]
#[path = "tab_sets_tests.rs"]
mod tests;
