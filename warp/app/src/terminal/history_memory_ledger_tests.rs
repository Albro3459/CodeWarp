use settings::Setting as _;
use warpui::App;

use super::*;
use crate::test_util::settings::initialize_settings_for_tests;

const MB: usize = 1024 * 1024;

fn set_total_limit(app: &mut App, megabytes: usize) {
    TerminalSettings::handle(app).update(app, |settings, ctx| {
        let _ = settings
            .maximum_total_history_memory_mb
            .set_value(megabytes, ctx);
    });
}

#[test]
fn removing_a_pane_raises_the_level_for_the_rest() {
    App::test((), |mut app| async move {
        initialize_settings_for_tests(&mut app);
        set_total_limit(&mut app, 10);
        let ledger = HistoryMemoryLedger::handle(&app);
        let (small, large, largest) = (EntityId::new(), EntityId::new(), EntityId::new());

        ledger.update(&mut app, |ledger, ctx| {
            ledger.update_pane(small, MB, ctx);
            ledger.update_pane(large, 10 * MB, ctx);
            ledger.update_pane(largest, 20 * MB, ctx);
        });
        assert_eq!(
            ledger.read(&app, |ledger, _| ledger.level_bytes()),
            Some(4_194_277)
        );

        ledger.update(&mut app, |ledger, ctx| ledger.remove_pane(largest, ctx));
        assert_eq!(
            ledger.read(&app, |ledger, _| ledger.level_bytes()),
            Some(8_388_554)
        );

        // The one left is under the limit on its own
        ledger.update(&mut app, |ledger, ctx| ledger.remove_pane(large, ctx));
        assert_eq!(
            ledger.read(&app, |ledger, _| ledger.level_bytes()),
            Some(usize::MAX)
        );
    });
}

#[test]
fn the_level_changes_with_the_setting_and_only_then_tells_the_panes() {
    App::test((), |mut app| async move {
        initialize_settings_for_tests(&mut app);
        let ledger = HistoryMemoryLedger::handle(&app);
        let changes = std::rc::Rc::new(std::cell::Cell::new(0));
        app.update(|ctx| {
            let changes = changes.clone();
            ctx.subscribe_to_model(&ledger, move |_, _, _| changes.set(changes.get() + 1));
        });

        // No limit by default outside the browser
        assert_eq!(ledger.read(&app, |ledger, _| ledger.level_bytes()), None);

        set_total_limit(&mut app, 10);
        assert_eq!(
            ledger.read(&app, |ledger, _| ledger.level_bytes()),
            Some(usize::MAX)
        );
        assert_eq!(changes.get(), 1);

        let pane = EntityId::new();
        ledger.update(&mut app, |ledger, ctx| {
            ledger.update_pane(pane, 20 * MB, ctx)
        });
        assert_eq!(
            ledger.read(&app, |ledger, _| ledger.level_bytes()),
            Some(9_437_130)
        );
        assert_eq!(changes.get(), 2);

        // A report that does not move the level tells no one
        ledger.update(&mut app, |ledger, ctx| {
            ledger.update_pane(pane, 30 * MB, ctx)
        });
        assert_eq!(changes.get(), 2);

        set_total_limit(&mut app, 0);
        assert_eq!(ledger.read(&app, |ledger, _| ledger.level_bytes()), None);
        assert_eq!(changes.get(), 3);

        // Turning the limit back on starts from what panes report then, not from before
        set_total_limit(&mut app, 10);
        assert_eq!(
            ledger.read(&app, |ledger, _| ledger.level_bytes()),
            Some(usize::MAX)
        );
    });
}

#[test]
fn a_dropped_pane_leaves_the_ledger() {
    App::test((), |mut app| async move {
        initialize_settings_for_tests(&mut app);
        set_total_limit(&mut app, 10);
        let ledger = HistoryMemoryLedger::handle(&app);
        let (kept, dropped) = (EntityId::new(), EntityId::new());
        let share = ledger.read(&app, |ledger, _| ledger.share(dropped));
        ledger.update(&mut app, |ledger, ctx| {
            ledger.update_pane(kept, 6 * MB, ctx);
            ledger.update_pane(dropped, 20 * MB, ctx);
        });
        assert_eq!(
            ledger.read(&app, |ledger, _| ledger.level_bytes()),
            Some(4_718_565)
        );

        drop(share);
        // The ledger hears of the drop on its next turn
        warpui::r#async::Timer::after(std::time::Duration::from_millis(50)).await;
        assert_eq!(
            ledger.read(&app, |ledger, _| ledger.level_bytes()),
            Some(usize::MAX)
        );
    });
}
