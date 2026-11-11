//! The Agents panel for embedded (`remote_tty`) builds: recent coding-agent conversations
//! (Claude Code, Codex, Gemini CLI) from anywhere on the machine, as listed by the embedding host
//! (the VS Code panel). A row's info button streams a short AI summary of it from the host; clicking
//! opens it in the host (Claude Code) or resumes it in a new tab (agents that run in a terminal).
//! A conversation gets a blue unread dot when its latest turn finished while you weren't looking:
//! for one running in one of Warp's own tabs, the same dot as that tab in the vertical tabs
//! (clicking it goes to that tab); for one elsewhere (the Claude Code extension, another
//! terminal), the host's state from the agent's session file, which it clears once you open the
//! conversation. The list is reloaded every few seconds so the dots stay current.
//! Right-clicking a row picks where it opens: the host's editor tab (Claude Code's extension) or
//! the agent's CLI resumed in a new Warp tab.

use std::collections::HashMap;
use std::ops::Range;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, Utc};
use pathfinder_geometry::vector::{Vector2F, vec2f};
use warp_core::ui::theme::Fill as ThemeFill;
use warp_util::path::user_friendly_path;
use warpui::r#async::SpawnedFutureHandle;
#[cfg(target_family = "wasm")]
use warpui::r#async::Timer;
use warpui::elements::{
    Border, ChildAnchor, ChildView, ConstrainedBox, Container, CornerRadius, CrossAxisAlignment,
    DispatchEventResult, DropShadow, Element, EventHandler, Fill, Flex, Hoverable,
    MainAxisAlignment, MainAxisSize, MouseInBehavior, MouseStateHandle, OffsetPositioning,
    ParentAnchor, ParentElement, ParentOffsetBounds, Radius, ScrollStateHandle, Scrollable,
    SavePosition, ScrollableElement, ScrollbarWidth, Shrinkable, Stack, Text, UniformList,
    UniformListState,
};
use warpui::platform::Cursor;
use warpui::{
    AppContext, Entity, EntityId, SingletonEntity, TypedActionView, View, ViewContext, ViewHandle,
};

use crate::ai::agent::conversation::ConversationStatus;
use crate::ai::agent_management::AgentNotificationsModel;
use crate::ai::blocklist::CLAUDE_ORANGE;
use crate::appearance::Appearance;
use crate::menu::{Event as MenuEvent, Menu, MenuItem, MenuItemFields};
use crate::terminal::cli_agent::{CLIAgent, GEMINI_BLUE};
use crate::terminal::cli_agent_sessions::{CLIAgentSessionsModel, CLIAgentSessionsModelEvent};
use crate::ui_components::icon_with_status::{IconWithStatusVariant, render_icon_with_status};
use crate::ui_components::icons::Icon;
use crate::util::time_format::format_approx_duration_from_now_utc;
use crate::workspace::header_toolbar_item::HeaderToolbarItemKind;
use crate::workspace::tab_settings::TabSettings;

/// How often the list is reloaded from the host once it's been shown.
#[cfg_attr(not(target_family = "wasm"), allow(dead_code))]
const REFRESH_INTERVAL: Duration = Duration::from_secs(4);
const ICON_SIZE: f32 = 20.;
const ICON_SPACING: f32 = 8.;
const SUMMARY_MAX_WIDTH: f32 = 360.;
const UNREAD_DOT_SIZE: f32 = 8.;
const SUMMARY_BUTTON_SIZE: f32 = 14.;

#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostAgentConversation {
    agent: String,
    id: String,
    title: String,
    cwd: Option<String>,
    /// Milliseconds since the epoch.
    updated_at: f64,
    /// Its latest turn finished after it was last seen, per the host.
    #[serde(default)]
    unread: bool,
    /// `working`, `done` or `idle`, per the host.
    #[serde(default)]
    status: Option<String>,
    /// For a row Warp added for an agent in one of its panes that the host doesn't list.
    #[serde(skip)]
    pane_only: Option<(EntityId, CLIAgent)>,
}

impl HostAgentConversation {
    /// Identifies this version of the conversation, so a summary is redone once it changes.
    fn summary_key(&self) -> String {
        format!("{}:{}:{}", self.agent, self.id, self.updated_at)
    }

    fn updated_at(&self) -> DateTime<Utc> {
        DateTime::from_timestamp_millis(self.updated_at as i64).unwrap_or_default()
    }
}

#[derive(Clone, Default)]
struct Summary {
    text: String,
    error: Option<String>,
}

/// Where a conversation opens.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OpenTarget {
    /// The Warp pane it runs in, else the host's choice (Claude Code: its editor tab).
    Default,
    /// The host's editor tab (the Claude Code extension), even with a Warp pane running it.
    HostEditor,
    /// The agent's CLI, resumed in a new Warp tab.
    Terminal,
}

impl OpenTarget {
    /// The mode the host's `warpPanelOpenAgentConversation` takes.
    #[cfg_attr(not(target_family = "wasm"), allow(dead_code))]
    fn host_mode(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::HostEditor => "editor",
            Self::Terminal => "terminal",
        }
    }
}

#[derive(Clone, Debug)]
pub enum AgentConversationsAction {
    SetHoveredIndex(usize),
    ClearHoveredIndex,
    /// Shows or hides the summary of the row at this index.
    ToggleSummary(usize),
    Open(usize),
    OpenWith(usize, OpenTarget),
    OpenContextMenu { index: usize, position: Vector2F },
    MoveToHost(EntityId),
    /// Moves the conversation's session file to the Trash.
    Trash(usize),
}

pub enum AgentConversationsEvent {
    /// Show the Warp pane this conversation runs in.
    FocusTerminalView(EntityId),
    /// Run this command in a new terminal tab (resumes an agent that runs in a terminal).
    #[cfg_attr(not(target_family = "wasm"), allow(dead_code))]
    RunInNewTab(String),
    /// Move the Claude Code conversation in this Warp pane to the host's extension.
    MoveToHost(EntityId),
}

pub struct AgentConversationsView {
    /// The rows: agents in Warp's panes the host doesn't list, then the host's conversations.
    conversations: Vec<HostAgentConversation>,
    /// The host's list as last loaded.
    host_conversations: Vec<HostAgentConversation>,
    loaded: bool,
    row_states: Vec<MouseStateHandle>,
    summary_button_states: Vec<MouseStateHandle>,
    list_hover: MouseStateHandle,
    list_state: UniformListState,
    scroll_state: ScrollStateHandle,
    hovered_index: Option<usize>,
    summaries: HashMap<String, Summary>,
    /// The row whose summary is shown; only its info button opens it, so it doesn't cover the
    /// view while you move over the list.
    summary_index: Option<usize>,
    /// The host's last answer, to skip redrawing when nothing changed.
    last_json: Option<String>,
    refresh_timer: Option<SpawnedFutureHandle>,
    context_menu: ViewHandle<Menu<AgentConversationsAction>>,
    /// Where the open context menu is, relative to this view.
    context_menu_position: Option<Vector2F>,
    position_id: String,
}

impl AgentConversationsView {
    pub fn new(ctx: &mut ViewContext<Self>) -> Self {
        // Redraw the unread dots as Warp's agent notifications come and go, and reload the list
        // when an agent in a Warp tab starts or changes status (its transcript changed).
        ctx.subscribe_to_model(&AgentNotificationsModel::handle(ctx), |_, _, _, ctx| {
            ctx.notify();
        });
        ctx.subscribe_to_model(&CLIAgentSessionsModel::handle(ctx), |me, _, event, ctx| {
            if !me.loaded {
                return;
            }
            if matches!(
                event,
                CLIAgentSessionsModelEvent::Started { .. }
                    | CLIAgentSessionsModelEvent::StatusChanged { .. }
            ) {
                me.refresh(ctx);
            }
            me.rebuild_rows(ctx);
        });
        let context_menu = ctx.add_typed_action_view(|_| {
            Menu::new()
                .prevent_interaction_with_other_elements()
                .with_drop_shadow()
        });
        ctx.subscribe_to_view(&context_menu, |me, _, event, ctx| {
            if let MenuEvent::Close { .. } = event {
                me.context_menu_position = None;
                ctx.notify();
            }
        });
        Self {
            context_menu,
            context_menu_position: None,
            position_id: format!("agent_conversations_{}", ctx.view_id()),
            conversations: Vec::new(),
            host_conversations: Vec::new(),
            loaded: false,
            row_states: Vec::new(),
            summary_button_states: Vec::new(),
            list_hover: Default::default(),
            list_state: UniformListState::new(),
            scroll_state: Arc::new(Mutex::new(Default::default())),
            hovered_index: None,
            summaries: HashMap::new(),
            summary_index: None,
            last_json: None,
            refresh_timer: None,
        }
    }

    /// Reloads the list from the host, then again every few seconds.
    pub fn refresh(&mut self, ctx: &mut ViewContext<Self>) {
        #[cfg(target_family = "wasm")]
        {
            if let Some(timer) = self.refresh_timer.take() {
                timer.abort();
            }
            ctx.spawn(
                crate::platform::wasm::agent_conversations_from_host(),
                |me, json, ctx| {
                    if json.is_some() && json == me.last_json {
                        me.schedule_refresh(ctx);
                        return;
                    }
                    let conversations = json
                        .as_deref()
                        .and_then(|json| {
                            serde_json::from_str::<Vec<HostAgentConversation>>(json)
                                .inspect_err(|err| log::warn!("Bad agent conversation list: {err}"))
                                .ok()
                        })
                        .unwrap_or_default();
                    me.last_json = json;
                    me.set_conversations(conversations, ctx);
                    me.schedule_refresh(ctx);
                },
            );
        }
        #[cfg(not(target_family = "wasm"))]
        self.set_conversations(Vec::new(), ctx);
    }

    #[cfg(target_family = "wasm")]
    fn schedule_refresh(&mut self, ctx: &mut ViewContext<Self>) {
        self.refresh_timer = Some(ctx.spawn(Timer::after(REFRESH_INTERVAL), |me, _, ctx| {
            me.refresh_timer = None;
            me.refresh(ctx);
        }));
    }

    fn set_conversations(
        &mut self,
        mut conversations: Vec<HostAgentConversation>,
        ctx: &mut ViewContext<Self>,
    ) {
        // A conversation running in a Warp pane that Warp considers seen is seen for the host too.
        let warp_panes = warp_panes(ctx);
        for conversation in &mut conversations {
            let pane = warp_panes
                .iter()
                .find(|pane| pane.matches(&conversation.agent, &conversation.id));
            if conversation.unread && pane.is_some_and(|pane| !pane.unread) {
                conversation.unread = false;
                #[cfg(target_family = "wasm")]
                crate::platform::wasm::agent_conversation_seen_in_host(
                    &conversation.agent,
                    &conversation.id,
                );
            }
        }
        self.host_conversations = conversations;
        self.loaded = true;
        self.rebuild_rows(ctx);
    }

    /// Rebuilds the rows from the host's list and the agents running in Warp's panes.
    fn rebuild_rows(&mut self, ctx: &mut ViewContext<Self>) {
        let now = Utc::now().timestamp_millis() as f64;
        let mut rows: Vec<HostAgentConversation> = warp_panes(ctx)
            .into_iter()
            .filter(|pane| {
                !self
                    .host_conversations
                    .iter()
                    .any(|conversation| pane.matches(&conversation.agent, &conversation.id))
            })
            .map(|pane| HostAgentConversation {
                agent: host_agent_name(pane.agent).unwrap_or_default().to_owned(),
                id: format!("pane:{}", pane.terminal_view_id),
                title: pane.title,
                cwd: pane.cwd,
                updated_at: now,
                unread: false,
                status: None,
                pane_only: Some((pane.terminal_view_id, pane.agent)),
            })
            .collect();
        rows.extend(self.host_conversations.iter().cloned());

        // Keep the hover and the open summary on their conversations when rows move.
        let new_index = |index: Option<usize>| {
            let conversation = self.conversations.get(index?)?;
            rows.iter().position(|row| row.agent == conversation.agent && row.id == conversation.id)
        };
        let hovered_index = new_index(self.hovered_index);
        let summary_index = new_index(self.summary_index);
        self.row_states
            .resize_with(rows.len(), MouseStateHandle::default);
        self.summary_button_states
            .resize_with(rows.len(), MouseStateHandle::default);
        self.conversations = rows;
        self.hovered_index = hovered_index;
        self.summary_index = summary_index;
        ctx.notify();
    }

    fn set_hovered_index(&mut self, index: Option<usize>, ctx: &mut ViewContext<Self>) {
        if self.hovered_index == index {
            return;
        }
        self.hovered_index = index;
        // Leaving the list closes the summary.
        if index.is_none() {
            self.summary_index = None;
        }
        ctx.notify();
    }

    fn toggle_summary(&mut self, index: usize, ctx: &mut ViewContext<Self>) {
        if self.summary_index == Some(index) {
            self.summary_index = None;
        } else {
            self.summary_index = Some(index);
            self.request_summary(index, ctx);
        }
        ctx.notify();
    }

    /// Starts streaming the summary of the conversation at `index` from the host. Finished and
    /// in-progress summaries are kept, so each version of a conversation is summarized once.
    fn request_summary(&mut self, index: usize, ctx: &mut ViewContext<Self>) {
        let Some(conversation) = self.conversations.get(index) else {
            return;
        };
        // The host can only summarize conversations it listed.
        if conversation.pane_only.is_some() {
            return;
        }
        let key = conversation.summary_key();
        if self.summaries.contains_key(&key) {
            return;
        }
        self.summaries.insert(key.clone(), Summary::default());
        ctx.notify();

        #[cfg(target_family = "wasm")]
        {
            use crate::platform::wasm::AgentConversationSummaryUpdate;

            let updates = crate::platform::wasm::agent_conversation_summary_from_host(
                &conversation.agent,
                &conversation.id,
            );
            let item_key = key.clone();
            ctx.spawn_stream_local(
                updates,
                move |me, update, ctx| {
                    let summary = me.summaries.entry(item_key.clone()).or_default();
                    match update {
                        AgentConversationSummaryUpdate::Text(text) => summary.text = text,
                        AgentConversationSummaryUpdate::Error(error) => summary.error = Some(error),
                    }
                    ctx.notify();
                },
                move |me, ctx| {
                    // Forget failed summaries so hovering again retries.
                    if me
                        .summaries
                        .get(&key)
                        .is_some_and(|summary| summary.error.is_some())
                    {
                        me.summaries.remove(&key);
                    }
                    ctx.notify();
                },
            );
        }
    }

    /// The Warp pane this row's agent runs in, if any.
    fn pane_view_id(&self, index: usize, app: &AppContext) -> Option<EntityId> {
        let conversation = self.conversations.get(index)?;
        match conversation.pane_only {
            Some((terminal_view_id, _)) => Some(terminal_view_id),
            None => warp_panes(app)
                .iter()
                .find(|pane| pane.matches(&conversation.agent, &conversation.id))
                .map(|pane| pane.terminal_view_id),
        }
    }

    fn open_context_menu(&mut self, index: usize, position: Vector2F, ctx: &mut ViewContext<Self>) {
        let Some(conversation) = self.conversations.get(index) else {
            return;
        };
        let mut items: Vec<MenuItem<AgentConversationsAction>> = Vec::new();
        let pane_view_id = self.pane_view_id(index, ctx);
        if let Some(terminal_view_id) = pane_view_id {
            items.push(
                MenuItemFields::new("Go to its Warp tab")
                    .with_on_select_action(AgentConversationsAction::OpenWith(
                        index,
                        OpenTarget::Default,
                    ))
                    .into_item(),
            );
            if claude_session_id(terminal_view_id, ctx).is_some() {
                items.push(
                    MenuItemFields::new("Move to Claude Code extension")
                        .with_on_select_action(AgentConversationsAction::MoveToHost(
                            terminal_view_id,
                        ))
                        .into_item(),
                );
            }
        } else if conversation.pane_only.is_none() {
            if conversation.agent == "claude" {
                items.push(
                    MenuItemFields::new("Open in Claude Code extension")
                        .with_on_select_action(AgentConversationsAction::OpenWith(
                            index,
                            OpenTarget::HostEditor,
                        ))
                        .into_item(),
                );
            }
            items.push(
                MenuItemFields::new("Resume in new Warp tab")
                    .with_on_select_action(AgentConversationsAction::OpenWith(
                        index,
                        OpenTarget::Terminal,
                    ))
                    .into_item(),
            );
            // Not while a turn runs: the agent would write the file again.
            if conversation.status.as_deref() != Some("working") {
                items.push(MenuItem::Separator);
                items.push(
                    MenuItemFields::new("Move to Trash")
                        .with_on_select_action(AgentConversationsAction::Trash(index))
                        .into_item(),
                );
            }
        }
        self.set_hovered_index(None, ctx);
        self.summary_index = None;
        self.context_menu_position = Some(position);
        self.context_menu.update(ctx, move |menu, ctx| {
            menu.set_items(items, ctx);
            ctx.notify();
        });
        ctx.notify();
    }

    /// Moves a conversation's session file to the Trash through the host. Its row goes right away;
    /// the next list from the host brings it back if that failed.
    fn trash(&mut self, index: usize, ctx: &mut ViewContext<Self>) {
        self.context_menu_position = None;
        let Some(conversation) = self.conversations.get(index) else {
            return;
        };
        let (agent, id) = (conversation.agent.clone(), conversation.id.clone());
        self.host_conversations
            .retain(|row| !(row.agent == agent && row.id == id));
        self.summary_index = None;
        self.rebuild_rows(ctx);
        #[cfg(target_family = "wasm")]
        ctx.spawn(
            async move {
                crate::platform::wasm::trash_agent_conversation_in_host(&agent, &id).await
            },
            |me, result, ctx| {
                if let Err(error) = result {
                    log::warn!("Couldn't move the conversation to the Trash: {error}");
                }
                me.last_json = None;
                me.refresh(ctx);
            },
        );
        #[cfg(not(target_family = "wasm"))]
        let _ = (agent, id);
    }

    fn open(&mut self, index: usize, target: OpenTarget, ctx: &mut ViewContext<Self>) {
        self.context_menu_position = None;
        let Some(conversation) = self.conversations.get_mut(index) else {
            return;
        };
        // Opening it is seeing it; the host records that too.
        if conversation.unread {
            conversation.unread = false;
            ctx.notify();
        }
        let pane_view_id = self.pane_view_id(index, ctx);
        let conversation = &self.conversations[index];
        if let Some(terminal_view_id) = pane_view_id.filter(|_| target == OpenTarget::Default) {
            ctx.emit(AgentConversationsEvent::FocusTerminalView(terminal_view_id));
            return;
        }
        #[cfg(target_family = "wasm")]
        {
            let agent = conversation.agent.clone();
            let id = conversation.id.clone();
            ctx.spawn(
                async move {
                    crate::platform::wasm::open_agent_conversation_in_host(
                        &agent,
                        &id,
                        target.host_mode(),
                    )
                    .await
                },
                |_, command, ctx| {
                    if let Some(command) = command.filter(|command| !command.is_empty()) {
                        ctx.emit(AgentConversationsEvent::RunInNewTab(command));
                    }
                },
            );
        }
        #[cfg(not(target_family = "wasm"))]
        let _ = (conversation, target, ctx);
    }
}

impl Entity for AgentConversationsView {
    type Event = AgentConversationsEvent;
}

impl TypedActionView for AgentConversationsView {
    type Action = AgentConversationsAction;

    fn handle_action(&mut self, action: &Self::Action, ctx: &mut ViewContext<Self>) {
        match action {
            AgentConversationsAction::SetHoveredIndex(index) => {
                self.set_hovered_index(Some(*index), ctx)
            }
            AgentConversationsAction::ClearHoveredIndex => self.set_hovered_index(None, ctx),
            AgentConversationsAction::ToggleSummary(index) => self.toggle_summary(*index, ctx),
            AgentConversationsAction::Open(index) => self.open(*index, OpenTarget::Default, ctx),
            AgentConversationsAction::OpenWith(index, target) => self.open(*index, *target, ctx),
            AgentConversationsAction::OpenContextMenu { index, position } => {
                self.open_context_menu(*index, *position, ctx)
            }
            AgentConversationsAction::Trash(index) => self.trash(*index, ctx),
            AgentConversationsAction::MoveToHost(terminal_view_id) => {
                self.context_menu_position = None;
                ctx.emit(AgentConversationsEvent::MoveToHost(*terminal_view_id));
                ctx.notify();
            }
        }
    }
}

/// A CLI agent running in one of Warp's panes.
struct WarpPane {
    terminal_view_id: EntityId,
    agent: CLIAgent,
    /// The agent's conversation id, when its plugin reports one (e.g. Warp's Claude Code plugin).
    session_id: Option<String>,
    /// Only for plugin-backed sessions, like the vertical tabs.
    status: Option<ConversationStatus>,
    unread: bool,
    title: String,
    cwd: Option<String>,
}

impl WarpPane {
    /// Whether this pane runs the host's conversation `agent`/`id`.
    fn matches(&self, agent: &str, id: &str) -> bool {
        host_agent_name(self.agent) == Some(agent) && self.session_id.as_deref() == Some(id)
    }
}

/// The host's name for a CLI agent, as in `HostAgentConversation::agent`.
/// The id of the Claude Code conversation running in this terminal view, when Warp's Claude Code
/// plugin reports one: what moving it to the host's Claude Code extension needs.
pub(crate) fn claude_session_id(terminal_view_id: EntityId, app: &AppContext) -> Option<String> {
    let session = CLIAgentSessionsModel::as_ref(app).session(terminal_view_id)?;
    if !matches!(session.agent, CLIAgent::Claude) {
        return None;
    }
    session
        .session_context
        .session_id
        .clone()
        .filter(|id| !id.is_empty())
}

fn host_agent_name(agent: CLIAgent) -> Option<&'static str> {
    match agent {
        CLIAgent::Claude => Some("claude"),
        CLIAgent::Codex => Some("codex"),
        CLIAgent::Gemini => Some("gemini"),
        _ => None,
    }
}

fn cli_agent_from_host_name(agent: &str) -> Option<CLIAgent> {
    match agent {
        "claude" => Some(CLIAgent::Claude),
        "codex" => Some(CLIAgent::Codex),
        "gemini" => Some(CLIAgent::Gemini),
        _ => None,
    }
}

/// The CLI agents running in Warp's panes, oldest pane first.
fn warp_panes(app: &AppContext) -> Vec<WarpPane> {
    let notifications = AgentNotificationsModel::as_ref(app).notifications();
    let mut panes: Vec<WarpPane> = CLIAgentSessionsModel::as_ref(app)
        .sessions()
        .filter(|(_, session)| !matches!(session.agent, CLIAgent::Unknown))
        .map(|(terminal_view_id, session)| {
            let context = &session.session_context;
            WarpPane {
                terminal_view_id,
                agent: session.agent,
                session_id: context.session_id.clone(),
                status: (session.listener.is_some() && session.supports_rich_status())
                    .then(|| session.status.to_conversation_status()),
                unread: notifications.has_unread_for_terminal_view(terminal_view_id),
                title: context
                    .query
                    .clone()
                    .filter(|query| !query.is_empty())
                    .unwrap_or_else(|| format!("{} in a Warp tab", session.agent.display_name())),
                cwd: context.cwd.clone(),
            }
        })
        .collect();
    panes.sort_by_key(|pane| pane.terminal_view_id);
    panes
}

/// The status a row shows: the pane's when the conversation runs in a Warp pane, else the host's.
fn row_status(
    conversation: &HostAgentConversation,
    pane: Option<&WarpPane>,
) -> Option<ConversationStatus> {
    if let Some(pane) = pane {
        return pane.status.clone();
    }
    match conversation.status.as_deref() {
        Some("working") => Some(ConversationStatus::InProgress),
        Some("done") => Some(ConversationStatus::Success),
        _ => None,
    }
}

/// The agent's logo and the color to draw it in.
fn agent_icon(agent: &str, appearance: &Appearance) -> (Icon, ThemeFill) {
    let theme = appearance.theme();
    match agent {
        "claude" => (Icon::ClaudeLogo, ThemeFill::Solid(CLAUDE_ORANGE)),
        "gemini" => (Icon::GeminiLogo, ThemeFill::Solid(GEMINI_BLUE)),
        // OpenAI's brand color is black, which disappears on dark themes.
        "codex" => (Icon::OpenAILogo, theme.main_text_color(theme.background())),
        _ => (Icon::Stars, theme.sub_text_color(theme.background())),
    }
}

fn render_summary_popover(summary: &Summary, appearance: &Appearance) -> Box<dyn Element> {
    let theme = appearance.theme();
    let (text, color) = match (&summary.error, summary.text.is_empty()) {
        (Some(error), _) => (
            format!("Couldn't summarize: {error}"),
            theme.sub_text_color(theme.background()),
        ),
        (None, true) => (
            "Summarizing…".to_owned(),
            theme.sub_text_color(theme.background()),
        ),
        (None, false) => (
            summary.text.clone(),
            theme.main_text_color(theme.background()),
        ),
    };
    // The summary is a sentence or two followed by "- " bullet points; give each its own line
    // and the bullets a hanging "•".
    let line = |text: &str| {
        Text::new(
            text.to_owned(),
            appearance.ui_font_family(),
            appearance.ui_font_size(),
        )
        .with_color(color.into())
        .finish()
    };
    let mut lines = Flex::column()
        .with_cross_axis_alignment(CrossAxisAlignment::Start)
        .with_spacing(4.);
    for text in text.lines().map(str::trim).filter(|text| !text.is_empty()) {
        let bullet = ["- ", "* ", "• "]
            .iter()
            .find_map(|marker| text.strip_prefix(marker));
        lines.add_child(match bullet {
            Some(item) => Flex::row()
                .with_cross_axis_alignment(CrossAxisAlignment::Start)
                .with_spacing(6.)
                .with_child(line("•"))
                .with_child(Shrinkable::new(1.0, line(item.trim_start())).finish())
                .finish(),
            None => line(text),
        });
    }
    Container::new(
        ConstrainedBox::new(lines.finish())
            .with_max_width(SUMMARY_MAX_WIDTH)
            .finish(),
    )
    .with_uniform_padding(10.)
    .with_background(theme.surface_2())
    .with_border(Border::all(1.).with_border_fill(theme.outline()))
    .with_corner_radius(CornerRadius::with_all(Radius::Pixels(6.)))
    .with_drop_shadow(DropShadow::default())
    .finish()
}

fn render_row(
    conversation: &HostAgentConversation,
    index: usize,
    is_hovered: bool,
    summary: Option<&Summary>,
    summary_open: bool,
    summary_button_state: MouseStateHandle,
    popover_opens_right: bool,
    unread: bool,
    status: Option<ConversationStatus>,
    mouse_state: MouseStateHandle,
    position_id: String,
    app: &AppContext,
) -> Box<dyn Element> {
    let appearance = Appearance::as_ref(app);
    let theme = appearance.theme();
    let font_family = appearance.ui_font_family();
    let font_size = appearance.ui_font_size();

    // The agent's icon with its status badge (in progress, done, needs input), as in the
    // vertical tabs.
    let agent = conversation
        .pane_only
        .map(|(_, agent)| agent)
        .or_else(|| cli_agent_from_host_name(&conversation.agent));
    let icon = match agent {
        Some(agent) => render_icon_with_status(
            IconWithStatusVariant::CLIAgent {
                agent,
                status,
                is_ambient: false,
            },
            ICON_SIZE,
            0.,
            theme,
            theme.background(),
        ),
        None => {
            let (icon, icon_color) = agent_icon(&conversation.agent, appearance);
            ConstrainedBox::new(icon.to_warpui_icon(icon_color).finish())
                .with_width(ICON_SIZE)
                .with_height(ICON_SIZE)
                .finish()
        }
    };
    let title = Text::new_inline(conversation.title.clone(), font_family, font_size + 1.)
        .with_color(theme.main_text_color(theme.background()).into())
        .finish();
    let mut title_row = Flex::row()
        .with_cross_axis_alignment(CrossAxisAlignment::Center)
        .with_spacing(ICON_SPACING)
        .with_child(icon)
        .with_child(Shrinkable::new(1.0, title).finish());
    if unread {
        title_row.add_child(
            ConstrainedBox::new(Icon::CircleFilled.to_warpui_icon(theme.accent()).finish())
                .with_width(UNREAD_DOT_SIZE)
                .with_height(UNREAD_DOT_SIZE)
                .finish(),
        );
    }
    // The summary sits behind this button so it doesn't cover the view on every hover. The host
    // can only summarize conversations it listed.
    if (is_hovered || summary_open) && conversation.pane_only.is_none() {
        let color = if summary_open {
            theme.accent().into()
        } else {
            theme.sub_text_color(theme.background())
        };
        let button = Hoverable::new(summary_button_state, move |state| {
            let color = if state.is_hovered() {
                theme.main_text_color(theme.background())
            } else {
                color
            };
            ConstrainedBox::new(Icon::Info.to_warpui_icon(color).finish())
                .with_width(SUMMARY_BUTTON_SIZE)
                .with_height(SUMMARY_BUTTON_SIZE)
                .finish()
        })
        .with_cursor(Cursor::PointingHand)
        .on_click(move |ctx, _, _| {
            ctx.dispatch_typed_action(AgentConversationsAction::ToggleSummary(index));
        })
        .finish();
        title_row.add_child(button);
    }
    let title_row = title_row.finish();

    let home_dir = dirs::home_dir().and_then(|path| path.to_str().map(String::from));
    let cwd = conversation
        .cwd
        .as_deref()
        .map(|cwd| user_friendly_path(cwd, home_dir.as_deref()).into_owned())
        .unwrap_or_default();
    let sub_color = theme.sub_text_color(theme.background());
    let bottom_row = Container::new(
        Flex::row()
            .with_main_axis_size(MainAxisSize::Max)
            .with_main_axis_alignment(MainAxisAlignment::SpaceBetween)
            .with_cross_axis_alignment(CrossAxisAlignment::End)
            .with_child(
                Shrinkable::new(
                    1.0,
                    Text::new_inline(cwd, font_family, font_size - 1.)
                        .with_color(sub_color.into())
                        .finish(),
                )
                .finish(),
            )
            .with_child(
                Text::new_inline(
                    format_approx_duration_from_now_utc(conversation.updated_at()),
                    font_family,
                    font_size - 2.,
                )
                .with_color(sub_color.into())
                .finish(),
            )
            .finish(),
    )
    .with_padding_left(ICON_SIZE + ICON_SPACING)
    .finish();

    let content = Flex::column()
        .with_cross_axis_alignment(CrossAxisAlignment::Stretch)
        .with_spacing(2.)
        .with_child(title_row)
        .with_child(bottom_row)
        .finish();

    let popover = summary
        .filter(|_| summary_open)
        .map(|summary| render_summary_popover(summary, appearance));
    let row = Hoverable::new(mouse_state, move |_| {
        let mut container = Container::new(content)
            .with_horizontal_padding(12.)
            .with_vertical_padding(6.);
        if is_hovered {
            container = container.with_background(theme.surface_overlay_1());
        }
        let mut stack = Stack::new().with_child(container.finish());
        if let Some(popover) = popover {
            let (parent_anchor, child_anchor, offset_x) = if popover_opens_right {
                (ParentAnchor::MiddleRight, ChildAnchor::MiddleLeft, 4.)
            } else {
                (ParentAnchor::MiddleLeft, ChildAnchor::MiddleRight, -4.)
            };
            stack.add_positioned_overlay_child(
                popover,
                OffsetPositioning::offset_from_parent(
                    vec2f(offset_x, 0.),
                    ParentOffsetBounds::WindowByPosition,
                    parent_anchor,
                    child_anchor,
                ),
            );
        }
        stack.finish()
    })
    .with_cursor(Cursor::PointingHand)
    // A click on the summary button doesn't also open the conversation.
    .with_defer_events_to_children()
    .on_click(move |ctx, _, _| {
        ctx.dispatch_typed_action(AgentConversationsAction::Open(index));
    })
    .on_right_click(move |ctx, _, position| {
        let Some(bounds) = ctx.element_position_by_id(&position_id) else {
            return;
        };
        ctx.dispatch_typed_action(AgentConversationsAction::OpenContextMenu {
            index,
            position: position - bounds.origin(),
        });
    })
    .finish();

    EventHandler::new(row)
        .on_mouse_in(
            move |ctx, _, _| {
                ctx.dispatch_typed_action(AgentConversationsAction::SetHoveredIndex(index));
                DispatchEventResult::PropagateToParent
            },
            Some(MouseInBehavior {
                fire_on_synthetic_events: false,
                fire_when_covered: false,
            }),
        )
        .finish()
}

impl View for AgentConversationsView {
    fn ui_name() -> &'static str {
        "AgentConversationsView"
    }

    fn render(&self, app: &AppContext) -> Box<dyn Element> {
        let appearance = Appearance::as_ref(app);
        let theme = appearance.theme();

        if self.conversations.is_empty() {
            let message = if self.loaded {
                "No recent Claude Code, Codex or Gemini CLI conversations."
            } else {
                "Loading…"
            };
            return Container::new(
                Text::new(
                    message,
                    appearance.ui_font_family(),
                    appearance.ui_font_size(),
                )
                .with_color(theme.sub_text_color(theme.background()).into())
                .finish(),
            )
            .with_horizontal_padding(12.)
            .with_vertical_padding(8.)
            .finish();
        }

        // Open the summary towards the middle of the window.
        let popover_opens_right = TabSettings::as_ref(app)
            .header_toolbar_chip_selection
            .left_items()
            .contains(&HeaderToolbarItemKind::ToolsPanel);
        // Rows are built when the list asks for them: it renders one row on its own first to
        // measure the row height, so pre-built rows that can only be taken once lose the first.
        let states: Vec<(bool, Option<ConversationStatus>)> = {
            let warp_panes = warp_panes(app);
            self.conversations
                .iter()
                .map(|conversation| {
                    let pane = warp_panes.iter().find(|pane| match conversation.pane_only {
                        Some((terminal_view_id, _)) => pane.terminal_view_id == terminal_view_id,
                        None => pane.matches(&conversation.agent, &conversation.id),
                    });
                    // Warp tracks the ones in its own panes; the host the rest.
                    let unread = pane.map_or(conversation.unread, |pane| pane.unread);
                    (unread, row_status(conversation, pane))
                })
                .collect()
        };
        let conversations = self.conversations.clone();
        let open_summary = self
            .summary_index
            .and_then(|index| self.conversations.get(index))
            .and_then(|conversation| self.summaries.get(&conversation.summary_key()))
            .cloned();
        let hovered_index = self.hovered_index;
        let summary_index = self.summary_index;
        let row_states = self.row_states.clone();
        let summary_button_states = self.summary_button_states.clone();
        let position_id = self.position_id.clone();
        let list = UniformList::new(
            self.list_state.clone(),
            self.conversations.len(),
            move |range: Range<usize>, app: &AppContext| {
                range
                    .filter_map(|index| {
                        let conversation = conversations.get(index)?;
                        let is_hovered = hovered_index == Some(index);
                        let summary_open = summary_index == Some(index);
                        Some(render_row(
                            conversation,
                            index,
                            is_hovered,
                            open_summary.as_ref().filter(|_| summary_open),
                            summary_open,
                            summary_button_states[index].clone(),
                            popover_opens_right,
                            states[index].0,
                            states[index].1.clone(),
                            row_states[index].clone(),
                            position_id.clone(),
                            app,
                        ))
                    })
                    .collect::<Vec<_>>()
                    .into_iter()
            },
        )
        .finish_scrollable();

        let scrollable = Scrollable::vertical(
            self.scroll_state.clone(),
            list,
            ScrollbarWidth::Auto,
            theme.nonactive_ui_detail().into(),
            theme.active_ui_detail().into(),
            Fill::None,
        )
        .with_overlayed_scrollbar()
        .finish();

        let list = Hoverable::new(self.list_hover.clone(), move |_| scrollable)
            .on_hover(|is_hovered, ctx, _, _| {
                if !is_hovered {
                    ctx.dispatch_typed_action(AgentConversationsAction::ClearHoveredIndex);
                }
            })
            .with_skip_synthetic_hover_out()
            .finish();
        let mut stack = Stack::new().with_child(SavePosition::new(list, &self.position_id).finish());
        if let Some(position) = self.context_menu_position {
            stack.add_positioned_overlay_child(
                ChildView::new(&self.context_menu).finish(),
                OffsetPositioning::offset_from_parent(
                    position,
                    ParentOffsetBounds::WindowByPosition,
                    ParentAnchor::TopLeft,
                    ChildAnchor::TopLeft,
                ),
            );
        }
        stack.finish()
    }
}
