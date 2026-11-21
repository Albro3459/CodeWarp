use futures::channel::mpsc;
use warpui::{App, ModelHandle};

use super::*;
use crate::test_util::settings::initialize_settings_for_tests;

#[test]
fn shell_type_from_endpoint_reads_the_shell_parameter() {
    let endpoint = "ws://127.0.0.1:1/create?token=abc&shell=bash";
    assert_eq!(shell_type_from_endpoint(endpoint), ShellType::Bash);
    assert_eq!(
        shell_type_from_endpoint("ws://127.0.0.1:1/create?shell=fish&token=abc"),
        ShellType::Fish
    );
    assert_eq!(
        shell_type_from_endpoint("ws://127.0.0.1:1/create?shell=zsh"),
        ShellType::Zsh
    );
}

#[test]
fn shell_type_from_endpoint_defaults_to_zsh() {
    assert_eq!(
        shell_type_from_endpoint(CREATE_SESSION_ENDPOINT),
        ShellType::Zsh
    );
    assert_eq!(
        shell_type_from_endpoint("ws://127.0.0.1:1/create?token=abc&shell=nu"),
        ShellType::Zsh
    );
    // The host app can't run PowerShell through the remote PTY.
    assert_eq!(
        shell_type_from_endpoint("ws://127.0.0.1:1/create?shell=pwsh"),
        ShellType::Zsh
    );
}

/// One end of a test connection to the PTY host.
struct HostEnd {
    /// What the event loop sent.
    sent: mpsc::UnboundedReceiver<Message>,
    /// Sends the event loop the host's messages. Dropping it ends the connection.
    replies: mpsc::UnboundedSender<Result<Message, websocket::Error>>,
}

fn connection() -> (impl Sink, impl Stream, HostEnd) {
    let (sink, sent) = mpsc::unbounded();
    let (replies, stream) = mpsc::unbounded();
    let sink = sink.sink_map_err(|err| websocket::Error::from(anyhow::Error::new(err)));
    (sink, stream, HostEnd { sent, replies })
}

/// Returns an event loop with no connection yet, its terminal model and its message sender.
fn event_loop(
    app: &mut App,
) -> (
    ModelHandle<EventLoop>,
    Arc<FairMutex<TerminalModel>>,
    Sender<EventLoopMessage>,
) {
    initialize_settings_for_tests(app);
    let model = Arc::new(FairMutex::new(TerminalModel::mock(None, None)));
    let (tx, rx) = async_channel::unbounded();
    let event_loop = app.add_model(|_| {
        EventLoop::new(
            model.clone(),
            rx,
            tx.clone(),
            ChannelEventListener::new_for_test(),
        )
    });
    (event_loop, model, tx)
}

fn connect(event_loop: &ModelHandle<EventLoop>, app: &mut App) -> HostEnd {
    let (sink, stream, host) = connection();
    event_loop.update(app, |event_loop, ctx| {
        event_loop.start_websocket_listener_and_writer_tasks(sink, stream, ctx);
    });
    host
}

/// An adopted shell needs no bootstrap, so the writer goes straight to its messages.
fn adopt(host: &HostEnd) {
    let adopt = r#"{"adopt":{"session":"shell","session_ids":[]}}"#;
    host.replies
        .unbounded_send(Ok(Message::new_text(adopt.to_owned())))
        .unwrap();
}

async fn wait_until(mut condition: impl FnMut() -> bool) {
    for _ in 0..300 {
        if condition() {
            return;
        }
        Timer::after(Duration::from_millis(10)).await;
    }
    panic!("timed out");
}

fn is_closed(host: &mut HostEnd) -> bool {
    matches!(host.sent.try_next(), Ok(None))
}

/// The test, the event loop and the writer hold the model while the writer runs.
fn writer_ended(model: &Arc<FairMutex<TerminalModel>>) -> bool {
    Arc::strong_count(model) == 2
}

#[test]
fn disconnect_closes_the_socket_and_never_reconnects() {
    App::test((), |mut app| async move {
        let (event_loop, model, _tx) = event_loop(&mut app);
        let mut host = connect(&event_loop, &mut app);
        adopt(&host);
        wait_until(|| event_loop.read(&app, |event_loop, _| event_loop.session_id.is_some())).await;

        event_loop.update(&mut app, |event_loop, _| event_loop.disconnect());
        wait_until(|| is_closed(&mut host)).await;
        wait_until(|| writer_ended(&model)).await;

        // The host's end of a closed socket
        drop(host.replies);
        Timer::after(Duration::from_millis(100)).await;
        event_loop.read(&app, |event_loop, _| {
            assert!(!event_loop.connected.load(Ordering::SeqCst));
            assert_eq!(event_loop.reconnect_attempts, 0);
        });
    });
}

#[test]
fn reconnect_timer_does_nothing_after_disconnect() {
    App::test((), |mut app| async move {
        let (event_loop, _model, _tx) = event_loop(&mut app);
        event_loop.update(&mut app, |event_loop, ctx| {
            event_loop.session_id = Some("shell".to_owned());
            event_loop.schedule_reconnect(ctx);
            event_loop.disconnect();
        });

        // The first retry comes after 250 ms
        Timer::after(Duration::from_millis(600)).await;
        event_loop.read(&app, |event_loop, _| {
            assert_eq!(event_loop.reconnect_attempts, 1);
            assert!(!event_loop.writer_started);
        });
    });
}

#[test]
fn connection_made_after_disconnect_is_dropped() {
    App::test((), |mut app| async move {
        let (event_loop, model, _tx) = event_loop(&mut app);
        let first = connect(&event_loop, &mut app);
        adopt(&first);
        event_loop.update(&mut app, |event_loop, _| event_loop.disconnect());
        wait_until(|| writer_ended(&model)).await;

        // A reconnect that was in flight
        let mut late = connect(&event_loop, &mut app);

        assert!(late.replies.is_closed());
        assert!(is_closed(&mut late));
    });
}

#[test]
fn writer_ends_on_disconnect_while_waiting_for_a_connection() {
    App::test((), |mut app| async move {
        let (event_loop, model, tx) = event_loop(&mut app);
        let host = connect(&event_loop, &mut app);
        adopt(&host);
        wait_until(|| event_loop.read(&app, |event_loop, _| event_loop.session_id.is_some())).await;
        // The connection dropped, and the writer holds input until the next one
        event_loop.update(&mut app, |event_loop, _| {
            event_loop.connected.store(false, Ordering::SeqCst);
        });
        tx.try_send(EventLoopMessage::Input(Cow::Borrowed(b"ls")))
            .unwrap();
        Timer::after(Duration::from_millis(50)).await;
        assert!(!writer_ended(&model));

        event_loop.update(&mut app, |event_loop, _| event_loop.disconnect());

        wait_until(|| writer_ended(&model)).await;
    });
}

#[test]
fn writer_ends_on_disconnect_before_the_shell_starts() {
    App::test((), |mut app| async move {
        let (event_loop, model, _tx) = event_loop(&mut app);
        let mut host = connect(&event_loop, &mut app);
        Timer::after(Duration::from_millis(50)).await;
        assert!(!writer_ended(&model));

        event_loop.update(&mut app, |event_loop, _| event_loop.disconnect());

        wait_until(|| is_closed(&mut host)).await;
        wait_until(|| writer_ended(&model)).await;
    });
}

#[test]
fn disconnect_closes_the_newest_connection() {
    App::test((), |mut app| async move {
        let (event_loop, model, _tx) = event_loop(&mut app);
        let first = connect(&event_loop, &mut app);
        adopt(&first);
        wait_until(|| event_loop.read(&app, |event_loop, _| event_loop.session_id.is_some())).await;
        // A reconnect hands the idle writer a new connection, which it takes only when it next
        // sends
        let mut second = connect(&event_loop, &mut app);

        event_loop.update(&mut app, |event_loop, _| event_loop.disconnect());

        wait_until(|| is_closed(&mut second)).await;
        wait_until(|| writer_ended(&model)).await;
    });
}

#[test]
fn failed_connect_after_disconnect_does_not_retry() {
    App::test((), |mut app| async move {
        let (event_loop, _model, _tx) = event_loop(&mut app);
        event_loop.update(&mut app, |event_loop, ctx| {
            event_loop.session_id = Some("shell".to_owned());
            event_loop.disconnect();
            // A reconnect that was in flight
            event_loop.on_ws_connection(Err(anyhow::anyhow!("connection refused")), ctx);
            assert_eq!(event_loop.reconnect_attempts, 0);
        });
    });
}

/// Sends the event loop the host's text messages in order.
fn send_text(host: &HostEnd, messages: &[&str]) {
    for message in messages {
        host.replies
            .unbounded_send(Ok(Message::new_text((*message).to_owned())))
            .unwrap();
    }
}

/// Returns an event loop whose terminal's exit reasons arrive on the receiver.
fn event_loop_with_exits(
    app: &mut App,
) -> (
    ModelHandle<EventLoop>,
    Receiver<crate::terminal::event::Event>,
) {
    initialize_settings_for_tests(app);
    let (events_tx, events_rx) = async_channel::unbounded();
    let listener = ChannelEventListener::builder_for_test()
        .with_terminal_events_tx(events_tx)
        .build();
    let model = Arc::new(FairMutex::new(TerminalModel::mock(None, Some(listener))));
    let (tx, rx) = async_channel::unbounded();
    let event_loop =
        app.add_model(|_| EventLoop::new(model, rx, tx, ChannelEventListener::new_for_test()));
    (event_loop, events_rx)
}

fn exit_reasons(events: &Receiver<crate::terminal::event::Event>) -> Vec<ExitReason> {
    std::iter::from_fn(|| events.try_recv().ok())
        .filter_map(|event| match event {
            crate::terminal::event::Event::Exit { reason } => Some(reason),
            _ => None,
        })
        .collect()
}

#[test]
fn thread_closed_exits_with_its_reason_and_never_reconnects() {
    App::test((), |mut app| async move {
        let (event_loop, events) = event_loop_with_exits(&mut app);
        let host = connect(&event_loop, &mut app);
        adopt(&host);
        send_text(&host, &[r#""thread_closed""#, r#"{"exited":0}"#]);
        wait_until(|| event_loop.read(&app, |event_loop, _| event_loop.shell_exited)).await;
        Timer::after(Duration::from_millis(50)).await;

        let reasons = exit_reasons(&events);
        assert_eq!(reasons.len(), 1);
        assert!(matches!(reasons[0], ExitReason::ThreadClosed));

        // The host's end of the closed socket
        drop(host.replies);
        Timer::after(Duration::from_millis(600)).await;
        event_loop.read(&app, |event_loop, _| {
            assert!(!event_loop.connected.load(Ordering::SeqCst));
            assert_eq!(event_loop.reconnect_attempts, 0);
        });
    });
}

#[test]
fn exit_without_thread_closed_is_a_plain_exit() {
    App::test((), |mut app| async move {
        let (event_loop, events) = event_loop_with_exits(&mut app);
        let host = connect(&event_loop, &mut app);
        adopt(&host);
        send_text(&host, &[r#"{"exited":0}"#]);
        wait_until(|| event_loop.read(&app, |event_loop, _| event_loop.shell_exited)).await;
        Timer::after(Duration::from_millis(50)).await;

        let reasons = exit_reasons(&events);
        assert_eq!(reasons.len(), 1);
        assert!(matches!(
            reasons[0],
            ExitReason::ShellProcessExited {
                status: ObservedExitStatus::Code(0)
            }
        ));
    });
}
