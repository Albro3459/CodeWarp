//! The Agents panel for embedded (`remote_tty`) builds: recent coding-agent conversations
//! (Claude Code, Codex, Gemini CLI) from anywhere on the machine, as listed by the embedding host
//! (the VS Code panel). Hovering a row streams a short AI summary of it from the host; clicking
//! opens it in the host (Claude Code) or resumes it in a new tab (agents that run in a terminal).
//! A conversation gets a blue unread dot when its latest turn finished while you weren't looking:
//! for one running in one of Warp's own tabs, the same dot as that tab in the vertical tabs
//! (clicking it goes to that tab); for one elsewhere (the Claude Code extension, another
//! terminal), the host's state from the agent's session file, which it clears once you open the
//! conversation. The list is reloaded every few seconds so the dots stay current.

use std::collections::HashMap;
use std::ops::Range;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, Utc};
use pathfinder_geometry::vector::vec2f;
use warp_core::ui::theme::Fill as ThemeFill;
use warp_util::path::user_friendly_path;
use warpui::r#async::{SpawnedFutureHandle, Timer};
use warpui::elements::{
    Border, ChildAnchor, ConstrainedBox, Container, CornerRadius, CrossAxisAlignment,
    DispatchEventResult, DropShadow, Element, EventHandler, Fill, Flex, Hoverable,
    MainAxisAlignment, MainAxisSize, MouseInBehavior, MouseStateHandle, OffsetPositioning,
    ParentAnchor, ParentElement, ParentOffsetBounds, Radius, ScrollStateHandle, Scrollable,
    ScrollableElement, ScrollbarWidth, Shrinkable, Stack, Text, UniformList, UniformListState,
};
use warpui::platform::Cursor;
use warpui::{AppContext, Entity, EntityId, SingletonEntity, TypedActionView, View, ViewContext};

use crate::ai::agent_management::AgentNotificationsModel;
use crate::ai::blocklist::CLAUDE_ORANGE;
use crate::appearance::Appearance;
use crate::terminal::cli_agent::{CLIAgent, GEMINI_BLUE};
use crate::terminal::cli_agent_sessions::{CLIAgentSessionsModel, CLIAgentSessionsModelEvent};
use crate::ui_components::icons::Icon;
use crate::util::time_format::format_approx_duration_from_now_utc;
use crate::workspace::header_toolbar_item::HeaderToolbarItemKind;
use crate::workspace::tab_settings::TabSettings;

/// How long the pointer has to rest on a row before its summary is requested, so sweeping over
/// the list doesn't start a request per row.
const SUMMARY_HOVER_DELAY: Duration = Duration::from_millis(450);
/// How often the list is reloaded from the host once it's been shown.
#[cfg_attr(not(target_family = "wasm"), allow(dead_code))]
const REFRESH_INTERVAL: Duration = Duration::from_secs(4);
const ICON_SIZE: f32 = 16.;
const ICON_SPACING: f32 = 8.;
const SUMMARY_MAX_WIDTH: f32 = 360.;
const UNREAD_DOT_SIZE: f32 = 8.;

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

#[derive(Clone, Debug)]
pub enum AgentConversationsAction {
    SetHoveredIndex(usize),
    ClearHoveredIndex,
    Open(usize),
}

pub enum AgentConversationsEvent {
    /// Show the Warp pane this conversation runs in.
    FocusTerminalView(EntityId),
    /// Run this command in a new terminal tab (resumes an agent that runs in a terminal).
    #[cfg_attr(not(target_family = "wasm"), allow(dead_code))]
    RunInNewTab(String),
}

pub struct AgentConversationsView {
    conversations: Vec<HostAgentConversation>,
    loaded: bool,
    row_states: Vec<MouseStateHandle>,
    list_hover: MouseStateHandle,
    list_state: UniformListState,
    scroll_state: ScrollStateHandle,
    hovered_index: Option<usize>,
    summaries: HashMap<String, Summary>,
    hover_delay: Option<SpawnedFutureHandle>,
    /// The host's last answer, to skip redrawing when nothing changed.
    last_json: Option<String>,
    refresh_timer: Option<SpawnedFutureHandle>,
}

impl AgentConversationsView {
    pub fn new(ctx: &mut ViewContext<Self>) -> Self {
        // Redraw the unread dots as Warp's agent notifications come and go, and reload the list
        // when an agent in a Warp tab starts or changes status (its transcript changed).
        ctx.subscribe_to_model(&AgentNotificationsModel::handle(ctx), |_, _, _, ctx| {
            ctx.notify();
        });
        ctx.subscribe_to_model(&CLIAgentSessionsModel::handle(ctx), |me, _, event, ctx| {
            if matches!(
                event,
                CLIAgentSessionsModelEvent::Started { .. }
                    | CLIAgentSessionsModelEvent::StatusChanged { .. }
            ) && me.loaded
            {
                me.refresh(ctx);
            }
            ctx.notify();
        });
        Self {
            conversations: Vec::new(),
            loaded: false,
            row_states: Vec::new(),
            list_hover: Default::default(),
            list_state: UniformListState::new(),
            scroll_state: Arc::new(Mutex::new(Default::default())),
            hovered_index: None,
            summaries: HashMap::new(),
            hover_delay: None,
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
            let pane = warp_panes.get(&(conversation.agent.as_str(), conversation.id.as_str()));
            if conversation.unread && pane.is_some_and(|pane| !pane.unread) {
                conversation.unread = false;
                #[cfg(target_family = "wasm")]
                crate::platform::wasm::agent_conversation_seen_in_host(
                    &conversation.agent,
                    &conversation.id,
                );
            }
        }
        // Keep the hover (and its summary) when the hovered row is still the same conversation.
        let hovered = self
            .hovered_index
            .and_then(|index| self.conversations.get(index))
            .map(|conversation| (conversation.agent.clone(), conversation.id.clone()));
        let hovered_index = hovered.and_then(|(agent, id)| {
            conversations
                .iter()
                .position(|conversation| conversation.agent == agent && conversation.id == id)
        });
        self.row_states
            .resize_with(conversations.len(), MouseStateHandle::default);
        self.conversations = conversations;
        self.loaded = true;
        if hovered_index != self.hovered_index {
            self.hovered_index = None;
            self.cancel_hover_delay();
        }
        ctx.notify();
    }

    fn cancel_hover_delay(&mut self) {
        if let Some(handle) = self.hover_delay.take() {
            handle.abort();
        }
    }

    fn set_hovered_index(&mut self, index: Option<usize>, ctx: &mut ViewContext<Self>) {
        if self.hovered_index == index {
            return;
        }
        self.hovered_index = index;
        self.cancel_hover_delay();
        if let Some(index) = index {
            let already_requested = self.conversations.get(index).is_some_and(|conversation| {
                self.summaries.contains_key(&conversation.summary_key())
            });
            if !already_requested {
                self.hover_delay = Some(ctx.spawn(
                    Timer::after(SUMMARY_HOVER_DELAY),
                    move |me, _, ctx| {
                        me.hover_delay = None;
                        if me.hovered_index == Some(index) {
                            me.request_summary(index, ctx);
                        }
                    },
                ));
            }
        }
        ctx.notify();
    }

    /// Starts streaming the summary of the conversation at `index` from the host. Finished and
    /// in-progress summaries are kept, so each version of a conversation is summarized once.
    fn request_summary(&mut self, index: usize, ctx: &mut ViewContext<Self>) {
        let Some(conversation) = self.conversations.get(index) else {
            return;
        };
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

    fn open(&mut self, index: usize, ctx: &mut ViewContext<Self>) {
        let Some(conversation) = self.conversations.get_mut(index) else {
            return;
        };
        // Opening it is seeing it; the host records that too.
        if conversation.unread {
            conversation.unread = false;
            ctx.notify();
        }
        let conversation = &self.conversations[index];
        if let Some(pane) =
            warp_panes(ctx).get(&(conversation.agent.as_str(), conversation.id.as_str()))
        {
            ctx.emit(AgentConversationsEvent::FocusTerminalView(
                pane.terminal_view_id,
            ));
            return;
        }
        #[cfg(target_family = "wasm")]
        {
            let agent = conversation.agent.clone();
            let id = conversation.id.clone();
            ctx.spawn(
                async move {
                    crate::platform::wasm::open_agent_conversation_in_host(&agent, &id).await
                },
                |_, command, ctx| {
                    if let Some(command) = command.filter(|command| !command.is_empty()) {
                        ctx.emit(AgentConversationsEvent::RunInNewTab(command));
                    }
                },
            );
        }
        #[cfg(not(target_family = "wasm"))]
        let _ = (conversation, ctx);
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
            AgentConversationsAction::Open(index) => self.open(*index, ctx),
        }
    }
}

/// A conversation that runs in one of Warp's panes.
struct WarpPane {
    terminal_view_id: EntityId,
    unread: bool,
}

/// The host's name for a CLI agent, as in `HostAgentConversation::agent`.
fn host_agent_name(agent: CLIAgent) -> Option<&'static str> {
    match agent {
        CLIAgent::Claude => Some("claude"),
        CLIAgent::Codex => Some("codex"),
        CLIAgent::Gemini => Some("gemini"),
        _ => None,
    }
}

/// Conversations running in Warp's panes, by (host agent name, conversation id). Only agents
/// whose plugin reports its session id (e.g. Warp's Claude Code plugin) can be matched.
fn warp_panes(app: &AppContext) -> HashMap<(&'static str, &str), WarpPane> {
    let notifications = AgentNotificationsModel::as_ref(app).notifications();
    CLIAgentSessionsModel::as_ref(app)
        .sessions()
        .filter_map(|(terminal_view_id, session)| {
            let agent = host_agent_name(session.agent)?;
            let id = session.session_context.session_id.as_deref()?;
            Some((
                (agent, id),
                WarpPane {
                    terminal_view_id,
                    unread: notifications.has_unread_for_terminal_view(terminal_view_id),
                },
            ))
        })
        .collect()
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
    popover_opens_right: bool,
    unread: bool,
    mouse_state: MouseStateHandle,
    app: &AppContext,
) -> Box<dyn Element> {
    let appearance = Appearance::as_ref(app);
    let theme = appearance.theme();
    let font_family = appearance.ui_font_family();
    let font_size = appearance.ui_font_size();

    let (icon, icon_color) = agent_icon(&conversation.agent, appearance);
    let icon = ConstrainedBox::new(icon.to_warpui_icon(icon_color).finish())
        .with_width(ICON_SIZE)
        .with_height(ICON_SIZE)
        .finish();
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
        .filter(|_| is_hovered)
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
    .on_click(move |ctx, _, _| {
        ctx.dispatch_typed_action(AgentConversationsAction::Open(index));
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
        let unread: Vec<bool> = {
            let warp_panes = warp_panes(app);
            self.conversations
                .iter()
                .map(|conversation| {
                    // Warp tracks the ones in its own panes; the host the rest.
                    warp_panes
                        .get(&(conversation.agent.as_str(), conversation.id.as_str()))
                        .map_or(conversation.unread, |pane| pane.unread)
                })
                .collect()
        };
        let conversations = self.conversations.clone();
        let hovered_summary = self
            .hovered_index
            .and_then(|index| self.conversations.get(index))
            .and_then(|conversation| self.summaries.get(&conversation.summary_key()))
            .cloned();
        let hovered_index = self.hovered_index;
        let row_states = self.row_states.clone();
        let list = UniformList::new(
            self.list_state.clone(),
            self.conversations.len(),
            move |range: Range<usize>, app: &AppContext| {
                range
                    .filter_map(|index| {
                        let conversation = conversations.get(index)?;
                        let is_hovered = hovered_index == Some(index);
                        Some(render_row(
                            conversation,
                            index,
                            is_hovered,
                            hovered_summary.as_ref().filter(|_| is_hovered),
                            popover_opens_right,
                            unread[index],
                            row_states[index].clone(),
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

        Hoverable::new(self.list_hover.clone(), move |_| scrollable)
            .on_hover(|is_hovered, ctx, _, _| {
                if !is_hovered {
                    ctx.dispatch_typed_action(AgentConversationsAction::ClearHoveredIndex);
                }
            })
            .with_skip_synthetic_hover_out()
            .finish()
    }
}
