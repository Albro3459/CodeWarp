//! The layout file a web host keeps for each page: every thread's tabs in `groups`, and the shown
//! thread's tabs also in `windows`, the only part older builds read.
#![cfg_attr(
    not(all(target_family = "wasm", feature = "remote_tty")),
    allow(dead_code)
)]

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

use super::{SavedTabSets, StartupTabSets, TabSetSnapshot};
use crate::ai::blocklist::SerializedBlockListItem;
use crate::app_state::{
    AppState, BranchSnapshot, LeafContents, LeafSnapshot, PaneFlex, PaneNodeSnapshot, PaneUuid,
    SplitDirection, TabSnapshot, TerminalPaneSnapshot, WindowSnapshot,
};
use crate::tab::SelectedTabColor;

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Session {
    windows: Vec<Window>,
    active_window_index: Option<usize>,
    /// Sorted so an unchanged layout serializes the same and isn't sent again.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    groups: BTreeMap<String, Group>,
    /// The shown thread. The host replaces it with its current thread before startup.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    active_group: Option<String>,
}

#[derive(Serialize, Deserialize, PartialEq)]
struct Group {
    #[serde(flatten)]
    window: Window,
    /// Set for threads saved with no live tabs. Startup unloads every thread but the shown one,
    /// so it's only read by the host.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    unloaded: bool,
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Window {
    tabs: Vec<Tab>,
    active_tab_index: usize,
    #[serde(default)]
    vertical_tabs_panel_open: bool,
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Tab {
    custom_title: Option<String>,
    #[serde(default)]
    selected_color: SelectedTabColor,
    #[serde(default)]
    pinned: bool,
    root: Node,
}

/// A pane tree node; only terminal panes are kept (others reopen from VS Code itself).
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Node {
    Branch {
        vertical: bool,
        children: Vec<Child>,
    },
    Terminal {
        /// The pane's id in hex; its blocks are stored under it.
        uuid: String,
        cwd: Option<String>,
        #[serde(default)]
        is_focused: bool,
        #[serde(default)]
        is_active: bool,
        #[serde(default)]
        custom_vertical_tabs_title: Option<String>,
    },
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
struct Child {
    flex: f32,
    node: Node,
}

#[derive(Deserialize)]
struct Stored<'a> {
    session: Session,
    #[serde(borrow, default)]
    blocks: RawBlockLists<'a>,
}

/// The host's `{ "<pane hex>": [block, ...] }`, oldest first, each block left unparsed.
type RawBlockLists<'a> = HashMap<String, Vec<&'a RawValue>>;

/// Restored panes' earlier blocks, by pane id.
pub(crate) type BlockLists = HashMap<PaneUuid, Vec<SerializedBlockListItem>>;

/// What a saved layout brings back at startup.
pub(crate) struct Loaded {
    /// The shown thread's tabs. None when it starts with one new tab.
    pub app_state: Option<AppState>,
    /// None when the file names no shown thread, as from hosts without threads.
    pub tab_sets: Option<StartupTabSets>,
}

/// Reads the host's `{ session, blocks }`. The shown thread is `activeGroup`, and every other
/// group comes back unloaded. A file with no groups, from builds before threads, gives its tabs
/// to the shown thread.
pub(crate) fn load(json: &str) -> serde_json::Result<Loaded> {
    let stored: Stored = serde_json::from_str(json)?;
    let block_lists = parse_block_lists(stored.blocks);
    let Session {
        windows,
        active_window_index,
        mut groups,
        active_group,
    } = stored.session;
    let (windows, tab_sets) = match active_group {
        None => (windows, None),
        Some(shown_key) if groups.is_empty() => (
            windows,
            Some(StartupTabSets {
                shown_key,
                unloaded: HashMap::new(),
            }),
        ),
        // `windows` holds the thread shown at the last save, which may not be this one
        Some(shown_key) => {
            let shown = groups.remove(&shown_key).map(|group| group.window);
            let unloaded = groups
                .into_iter()
                .filter_map(|(key, group)| Some((key, tab_set_snapshot(group.window)?)))
                .collect();
            (
                shown.into_iter().collect(),
                Some(StartupTabSets {
                    shown_key,
                    unloaded,
                }),
            )
        }
    };
    let windows: Vec<WindowSnapshot> = windows.into_iter().filter_map(window_snapshot).collect();
    let app_state = (!windows.is_empty()).then(|| AppState {
        active_window_index: active_window_index.filter(|index| *index < windows.len()),
        windows,
        block_lists: Arc::new(block_lists),
        running_mcp_servers: Vec::new(),
    });
    Ok(Loaded {
        app_state,
        tab_sets,
    })
}

/// Reads the blocks the host hands over with an unloaded thread, in the same form as at startup.
pub(crate) fn block_lists(json: &str) -> serde_json::Result<BlockLists> {
    Ok(parse_block_lists(serde_json::from_str(json)?))
}

/// Skips blocks that don't parse, as from another Warp build. At startup, one would otherwise
/// lose every thread's tabs, and the next save would write over them.
fn parse_block_lists(blocks: RawBlockLists) -> BlockLists {
    blocks
        .into_iter()
        .filter_map(|(uuid, blocks)| {
            let uuid = hex::decode(uuid).ok()?;
            let items = blocks
                .into_iter()
                .filter_map(|block| match serde_json::from_str(block.get()) {
                    Ok(block) => Some(SerializedBlockListItem::Command {
                        block: Box::new(block),
                    }),
                    Err(err) => {
                        log::warn!("Skipping an unreadable saved block: {err}");
                        None
                    }
                })
                .collect();
            Some((PaneUuid(uuid), items))
        })
        .collect()
}

/// The layout to send the host, or None when there's nothing to restore: e.g. the page is still
/// starting, or every tab was closed (then the panel opens a fresh tab anyway).
pub(crate) fn to_json(app_state: &AppState, tab_sets: Option<&SavedTabSets>) -> Option<String> {
    let windows: Vec<Window> = app_state.windows.iter().filter_map(window).collect();
    let mut groups = BTreeMap::new();
    let active_group = tab_sets.map(|tab_sets| {
        let vertical_tabs_panel_open = windows
            .first()
            .is_some_and(|window| window.vertical_tabs_panel_open);
        if let Some(shown) = windows.first() {
            groups.insert(
                tab_sets.shown_key.clone(),
                Group {
                    window: shown.clone(),
                    unloaded: false,
                },
            );
        }
        for set in &tab_sets.hidden {
            let snapshot = &set.snapshot;
            if let Some(window) = window_from_tabs(
                &snapshot.tabs,
                snapshot.active_tab_index,
                vertical_tabs_panel_open,
            ) {
                groups.insert(
                    set.key.clone(),
                    Group {
                        window,
                        unloaded: set.is_unloaded,
                    },
                );
            }
        }
        tab_sets.shown_key.clone()
    });
    if windows.is_empty() && groups.is_empty() {
        return None;
    }
    serde_json::to_string(&Session {
        windows,
        active_window_index: app_state.active_window_index,
        groups,
        active_group,
    })
    .ok()
}

/// The tabs as a reload brings them back: terminal panes only, without tab groups. None when no
/// tab has a terminal.
pub(crate) fn terminal_tabs(snapshot: &TabSetSnapshot) -> Option<TabSetSnapshot> {
    let window = window_from_tabs(
        &snapshot.tabs,
        snapshot.active_tab_index,
        false, /* vertical_tabs_panel_open */
    )?;
    tab_set_snapshot(window)
}

fn window(snapshot: &WindowSnapshot) -> Option<Window> {
    if snapshot.quake_mode {
        return None;
    }
    window_from_tabs(
        &snapshot.tabs,
        snapshot.active_tab_index,
        snapshot.vertical_tabs_panel_open,
    )
}

fn window_from_tabs(
    snapshots: &[TabSnapshot],
    active_tab_index: usize,
    vertical_tabs_panel_open: bool,
) -> Option<Window> {
    let mut kept_active_tab_index = active_tab_index;
    let mut tabs = Vec::new();
    for (index, tab) in snapshots.iter().enumerate() {
        match self::tab(tab) {
            Some(tab) => tabs.push(tab),
            None if index < active_tab_index => kept_active_tab_index -= 1,
            None => {}
        }
    }
    if tabs.is_empty() {
        return None;
    }
    Some(Window {
        active_tab_index: kept_active_tab_index.min(tabs.len() - 1),
        tabs,
        vertical_tabs_panel_open,
    })
}

fn tab(snapshot: &TabSnapshot) -> Option<Tab> {
    Some(Tab {
        custom_title: snapshot.custom_title.clone(),
        selected_color: snapshot.selected_color,
        pinned: snapshot.pinned,
        root: node(&snapshot.root)?,
    })
}

fn node(snapshot: &PaneNodeSnapshot) -> Option<Node> {
    match snapshot {
        PaneNodeSnapshot::Branch(BranchSnapshot {
            direction,
            children,
        }) => {
            let mut children: Vec<Child> = children
                .iter()
                .filter_map(|(flex, child)| {
                    Some(Child {
                        flex: flex.0,
                        node: node(child)?,
                    })
                })
                .collect();
            match children.len() {
                0 => None,
                1 => children.pop().map(|child| child.node),
                _ => Some(Node::Branch {
                    vertical: *direction == SplitDirection::Vertical,
                    children,
                }),
            }
        }
        PaneNodeSnapshot::Leaf(LeafSnapshot {
            is_focused,
            custom_vertical_tabs_title,
            contents: LeafContents::Terminal(terminal),
        }) => Some(Node::Terminal {
            uuid: hex::encode(&terminal.uuid),
            cwd: terminal.cwd.clone(),
            is_focused: *is_focused,
            is_active: terminal.is_active,
            custom_vertical_tabs_title: custom_vertical_tabs_title.clone(),
        }),
        PaneNodeSnapshot::Leaf(_) => None,
    }
}

fn window_snapshot(window: Window) -> Option<WindowSnapshot> {
    let vertical_tabs_panel_open = window.vertical_tabs_panel_open;
    let TabSetSnapshot {
        tabs,
        active_tab_index,
        tab_groups,
    } = tab_set_snapshot(window)?;
    Some(WindowSnapshot {
        tabs,
        active_tab_index,
        team_uid: None,
        bounds: None,
        fullscreen_state: Default::default(),
        quake_mode: false,
        universal_search_width: None,
        warp_ai_width: None,
        voltron_width: None,
        warp_drive_index_width: None,
        left_panel_open: false,
        vertical_tabs_panel_open,
        left_panel_width: None,
        right_panel_width: None,
        agent_management_filters: None,
        tab_groups,
    })
}

fn tab_set_snapshot(window: Window) -> Option<TabSetSnapshot> {
    let tabs: Vec<TabSnapshot> = window.tabs.into_iter().filter_map(tab_snapshot).collect();
    if tabs.is_empty() {
        return None;
    }
    Some(TabSetSnapshot {
        active_tab_index: window.active_tab_index.min(tabs.len() - 1),
        tabs,
        tab_groups: Vec::new(),
    })
}

fn tab_snapshot(tab: Tab) -> Option<TabSnapshot> {
    Some(TabSnapshot {
        custom_title: tab.custom_title,
        root: node_snapshot(tab.root)?,
        default_directory_color: None,
        selected_color: tab.selected_color,
        left_panel: None,
        right_panel: None,
        group_id: None,
        pinned: tab.pinned,
    })
}

fn node_snapshot(node: Node) -> Option<PaneNodeSnapshot> {
    match node {
        Node::Branch { vertical, children } => {
            let children: Vec<(PaneFlex, PaneNodeSnapshot)> = children
                .into_iter()
                .filter_map(|child| Some((PaneFlex(child.flex), node_snapshot(child.node)?)))
                .collect();
            if children.is_empty() {
                return None;
            }
            Some(PaneNodeSnapshot::Branch(BranchSnapshot {
                direction: if vertical {
                    SplitDirection::Vertical
                } else {
                    SplitDirection::Horizontal
                },
                children,
            }))
        }
        Node::Terminal {
            uuid,
            cwd,
            is_focused,
            is_active,
            custom_vertical_tabs_title,
        } => Some(PaneNodeSnapshot::Leaf(LeafSnapshot {
            is_focused,
            custom_vertical_tabs_title,
            contents: LeafContents::Terminal(TerminalPaneSnapshot {
                uuid: hex::decode(uuid).ok()?,
                cwd,
                shell_launch_data: None,
                is_active,
                is_read_only: false,
                input_config: None,
                llm_model_override: None,
                active_profile_id: None,
                conversation_ids_to_restore: Vec::new(),
                active_conversation_id: None,
            }),
        })),
    }
}
