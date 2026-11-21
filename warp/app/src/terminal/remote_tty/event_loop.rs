use std::borrow::Cow;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use async_channel::{Receiver, Sender};
use futures_util::SinkExt;
use parking_lot::FairMutex;
use serde::{Deserialize, Serialize};
use settings::Setting as _;
use warp_core::channel::ChannelState;
use warp_core::cli_agent_protocol::{
    CLI_AGENT_PROTOCOL_VERSION, WARP_CLI_AGENT_PROTOCOL_VERSION_ENV, WARP_CLIENT_VERSION_ENV,
};
use warp_core::features::FeatureFlag;
use warp_errors::report_error;
use warpui::r#async::Timer;
use warpui::{Entity, ModelContext, SingletonEntity};
use websocket::{Message, Sink, Stream, WebSocket, WebsocketMessage as _};

use crate::settings::SshSettings;
use crate::terminal::bootstrap::init_shell_script_for_shell;
use crate::terminal::event::ObservedExitStatus;
use crate::terminal::event_listener::ChannelEventListener;
use crate::terminal::model::ansi::Processor;
use crate::terminal::model::session::SessionId;
use crate::terminal::model::terminal_model::ExitReason;
use crate::terminal::session_settings::SessionSettings;
use crate::terminal::shell::ShellType;
use crate::terminal::warpify::settings::WarpifySettings;
use crate::terminal::writeable_pty::Message as EventLoopMessage;
use crate::terminal::{SizeInfo, TerminalModel};

const CREATE_SESSION_ENDPOINT: &str = "ws://127.0.0.1:3030/create";

/// Prefix of the page URL fragment that overrides [`CREATE_SESSION_ENDPOINT`], e.g.
/// `#pty_url=ws://127.0.0.1:PORT/create?token=SECRET`. A fragment is never sent over the network,
/// so embedders can hand the authenticated endpoint to the page without exposing the token.
#[cfg(target_family = "wasm")]
const PTY_URL_FRAGMENT_PREFIX: &str = "#pty_url=";

fn create_session_endpoint() -> String {
    #[cfg(target_family = "wasm")]
    if let Some(url) = web_sys::window()
        .and_then(|window| window.location().hash().ok())
        .and_then(|hash| {
            hash.strip_prefix(PTY_URL_FRAGMENT_PREFIX)
                .map(str::to_owned)
        })
    {
        return url;
    }
    CREATE_SESSION_ENDPOINT.to_owned()
}

/// The shell the PTY host runs, from the `shell` parameter of the session endpoint (e.g.
/// `...create?token=SECRET&shell=bash`); zsh when it's missing or unknown.
pub(crate) fn remote_shell_type() -> ShellType {
    shell_type_from_endpoint(&create_session_endpoint())
}

fn shell_type_from_endpoint(endpoint: &str) -> ShellType {
    endpoint
        .split_once('?')
        .into_iter()
        .flat_map(|(_, query)| query.split('&'))
        .find_map(|param| param.strip_prefix("shell="))
        .and_then(ShellType::from_name)
        .filter(|shell| *shell != ShellType::PowerShell)
        .unwrap_or(ShellType::Zsh)
}

/// Contains info needed to resize the SSH terminal session. Is serialized and
/// sent over the websocket as text.
///
/// The field names need to be kept the same as the `WindowSizeChange` struct in
/// https://github.com/warpdotdev/ssh-proxy-server/blob/main/src/ssh/session.rs.
#[derive(Serialize, Debug)]
struct WindowSizeChange {
    width: u32,
    height: u32,
    width_px: u32,
    height_px: u32,
}

/// How long to keep trying to reattach to the shell after the connection drops, e.g. when the
/// browser closes its sockets on a network change (sleep, Wi-Fi switch). The host keeps the shell
/// running meanwhile.
const MAX_RECONNECT_ATTEMPTS: u32 = 200;

/// How long the shell must be quiet after its first output before Warp types its init line.
const SHELL_START_QUIET: Duration = Duration::from_millis(100);
/// How long Warp waits for the shell's first output and for it to be quiet.
const SHELL_START_TIMEOUT: Duration = Duration::from_secs(2);

/// How long Warp's own writes stay dropped after the replay of a shell that's running a command:
/// what Warp types in reaction to the replayed prompt (in-band commands) arrives within this time
/// and must not reach the running program.
const ADOPT_SETTLE: Duration = Duration::from_secs(1);

/// How long a resize waits for further resizes before only the latest is sent to the shell.
const RESIZE_COALESCE: Duration = Duration::from_millis(50);

type BoxedSink = Pin<Box<dyn futures::Sink<Message, Error = websocket::Error> + Send>>;

/// A message for the PTY host, rebuilt for every send attempt so it can be retried on a new
/// connection.
enum Outgoing {
    Binary(Vec<u8>),
    Text(String),
}

impl Outgoing {
    fn to_message(&self) -> Message {
        match self {
            Self::Binary(bytes) => Message::new_binary(bytes.clone()),
            Self::Text(text) => Message::new_text(text.clone()),
        }
    }
}

/// Control messages the PTY host sends as text frames.
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum HostControl {
    /// The id to reattach to this shell with after the connection drops.
    Session(String),
    /// The shell exited; there is nothing to reattach to.
    Exited(i32),
    /// The running command turned off echo but kept line editing, like a password prompt.
    PasswordPrompt,
    /// Instead of a new shell, the host hands this pane the shell it had before the page
    /// reloaded. That shell's output follows: its start up to the end of its bootstrap, then
    /// everything since its latest prompt; then [`HostControl::Adopted`].
    Adopt {
        /// As [`HostControl::Session`].
        session: String,
        /// The Warp session ids the shell's hooks carry (decimal `u64`s).
        session_ids: Vec<String>,
        /// Whether the shell is running a command, rather than waiting at its prompt.
        #[serde(default)]
        running: bool,
    },
    /// The adopted shell's replayed output is complete.
    Adopted,
    /// The host is ending the shell because its thread was archived or deleted. The usual
    /// [`HostControl::Exited`] follows.
    ThreadClosed,
}

/// Whether the host started a new shell for this pane or handed it one that's already running.
#[derive(Clone, Copy, PartialEq)]
enum StartMode {
    New,
    Adopted,
}

/// The environment that turns on the bootstrap's SSH wrapper, from the Warpify settings.
#[derive(Clone, Copy)]
struct SshWrapperEnv {
    enabled: bool,
    reuse_control_master: bool,
}

impl SshWrapperEnv {
    fn from_settings(ctx: &ModelContext<EventLoop>) -> Self {
        let enabled = *WarpifySettings::as_ref(ctx)
            .enable_ssh_warpification
            .value();
        Self {
            enabled,
            reuse_control_master: enabled
                && *SshSettings::as_ref(ctx)
                    .reuse_existing_control_master
                    .value(),
        }
    }

    fn vars(self) -> [(&'static str, &'static str); 4] {
        let flag = |on: bool| if on { "1" } else { "0" };
        [
            ("WARP_IS_LOCAL_SHELL_SESSION", "1"),
            ("WARP_USE_SSH_WRAPPER", flag(self.enabled)),
            (
                "WARP_SSH_REUSE_CONTROL_MASTER",
                flag(self.reuse_control_master),
            ),
            ("SSH_SOCKET_DIR", "$HOME/.ssh"),
        ]
    }
}

/// What desktop's PTY environment tells CLI agent plugins (e.g. Warp's Claude Code plugin), so
/// they report their status to Warp in structured notifications, which drive the agent
/// notifications and the unread dot on tabs (local_tty/unix.rs).
fn cli_agent_env_vars() -> Vec<(&'static str, String)> {
    // Local shells get TERM_PROGRAM only from here: the bootstrap exports it just for SSH
    let mut vars = vec![("TERM_PROGRAM", "WarpTerminal".to_owned())];
    // `terminal_only` has no agent notifications
    if cfg!(feature = "terminal_only") {
        return vars;
    }
    vars.push((
        WARP_CLIENT_VERSION_ENV,
        ChannelState::app_version().unwrap_or("local").to_owned(),
    ));
    if FeatureFlag::HOANotifications.is_enabled() {
        vars.push((
            WARP_CLI_AGENT_PROTOCOL_VERSION_ENV,
            CLI_AGENT_PROTOCOL_VERSION.to_string(),
        ));
    }
    vars
}

pub(super) enum EventLoopEvent {
    /// The PTY host saw what looks like a password prompt in the running command.
    PossiblePasswordPrompt,
}

pub(super) struct EventLoop {
    terminal_model: Arc<FairMutex<TerminalModel>>,
    parser: Processor,
    event_loop_rx: Receiver<EventLoopMessage>,
    /// Sends the writer the terminal's replies to the shell's queries, and `Disconnect`.
    replies_tx: Sender<EventLoopMessage>,
    /// Signals shell output to the writer while it waits for the shell to start.
    shell_output_tx: Sender<()>,
    shell_output_rx: Receiver<()>,
    channel_event_listener: ChannelEventListener,
    /// The host's id for this shell, once it has sent one.
    session_id: Option<String>,
    shell_exited: bool,
    reconnect_attempts: u32,
    /// Hands the writer task the sink of a new connection after a reconnect.
    sink_tx: Sender<BoxedSink>,
    sink_rx: Receiver<BoxedSink>,
    /// Whether the current connection is open. A browser WebSocket silently drops what's sent
    /// after it closes, so the writer holds messages while this is false.
    connected: Arc<AtomicBool>,
    writer_started: bool,
    /// Tells the writer, once, whether to bootstrap a new shell.
    start_mode_tx: Sender<StartMode>,
    start_mode_rx: Receiver<StartMode>,
    /// While an adopted shell's output is replayed: the terminal's replies to queries in it are
    /// dropped, since whoever asked has long had its answer.
    replaying: bool,
    /// Drops Warp's writes to an adopted shell's running command (see [`ADOPT_SETTLE`]).
    drop_input: Arc<AtomicBool>,
    /// Whether the connection was closed for good. Nothing connects to the PTY host again, and a
    /// connection that opens anyway is dropped.
    disconnected: bool,
}

impl EventLoop {
    /// Starts the [`EventLoop`] by starting a websocket connection with the server and
    /// bootstrapping the PTY.
    pub(super) fn start(
        startup_directory: Option<PathBuf>,
        pane: Option<String>,
        model: Arc<FairMutex<TerminalModel>>,
        websocket_receiver: Receiver<EventLoopMessage>,
        replies_tx: Sender<EventLoopMessage>,
        channel_event_listener: ChannelEventListener,
        size_info: SizeInfo,
        ctx: &mut ModelContext<Self>,
    ) -> Self {
        let event_loop = Self::new(
            model,
            websocket_receiver,
            replies_tx,
            channel_event_listener,
        );

        let url =
            Self::get_new_session_url(size_info, startup_directory.as_deref(), pane.as_deref());
        let response = WebSocket::connect(url, None /* protocols */);

        ctx.spawn(response, Self::on_ws_connection);

        event_loop
    }

    fn new(
        terminal_model: Arc<FairMutex<TerminalModel>>,
        websocket_receiver: Receiver<EventLoopMessage>,
        replies_tx: Sender<EventLoopMessage>,
        channel_event_listener: ChannelEventListener,
    ) -> Self {
        let (sink_tx, sink_rx) = async_channel::unbounded();
        let (shell_output_tx, shell_output_rx) = async_channel::bounded(1);
        let (start_mode_tx, start_mode_rx) = async_channel::bounded(1);
        Self {
            terminal_model,
            parser: Processor::default(),
            event_loop_rx: websocket_receiver,
            replies_tx,
            shell_output_tx,
            shell_output_rx,
            channel_event_listener,
            session_id: None,
            shell_exited: false,
            reconnect_attempts: 0,
            sink_tx,
            sink_rx,
            connected: Arc::new(AtomicBool::new(false)),
            writer_started: false,
            start_mode_tx,
            start_mode_rx,
            replaying: false,
            drop_input: Arc::new(AtomicBool::new(false)),
            disconnected: false,
        }
    }

    fn get_new_session_url(
        size_info: SizeInfo,
        startup_directory: Option<&Path>,
        pane: Option<&str>,
    ) -> String {
        let num_rows = size_info.rows;
        let num_cols = size_info.columns;

        let endpoint = create_session_endpoint();
        let separator = if endpoint.contains('?') { '&' } else { '?' };
        let mut url = format!("{endpoint}{separator}num_rows={num_rows}&num_cols={num_cols}");
        // The PTY host starts the shell there (e.g. a restored tab's directory) if it exists.
        if let Some(dir) = startup_directory.and_then(Path::to_str) {
            url.push_str("&cwd=");
            url.extend(url::form_urlencoded::byte_serialize(dir.as_bytes()));
        }
        // The pane's shell from before a page reload is handed back if it's still running.
        if let Some(pane) = pane {
            url.push_str("&pane=");
            url.extend(url::form_urlencoded::byte_serialize(pane.as_bytes()));
        }
        url
    }

    /// Starts tasks to listen to and write to the websocket. On a reconnect, hands the new sink to
    /// the running writer task instead of bootstrapping the shell again.
    fn start_websocket_listener_and_writer_tasks(
        &mut self,
        sink: impl Sink,
        stream: impl Stream,
        ctx: &mut ModelContext<Self>,
    ) {
        // A connect that was in flight when the pane unloaded. Dropping it closes the socket
        if self.disconnected {
            return;
        }
        self.reconnect_attempts = 0;
        // TODO(alokedesai): Add a spawn_stream equivalent that runs on the background executor.
        ctx.spawn_stream_local(
            stream,
            |event_loop, message, ctx| {
                let message = match message {
                    Ok(message) => message,
                    Err(err) => {
                        report_error!(anyhow::Error::new(err).context("Unable to receive item"));
                        return;
                    }
                };

                if let Some(bytes) = message.binary() {
                    event_loop.process_pty_bytes(bytes);
                } else if let Some(text) = message.text() {
                    event_loop.on_host_control(text, ctx);
                }
            },
            |event_loop, ctx| event_loop.on_connection_closed(ctx),
        );

        let sink: BoxedSink = Box::pin(sink);
        if self.writer_started {
            // Hand over the sink before marking the connection open, so the writer finds it.
            let _ = self.sink_tx.try_send(sink);
            self.connected.store(true, Ordering::SeqCst);
            return;
        }
        self.connected.store(true, Ordering::SeqCst);
        self.writer_started = true;

        let is_honor_ps1_enabled = *SessionSettings::as_ref(ctx).honor_ps1;
        let ssh_wrapper = SshWrapperEnv::from_settings(ctx);

        let terminal_model_for_init = self.terminal_model.clone();
        let receiver = self.event_loop_rx.clone();
        let new_sinks = self.sink_rx.clone();
        let connected = self.connected.clone();
        let shell_output = self.shell_output_rx.clone();
        let start_mode = self.start_mode_rx.clone();
        let drop_input = self.drop_input.clone();
        ctx.background_executor()
            .spawn(async move {
                let mut sink = sink;
                let shell_type = remote_shell_type();
                // The host's first message says which; an adopted shell is bootstrapped already.
                if start_mode.recv().await == Ok(StartMode::New) {
                    Self::wait_until_shell_reads_input(&shell_output).await;
                    if let Err(e) = Self::write_env_vars(
                        &mut sink,
                        shell_type,
                        is_honor_ps1_enabled,
                        ssh_wrapper,
                    )
                    .await
                    {
                        report_error!(e.context("Failed to write env vars to pty"));
                    }
                    if let Err(e) = Self::write_init_shell_script(
                        &mut sink,
                        shell_type,
                        &terminal_model_for_init,
                    )
                    .await
                    {
                        report_error!(e.context("Failed to write init shell bytes to pty"));
                    }
                }

                while let Ok(first) = receiver.recv().await {
                    let mut batch = vec![first];
                    if matches!(batch[0], EventLoopMessage::Resize(_)) {
                        // Dragging a divider resizes on every mouse move, and each resize makes
                        // the shell redraw; let the size settle and send only the latest one.
                        Timer::after(RESIZE_COALESCE).await;
                        while let Ok(next) = receiver.try_recv() {
                            batch.push(next);
                        }
                        let last_resize = batch
                            .iter()
                            .rposition(|message| matches!(message, EventLoopMessage::Resize(_)));
                        batch = batch
                            .into_iter()
                            .enumerate()
                            .filter(|(index, message)| {
                                !matches!(message, EventLoopMessage::Resize(_))
                                    || Some(*index) == last_resize
                            })
                            .map(|(_, message)| message)
                            .collect();
                    }

                    for message in batch {
                        // Closes the newest connection without waiting for one, since none
                        // comes after a disconnect
                        if matches!(message, EventLoopMessage::Disconnect) {
                            while let Ok(newer) = new_sinks.try_recv() {
                                sink = newer;
                            }
                            let _ = sink.close().await;
                            return;
                        }
                        let is_shutdown = matches!(message, EventLoopMessage::Shutdown);
                        let Some(outgoing) = Self::to_outgoing(message) else {
                            continue;
                        };
                        if matches!(outgoing, Outgoing::Binary(_))
                            && drop_input.load(Ordering::SeqCst)
                        {
                            continue;
                        }

                        // Hold the message while disconnected, switch to the newest
                        // connection, then send; if the send fails, wait for a reconnect.
                        if !connected.load(Ordering::SeqCst) {
                            match new_sinks.recv().await {
                                Ok(newer) => sink = newer,
                                Err(_) => return,
                            }
                        }
                        while let Ok(newer) = new_sinks.try_recv() {
                            sink = newer;
                        }
                        while sink.send(outgoing.to_message()).await.is_err() {
                            match new_sinks.recv().await {
                                Ok(newer) => sink = newer,
                                Err(_) => return,
                            }
                        }
                        if is_shutdown {
                            return;
                        }
                    }
                }
            })
            .detach();
    }

    /// Converts an event loop message into what goes over the websocket, if anything.
    fn to_outgoing(message: EventLoopMessage) -> Option<Outgoing> {
        match message {
            EventLoopMessage::Input(bytes) => Some(Outgoing::Binary(bytes.to_vec())),
            EventLoopMessage::Resize(size_info) => {
                let size_change = WindowSizeChange {
                    width: size_info.columns as u32,
                    height: size_info.rows as u32,
                    width_px: size_info.pane_width_px().as_f32() as u32,
                    height_px: size_info.pane_height_px().as_f32() as u32,
                };

                let Ok(serialized) = serde_json::to_string(&size_change) else {
                    report_error!("Error serializing window size change info");
                    return None;
                };

                // Sending as a `Text` message implies that this is a
                // control channel message. The SSH proxy server should
                // make this distinction.
                Some(Outgoing::Text(serialized))
            }
            // The PTY host ends the shell (the pane was closed for good).
            EventLoopMessage::Shutdown => Some(Outgoing::Text(r#"{"close":true}"#.to_owned())),
            EventLoopMessage::ShutdownForReplacement
            | EventLoopMessage::ChildExited
            | EventLoopMessage::Disconnect => None,
        }
    }

    fn on_host_control(&mut self, text: &str, ctx: &mut ModelContext<Self>) {
        match serde_json::from_str::<HostControl>(text) {
            Ok(HostControl::Session(id)) => {
                if self.session_id.is_none() {
                    let _ = self.start_mode_tx.try_send(StartMode::New);
                }
                self.session_id = Some(id);
            }
            Ok(HostControl::Adopt {
                session,
                session_ids,
                running,
            }) => {
                log::info!("Taking over the pane's running shell");
                self.drop_input.store(running, Ordering::SeqCst);
                self.replaying = true;
                {
                    // The shell's hooks carry the session ids it was bootstrapped with.
                    let mut model = self.terminal_model.lock();
                    for id in session_ids.iter().filter_map(|id| id.parse::<u64>().ok()) {
                        model.register_adopted_session_id(SessionId::from(id));
                    }
                }
                if self.session_id.is_none() {
                    let _ = self.start_mode_tx.try_send(StartMode::Adopted);
                }
                self.session_id = Some(session);
            }
            Ok(HostControl::Adopted) => {
                self.replaying = false;
                if self.drop_input.load(Ordering::SeqCst) {
                    ctx.spawn(Timer::after(ADOPT_SETTLE), |me, _, _| {
                        me.drop_input.store(false, Ordering::SeqCst);
                    });
                }
            }
            Ok(HostControl::Exited(code)) => {
                log::info!("Remote shell exited with code {code}");
                self.shell_exited = true;
                // As on desktop: the pane closes (or shows the exit banner) once its shell ends.
                self.terminal_model
                    .lock()
                    .exit(ExitReason::ShellProcessExited {
                        status: ObservedExitStatus::Code(code),
                    });
            }
            Ok(HostControl::ThreadClosed) => {
                log::info!("Remote shell closed with its thread");
                self.shell_exited = true;
                // The exit that follows finds the terminal already exited
                self.terminal_model.lock().exit(ExitReason::ThreadClosed);
            }
            Ok(HostControl::PasswordPrompt) => ctx.emit(EventLoopEvent::PossiblePasswordPrompt),
            Err(_) => report_error!("Received unknown text message from the PTY host"),
        }
    }

    /// Closes the connection and keeps it closed, leaving the shell running in the PTY host,
    /// which hands it to the next pane that connects with its id. Dropping the terminal isn't
    /// enough: the read task waits for the next message and the writer for the last sender, so
    /// an idle shell's socket would stay open and the host would start a second shell.
    pub(super) fn disconnect(&mut self) {
        self.disconnected = true;
        // Wakes the writer where it waits for the start mode or a new connection, so it reaches
        // the `Disconnect` or ends. Its wait for the shell's first output ends within 2 s anyway
        self.start_mode_tx.close();
        self.sink_tx.close();
        let _ = self.replies_tx.try_send(EventLoopMessage::Disconnect);
    }

    #[cfg(all(test, feature = "remote_tty"))]
    pub(super) fn is_disconnected(&self) -> bool {
        self.disconnected
    }

    fn on_connection_closed(&mut self, ctx: &mut ModelContext<Self>) {
        self.connected.store(false, Ordering::SeqCst);
        if self.disconnected || self.shell_exited || self.session_id.is_none() {
            return;
        }
        log::warn!("Connection to the PTY host closed; reattaching to the shell");
        self.schedule_reconnect(ctx);
    }

    fn schedule_reconnect(&mut self, ctx: &mut ModelContext<Self>) {
        if self.reconnect_attempts >= MAX_RECONNECT_ATTEMPTS {
            report_error!("Gave up reattaching to the remote shell");
            return;
        }
        self.reconnect_attempts += 1;
        // Back off from a quick first retry to one every 5 s.
        let delay = Duration::from_millis(250 * 2u64.pow(self.reconnect_attempts.min(5) - 1))
            .min(Duration::from_secs(5));
        ctx.spawn(Timer::after(delay), |me, _, ctx| me.reconnect(ctx));
    }

    fn reconnect(&mut self, ctx: &mut ModelContext<Self>) {
        if self.disconnected {
            return;
        }
        let Some(session_id) = self.session_id.clone() else {
            return;
        };
        let endpoint = create_session_endpoint();
        let separator = if endpoint.contains('?') { '&' } else { '?' };
        let url = format!("{endpoint}{separator}session={session_id}");
        ctx.spawn(
            WebSocket::connect(url, None /* protocols */),
            Self::on_ws_connection,
        );
    }

    /// Waits until the shell has started: its first output, then no output for
    /// [`SHELL_START_QUIET`] (at most [`SHELL_START_TIMEOUT`]). Until the shell's line editor
    /// reads input, the terminal holds a typed line in its 1024-byte canonical buffer
    /// (MAX_CANON on macOS) and drops the rest; the init line is longer. fish, which takes a
    /// moment to start, lost it.
    async fn wait_until_shell_reads_input(shell_output: &Receiver<()>) {
        use futures_util::future::{Either, select};
        let first = shell_output.recv();
        futures_util::pin_mut!(first);
        if let Either::Right(_) = select(first, Timer::after(SHELL_START_TIMEOUT)).await {
            return;
        }
        loop {
            let next = shell_output.recv();
            futures_util::pin_mut!(next);
            match select(next, Timer::after(SHELL_START_QUIET)).await {
                Either::Left((Ok(()), _)) => continue,
                _ => return,
            }
        }
    }

    /// Writes the init shell script to the "PTY", mimicking how we send the init shell script
    /// when there is a local pty:
    /// <https://github.com/warpdotdev/warp-internal/blob/747da2df83f2caa97e781ce284ceb226fb97a66c/app/src/terminal/local_tty/unix.rs#L338-L347>.
    /// Desktop hands bash and fish their script at launch (`--rcfile`, `--init-command`); here the
    /// shell is already running, so it gets the script through `eval`, which is what the
    /// single-quote escaping of [`init_shell_script_for_shell`] is for.
    async fn write_init_shell_script(
        sink: &mut impl Sink,
        shell_type: ShellType,
        terminal_model: &parking_lot::FairMutex<crate::terminal::TerminalModel>,
    ) -> anyhow::Result<()> {
        let session_id = crate::terminal::bootstrap::generate_session_id();
        terminal_model.lock().register_session_id(session_id);
        let script = init_shell_script_for_shell(shell_type, &crate::ASSETS, session_id);
        let line = match shell_type {
            ShellType::Zsh | ShellType::PowerShell => script,
            ShellType::Bash => format!(" eval '{script}'"),
            // Warp types the bootstrap right after the init hook. fish's bootstrap is one
            // `begin ... end` block, and fish's line editor redraws the whole growing block for
            // every chunk typed (quadratic; over 15 s), so fish reads it from the terminal
            // without the editor instead: raw mode for exact bytes, then the old mode back.
            ShellType::Fish => {
                let len =
                    crate::terminal::bootstrap::script_for_shell(ShellType::Fish, &crate::ASSETS)
                        .len();
                format!(
                    " eval '{script}'; set -l __warp_tty (command stty -g); command stty raw -echo; \
                     command head -c {len} | source; command stty $__warp_tty; set -e __warp_tty"
                )
            }
        };
        sink.send(Message::new_binary(line.into_bytes())).await?;

        sink.send(Message::new_binary(
            shell_type.execute_command_bytes().to_vec(),
        ))
        .await?;

        Ok(())
    }

    /// Writes environment variables that should be defined in the session
    /// before bootstrapping. This is a subset of the environment variables
    /// defined in `app/src/terminal/local_tty/unix.rs` that are necessary in
    /// order to dogfood Warp on Web over the remote tty.
    async fn write_env_vars(
        sink: &mut impl Sink,
        shell_type: ShellType,
        is_honor_ps1_enabled: bool,
        ssh_wrapper: SshWrapperEnv,
    ) -> anyhow::Result<()> {
        // This starts the init line typed into the shell; the leading space keeps it out of the
        // user's history file (HIST_IGNORE_SPACE / HISTCONTROL=ignorespace), like the bootstrap.
        let honor_ps1 = is_honor_ps1_enabled as u8;
        let mut env_vars = match shell_type {
            ShellType::Fish => format!(" set -gx WARP_HONOR_PS1 {honor_ps1};"),
            _ => format!(r#" WARP_HONOR_PS1="{honor_ps1}";"#),
        };
        // The host's shell runs on the user's machine, so it's a local session like a desktop
        // Warp shell: these make the bootstrap wrap `ssh` and Warpify the remote shell, as the
        // desktop PTY's environment does (local_tty/unix.rs).
        let vars = ssh_wrapper
            .vars()
            .map(|(name, value)| (name, value.to_owned()))
            .into_iter()
            .chain(cli_agent_env_vars());
        for (name, value) in vars {
            env_vars.push_str(&match shell_type {
                ShellType::Fish => format!(" set -gx {name} {value};"),
                _ => format!(r#" export {name}="{value}";"#),
            });
        }
        sink.send(Message::new_binary(env_vars.as_bytes().to_vec()))
            .await?;

        Ok(())
    }

    fn on_ws_connection(
        &mut self,
        connection: anyhow::Result<WebSocket>,
        ctx: &mut ModelContext<Self>,
    ) {
        let connection = match connection {
            Ok(connection) => connection,
            Err(_) if self.disconnected => return,
            Err(e) => {
                if self.session_id.is_some() && !self.shell_exited {
                    // Still reattaching (e.g. the network is back but not the host yet).
                    self.schedule_reconnect(ctx);
                } else {
                    report_error!(e.context("Failed to construct websocket connection"));
                }
                return;
            }
        };

        ctx.spawn(connection.split(), |me, (sink, stream), ctx| {
            me.start_websocket_listener_and_writer_tasks(sink, stream, ctx);
        });
    }

    /// Processes a byte slice through the `Processor`.
    /// Replies to the shell's terminal queries (device attributes, cursor position, colors) go
    /// back to the shell, like the local PTY's event loop does; fish, for one, waits 10 s at
    /// startup for an answer.
    fn process_pty_bytes(&mut self, bytes: &[u8]) {
        let mut replies = Vec::new();
        {
            let mut terminal_model = self.terminal_model.lock();
            self.parser
                .parse_bytes(&mut *terminal_model, bytes, &mut replies);
        }
        let _ = self.shell_output_tx.try_send(());
        if !replies.is_empty() && !self.replaying {
            let _ = self
                .replies_tx
                .try_send(EventLoopMessage::Input(Cow::Owned(replies)));
        }
        self.channel_event_listener.send_wakeup_event();
    }
}

impl Entity for EventLoop {
    type Event = EventLoopEvent;
}

#[cfg(test)]
#[path = "event_loop_tests.rs"]
mod tests;
