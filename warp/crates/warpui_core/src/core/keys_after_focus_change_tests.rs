use pathfinder_geometry::vector::Vector2F;

use super::*;
use crate::event::{DispatchedEvent, KeyState};
use crate::platform::keyboard::KeyCode;
use crate::platform::test::DrawCall;

/// Takes typed characters and marked text only if its view had focus when it was rendered, like
/// Warp's editor and terminal.
struct FocusSnapshotInput {
    focused_at_render: bool,
    size: Option<Vector2F>,
    origin: Option<Point>,
}

impl Element for FocusSnapshotInput {
    fn layout(
        &mut self,
        constraint: SizeConstraint,
        _: &mut LayoutContext,
        _: &AppContext,
    ) -> Vector2F {
        self.size = Some(constraint.max);
        constraint.max
    }

    fn after_layout(&mut self, _: &mut AfterLayoutContext, _: &AppContext) {}

    fn paint(&mut self, origin: Vector2F, ctx: &mut PaintContext, _: &AppContext) {
        self.origin = Some(Point::from_vec2f(origin, ctx.scene.z_index()));
    }

    fn dispatch_event(
        &mut self,
        event: &DispatchedEvent,
        ctx: &mut EventContext,
        _: &AppContext,
    ) -> bool {
        if !self.focused_at_render {
            return false;
        }
        let action = match event.raw_event() {
            Event::TypedCharacters { chars } => InputAction::Type(chars.clone()),
            Event::SetMarkedText { marked_text, .. } => InputAction::SetMarked(marked_text.clone()),
            Event::ClearMarkedText => InputAction::ClearMarked,
            _ => return false,
        };
        ctx.dispatch_typed_action(action);
        true
    }

    fn size(&self) -> Option<Vector2F> {
        self.size
    }

    fn origin(&self) -> Option<Point> {
        self.origin
    }
}

#[derive(Debug)]
enum InputAction {
    Type(String),
    SetMarked(String),
    ClearMarked,
}

struct Input {
    window_id: WindowId,
    view_id: EntityId,
    text: String,
    /// Kept on blur, like a terminal's: only `ClearMarkedText` ends it.
    marked: Option<String>,
}

impl Input {
    fn new(ctx: &mut ViewContext<Self>) -> Self {
        Self {
            window_id: ctx.window_id(),
            view_id: ctx.view_id(),
            text: String::new(),
            marked: None,
        }
    }
}

impl Entity for Input {
    type Event = ();
}

impl View for Input {
    fn render(&self, app: &AppContext) -> Box<dyn Element> {
        FocusSnapshotInput {
            focused_at_render: app.focused_view_id(self.window_id) == Some(self.view_id),
            size: None,
            origin: None,
        }
        .finish()
    }

    fn ui_name() -> &'static str {
        "Input"
    }

    fn on_focus(&mut self, _: &FocusContext, ctx: &mut ViewContext<Self>) {
        ctx.notify();
    }

    fn on_blur(&mut self, _: &BlurContext, ctx: &mut ViewContext<Self>) {
        ctx.notify();
    }
}

impl TypedActionView for Input {
    type Action = InputAction;

    fn handle_action(&mut self, action: &InputAction, ctx: &mut ViewContext<Self>) {
        match action {
            InputAction::Type(chars) => self.text.push_str(chars),
            InputAction::SetMarked(marked) => self.marked = Some(marked.clone()),
            InputAction::ClearMarked => self.marked = None,
        }
        ctx.notify();
    }
}

/// Shows one input at a time, like a row of tabs.
#[derive(Default)]
struct Tabs {
    tabs: Vec<ViewHandle<Input>>,
    active: usize,
}

impl Tabs {
    fn show(&mut self, index: usize, ctx: &mut ViewContext<Self>) {
        self.active = index;
        ctx.focus(&self.tabs[index]);
        ctx.notify();
    }
}

impl Entity for Tabs {
    type Event = ();
}

impl View for Tabs {
    fn render(&self, _: &AppContext) -> Box<dyn Element> {
        match self.tabs.get(self.active) {
            Some(tab) => ChildView::new(tab).finish(),
            None => Empty::new().finish(),
        }
    }

    fn ui_name() -> &'static str {
        "Tabs"
    }
}

impl TypedActionView for Tabs {
    type Action = ();
}

/// Sends an event the way platforms do, through the window's event callback.
fn send(app: &mut App, window_id: WindowId, event: Event) {
    app.update(|ctx| {
        let window = ctx
            .windows()
            .platform_window(window_id)
            .expect("window should exist");
        (window.callbacks().event_callback)(event, ctx);
    });
}

fn type_chars(app: &mut App, window_id: WindowId, chars: &str) {
    send(
        app,
        window_id,
        Event::TypedCharacters {
            chars: chars.to_owned(),
        },
    );
}

fn frame_count(app: &App, window_id: WindowId) -> usize {
    app.presenter(window_id)
        .expect("window should have a presenter")
        .borrow()
        .frame_count()
}

fn texts(app: &App, tabs: &ViewHandle<Tabs>) -> Vec<String> {
    tabs.read(app, |tabs, app| {
        tabs.tabs
            .iter()
            .map(|tab| tab.as_ref(app).text.clone())
            .collect()
    })
}

#[test]
fn test_keys_typed_before_the_next_frame_go_to_the_new_focus() {
    App::test((), |mut app| async move {
        let (window_id, tabs) = app.add_window(WindowStyle::NotStealFocus, |_| Tabs::default());
        let first = app.add_typed_action_view(window_id, Input::new);
        let second = app.add_typed_action_view(window_id, Input::new);
        tabs.update(&mut app, |tabs, ctx| {
            tabs.tabs = vec![first, second];
            tabs.show(0, ctx);
        });
        type_chars(&mut app, window_id, "a");
        assert_eq!(texts(&app, &tabs), ["a", ""]);

        // From here, the window lays out only when it's built, like a real one on its next frame.
        app.update(|ctx| ctx.defer_unit_test_scene_builds());
        let frames = frame_count(&app, window_id);

        tabs.update(&mut app, |tabs, ctx| tabs.show(1, ctx));
        type_chars(&mut app, window_id, "e");
        assert_eq!(
            texts(&app, &tabs),
            ["a", "e"],
            "a key right after a switch goes to the new tab"
        );
        assert_eq!(
            frame_count(&app, window_id),
            frames + 1,
            "the switch builds the scene once"
        );

        // More keys in the same frame need no build: focus hasn't moved since the last one.
        type_chars(&mut app, window_id, "c");
        send(
            &mut app,
            window_id,
            Event::KeyDown {
                keystroke: Keystroke::parse("h").expect("keystroke should parse"),
                chars: "h".to_owned(),
                details: Default::default(),
                is_composing: false,
            },
        );
        type_chars(&mut app, window_id, "h");
        assert_eq!(texts(&app, &tabs), ["a", "ech"]);
        assert_eq!(
            frame_count(&app, window_id),
            frames + 1,
            "keys after the first don't rebuild"
        );

        // Mouse events hit what's on screen, so they don't build.
        tabs.update(&mut app, |tabs, ctx| tabs.show(0, ctx));
        send(
            &mut app,
            window_id,
            Event::MouseMoved {
                position: Vector2F::new(10., 10.),
                cmd: false,
                shift: false,
                is_synthetic: false,
            },
        );
        assert_eq!(
            frame_count(&app, window_id),
            frames + 1,
            "a mouse move doesn't build"
        );

        // Switching back before a frame sends the next key to the first tab.
        type_chars(&mut app, window_id, "o");
        assert_eq!(texts(&app, &tabs), ["ao", "ech"]);
        assert_eq!(frame_count(&app, window_id), frames + 2);
    })
}

fn marked(app: &App, tabs: &ViewHandle<Tabs>) -> Vec<Option<String>> {
    tabs.read(app, |tabs, app| {
        tabs.tabs
            .iter()
            .map(|tab| tab.as_ref(app).marked.clone())
            .collect()
    })
}

/// Two tabs, with the first shown and focused and its scene built.
fn two_tabs(app: &mut App) -> (WindowId, ViewHandle<Tabs>) {
    let (window_id, tabs) = app.add_window(WindowStyle::NotStealFocus, |_| Tabs::default());
    let first = app.add_typed_action_view(window_id, Input::new);
    let second = app.add_typed_action_view(window_id, Input::new);
    tabs.update(app, |tabs, ctx| {
        tabs.tabs = vec![first, second];
        tabs.show(0, ctx);
    });
    (window_id, tabs)
}

#[test]
fn test_marked_text_clear_after_focus_change_reaches_the_old_focus() {
    App::test((), |mut app| async move {
        let (window_id, tabs) = two_tabs(&mut app);
        let set_marked = |marked_text: &str| Event::SetMarkedText {
            marked_text: marked_text.to_owned(),
            selected_range: 0..0,
        };
        send(&mut app, window_id, set_marked("ㅎ"));
        assert_eq!(marked(&app, &tabs), [Some("ㅎ".to_owned()), None]);

        // A focus change ends the composition in the view that lost focus, before the next frame,
        // as macOS does when it closes the IME.
        app.update(|ctx| ctx.defer_unit_test_scene_builds());
        tabs.update(&mut app, |tabs, ctx| tabs.show(1, ctx));
        send(&mut app, window_id, Event::ClearMarkedText);
        assert_eq!(
            marked(&app, &tabs),
            [None, None],
            "the clear reaches the tab that held the marked text"
        );

        // A new composition goes to the new focus.
        send(&mut app, window_id, set_marked("ㄱ"));
        assert_eq!(marked(&app, &tabs), [None, Some("ㄱ".to_owned())]);
    })
}

#[test]
fn test_next_frame_draws_the_scene_built_for_a_key_until_something_changes() {
    App::test((), |mut app| async move {
        let (window_id, tabs) = two_tabs(&mut app);
        let draw_calls = |app: &App| {
            app.read(|ctx| {
                ctx.windows()
                    .platform_window(window_id)
                    .expect("window should exist")
                    .as_any()
                    .downcast_ref::<crate::platform::test::Window>()
                    .expect("a test window")
                    .take_draw_calls()
            })
        };
        app.update(|ctx| ctx.defer_unit_test_scene_builds());
        tabs.update(&mut app, |tabs, ctx| tabs.show(1, ctx));
        draw_calls(&app);

        // A key that changes nothing hands the window the scene it built, for the next frame.
        send(
            &mut app,
            window_id,
            Event::ModifierKeyChanged {
                key_code: KeyCode::ShiftLeft,
                state: KeyState::Pressed,
            },
        );
        assert_eq!(draw_calls(&app), [DrawCall::RenderScene]);

        // A key that changes a view asks for a new one, which drops the scene handed over.
        type_chars(&mut app, window_id, "e");
        assert_eq!(draw_calls(&app), [DrawCall::RequestRedraw]);
        assert_eq!(texts(&app, &tabs), ["", "e"]);
    })
}
