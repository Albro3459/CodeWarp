use std::collections::HashMap;

use settings::Setting as _;
use warpui::{Entity, EntityId, ModelContext, SingletonEntity};

use super::model::blocks::history_memory_level;
use super::settings::{TerminalSettings, TerminalSettingsChangedEvent};

/// The history each pane holds, and the level that keeps all of them together under
/// `terminal.maximum_total_history_memory_mb`. Panes apply the level whenever it changes
pub struct HistoryMemoryLedger {
    pane_bytes: HashMap<EntityId, usize>,
    level_bytes: Option<usize>,
    released_tx: async_channel::Sender<EntityId>,
}

pub struct HistoryMemoryLevelChanged;

/// Takes a pane out of the ledger when it is dropped, so the other panes stop giving up blocks
/// for it. A view is dropped without a context, so the ledger hears of it through a channel
pub struct HistoryMemoryShare {
    pane_id: EntityId,
    released_tx: async_channel::Sender<EntityId>,
}

impl Drop for HistoryMemoryShare {
    fn drop(&mut self) {
        let _ = self.released_tx.try_send(self.pane_id);
    }
}

impl HistoryMemoryLedger {
    pub fn new(ctx: &mut ModelContext<Self>) -> Self {
        ctx.subscribe_to_model(&TerminalSettings::handle(ctx), |me, _, event, ctx| {
            if matches!(
                event,
                TerminalSettingsChangedEvent::MaximumTotalHistoryMemoryMb { .. }
            ) {
                me.update_level(ctx);
            }
        });
        let (released_tx, released_rx) = async_channel::unbounded();
        let _ = ctx.spawn_stream_local(
            released_rx,
            |me, pane_id, ctx| me.remove_pane(pane_id, ctx),
            |_, _| {},
        );
        Self {
            pane_bytes: HashMap::new(),
            level_bytes: history_memory_level([], Self::limit_megabytes(ctx)),
            released_tx,
        }
    }

    /// What each pane may hold, see [`history_memory_level`]
    pub fn level_bytes(&self) -> Option<usize> {
        self.level_bytes
    }

    pub fn share(&self, pane_id: EntityId) -> HistoryMemoryShare {
        HistoryMemoryShare {
            pane_id,
            released_tx: self.released_tx.clone(),
        }
    }

    pub fn update_pane(&mut self, pane_id: EntityId, bytes: usize, ctx: &mut ModelContext<Self>) {
        if self.pane_bytes.insert(pane_id, bytes) != Some(bytes) {
            self.update_level(ctx);
        }
    }

    fn remove_pane(&mut self, pane_id: EntityId, ctx: &mut ModelContext<Self>) {
        if self.pane_bytes.remove(&pane_id).is_some() {
            self.update_level(ctx);
        }
    }

    fn limit_megabytes(ctx: &ModelContext<Self>) -> usize {
        *TerminalSettings::as_ref(ctx)
            .maximum_total_history_memory_mb
            .value()
    }

    fn update_level(&mut self, ctx: &mut ModelContext<Self>) {
        let limit_megabytes = Self::limit_megabytes(ctx);
        if limit_megabytes == 0 {
            // Panes stop reporting while the limit is off, so what they last said goes stale
            self.pane_bytes.clear();
        }
        let level_bytes = history_memory_level(self.pane_bytes.values().copied(), limit_megabytes);
        if level_bytes != self.level_bytes {
            self.level_bytes = level_bytes;
            ctx.emit(HistoryMemoryLevelChanged);
        }
    }
}

impl Entity for HistoryMemoryLedger {
    type Event = HistoryMemoryLevelChanged;
}

impl SingletonEntity for HistoryMemoryLedger {}

#[cfg(test)]
#[path = "history_memory_ledger_tests.rs"]
mod tests;
