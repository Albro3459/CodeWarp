use std::io;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use async_channel::{Receiver, Sender};
use futures_util::SinkExt;
use parking_lot::FairMutex;
use serde::{Deserialize, Serialize};
use warp_errors::report_error;
use warpui::r#async::Timer;
use warpui::{Entity, ModelContext, SingletonEntity};
use websocket::{Message, Sink, Stream, WebSocket, WebsocketMessage as _};

use crate::terminal::bootstrap::init_shell_script_for_shell;
use crate::terminal::event_listener::ChannelEventListener;
use crate::terminal::model::ansi::Processor;
use crate::terminal::session_settings::SessionSettings;
use crate::terminal::shell::ShellType;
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
}

pub(super) struct EventLoop {
    terminal_model: Arc<FairMutex<TerminalModel>>,
    parser: Processor,
    event_loop_rx: Receiver<EventLoopMessage>,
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
}

impl EventLoop {
    /// Starts the [`EventLoop`] by starting a websocket connection with the server and
    /// bootstrapping the PTY.
    pub(super) fn start(
        model: Arc<FairMutex<TerminalModel>>,
        websocket_receiver: Receiver<EventLoopMessage>,
        channel_event_listener: ChannelEventListener,
        size_info: SizeInfo,
        ctx: &mut ModelContext<Self>,
    ) -> Self {
        let event_loop = Self::new(model, websocket_receiver, channel_event_listener);

        let url = Self::get_new_session_url(size_info);
        let response = WebSocket::connect(url, None /* protocols */);

        ctx.spawn(response, Self::on_ws_connection);

        event_loop
    }

    fn new(
        terminal_model: Arc<FairMutex<TerminalModel>>,
        websocket_receiver: Receiver<EventLoopMessage>,
        channel_event_listener: ChannelEventListener,
    ) -> Self {
        let (sink_tx, sink_rx) = async_channel::unbounded();
        Self {
            terminal_model,
            parser: Processor::default(),
            event_loop_rx: websocket_receiver,
            channel_event_listener,
            session_id: None,
            shell_exited: false,
            reconnect_attempts: 0,
            sink_tx,
            sink_rx,
            connected: Arc::new(AtomicBool::new(false)),
            writer_started: false,
        }
    }

    fn get_new_session_url(size_info: SizeInfo) -> String {
        let num_rows = size_info.rows;
        let num_cols = size_info.columns;

        let endpoint = create_session_endpoint();
        let separator = if endpoint.contains('?') { '&' } else { '?' };
        format!("{endpoint}{separator}num_rows={num_rows}&num_cols={num_cols}")
    }

    /// Starts tasks to listen to and write to the websocket. On a reconnect, hands the new sink to
    /// the running writer task instead of bootstrapping the shell again.
    fn start_websocket_listener_and_writer_tasks(
        &mut self,
        sink: impl Sink,
        stream: impl Stream,
        ctx: &mut ModelContext<Self>,
    ) {
        self.reconnect_attempts = 0;
        // TODO(alokedesai): Add a spawn_stream equivalent that runs on the background executor.
        ctx.spawn_stream_local(
            stream,
            |event_loop, message, _| {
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
                    event_loop.on_host_control(text);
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

        let terminal_model_for_init = self.terminal_model.clone();
        let receiver = self.event_loop_rx.clone();
        let new_sinks = self.sink_rx.clone();
        let connected = self.connected.clone();
        ctx.background_executor()
            .spawn(async move {
                let mut sink = sink;
                if let Err(e) = Self::write_env_vars(&mut sink, is_honor_ps1_enabled).await {
                    report_error!(e.context("Failed to write env vars to pty"));
                }
                if let Err(e) =
                    Self::write_zsh_init_shell_script(&mut sink, &terminal_model_for_init).await
                {
                    report_error!(e.context("Failed to write zsh bootstrap bytes to pty"));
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
                        let Some(outgoing) = Self::to_outgoing(message) else {
                            continue;
                        };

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
            // TODO(alokedesai): Implement shutdown on the network backed PTY.
            EventLoopMessage::Shutdown | EventLoopMessage::ChildExited => None,
        }
    }

    fn on_host_control(&mut self, text: &str) {
        match serde_json::from_str::<HostControl>(text) {
            Ok(HostControl::Session(id)) => self.session_id = Some(id),
            Ok(HostControl::Exited(code)) => {
                log::info!("Remote shell exited with code {code}");
                self.shell_exited = true;
            }
            Err(_) => report_error!("Received unknown text message from the PTY host"),
        }
    }

    fn on_connection_closed(&mut self, ctx: &mut ModelContext<Self>) {
        self.connected.store(false, Ordering::SeqCst);
        if self.shell_exited || self.session_id.is_none() {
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

    /// Writes the ZSH init shell script to the "PTY", mimicking how we send the init shell script
    /// when there is a local pty:
    /// <https://github.com/warpdotdev/warp-internal/blob/747da2df83f2caa97e781ce284ceb226fb97a66c/app/src/terminal/local_tty/unix.rs#L338-L347>.
    async fn write_zsh_init_shell_script(
        sink: &mut impl Sink,
        terminal_model: &parking_lot::FairMutex<crate::terminal::TerminalModel>,
    ) -> anyhow::Result<()> {
        let session_id = crate::terminal::bootstrap::generate_session_id();
        terminal_model.lock().register_session_id(session_id);
        let zsh_init_shell_script =
            init_shell_script_for_shell(ShellType::Zsh, &crate::ASSETS, session_id);
        sink.send(Message::new_binary(
            zsh_init_shell_script.as_bytes().to_vec(),
        ))
        .await?;

        sink.send(Message::new_binary(
            ShellType::Zsh.execute_command_bytes().to_vec(),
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
        is_honor_ps1_enabled: bool,
    ) -> anyhow::Result<()> {
        // This starts the init line typed into the shell; the leading space keeps it out of the
        // user's history file (HIST_IGNORE_SPACE / HISTCONTROL=ignorespace), like the bootstrap.
        let honor_ps1_env_var = format!(r#" WARP_HONOR_PS1="{}";"#, is_honor_ps1_enabled as u8);
        sink.send(Message::new_binary(honor_ps1_env_var.as_bytes().to_vec()))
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
    fn process_pty_bytes(&mut self, bytes: &[u8]) {
        let mut terminal_model = self.terminal_model.lock();
        self.parser
            .parse_bytes(&mut *terminal_model, bytes, &mut io::sink());
        self.channel_event_listener.send_wakeup_event();
    }
}

impl Entity for EventLoop {
    type Event = ();
}
