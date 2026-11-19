use std::any::Any;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::mpsc::SyncSender;

use async_channel::{Receiver, Sender, TrySendError};
use parking_lot::FairMutex;
use pathfinder_geometry::vector::Vector2F;
use warpui::{AppContext, ModelHandle, ViewHandle, WindowId};

use crate::ai::blocklist::InputConfig;
use crate::ai::blocklist::SerializedBlockListItem;
use crate::context_chips::prompt_type::PromptType;
use crate::pane_group::TerminalViewResources;
use crate::pane_group::pane::DetachType;
use crate::persistence::ModelEvent;
use crate::terminal::event_listener::ChannelEventListener;
use crate::terminal::model::session::Sessions;
use crate::terminal::model_events::{ModelEventDispatcher, SshRemoteServerSupport};
use crate::terminal::remote_tty::event_loop::{EventLoop, EventLoopEvent};
use crate::terminal::shell::ShellName;
use crate::terminal::terminal_manager::BlockSpacing;
use crate::terminal::writeable_pty::pty_controller::{EventLoopSendError, EventLoopSender};
use crate::terminal::writeable_pty::terminal_manager_util::{
    init_pty_controller_model, wire_up_pty_controller_with_surface,
};
use crate::terminal::writeable_pty::terminal_surface::TerminalSurface as _;
use crate::terminal::writeable_pty::{self, Message};
use crate::terminal::{
    ShellLaunchState, SizeInfo, TerminalManager as TerminalManagerTrait, TerminalModel,
    TerminalView, terminal_manager,
};

type PtyController = writeable_pty::PtyController<Sender<Message>>;

pub struct TerminalManager {
    model: Arc<FairMutex<TerminalModel>>,

    // Store a reference to the PTYController and EventLoop so the UI framework doesn't end up
    // deallocating them because there are no strong references to the models.
    _pty_controller: ModelHandle<PtyController>,

    event_loop: ModelHandle<EventLoop>,

    /// Tells the event loop to end the remote shell once its pane is closed for good.
    event_loop_tx: Sender<Message>,

    _view: ViewHandle<TerminalView>,
}
#[cfg_attr(not(feature = "remote_tty"), allow(dead_code))]
pub struct TerminalManagerInit {
    pub(crate) manager: ModelHandle<Box<dyn TerminalManagerTrait>>,
    pub(crate) view: ViewHandle<TerminalView>,
}

impl TerminalManager {
    /// Creates a terminal manager model that feeds bytes to/from a remote PTY.
    pub fn create_model(
        startup_directory: Option<PathBuf>,
        pane_uuid: Option<&[u8]>,
        restored_blocks: Option<&Vec<SerializedBlockListItem>>,
        resources: TerminalViewResources,
        initial_size: Vector2F,
        model_event_sender: Option<SyncSender<ModelEvent>>,
        window_id: WindowId,
        initial_input_config: Option<InputConfig>,
        ctx: &mut AppContext,
    ) -> TerminalManagerInit {
        // Create all the necessary channels we need for communication.
        let (wakeups_tx, wakeups_rx) = async_channel::unbounded();
        let (events_tx, events_rx) = async_channel::unbounded();
        let (executor_command_tx, executor_command_rx) = async_channel::unbounded();

        // Use an empty pty reads broadcaster since we don't need to broadcast any PTY bytes for the
        // network-backed PTY. We use 1 instead of 0 here because `async_broadcast` internally
        // asserts that the capacity is at least 1.
        let (pty_reads_tx, _pty_reads_rx) = async_broadcast::broadcast(1);

        let channel_event_proxy = ChannelEventListener::new(wakeups_tx, events_tx, pty_reads_tx);

        // Initialize the sessions model.
        let sessions: ModelHandle<Sessions> =
            ctx.add_model(|ctx| Sessions::new(executor_command_tx, ctx));

        let model_events = ctx.add_model(|ctx| {
            // The SSH extension (remote server) needs local ssh/scp processes, which the web
            // build can't spawn; SSH sessions are Warpified by the shell wrapper alone.
            ModelEventDispatcher::new_with_ssh_remote_server_support(
                events_rx,
                sessions.clone(),
                SshRemoteServerSupport::Disabled,
                ctx,
            )
        });

        // Create the terminal model.
        let model = terminal_manager::create_terminal_model(
            startup_directory.clone(),
            restored_blocks,
            initial_size,
            channel_event_proxy.clone(),
            ShellLaunchState::ShellSpawned {
                available_shell: None,
                display_name: ShellName::blank(),
                shell_type: super::event_loop::remote_shell_type(),
            },
            BlockSpacing::for_gui(ctx),
            ctx,
        );

        let size_info = *model.block_list().size();
        let colors = model.colors();
        let model = Arc::new(FairMutex::new(model));

        let (event_loop_tx, event_loop_rx) = async_channel::unbounded();

        let event_loop = Self::create_and_start_event_loop(
            startup_directory,
            pane_uuid.map(hex::encode),
            model.clone(),
            channel_event_proxy.clone(),
            event_loop_rx,
            event_loop_tx.clone(),
            size_info,
            ctx,
        );

        // Initialize the PtyController.
        let pty_controller = init_pty_controller_model(
            event_loop_tx.clone(),
            executor_command_rx,
            model_events.clone(),
            sessions.clone(),
            model.clone(),
            ctx,
        );

        let cloned_model = model.clone();
        let prompt_type =
            ctx.add_model(|ctx| PromptType::new_dynamic_from_sessions(sessions.clone(), ctx));
        let view = ctx.add_typed_action_view(window_id, |ctx| {
            TerminalView::new(
                resources,
                wakeups_rx,
                model_events.clone(),
                cloned_model,
                sessions.clone(),
                size_info,
                colors,
                model_event_sender.clone(),
                prompt_type,
                initial_input_config,
                None, // conversation_restoration - not used for remote
                None, // inactive_pty_reads_rx
                false,
                ctx,
            )
        });

        wire_up_pty_controller_with_surface(
            &pty_controller,
            &view,
            model.clone(),
            sessions,
            model_event_sender,
            ctx,
        );

        // The PTY host reports password prompts, which the poller notices on desktop.
        let view_for_password_prompts = view.downgrade();
        let model_for_password_prompts = model.clone();
        ctx.subscribe_to_model(&event_loop, move |_, event, ctx| {
            let EventLoopEvent::PossiblePasswordPrompt = event;
            let Some(view) = view_for_password_prompts.upgrade(ctx) else {
                return;
            };
            let block_index = model_for_password_prompts
                .lock()
                .block_list()
                .active_block_index();
            view.update(ctx, |view, ctx| {
                view.on_possible_password_prompt(Some(block_index), ctx);
            });
        });

        // Clone the view before moving it into the manager so the caller can
        // receive it alongside the boxed manager.
        let terminal_view = view.clone();

        // Create the terminal manager itself.
        let terminal_manager = Self {
            model,
            _view: view,
            _pty_controller: pty_controller,
            event_loop,
            event_loop_tx,
        };

        let manager_model = ctx.add_model(|_ctx| {
            let manager: Box<dyn TerminalManagerTrait> = Box::new(terminal_manager);
            manager
        });
        TerminalManagerInit {
            manager: manager_model,
            view: terminal_view,
        }
    }

    #[cfg(all(test, feature = "remote_tty"))]
    pub(crate) fn is_disconnected(&self, app: &AppContext) -> bool {
        self.event_loop.as_ref(app).is_disconnected()
    }

    fn create_and_start_event_loop(
        startup_directory: Option<PathBuf>,
        pane: Option<String>,
        terminal_model: Arc<FairMutex<TerminalModel>>,
        channel_event_listener: ChannelEventListener,
        message_receiver: Receiver<Message>,
        replies_tx: Sender<Message>,
        size_info: SizeInfo,
        ctx: &mut AppContext,
    ) -> ModelHandle<EventLoop> {
        ctx.add_model(|ctx| {
            EventLoop::start(
                startup_directory,
                pane,
                terminal_model,
                message_receiver,
                replies_tx,
                channel_event_listener,
                size_info,
                ctx,
            )
        })
    }
}

impl super::super::TerminalManager for TerminalManager {
    fn model(&self) -> Arc<FairMutex<TerminalModel>> {
        self.model.clone()
    }

    fn on_view_detached(&self, detach_type: DetachType, _app: &mut AppContext) {
        // A closed tab's shell keeps running while the close can be undone (the pane is only
        // hidden); once it's closed for good, the PTY host ends the shell. Without this it would
        // outlive the pane until the host's timeout for disconnected shells.
        if matches!(detach_type, DetachType::Closed) {
            let _ = self.event_loop_tx.try_send(Message::Shutdown);
        }
    }

    fn disconnect(&self, app: &mut AppContext) {
        self.event_loop
            .update(app, |event_loop, _| event_loop.disconnect());
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

impl EventLoopSender for Sender<Message> {
    fn send(&self, message: Message) -> Result<(), EventLoopSendError> {
        self.try_send(message).map_err(|err| match err {
            TrySendError::Closed(_) => EventLoopSendError::Disconnected,
            TrySendError::Full(_) => EventLoopSendError::Other(err.into()),
        })
    }
}
