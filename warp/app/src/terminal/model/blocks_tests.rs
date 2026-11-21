use float_cmp::{approx_eq, assert_approx_eq};
use itertools::Itertools;
use parking_lot::FairMutex;
use warp_core::features::FeatureFlag;
use warp_core::semantic_selection::SemanticSelection;
use warpui::App;
use warpui::elements::DEFAULT_UI_LINE_HEIGHT_RATIO;
use warpui::text::SelectionType;
use warpui::units::IntoLines;

use super::*;
use crate::ai::agent::AIAgentActionId;
use crate::settings::TerminalSpacing;
use crate::terminal::block_list_viewport::{ScrollLines, ScrollPosition};
use crate::terminal::event::Event;
use crate::terminal::model::ansi::Handler;
use crate::terminal::model::block::AgentInteractionMetadata;
use crate::terminal::model::index::Side;
use crate::terminal::model::terminal_model::SelectedBlocks;
use crate::terminal::model::test_utils::TestBlockListBuilder;
use crate::terminal::model::{TerminalModel, test_utils};
use crate::terminal::view::{InlineBannerItem, InlineBannerType};
use crate::terminal::{BlockListSettings, SizeUpdateReason};

pub fn input_string(block_list: &mut BlockList, input: &str) {
    for c in input.chars() {
        block_list.input(c);
    }
}

// Returns a block list in the PostBootstrapPrecmd stage. Use this to perform tests
// about the block list, and disregard the behavior of the hidden bootstrapping block.
pub fn new_bootstrapped_block_list(
    block_sizes_override: Option<BlockSize>,
    honor_ps1_override: Option<bool>,
    channel_event_proxy: ChannelEventListener,
) -> BlockList {
    let mut builder = TestBlockListBuilder::new().with_channel_event_proxy(channel_event_proxy);
    if let Some(honor_ps1) = honor_ps1_override {
        builder = builder.with_honor_ps1(honor_ps1);
    }
    if let Some(block_sizes) = block_sizes_override {
        builder = builder.with_block_sizes(block_sizes);
    }

    let mut block_list = builder.build();
    advance_to_bootstrapped(&mut block_list, Default::default());

    assert_eq!(block_list.blocks().len(), 3);
    block_list
}

// Helper function to create dummy blocks
pub fn insert_block(block_list: &mut BlockList, command: &str, output: &str) -> BlockIndex {
    // Create a block.
    block_list.start_active_block();

    let block_index = block_list.active_block_index();

    // Fill the command grid.  This logic splits on newlines, invoking
    // `linefeed()` only when a `\n` character actually appears in the input
    // string.
    let mut lines = command.split('\n');
    if let Some(line) = lines.next() {
        input_string(block_list, line);
    }
    for line in lines {
        block_list.carriage_return();
        block_list.linefeed();
        input_string(block_list, line);
    }
    block_list.preexec(Default::default());

    // Fill the output grid.  This logic splits on newlines, invoking
    // `linefeed()` only when a `\n` character actually appears in the input
    // string.
    let mut lines = output.split('\n');
    if let Some(line) = lines.next() {
        input_string(block_list, line);
    }
    for line in lines {
        block_list.carriage_return();
        block_list.linefeed();
        input_string(block_list, line);
    }
    command_finished_and_precmd(block_list);

    block_index
}

// Helper function to create dummy blocks, with custom prompts.
pub fn insert_block_with_prompt(
    block_list: &mut BlockList,
    prompt: &str,
    command: &str,
    output: &str,
) -> BlockIndex {
    block_list.prompt_only_precmd(PromptMetadata {
        ps1: Some(hex::encode(prompt)),
        honor_ps1: Some(true),
        ..Default::default()
    });

    block_list.prompt_marker(ansi::PromptMarker::StartPrompt {
        kind: ansi::PromptKind::Initial,
    });
    // Fill the prompt grid.  This logic splits on newlines, adding a
    // CR/LF only when a `\n` character actually appears in the input
    // string.
    let mut lines = prompt.split('\n');
    if let Some(line) = lines.next() {
        input_string(block_list, line);
    }
    for line in lines {
        block_list.carriage_return();
        block_list.linefeed();
        input_string(block_list, line);
    }
    block_list.prompt_marker(ansi::PromptMarker::EndPrompt);

    insert_block(block_list, command, output)
}

/// Calling `command_finished` is all that's necessary for tests that only
/// advance the block list and check the state (e.g. like the length of the
/// block list, the bootstrapped state). Tests that check for messages sent to the
/// view need to also call `precmd_with_completion_metadata`.
pub fn command_finished_and_precmd(block_list: &mut BlockList) {
    let completion_metadata = ansi::CompletionMetadata::default();
    block_list.command_finished(CommandFinishedValue {
        completion_metadata: completion_metadata.clone(),
        ..Default::default()
    });
    block_list.precmd_with_completion_metadata(PrecmdValue {
        completion_metadata,
        prompt_metadata: PromptMetadata::default(),
    });
}

#[test]
fn classifies_next_block_ids_relative_to_the_active_block() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());
    let previous_active_id = block_list.active_block_id().clone();
    let next_block_id = BlockId::new();

    assert_eq!(
        block_list.classify_next_block_id(&previous_active_id),
        NextBlockIdDisposition::ActiveDuplicate
    );
    assert_eq!(
        block_list.classify_next_block_id(&next_block_id),
        NextBlockIdDisposition::Novel
    );

    block_list.complete_active_block_and_advance(ansi::CompletionMetadata {
        exit_code: 0.into(),
        next_block_id: next_block_id.clone(),
    });

    assert_eq!(
        block_list.classify_next_block_id(&previous_active_id),
        NextBlockIdDisposition::ExistingCollision
    );
    assert_eq!(
        block_list.classify_next_block_id(&next_block_id),
        NextBlockIdDisposition::ActiveDuplicate
    );
}
fn drain_terminal_events(events_rx: &async_channel::Receiver<Event>) -> Vec<Event> {
    let mut events = Vec::new();
    while let Ok(event) = events_rx.try_recv() {
        events.push(event);
    }
    events
}

/// Advances the block list to the ScriptExecution stage.
fn advance_to_script_execution(block_list: &mut BlockList) {
    assert!(
        block_list.bootstrap_stage == BootstrapStage::RestoreBlocks
            || block_list.bootstrap_stage == BootstrapStage::WarpInput,
        "Unexpected bootstrap stage: {:?}",
        block_list.bootstrap_stage
    );

    command_finished_and_precmd(block_list);
    assert_eq!(block_list.bootstrap_stage, BootstrapStage::ScriptExecution);
}

/// Advances the block list through bootstrapping (to the PostBootstrapPrecmd
/// stage).
fn advance_to_bootstrapped(block_list: &mut BlockList, data: BootstrappedValue) {
    if block_list.bootstrap_stage == BootstrapStage::RestoreBlocks
        || block_list.bootstrap_stage == BootstrapStage::WarpInput
    {
        advance_to_script_execution(block_list);
    }

    block_list.bootstrapped(data);

    command_finished_and_precmd(block_list);
    assert_eq!(
        block_list.bootstrap_stage,
        BootstrapStage::PostBootstrapPrecmd
    );
}

#[test]
fn test_iterm_image_renders_in_script_execution_block() {
    let _iterm_images = FeatureFlag::ITermImages.override_enabled(true);
    let mut block_list = TestBlockListBuilder::new().build();
    advance_to_script_execution(&mut block_list);

    assert_eq!(block_list.bootstrap_stage, BootstrapStage::ScriptExecution);
    assert!(block_list.active_block().started());

    block_list.handle_completed_iterm_image(test_utils::test_iterm_image(1));
    block_list.on_finish_byte_processing(&ansi::ProcessorInput::new(&[]));

    assert!(block_list.active_block().started());
    assert!(!block_list.active_block().output_grid().is_empty());
    assert!(
        block_list
            .active_block()
            .is_visible(&crate::terminal::model::block::TranscriptScope::Terminal)
    );
}

#[test]
fn test_invalid_iterm_image_does_not_render_in_script_execution_block() {
    let _iterm_images = FeatureFlag::ITermImages.override_enabled(true);
    let mut block_list = TestBlockListBuilder::new().build();
    let mut image = test_utils::test_iterm_image(1);
    image.metadata.desired_width = Some((
        0,
        crate::terminal::model::iterm_image::ITermImageDimensionUnit::Cell,
    ));
    advance_to_script_execution(&mut block_list);

    assert_eq!(block_list.bootstrap_stage, BootstrapStage::ScriptExecution);
    assert!(block_list.active_block().started());

    block_list.handle_completed_iterm_image(image);
    block_list.on_finish_byte_processing(&ansi::ProcessorInput::new(&[]));
    assert!(block_list.active_block().started());
    assert!(block_list.active_block().output_grid().is_empty());
}

#[test]
fn test_kitty_image_renders_in_script_execution_block() {
    let _kitty_images = FeatureFlag::KittyImages.override_enabled(true);
    let mut block_list = TestBlockListBuilder::new().build();
    let mut metadata = test_utils::test_kitty_image_metadata_map(1);
    advance_to_script_execution(&mut block_list);

    assert_eq!(block_list.bootstrap_stage, BootstrapStage::ScriptExecution);
    assert!(block_list.active_block().started());

    block_list
        .handle_completed_kitty_action(
            test_utils::test_kitty_store_and_display_action(1, 1),
            &mut metadata,
        )
        .expect("kitty action should be handled")
        .expect("kitty action should render");
    block_list.on_finish_byte_processing(&ansi::ProcessorInput::new(&[]));

    assert!(block_list.active_block().started());
    assert!(!block_list.active_block().output_grid().is_empty());
    assert!(
        block_list
            .active_block()
            .is_visible(&crate::terminal::model::block::TranscriptScope::Terminal)
    );
}

#[test]
fn test_kitty_store_only_does_not_render_in_script_execution_block() {
    let _kitty_images = FeatureFlag::KittyImages.override_enabled(true);
    let mut block_list = TestBlockListBuilder::new().build();
    let mut metadata = test_utils::test_kitty_image_metadata_map(1);
    advance_to_script_execution(&mut block_list);

    assert_eq!(block_list.bootstrap_stage, BootstrapStage::ScriptExecution);
    assert!(block_list.active_block().started());

    block_list
        .handle_completed_kitty_action(test_utils::test_kitty_store_only_action(1), &mut metadata)
        .expect("kitty action should be handled")
        .expect("kitty action should store");
    block_list.on_finish_byte_processing(&ansi::ProcessorInput::new(&[]));
    assert!(block_list.active_block().started());
    assert!(block_list.active_block().output_grid().is_empty());
}

#[test]
fn test_iterm_image_early_output_routes_to_background_block() {
    let _iterm_images = FeatureFlag::ITermImages.override_enabled(true);
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());
    let blocks_before = block_list.blocks.len();

    assert!(block_list.is_early_output());

    block_list.handle_completed_iterm_image(test_utils::test_iterm_image(2));

    assert_eq!(block_list.blocks.len(), blocks_before + 1);
    let background_block = &block_list.blocks[block_list.blocks.len() - 2];
    assert!(background_block.is_background());
    assert!(!background_block.output_grid().is_empty());
    assert!(!block_list.active_block().started());
}

#[test]
fn test_kitty_image_early_output_routes_to_background_block() {
    let _kitty_images = FeatureFlag::KittyImages.override_enabled(true);
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());
    let mut metadata = test_utils::test_kitty_image_metadata_map(2);
    let blocks_before = block_list.blocks.len();

    assert!(block_list.is_early_output());

    block_list
        .handle_completed_kitty_action(
            test_utils::test_kitty_store_and_display_action(2, 1),
            &mut metadata,
        )
        .expect("kitty action should be handled")
        .expect("kitty action should render");

    assert_eq!(block_list.blocks.len(), blocks_before + 1);
    let background_block = &block_list.blocks[block_list.blocks.len() - 2];
    assert!(background_block.is_background());
    assert!(!background_block.output_grid().is_empty());
    assert!(!block_list.active_block().started());
}

#[test]
fn test_kitty_store_only_early_output_does_not_create_background_block() {
    let _kitty_images = FeatureFlag::KittyImages.override_enabled(true);
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());
    let mut metadata = test_utils::test_kitty_image_metadata_map(2);
    let blocks_before = block_list.blocks.len();

    assert!(block_list.is_early_output());

    block_list
        .handle_completed_kitty_action(test_utils::test_kitty_store_only_action(2), &mut metadata)
        .expect("kitty action should be handled")
        .expect("kitty action should store");

    assert_eq!(block_list.blocks.len(), blocks_before);
    assert!(!block_list.active_block().started());
}

#[test]
fn test_zero_sized_kitty_early_output_does_not_create_background_block() {
    let _kitty_images = FeatureFlag::KittyImages.override_enabled(true);
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());
    let mut metadata = test_utils::test_kitty_image_metadata_map(2);
    let mut action = test_utils::test_kitty_store_and_display_action(2, 1);
    let blocks_before = block_list.blocks.len();

    if let KittyAction::StoreAndDisplay(action) = &mut action {
        action.placement_data.cols = Some(0);
    }

    assert!(block_list.is_early_output());

    block_list
        .handle_completed_kitty_action(action, &mut metadata)
        .expect("kitty action should be handled")
        .expect("kitty action should be ignored");

    assert_eq!(block_list.blocks.len(), blocks_before);
    assert!(!block_list.active_block().started());
}

// This test covers the case where sometimes sumtree could have inconsistency
// where its internal node holds a larger summary than all its children nodes' summary combined
// due to floating point precision error. SumTree should be able to handle this case
// and place the cursor in the right leaf node.
#[test]
fn test_cursor_seeking_in_sumtree_with_floating_point_inconsistency() {
    let mut tree = SumTree::<BlockHeightItem>::new();
    // Heights from an actual error state.
    let heights: Vec<f32> = vec![
        873.19, 0.0, 4.19, 4.19, 4.19, 4.19, 4.19, 4.19, 4.19, 4.19, 4.19, 4.19, 4.19, 4.19, 4.19,
        4.19, 4.19, 4.19, 5.19, 4.19, 4.19, 4.19, 4.19, 4.19, 4.19, 4.19, 4.19, 4.19, 4.19, 4.19,
        4.19, 4.19, 4.19, 4.19, 5.19, 4.19, 4.19, 4.19, 4.19, 4.19, 4.19, 4.19, 4.19, 0.0,
    ];

    let items: Vec<BlockHeightItem> = heights
        .iter()
        .cloned()
        .map(|height| BlockHeightItem::Block(height.into()))
        .collect();

    for item in items {
        tree.push(item);
    }

    // Sum of all the heights.  We use this instead of a manually-computed sum
    // because the IEEE 754 representation of the individual block heights is
    // not exactly the same as the decimal representation, and so we can't use
    // 1046.98 as the total height (the sum of the heights in decimal).
    let total_sum = tree.extent::<BlockHeight>().0;

    let mut cursor = tree.cursor::<BlockHeight, BlockHeightSummary>();
    // Seeking at total sum with bias to the right should put the cursor in the end.
    cursor.seek_clamped(&BlockHeight::from(total_sum), SeekBias::Right);
    assert!(cursor.item().is_none());

    // Seeking at total sum with bias to the left should put the cursor at the last non-zero item.
    cursor.seek_clamped(&BlockHeight::from(total_sum), SeekBias::Left);
    assert_lines_approx_eq!(cursor.item().unwrap().height().into_lines(), 4.19);

    // Seeking at a smaller sum should still work. It should put the cursor at the last non-zero item.
    cursor.seek_clamped(&BlockHeight::from(1046.9797), SeekBias::Right);
    assert_lines_approx_eq!(cursor.item().unwrap().height().into_lines(), 4.19);
}

#[test]
fn test_internal_consistency_of_block_height_summing() {
    let mut tree = SumTree::<BlockHeightItem>::new();
    // Heights taken from an actual crash
    let heights: Vec<f32> = vec![
        7.69, 458.69, 5.69, 7.69, 7.69, 40.69, 944.69, 641.69, 116.69, 65.69, 143.69, 1.5, 0., 0.,
        45.0, 0.,
    ];
    let items: Vec<BlockHeightItem> = heights
        .iter()
        .cloned()
        .map(|height| BlockHeightItem::Block(height.into()))
        .collect();
    tree.extend(items);

    let mut cursor = tree.cursor::<BlockHeight, BlockHeightSummary>();
    // Should seek to between elements 11 and 12
    cursor.seek(&BlockHeight::from(2442.0898), SeekBias::Right);
    // Getting the item here should not cause a crash and should return the correct item.
    assert_lines_approx_eq!(cursor.item().unwrap().height().into_lines(), 1.5);

    let mut cursor = tree.cursor::<BlockHeight, BlockHeightSummary>();
    // Increasing the seek position slightly should seek to between elements 13 and 14
    cursor.seek(&BlockHeight::from(2442.1), SeekBias::Right);
    // Getting the item here should not cause a crash and should return the correct item.
    assert_lines_approx_eq!(cursor.item().unwrap().height().into_lines(), 45.);
}

#[test]
fn test_update_padding_block_heights() {
    App::test((), |app| async move {
        app.add_singleton_model(BlockListSettings::new_with_defaults);
        let mut block_list =
            new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());

        // Create two blocks, each with 3 command lines and 3 output lines.
        for _ in 0..2 {
            insert_block(&mut block_list, "foo\nbar\nbazz", "foo\nbar\nbazz");
        }

        let current_block_height = block_list.block_heights().summary().height;

        let spacing = app.read(|ctx| TerminalSpacing::compact(DEFAULT_UI_LINE_HEIGHT_RATIO, ctx));
        block_list
            .update_blockheight_items(spacing.block_padding, spacing.subshell_separator_height);

        let new_block_height = block_list.block_heights().summary().height;
        assert!(!approx_eq!(Lines, current_block_height, new_block_height));
    });
}

// Disabled because it's flaky on CI.
// #[test]
// pub fn test_clear_visible_screen() {
//     let mut block_list = new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());

//     // Create two blocks, each with 3 command lines and 3 output lines.
//     for _ in 0..2 {
//         insert_block(&mut block_list, "foo\nbar\nbazz\n", "foo\nbar\nbazz\n");
//     }

//     // Three from the bootstrapped block list, plus two calls to `block_finished`.
//     assert_eq!(block_list.blocks.len(), 5);

//     assert_float_eq!(block_list.blocks[0].height(), 0.);
//     assert_float_eq!(block_list.blocks[1].height(), 0.);
//     assert_float_eq!(block_list.blocks[2].height(), 8.5);
//     assert_float_eq!(block_list.blocks[3].height(), 8.5);
//     assert_float_eq!(block_list.blocks[4].height(), 0.);

//     assert_lines_approx_eq!(block_list.block_heights.summary().height, 17.);
//     block_list.set_next_gap_height_in_lines(17.0.into_lines());

//     // Now clear the visible screen--the number of blocks shouldn't change but total height
//     // should increase by the size of the visible screen (10).
//     block_list.clear_visible_screen();

//     assert_eq!(block_list.blocks.len(), 5);
//     assert_lines_approx_eq!(block_list.block_heights.summary().height, 34.);

//     // The active block should be after the gap within the sumtree.
//     assert_eq!(block_list.block_heights.summary().total_count, 6);
//     assert_eq!(block_list.active_gap.as_ref().unwrap().index, 4);
//     assert_lines_approx_eq!(block_list.active_gap.as_ref().unwrap().current_height, 17.);

//     // Update the height of the active block to now be 5 lines--the active gap should shrink.
//     block_list.start_active_block();
//     input_string(&mut block_list, "foo");
//     block_list.linefeed();
//     input_string(&mut block_list, "bar");
//     block_list.linefeed();
//     input_string(&mut block_list, "bazz");

//     assert_float_eq!(block_list.blocks[4].height(), 5.);
//     assert_lines_approx_eq!(block_list.block_heights.summary().height, 34.);
//     assert_lines_approx_eq!(block_list.active_gap.as_ref().unwrap().current_height, 12.);

//     // Clear the screen again--ensure there's still only one gap that is reset.
//     block_list.clear_visible_screen();
//     assert_lines_approx_eq!(block_list.block_heights.summary().height, 39.);
//     assert_lines_approx_eq!(block_list.active_gap.as_ref().unwrap().current_height, 17.);
//     assert_eq!(block_list.active_gap.as_ref().unwrap().index, 5);

//     // Add a new block with many lines--the active gap should no longer exist.
//     block_list.active_block_mut().finish(0);
//     block_list.update_active_block_height();

//     command_finished_and_precmd(&mut block_list);
//     block_list.start_active_block();
//     for _ in 0..20 {
//         input_string(&mut block_list, "foo");
//         block_list.linefeed();
//     }

//     assert_lines_approx_eq!(block_list.block_heights.summary().height, 44.0);
//     assert!(block_list.active_gap.is_none());
// }

#[test]
pub fn test_script_execution_block() {
    let (events_tx, events_rx) = async_channel::unbounded();
    let channel_event_proxy = ChannelEventListener::builder_for_test()
        .with_terminal_events_tx(events_tx)
        .build();

    let mut block_list = TestBlockListBuilder::new()
        .with_channel_event_proxy(channel_event_proxy.clone())
        .build();
    advance_to_script_execution(&mut block_list);

    // We have the `WarpInput` block and the current script execution block.
    assert_eq!(block_list.blocks.len(), 2);
    assert!(block_list.active_block().started());
    // Ensure that script execution block has a height of 0 if nothing was added to it.
    assert!(
        block_list
            .active_block()
            .is_empty(&crate::terminal::model::block::TranscriptScope::Terminal)
    );

    advance_to_bootstrapped(&mut block_list, Default::default());

    // We should have three blocks after the last `block_finished`.
    assert_eq!(block_list.blocks.len(), 3);

    let mut block_list = TestBlockListBuilder::new()
        .with_channel_event_proxy(channel_event_proxy)
        .build();
    advance_to_script_execution(&mut block_list);

    assert_eq!(block_list.blocks.len(), 2);
    assert!(block_list.active_block().started());
    assert!(
        block_list
            .active_block()
            .is_empty(&crate::terminal::model::block::TranscriptScope::Terminal)
    );

    // Add characters to script execution block.
    block_list.input('c');
    block_list.update_active_block_height();

    assert_eq!(block_list.blocks.len(), 2);
    assert!(
        !block_list
            .active_block()
            .is_empty(&crate::terminal::model::block::TranscriptScope::Terminal)
    );

    advance_to_bootstrapped(&mut block_list, Default::default());

    // Ensure default block was not deleted since characters were added to it.
    assert_eq!(block_list.blocks.len(), 3);

    let mut block_completed_events = Vec::new();
    while let Ok(event) = events_rx.try_recv() {
        if let Event::AfterBlockCompleted(block_completed_type) = event {
            block_completed_events.push(block_completed_type)
        }
    }
    assert_eq!(block_completed_events.len(), 4);
    assert!(matches!(
        block_completed_events[0].block_type,
        BlockType::BootstrapHidden,
    ));
    assert!(matches!(
        block_completed_events[1].block_type,
        BlockType::BootstrapHidden,
    ));
    assert!(matches!(
        block_completed_events[2].block_type,
        BlockType::BootstrapHidden,
    ));
    assert!(matches!(
        block_completed_events[3].block_type,
        BlockType::BootstrapVisible(_)
    ));
}
#[test]
pub fn visible_bootstrap_block_event_fires_when_script_execution_becomes_visible() {
    let (events_tx, events_rx) = async_channel::unbounded();
    let channel_event_proxy = ChannelEventListener::builder_for_test()
        .with_terminal_events_tx(events_tx)
        .build();

    let mut block_list = TestBlockListBuilder::new()
        .with_channel_event_proxy(channel_event_proxy)
        .build();
    advance_to_script_execution(&mut block_list);

    assert!(block_list.active_block().started());
    assert!(
        block_list
            .active_block()
            .is_empty(&crate::terminal::model::block::TranscriptScope::Terminal)
    );

    let events = drain_terminal_events(&events_rx);
    assert!(
        !events
            .iter()
            .any(|event| matches!(event, Event::VisibleBootstrapBlock))
    );

    block_list.input('c');
    let events = drain_terminal_events(&events_rx);
    assert!(
        !events
            .iter()
            .any(|event| matches!(event, Event::VisibleBootstrapBlock))
    );

    block_list.update_active_block_height();
    let visible_events = drain_terminal_events(&events_rx)
        .into_iter()
        .filter(|event| matches!(event, Event::VisibleBootstrapBlock))
        .count();
    assert_eq!(visible_events, 1);

    block_list.input('d');
    block_list.update_active_block_height();
    let visible_events = drain_terminal_events(&events_rx)
        .into_iter()
        .filter(|event| matches!(event, Event::VisibleBootstrapBlock))
        .count();
    assert_eq!(visible_events, 0);
}

// Add a few restored blocks and ensure they show up appropriately.
#[test]
pub fn test_restore_completed_blocks() {
    let (events_tx, events_rx) = async_channel::unbounded();
    let channel_event_proxy = ChannelEventListener::builder_for_test()
        .with_terminal_events_tx(events_tx)
        .build();

    let serialized_block: SerializedBlockListItem =
        SerializedBlock::new_for_test("i am".into(), "restored".into()).into();
    let restored_blocks = [serialized_block.clone(), serialized_block];
    let block_list = TestBlockListBuilder::new()
        .with_channel_event_proxy(channel_event_proxy)
        .with_restored_blocks(&restored_blocks)
        .build();

    // We expect to have the two restored blocks, followed by the WarpInput
    // block.
    assert_eq!(block_list.blocks.len(), 3);
    let restored_block_height = 5.5;
    assert_lines_approx_eq!(
        block_list.blocks[0].height(&crate::terminal::model::block::TranscriptScope::Terminal),
        restored_block_height
    );
    assert_lines_approx_eq!(
        block_list.blocks[1].height(&crate::terminal::model::block::TranscriptScope::Terminal),
        restored_block_height
    );
    assert_lines_approx_eq!(
        block_list.block_heights.summary().height,
        2.0 * restored_block_height + RESTORED_BLOCK_SEPARATOR_HEIGHT
    );

    let mut block_completed_events = Vec::new();
    while let Ok(event) = events_rx.try_recv() {
        if let Event::AfterBlockCompleted(block_completed_type) = event {
            block_completed_events.push(block_completed_type)
        }
    }
    assert_eq!(block_completed_events.len(), 2);
    assert!(matches!(
        block_completed_events[0].block_type,
        BlockType::Restored
    ));
    assert!(matches!(
        block_completed_events[1].block_type,
        BlockType::Restored
    ));
}

#[test]
pub fn test_restore_blocks_with_local_status() {
    let (events_tx, events_rx) = async_channel::unbounded();
    let channel_event_proxy = ChannelEventListener::builder_for_test()
        .with_terminal_events_tx(events_tx)
        .build();

    // Create a block that was local (is_local = Some(true))
    let mut local_block = SerializedBlock::new_for_test("local".into(), "block".into());
    local_block.is_local = Some(true);

    // Create a block that was remote (is_local = Some(false))
    let mut remote_block = SerializedBlock::new_for_test("remote".into(), "block".into());
    remote_block.is_local = Some(false);

    // Create a block with unspecified locality (is_local = None)
    let unspecified_block = SerializedBlock::new_for_test("unspecified".into(), "block".into());

    // Create block list with these blocks
    let restored_blocks = [
        local_block.clone().into(),
        remote_block.clone().into(),
        unspecified_block.clone().into(),
    ];

    let block_list = TestBlockListBuilder::new()
        .with_channel_event_proxy(channel_event_proxy)
        .with_restored_blocks(&restored_blocks)
        .build();

    // We should have 3 restored blocks plus the WarpInput block
    assert_eq!(block_list.blocks.len(), 4);

    // Check that the local status was preserved
    assert_eq!(block_list.blocks[0].restored_block_was_local(), Some(true));
    assert_eq!(block_list.blocks[1].restored_block_was_local(), Some(false));
    assert_eq!(block_list.blocks[2].restored_block_was_local(), None);

    // Ensure the event stream is populated correctly
    let mut block_completed_events = Vec::new();
    while let Ok(event) = events_rx.try_recv() {
        if let Event::AfterBlockCompleted(block_completed_type) = event {
            block_completed_events.push(block_completed_type);
        }
    }

    // We should have 3 events for the 3 restored blocks
    assert_eq!(block_completed_events.len(), 3);
    assert!(matches!(
        block_completed_events[0].block_type,
        BlockType::Restored
    ));
}

#[test]
pub fn test_restore_block_that_wasnt_started() {
    let (events_tx, events_rx) = async_channel::unbounded();
    let channel_event_proxy = ChannelEventListener::builder_for_test()
        .with_terminal_events_tx(events_tx)
        .build();

    let block = SerializedBlock::new_active_block_for_test();
    let block_list = TestBlockListBuilder::new()
        .with_channel_event_proxy(channel_event_proxy)
        .with_restored_blocks(&[block.into()])
        .build();

    // Non-started blocks are skipped during the restoration process, so we
    // expect to only have one block - the WarpInput block.
    assert_eq!(block_list.blocks.len(), 1);
    assert_eq!(
        block_list.blocks[0].bootstrap_stage(),
        BootstrapStage::WarpInput
    );
    assert_eq!(
        block_list.blocks[0].height(&crate::terminal::model::block::TranscriptScope::Terminal),
        Lines::zero()
    );

    let mut block_completed_events = Vec::new();
    while let Ok(event) = events_rx.try_recv() {
        if let Event::AfterBlockCompleted(block_completed_type) = event {
            block_completed_events.push(block_completed_type)
        }
    }
    assert_eq!(block_completed_events.len(), 0);
}

#[test]
pub fn test_restore_block_that_wasnt_completed() {
    let (events_tx, events_rx) = async_channel::unbounded();
    let channel_event_proxy = ChannelEventListener::builder_for_test()
        .with_terminal_events_tx(events_tx)
        .build();

    let mut block = SerializedBlock::new_for_test("test".into(), "test".into());
    block.completed_ts = None;
    let block_list = TestBlockListBuilder::new()
        .with_channel_event_proxy(channel_event_proxy)
        .with_restored_blocks(&[block.into()])
        .build();

    // Non-completed blocks are skipped during the restoration process, so we
    // expect to only have one block - the WarpInput block.
    assert_eq!(block_list.blocks.len(), 1);
    assert_eq!(
        block_list.blocks[0].bootstrap_stage(),
        BootstrapStage::WarpInput
    );
    assert_lines_approx_eq!(
        block_list.blocks[0].height(&crate::terminal::model::block::TranscriptScope::Terminal),
        0.0
    );

    let mut block_completed_events = Vec::new();
    while let Ok(event) = events_rx.try_recv() {
        if let Event::AfterBlockCompleted(block_completed_type) = event {
            block_completed_events.push(block_completed_type)
        }
    }
    assert_eq!(block_completed_events.len(), 0);
}

// Bootstrap with no restored blocks and no script execution.
// There will be a special hidden InitShell block and everything else should be empty.
#[test]
pub fn test_basic_bootstrapping() {
    let (events_tx, events_rx) = async_channel::unbounded();
    let channel_event_proxy = ChannelEventListener::builder_for_test()
        .with_terminal_events_tx(events_tx)
        .build();

    let mut block_list = TestBlockListBuilder::new()
        .with_channel_event_proxy(channel_event_proxy)
        .build();

    // Simulate entering the bootstrap script for WarpInput mode.
    input_string(&mut block_list, "i am the warp input");
    block_list.linefeed();
    block_list.preexec(Default::default());
    // WarpInput -> ScriptExecution
    command_finished_and_precmd(&mut block_list);
    // ScriptExecution -> Bootstrapped
    block_list.bootstrapped(Default::default());

    // Simulate the post-bootstrap precmd sent from the
    // overall bootstrapping script.
    command_finished_and_precmd(&mut block_list);

    // We have four blocks from calling `create_warp_input_block` once and `block_finished` twice.
    assert_eq!(block_list.blocks.len(), 3);
    assert_lines_approx_eq!(
        block_list.blocks[0].height(&crate::terminal::model::block::TranscriptScope::Terminal),
        0.0
    );
    assert_lines_approx_eq!(
        block_list.blocks[1].height(&crate::terminal::model::block::TranscriptScope::Terminal),
        0.0
    );
    assert_lines_approx_eq!(
        block_list.blocks[2].height(&crate::terminal::model::block::TranscriptScope::Terminal),
        0.0
    );
    assert_lines_approx_eq!(block_list.block_heights.summary().height, 0.0);

    let mut block_completed_events = Vec::new();
    while let Ok(event) = events_rx.try_recv() {
        if let Event::AfterBlockCompleted(block_completed_type) = event {
            block_completed_events.push(block_completed_type)
        }
    }
    assert_eq!(block_completed_events.len(), 2);
    assert!(matches!(
        block_completed_events[0].block_type,
        BlockType::BootstrapHidden
    ));
    assert!(matches!(
        block_completed_events[1].block_type,
        BlockType::BootstrapHidden
    ));
}

#[test]
pub fn test_session_restoration_separator() {
    let serialized_block: SerializedBlockListItem =
        SerializedBlock::new_for_test("i am".as_bytes().to_vec(), "restored".as_bytes().to_vec())
            .into();
    let restored_blocks = [serialized_block.clone(), serialized_block];
    let mut block_list = TestBlockListBuilder::new()
        .with_restored_blocks(&restored_blocks)
        .build();

    block_list.set_next_gap_height_in_lines((11. + RESTORED_BLOCK_SEPARATOR_HEIGHT).into_lines());
    assert_eq!(block_list.blocks.len(), 3);
    assert_lines_approx_eq!(
        block_list.blocks[0].height(&crate::terminal::model::block::TranscriptScope::Terminal),
        5.5
    );
    assert_lines_approx_eq!(
        block_list.blocks[1].height(&crate::terminal::model::block::TranscriptScope::Terminal),
        5.5
    );
    assert_lines_approx_eq!(
        block_list.blocks[2].height(&crate::terminal::model::block::TranscriptScope::Terminal),
        0.0
    );

    // We have two blocks at height 5.5 and a separator with height 1.5.
    assert_lines_approx_eq!(
        block_list.block_heights.summary().height,
        11.0 + RESTORED_BLOCK_SEPARATOR_HEIGHT
    );

    // Clear the visible screen and ensure total height increases by 10.
    block_list.clear_visible_screen();
    assert_eq!(block_list.blocks.len(), 3);
    assert_lines_approx_eq!(
        block_list.block_heights.summary().height,
        11.0 + RESTORED_BLOCK_SEPARATOR_HEIGHT
            + block_list
                .next_gap_height()
                .expect("height should be set")
                .as_f64()
    );

    // With the active block still hidden during initialize, the gap is inserted before the active
    // block in clear_visible_screen.
    // Total items: 2 restored blocks + 1 separator + 1 gap + 1 active block = 5.
    assert_eq!(block_list.block_heights.summary().total_count, 5);
    // Gap is at index 3 (before the active block at index 4).
    assert_eq!(block_list.active_gap.as_ref().unwrap().index, 3);
    assert_approx_eq!(
        Lines,
        block_list.active_gap.as_ref().unwrap().current_height,
        block_list
            .next_gap_height()
            .expect("gap height should be set")
    );
}

#[test]
pub fn test_insert_non_block_item() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());

    // Create two blocks, each with 3 command lines and 3 output lines.
    let first_block_index = insert_block(&mut block_list, "foo\nbar\nbazz\n", "foo\nbar\nbazz\n");
    assert_eq!(first_block_index, BlockIndex(2));
    assert_eq!(first_block_index.to_total_index(&block_list), TotalIndex(2));

    insert_block(&mut block_list, "foo\nbar\nbazz\n", "foo\nbar\nbazz\n");

    // This happens to be the block height of such blocks ^.
    let block_height = 8.5;

    // Add a non-block item at the start of the block list (after the hidden blocks).
    let inserted_index = block_list.insert_non_block_item_before_block(
        first_block_index,
        BlockHeightItem::RestoredBlockSeparator {
            height_when_visible: BlockHeight::from(RESTORED_BLOCK_SEPARATOR_HEIGHT),
            is_historical_conversation_restoration: false,
            is_hidden: false,
        },
    );
    assert_eq!(inserted_index, TotalIndex(2));

    // Add a non-block item at the end of the block list.
    let inserted_index = block_list.insert_non_block_item_before_block(
        block_list.active_block_index(),
        BlockHeightItem::RestoredBlockSeparator {
            height_when_visible: BlockHeight::from(RESTORED_BLOCK_SEPARATOR_HEIGHT),
            is_historical_conversation_restoration: false,
            is_hidden: false,
        },
    );
    assert_eq!(inserted_index, TotalIndex(5));

    // The blocks should remain unchanged.
    assert_eq!(block_list.blocks.len(), 5);
    assert_lines_approx_eq!(
        block_list.blocks[0].height(&crate::terminal::model::block::TranscriptScope::Terminal),
        0.
    );
    assert_lines_approx_eq!(
        block_list.blocks[1].height(&crate::terminal::model::block::TranscriptScope::Terminal),
        0.
    );
    assert_lines_approx_eq!(
        block_list.blocks[2].height(&crate::terminal::model::block::TranscriptScope::Terminal),
        block_height
    );
    assert_lines_approx_eq!(
        block_list.blocks[3].height(&crate::terminal::model::block::TranscriptScope::Terminal),
        block_height
    );
    assert_lines_approx_eq!(
        block_list.blocks[4].height(&crate::terminal::model::block::TranscriptScope::Terminal),
        0.
    );

    fn assert_block_height_summary_eq(a: BlockHeightSummary, b: BlockHeightSummary) {
        assert_eq!(a.block_count, b.block_count);
        assert_eq!(a.total_count, b.total_count);
        assert_lines_approx_eq!(a.height, b.height);
    }

    // But the block heights (which encapsulates blocks + nonblocks) should reflect the new items.

    let summaries: Vec<BlockHeightSummary> = block_list
        .block_heights()
        .items()
        .iter()
        .map(|i| i.summary())
        .collect();

    // 2 hidden blocks + non-block + 2 blocks + non-block + active block
    assert_eq!(block_list.block_heights().summary().total_count, 7);

    // The first two items are hidden blocks.
    assert_block_height_summary_eq(
        summaries[0],
        BlockHeightSummary {
            total_count: 1,
            block_count: 1,
            height: Lines::zero(),
        },
    );
    assert_block_height_summary_eq(
        summaries[1],
        BlockHeightSummary {
            total_count: 1,
            block_count: 1,
            height: Lines::zero(),
        },
    );

    // The next item should be the non-block item.
    assert_block_height_summary_eq(
        summaries[2],
        BlockHeightSummary {
            total_count: 1,
            block_count: 0,
            height: RESTORED_BLOCK_SEPARATOR_HEIGHT.into_lines(),
        },
    );

    // The next two items are the blocks.
    assert_block_height_summary_eq(
        summaries[3],
        BlockHeightSummary {
            total_count: 1,
            block_count: 1,
            height: block_height.into_lines(),
        },
    );
    assert_block_height_summary_eq(
        summaries[4],
        BlockHeightSummary {
            total_count: 1,
            block_count: 1,
            height: block_height.into_lines(),
        },
    );

    // The next item should be the non-block item.
    assert_block_height_summary_eq(
        summaries[5],
        BlockHeightSummary {
            total_count: 1,
            block_count: 0,
            height: RESTORED_BLOCK_SEPARATOR_HEIGHT.into_lines(),
        },
    );

    // The last item is the active block.
    assert_block_height_summary_eq(
        summaries[6],
        BlockHeightSummary {
            total_count: 1,
            block_count: 1,
            height: Lines::zero(),
        },
    );

    // Overall, we have two blocks with 8.5 height and two separator with 1.5 height.
    let total_height = 2. * block_height + 2. * RESTORED_BLOCK_SEPARATOR_HEIGHT;
    assert_lines_approx_eq!(block_list.block_heights.summary().height, total_height);

    // Now clear the visible screen--the number of blocks shouldn't change but total height
    // should increase by the size of the visible screen.
    block_list.set_next_gap_height_in_lines(total_height.into_lines());
    block_list.clear_visible_screen();

    assert_eq!(block_list.blocks.len(), 5);
    assert_eq!(block_list.block_heights().summary().total_count, 8);
    assert_lines_approx_eq!(
        block_list.block_heights.summary().height,
        total_height
            + block_list
                .next_gap_height()
                .expect("gap height should be set")
                .as_f64()
    );

    // The active block should be after the gap within the sumtree.
    assert_eq!(block_list.active_gap.as_ref().unwrap().index, 6);
    assert_lines_approx_eq!(
        block_list.active_gap.as_ref().unwrap().current_height,
        total_height
    );
}

#[test]
pub fn test_first_non_hidden_block_by_index_in_range() {
    let mut block_list = TestBlockListBuilder::new().build();
    assert_eq!(block_list.first_non_hidden_block_by_index(), None);

    // add a hidden block
    block_list.start_active_block();
    input_string(&mut block_list, "foo");
    block_list.linefeed();
    block_list.preexec(Default::default());

    advance_to_script_execution(&mut block_list);

    assert_eq!(block_list.first_non_hidden_block_by_index(), None);

    advance_to_bootstrapped(&mut block_list, Default::default());

    // add two non-hidden blocks
    let first_visible_block_index = insert_block(&mut block_list, "foo\n", "foo\n");
    insert_block(&mut block_list, "foo\n", "foo\n");

    assert_eq!(
        block_list.first_non_hidden_block_by_index(),
        Some(first_visible_block_index)
    );
}

#[test]
fn test_matching_block_by_index() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());

    // Add a non-hidden command block, and then a background block.
    insert_block(&mut block_list, "command\n", "output\n");
    input_string(&mut block_list, "background output");

    // The default filter should include background blocks.
    assert_eq!(
        block_list.last_matching_block_by_index(BlockFilter::default()),
        Some(3.into())
    );
    assert_eq!(block_list.last_non_hidden_block_by_index(), Some(3.into()));

    // The command-only filter should exclude background blocks.
    assert_eq!(
        block_list.last_matching_block_by_index(BlockFilter::commands()),
        Some(2.into())
    );

    // It should be possible to include hidden blocks.
    assert_eq!(
        block_list.first_matching_block_by_index(BlockFilter {
            include_hidden: true,
            ..Default::default()
        }),
        Some(0.into())
    );
}

#[test]
fn test_banner_insertion_and_removal() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());

    // Create the following blocklist:
    // block -> banner -> block -> banner -> block -> banner
    let first_block_index = insert_block(&mut block_list, "1", "1");
    insert_block(&mut block_list, "2", "2");
    let last_block_index = insert_block(&mut block_list, "3", "3");

    block_list.insert_inline_banner_after_block(
        first_block_index,
        InlineBannerItem::new(0, InlineBannerType::NotificationsDiscovery),
    );
    block_list.insert_inline_banner_before_block(
        last_block_index,
        InlineBannerItem::new(1, InlineBannerType::NotificationsDiscovery),
        None,
    );
    block_list.append_inline_banner(InlineBannerItem::new(
        2,
        InlineBannerType::NotificationsDiscovery,
    ));

    // Three inserted blocks + three banners + three blocks from bootstrapping
    // Note that in the expected_total_height calculations, the active block
    // has a height of 0 since it hasn't hit preexec
    let total_block_count_after_insertion = 6;
    let total_count_after_insertion = 9;
    assert_eq!(
        block_list.block_heights.summary().block_count,
        total_block_count_after_insertion
    );
    assert_eq!(
        block_list.block_heights.summary().total_count,
        total_count_after_insertion
    );

    let expected_total_height = (block_list.blocks[2]
        .height(&crate::terminal::model::block::TranscriptScope::Terminal)
        .as_f64()
        * 3.
        + 3. * INLINE_BANNER_HEIGHT)
        .into_lines();
    assert_lines_approx_eq!(
        block_list.block_heights.summary().height,
        expected_total_height
    );

    // Remove the first banner
    block_list.remove_inline_banner(0);
    assert_eq!(
        block_list.block_heights.summary().block_count,
        total_block_count_after_insertion
    );
    assert_eq!(
        block_list.block_heights.summary().total_count,
        total_count_after_insertion - 1
    );

    let expected_total_height_after_removal = expected_total_height - INLINE_BANNER_HEIGHT;
    assert_lines_approx_eq!(
        block_list.block_heights.summary().height,
        expected_total_height_after_removal
    );

    // Remove the second banner
    block_list.remove_inline_banner(1);
    assert_eq!(
        block_list.block_heights.summary().block_count,
        total_block_count_after_insertion
    );
    assert_eq!(
        block_list.block_heights.summary().total_count,
        total_count_after_insertion - 2
    );

    let expected_total_height = expected_total_height - 2. * INLINE_BANNER_HEIGHT;
    assert_lines_approx_eq!(
        block_list.block_heights.summary().height,
        expected_total_height
    );
}

/// Regression test for WAR-6056, an issue where removing a banner would leave
/// the active gap in an incorrect state, causing a panic on the next window resize.
#[test]
fn test_gap_after_banner() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());

    // Create the following blocklist:
    // bootstrap block -> bootstrap block -> block -> banner -> gap -> block -> active block
    insert_block(&mut block_list, "cmd", "output");

    block_list.append_inline_banner(InlineBannerItem::new(
        0,
        InlineBannerType::NotificationsDiscovery,
    ));
    block_list.set_next_gap_height_in_lines(17.0.into_lines());
    block_list.clear_visible_screen();

    insert_block(&mut block_list, "cmd2", "output2");
    let baseline_block_height =
        block_list.blocks[2].height(&crate::terminal::model::block::TranscriptScope::Terminal);

    {
        let summary = block_list.block_heights.summary();
        let active_gap = block_list.active_gap.as_ref().unwrap().clone();
        let gap_height = 17. - baseline_block_height.as_f64();
        // There are 2 bootstrap blocks, 2 blocks, 1 banner, 1 gap, and 1 active block.
        assert_eq!(summary.total_count, 7);
        assert_lines_approx_eq!(active_gap.current_height, gap_height);
        // The gap is after the 2 bootstrap blocks, the first complete block, and the banner.
        assert_eq!(active_gap.index, 4);
        assert_lines_approx_eq!(
            summary.height,
            2. * baseline_block_height.as_f64() + INLINE_BANNER_HEIGHT + gap_height
        );
    }

    // Now, remove the banner and confirm that the gap was updated.
    block_list.remove_inline_banner(0);

    {
        let summary = block_list.block_heights.summary();
        let active_gap = block_list.active_gap.as_ref().unwrap().clone();
        let gap_height = 17. - baseline_block_height.as_f64();
        assert_eq!(summary.total_count, 6);
        assert_lines_approx_eq!(active_gap.current_height, gap_height);
        assert_eq!(active_gap.index, 3);
        assert_lines_approx_eq!(
            summary.height,
            2. * baseline_block_height.as_f64() + gap_height
        );
    }

    // Finally, resizing should update the gap without a panic.
    block_list.update_active_block_height();
    let size_update = SizeUpdate {
        update_reason: SizeUpdateReason::Refresh,
        last_size: *block_list.size(),
        new_size: SizeInfo::new_without_font_metrics(5, 5),
        new_gap_height: Some(5.0.into_lines()),
        natural_rows: 5,
        natural_cols: 5,
    };
    block_list.resize(&size_update, true);

    {
        let active_gap = block_list.active_gap.as_ref().unwrap().clone();
        let new_block_height =
            block_list.blocks[2].height(&crate::terminal::model::block::TranscriptScope::Terminal);
        assert_lines_approx_eq!(active_gap.current_height, 5.);
        assert_eq!(active_gap.index, 3);

        let mut cursor = block_list
            .block_heights
            .cursor::<TotalIndex, BlockHeightSummary>();
        assert!(cursor.seek(&active_gap.index(), SeekBias::Right));
        match cursor.item() {
            Some(BlockHeightItem::Gap(height)) => assert_lines_approx_eq!(height.0, 5.),
            other => panic!("Expected a Gap, got {other:?}"),
        }
        // The height only includes one block since the gap is before the second one.
        assert_lines_approx_eq!(cursor.end().height, new_block_height + 5.);

        assert_lines_approx_eq!(
            block_list.block_heights.summary().height,
            2. * new_block_height.as_f64() + 5.
        );
    }
}

#[test]
fn test_removed_gap_with_banner() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());

    block_list.set_next_gap_height_in_lines(17.0.into_lines());
    block_list.clear_visible_screen();
    assert!(block_list.active_gap.is_some());

    insert_block(&mut block_list, "cmd", "output");

    block_list.append_inline_banner(InlineBannerItem::new(
        0,
        InlineBannerType::NotificationsDiscovery,
    ));
    // Make sure the banner was inserted.
    assert!(
        block_list
            .block_heights
            .items()
            .iter()
            .any(|it| matches!(it, BlockHeightItem::InlineBanner { banner, .. } if banner.id == 0))
    );

    // There's two bootstrap blocks, one gap and one block before the banner.
    assert_eq!(
        block_list
            .removable_blocklist_item_positions
            .get(&RemovableBlocklistItem::InlineBanner(0)),
        Some(&TotalIndex(4))
    );

    // Add output so that the gap is removed by update_active_block_height.
    block_list.active_block_mut().finish(0);
    block_list.update_active_block_height();
    command_finished_and_precmd(&mut block_list);
    block_list.start_active_block();
    for _ in 0..20 {
        input_string(&mut block_list, "text");
        block_list.linefeed();
    }

    // Pretend that we finished processing a chunk of bytes from the PTY so we
    // properly update block heights.
    block_list.on_finish_byte_processing(&ansi::ProcessorInput::new(&[]));

    assert!(block_list.active_gap.is_none());
    assert_eq!(
        block_list
            .removable_blocklist_item_positions
            .get(&RemovableBlocklistItem::InlineBanner(0)),
        Some(&TotalIndex(3))
    );

    // We should still be able to remove the banner even though its position has changed.
    block_list.remove_inline_banner(0);
    assert_eq!(
        block_list
            .block_heights
            .items()
            .iter()
            .find(|it| matches!(it, BlockHeightItem::InlineBanner { .. })),
        None
    );
}

#[test]
pub fn test_block_heights_combined_prompt_command_grid_warp_prompt() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());
    let bootstrapped_block_list_len = block_list.blocks().len();

    // Create one block with 3 command lines and 3 output lines.
    let first_block_index = insert_block(&mut block_list, "foo\nbar\nbazz\n", "foo\nbar\nbazz\n");

    let first_block = block_list
        .block_at(first_block_index)
        .expect("block should exist");

    // We created one block.
    assert_eq!(block_list.blocks.len(), bootstrapped_block_list_len + 1);

    // Note that this test is using the Warp prompt, hence the prompt is not included in the combined grid.
    assert_eq!(first_block.prompt_and_command_grid().len(), 3);
    assert_eq!(first_block.output_grid().len(), 3);

    // In this case, we SHOULD consider command_padding_top since we have a combined prompt/command grid BUT
    // we have the built-in Warp prompt, so there's padding between that prompt and the combined grid.
    // The combined grid _just_ has the command in this case! The PS1 is unset!
    // Hence, we expect heights of 8.5.
    assert_lines_approx_eq!(
        first_block.height(&crate::terminal::model::block::TranscriptScope::Terminal),
        8.5
    );
}

#[test]
pub fn test_block_heights_combined_prompt_command_grid_ps1() {
    let block_sizes = BlockSize {
        // Make sure the grid is wide enough that "prompt2" + "foo" fits on one
        // line without wrapping.
        size: SizeInfo::new_without_font_metrics(10, 20),
        ..test_utils::block_size()
    };
    let mut block_list = new_bootstrapped_block_list(
        Some(block_sizes),
        Some(true),
        ChannelEventListener::new_for_test(),
    );

    let bootstrapped_block_list_len = block_list.blocks().len();

    // Create one block with 3 prompt/command lines (1 prompt line, 1 combined line, 2 command lines) and 3 output lines.
    let first_block_index = insert_block_with_prompt(
        &mut block_list,
        "prompt1\nprompt2",
        "foo\nbar\nbazz\n",
        "foo\nbar\nbazz\n",
    );

    let first_block = block_list
        .block_at(first_block_index)
        .expect("block should exist");

    // We created one block.
    assert_eq!(block_list.blocks.len(), bootstrapped_block_list_len + 1);

    // We have a 2-line prompt, but the second line should be shared with the command!
    // Hence the 2-line prompt and 3-line command result in 4 total lines!
    assert_eq!(first_block.prompt_and_command_grid().len(), 4);
    assert_eq!(first_block.output_grid().len(), 3);

    // We have a 2-line prompt, adding 1 extra line to the combined grid (vs 0.6 default for Warp prompt).
    // Hence, we expect a height of 8.7 rather than 8.3.
    assert_lines_approx_eq!(
        first_block.height(&crate::terminal::model::block::TranscriptScope::Terminal),
        8.7
    );
}

#[test]
fn test_block_height_update_shifts_indices() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());

    // Create a dummy block.
    let first_block_index = insert_block(&mut block_list, "cmd", "output");
    assert_eq!(first_block_index, BlockIndex(2));
    assert_eq!(first_block_index.to_total_index(&block_list), TotalIndex(2));

    // Insert a gap after the created block. It should be at total index 3 (after the first 2 bootstrap blocks + inserted block).
    block_list.set_next_gap_height_in_lines(17.0.into_lines());
    block_list.clear_visible_screen();
    assert!(block_list.active_gap.is_some());
    assert_eq!(
        block_list.active_gap.as_ref().unwrap().index(),
        TotalIndex(3)
    );

    // Create another dummy block.
    let second_block_index = insert_block(&mut block_list, "cmd", "output");
    assert_eq!(second_block_index, BlockIndex(3));
    assert_eq!(
        second_block_index.to_total_index(&block_list),
        TotalIndex(4)
    );

    // Insert a banner before the first block.
    block_list.insert_inline_banner_before_block(
        first_block_index,
        InlineBannerItem::new(0, InlineBannerType::NotificationsDiscovery),
        None,
    );

    // Make sure the banner was inserted.
    assert!(
        block_list
            .block_heights
            .items()
            .iter()
            .any(|it| matches!(it, BlockHeightItem::InlineBanner { banner, .. } if banner.id == 0))
    );
    assert_eq!(
        block_list
            .removable_blocklist_item_positions
            .get(&RemovableBlocklistItem::InlineBanner(0)),
        Some(&TotalIndex(2))
    );

    // Make sure the gap was adjusted.
    assert!(block_list.active_gap.is_some());
    assert_eq!(
        block_list.active_gap.as_ref().unwrap().index(),
        TotalIndex(4)
    );

    // Remove the banner
    block_list.remove_inline_banner(0);

    // Make sure the banner is gone.
    assert!(
        !block_list
            .block_heights
            .items()
            .iter()
            .any(|it| matches!(&it, BlockHeightItem::InlineBanner { .. }))
    );
    assert!(
        !block_list
            .removable_blocklist_item_positions
            .contains_key(&RemovableBlocklistItem::InlineBanner(0))
    );

    // Make sure the gap was adjusted back.
    assert!(block_list.active_gap.is_some());
    assert_eq!(
        block_list.active_gap.as_ref().unwrap().index(),
        TotalIndex(3)
    );
}

#[test]
fn test_remove_rich_content_block() {
    // Populate the blocklist.
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());

    insert_block(&mut block_list, "cmd", "output");

    let view_id_a = EntityId::new();
    block_list.append_rich_content(RichContentItem::new_for_test(None, view_id_a, None), false);

    let second_block_index = insert_block(&mut block_list, "cmd", "output");

    block_list.insert_inline_banner_before_block(
        second_block_index,
        InlineBannerItem::new(0, InlineBannerType::NotificationsDiscovery),
        None,
    );

    let view_id_b = EntityId::new();
    block_list.append_rich_content(RichContentItem::new_for_test(None, view_id_b, None), false);

    /*
    The blocklist is now:
        (1) first block
        (2) rich content A
        (3) inline banner
        (4) second block
        (5) rich content B
    */

    assert_eq!(
        block_list
            .removable_blocklist_item_positions
            .get(&RemovableBlocklistItem::RichContent(view_id_a)),
        Some(&TotalIndex(3))
    );

    assert_eq!(
        block_list
            .removable_blocklist_item_positions
            .get(&RemovableBlocklistItem::RichContent(view_id_b)),
        Some(&TotalIndex(6))
    );

    // Remove inline banner.
    block_list.remove_inline_banner(0);

    assert_eq!(
        block_list
            .removable_blocklist_item_positions
            .get(&RemovableBlocklistItem::RichContent(view_id_a)),
        Some(&TotalIndex(3))
    );

    assert_eq!(
        block_list
            .removable_blocklist_item_positions
            .get(&RemovableBlocklistItem::RichContent(view_id_b)),
        Some(&TotalIndex(5))
    );

    // Remove first rich content block.
    block_list.remove_rich_content(view_id_a);

    assert_eq!(
        block_list
            .removable_blocklist_item_positions
            .get(&RemovableBlocklistItem::RichContent(view_id_b)),
        Some(&TotalIndex(4))
    );

    // Remove second rich content block.
    block_list.remove_rich_content(view_id_b);

    assert!(
        !block_list
            .block_heights
            .items()
            .iter()
            .any(|item| matches!(&item, BlockHeightItem::RichContent { .. }))
    );
}

#[test]
fn test_conversation_scoped_rich_content_hidden_outside_fullscreen_agent_view() {
    FeatureFlag::AgentView.set_enabled(true);
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());
    let conversation_id = AIConversationId::new();
    let view_id = EntityId::new();

    block_list.append_rich_content(
        RichContentItem::new_for_test(None, view_id, Some(conversation_id)),
        false,
    );

    block_list.set_transcript_scope(TranscriptScope::Conversation(conversation_id));

    let item_visible_in_fullscreen =
        block_list
            .block_heights()
            .items()
            .iter()
            .find_map(|item| match item {
                BlockHeightItem::RichContent(rich_content) if rich_content.view_id == view_id => {
                    Some(*rich_content)
                }
                _ => None,
            });
    assert!(item_visible_in_fullscreen.is_some());
    assert!(item_visible_in_fullscreen.is_some_and(|item| !item.should_hide));
    assert!(
        item_visible_in_fullscreen
            .is_some_and(|item| item.last_laid_out_height > BlockHeight::zero())
    );

    block_list.set_transcript_scope(TranscriptScope::Terminal);

    let item_hidden_in_terminal_mode =
        block_list
            .block_heights()
            .items()
            .iter()
            .find_map(|item| match item {
                BlockHeightItem::RichContent(rich_content) if rich_content.view_id == view_id => {
                    Some(*rich_content)
                }
                _ => None,
            });
    assert!(item_hidden_in_terminal_mode.is_some());
    assert!(item_hidden_in_terminal_mode.is_some_and(|item| item.should_hide));

    block_list.set_transcript_scope(TranscriptScope::Terminal);

    let item_hidden_in_inline =
        block_list
            .block_heights()
            .items()
            .iter()
            .find_map(|item| match item {
                BlockHeightItem::RichContent(rich_content) if rich_content.view_id == view_id => {
                    Some(*rich_content)
                }
                _ => None,
            });
    assert!(item_hidden_in_inline.is_some());
    assert!(item_hidden_in_inline.is_some_and(|item| item.should_hide));
}

#[test]
fn test_clear_user_executed_command_blocks_for_conversation() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());

    let terminal_block_index = insert_block(&mut block_list, "terminal", "output");

    let conversation_id = AIConversationId::new();

    let user_block_index = insert_block(&mut block_list, "user", "output");
    {
        let block = &mut block_list.blocks_mut()[user_block_index.0];
        // User-executed command blocks created inside agent view typically remain in User
        // interaction mode.
        block.set_conversation_id(conversation_id);
    }

    let requested_command_block_index = insert_block(&mut block_list, "requested", "output");
    {
        let block = &mut block_list.blocks_mut()[requested_command_block_index.0];
        block.set_conversation_id(conversation_id);
        let action_id: AIAgentActionId = "action".to_owned().into();
        block.set_agent_interaction_mode(AgentInteractionMetadata::new_hidden(
            action_id,
            conversation_id,
        ));
    }

    let view_id = EntityId::new();
    block_list.append_rich_content(
        RichContentItem::new_for_test(None, view_id, Some(conversation_id)),
        false,
    );

    block_list.set_transcript_scope(TranscriptScope::Conversation(conversation_id));

    let terminal_block_id = block_list
        .block_at(terminal_block_index)
        .unwrap()
        .id()
        .clone();
    let user_block_id = block_list.block_at(user_block_index).unwrap().id().clone();
    let requested_command_block_id = block_list
        .block_at(requested_command_block_index)
        .unwrap()
        .id()
        .clone();

    block_list.clear_user_executed_command_blocks_for_conversation(conversation_id);

    assert!(block_list.block_index_for_id(&terminal_block_id).is_some());
    assert!(
        block_list
            .block_index_for_id(&requested_command_block_id)
            .is_some()
    );
    assert!(block_list.block_index_for_id(&user_block_id).is_none());
    assert!(
        block_list
            .removable_blocklist_item_positions
            .contains_key(&RemovableBlocklistItem::RichContent(view_id))
    );
}

#[test]
fn test_agent_origin_block_can_be_attached_to_other_conversation() {
    let _agent_view_flag = FeatureFlag::AgentView.override_enabled(true);
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());

    let expected_origin_conversation_id = AIConversationId::new();
    let other_conversation_id = AIConversationId::new();

    block_list.enter_conversation_context(expected_origin_conversation_id, false, false);
    let user_block_index = insert_block(&mut block_list, "user", "output");
    let user_block_id = block_list.block_at(user_block_index).unwrap().id().clone();

    let associated = block_list
        .associate_blocks_with_conversation([&user_block_id].into_iter(), other_conversation_id);
    assert_eq!(associated.len(), 1);
    assert_eq!(associated[0].0, user_block_id);
    match &associated[0].1 {
        AgentViewVisibility::Agent {
            origin_conversation_id: observed_origin_conversation_id,
            pending_other_conversation_ids,
            other_conversation_ids,
        } => {
            assert_eq!(
                observed_origin_conversation_id,
                &expected_origin_conversation_id
            );
            assert!(pending_other_conversation_ids.contains(&other_conversation_id));
            assert!(!other_conversation_ids.contains(&other_conversation_id));
        }
        _ => panic!("Expected agent visibility for agent-origin block"),
    }

    block_list.enter_conversation_context(other_conversation_id, false, false);
    let user_block_index = block_list.block_index_for_id(&user_block_id).unwrap();
    let user_block = block_list.block_at(user_block_index).unwrap();
    assert!(!user_block.is_empty(block_list.transcript_scope()));

    let promoted = block_list.promote_blocks_to_attached_from_conversation(other_conversation_id);
    assert_eq!(promoted.len(), 1);
    assert_eq!(promoted[0].0, user_block_id);
    match &promoted[0].1 {
        AgentViewVisibility::Agent {
            pending_other_conversation_ids,
            other_conversation_ids,
            ..
        } => {
            assert!(!pending_other_conversation_ids.contains(&other_conversation_id));
            assert!(other_conversation_ids.contains(&other_conversation_id));
        }
        _ => panic!("Expected agent visibility for agent-origin block"),
    }

    let removed = block_list.remove_pending_context_assocation_for_blocks(
        [&user_block_id].into_iter(),
        other_conversation_id,
    );
    assert!(removed.is_empty());

    block_list.exit_conversation_context();
    let user_block_index = block_list.block_index_for_id(&user_block_id).unwrap();
    let user_block = block_list.block_at(user_block_index).unwrap();
    assert!(user_block.is_empty(block_list.transcript_scope()));
}
#[test]
fn unfiltered_transcript_scope_shows_restored_conversation_command_blocks() {
    let _agent_view_flag = FeatureFlag::AgentView.override_enabled(true);
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());
    let conversation_id = AIConversationId::new();
    let mut serialized_block =
        SerializedBlock::new_for_test(b"echo restored".to_vec(), b"restored\r\n".to_vec());
    serialized_block.agent_view_visibility =
        Some(AgentViewVisibility::new_from_conversation(conversation_id).into());
    let block_id = serialized_block.id.clone();
    block_list.set_transcript_scope(TranscriptScope::Unfiltered);

    block_list.insert_restored_block(&serialized_block);
    let restored_block = block_list
        .block_with_id(&block_id)
        .expect("restored command block should exist");
    assert!(matches!(
        restored_block.agent_view_visibility(),
        AgentViewVisibility::Agent { .. }
    ));
    assert!(restored_block.is_visible(block_list.transcript_scope()));
}

#[test]
fn test_finish_startup_commands_at_block_attaches_and_unhides_command_blocks_since_target_block() {
    let _agent_view_flag = FeatureFlag::AgentView.override_enabled(true);
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());
    block_list.set_is_executing_oz_environment_startup_commands(true);

    let setup_block_index = insert_block(&mut block_list, "setup", "output");
    let harness_block_index = insert_block(&mut block_list, "claude", "output");
    let followup_block_index = insert_block(&mut block_list, "pwd", "output");
    let setup_block_id = block_list.block_at(setup_block_index).unwrap().id().clone();
    let harness_block_id = block_list
        .block_at(harness_block_index)
        .unwrap()
        .id()
        .clone();
    let followup_block_id = block_list
        .block_at(followup_block_index)
        .unwrap()
        .id()
        .clone();
    let conversation_id = AIConversationId::new();

    block_list.enter_conversation_context(conversation_id, false, true);

    block_list
        .finish_oz_environment_startup_commands_at_block(&harness_block_id, Some(conversation_id));

    assert!(!block_list.is_executing_oz_environment_startup_commands());

    for block_id in [&harness_block_id, &followup_block_id] {
        let block = block_list
            .block_with_id(block_id)
            .expect("block should still exist");
        assert!(!block.is_hidden());
        assert!(!block.is_oz_environment_startup_command());
        assert!(!block.should_hide_block(block_list.transcript_scope()));
        match block.agent_view_visibility() {
            AgentViewVisibility::Terminal {
                pending_conversation_ids,
                conversation_ids,
            } => {
                assert!(pending_conversation_ids.is_empty());
                assert!(conversation_ids.contains(&conversation_id));
            }
            AgentViewVisibility::Agent {
                origin_conversation_id,
                pending_other_conversation_ids,
                other_conversation_ids,
            } => panic!(
                "expected terminal visibility, got agent visibility: {origin_conversation_id:?}, {pending_other_conversation_ids:?}, {other_conversation_ids:?}"
            ),
        }
    }

    let setup_block = block_list
        .block_with_id(&setup_block_id)
        .expect("setup block should still exist");
    assert!(setup_block.is_hidden());
    assert!(setup_block.is_oz_environment_startup_command());
    assert!(setup_block.should_hide_block(block_list.transcript_scope()));
}

#[test]
pub fn test_seek_up_to_next_grid() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());

    insert_block(&mut block_list, "foo\nbar\nbazz\n", "");
    for _ in 0..2 {
        insert_block(&mut block_list, "foo\nbar\nbazz\n", "foo\nbar\nbazz\n");
    }

    // Start: Output grid of block 4
    // Expected End: PromptAndCommand grid of block 4
    let a = block_list
        .seek_up_to_next_grid(4.into(), GridType::Output, 0, false)
        .unwrap();
    assert_eq!(a.block_index, 4.into());
    assert_eq!(a.grid, GridType::PromptAndCommand);
    assert_eq!(a.inner.row, 2);
    assert_eq!(a.inner.col, 0);

    // Start: PromptAndCommand grid of block 4
    // Expected End:: Output grid of block 3
    let b = block_list
        .seek_up_to_next_grid(4.into(), GridType::PromptAndCommand, 0, false)
        .unwrap();
    assert_eq!(b.block_index, 3.into());
    assert_eq!(b.grid, GridType::Output);
    assert_eq!(b.inner.row, 2);
    assert_eq!(b.inner.col, 0);

    // Start: PromptAndCommand grid of block 4
    // Expected End:: Output grid of block 3
    let b = block_list
        .seek_up_to_next_grid(4.into(), GridType::PromptAndCommand, 0, false)
        .unwrap();
    assert_eq!(b.block_index, 3.into());
    assert_eq!(b.grid, GridType::Output);
    assert_eq!(b.inner.row, 2);
    assert_eq!(b.inner.col, 0);

    // Start: PromptAndCommand grid of block 3
    // Expected End: PromptAndCommand grid of block 2 (since there's no output grid in block 2)
    let c = block_list
        .seek_up_to_next_grid(3.into(), GridType::PromptAndCommand, 0, false)
        .unwrap();
    assert_eq!(c.block_index, 2.into());
    assert_eq!(c.grid, GridType::PromptAndCommand);
    assert_eq!(b.inner.row, 2);
    assert_eq!(b.inner.col, 0);

    // Start: PromptAndCommand grid of block 3
    // Expected End: PromptAndCommand grid of block 2 (since there's no output grid in block 2)
    let c = block_list
        .seek_up_to_next_grid(3.into(), GridType::PromptAndCommand, 0, false)
        .unwrap();
    assert_eq!(c.block_index, 2.into());
    assert_eq!(c.grid, GridType::PromptAndCommand);
    assert_eq!(b.inner.row, 2);
    assert_eq!(b.inner.col, 0);
}

#[test]
pub fn test_seek_up_to_next_grid_inverted_blocklist() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());

    for _ in 0..2 {
        insert_block(&mut block_list, "foo\nbar\nbazz\n", "foo\nbar\nbazz\n");
    }

    insert_block(&mut block_list, "foo\nbar\nbazz\n", "");

    // We've inserted 3 blocks (indices 2, 3, 4). 4 has no output grid.

    // Start: Output grid of block 3
    // Expected End: PromptAndCommand grid of block 3
    let a = block_list
        .seek_up_to_next_grid(3.into(), GridType::Output, 0, true)
        .unwrap();
    assert_eq!(a.block_index, 3.into());
    assert_eq!(a.grid, GridType::PromptAndCommand);
    assert_eq!(a.inner.row, 2);

    // Start: PromptAndCommand grid of block 2
    // Expected End: Output grid of block 3
    let a = block_list
        .seek_up_to_next_grid(2.into(), GridType::PromptAndCommand, 0, true)
        .unwrap();
    assert_eq!(a.block_index, 3.into());
    assert_eq!(a.grid, GridType::Output);
    assert_eq!(a.inner.row, 2);

    // Start: PromptAndCommand grid of block 4
    // Expected End:: None
    let b = block_list.seek_up_to_next_grid(4.into(), GridType::PromptAndCommand, 0, true);
    assert_eq!(b, None);

    // Start: PromptAndCommand grid of block 3
    // Expected End: PromptAndCommand grid of block 4 (since there's no output grid in block 4)
    let c = block_list
        .seek_up_to_next_grid(3.into(), GridType::PromptAndCommand, 0, true)
        .unwrap();
    assert_eq!(c.block_index, 4.into());
    assert_eq!(c.grid, GridType::PromptAndCommand);
    assert_eq!(c.inner.row, 2);
}

#[test]
pub fn clear_blocks_resets_index() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());

    // The above call adds 3 blocks to the block list.
    assert_eq!(block_list.blocks.len(), 3);

    // Create 4 extra blocks -- the block list should have a total size of 7.
    for _ in 0..4 {
        insert_block(&mut block_list, "foo\nbar\nbazz", "foo\nbar\nbazz");
    }

    assert_eq!(block_list.blocks.len(), 7);
    assert_eq!(block_list.active_block().index(), 6.into());

    // Clear the screen and ensure the block index is reset properly.
    block_list.clear_screen(ClearMode::ResetAndClear);
    assert_eq!(block_list.active_block().index(), 0.into());
}

#[test]
pub fn test_seek_down_to_next_grid() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());

    insert_block(&mut block_list, "foo\nbar\nbazz", "");
    for _ in 0..2 {
        insert_block(&mut block_list, "foo\nbar\nbazz", "foo\nbar\nbazz");
    }

    // Start: PromptAndCommand grid of block 2
    // Expected End: PromptAndCommand grid of block 3 (since there's no ooutput grid in block 2)
    let a = block_list
        .seek_down_to_next_grid(2.into(), GridType::PromptAndCommand, 2, false)
        .unwrap();
    assert_eq!(a.block_index, 3.into());
    assert_eq!(a.grid, GridType::PromptAndCommand);
    assert_eq!(a.inner.row, 0);
    assert_eq!(a.inner.col, 2);

    // Start: Output grid of block 2
    // Expected End: PromptAndCommand grid of block 3
    let b = block_list
        .seek_down_to_next_grid(2.into(), GridType::Output, 0, false)
        .unwrap();
    assert_eq!(b.block_index, 3.into());
    assert_eq!(b.grid, GridType::PromptAndCommand);
    assert_eq!(b.inner.row, 0);
    assert_eq!(b.inner.col, 0);

    // Start: PromptAndCommand grid of block 3
    // Expected End: Output grid of block 3
    let c = block_list
        .seek_down_to_next_grid(3.into(), GridType::PromptAndCommand, 0, false)
        .unwrap();
    assert_eq!(c.block_index, 3.into());
    assert_eq!(c.grid, GridType::Output);
    assert_eq!(b.inner.row, 0);
    assert_eq!(b.inner.col, 0);
}

#[test]
pub fn test_seek_down_to_next_grid_inverted_blocklist() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());

    for _ in 0..2 {
        block_list.start_active_block();
        input_string(&mut block_list, "foo");
        block_list.linefeed();
        input_string(&mut block_list, "bar");
        block_list.linefeed();
        input_string(&mut block_list, "bazz");
        block_list.linefeed();
        block_list.preexec(Default::default());
        input_string(&mut block_list, "foo");
        block_list.linefeed();
        input_string(&mut block_list, "bar");
        block_list.linefeed();
        input_string(&mut block_list, "bazz");
        block_list.linefeed();
        block_list.active_block_mut().finish(0);
        block_list.update_active_block_height();
        command_finished_and_precmd(&mut block_list);
    }

    block_list.start_active_block();
    input_string(&mut block_list, "foo");
    block_list.linefeed();
    input_string(&mut block_list, "bar");
    block_list.linefeed();
    input_string(&mut block_list, "bazz");
    block_list.linefeed();
    block_list.preexec(Default::default());
    block_list.active_block_mut().finish(0);
    block_list.update_active_block_height();
    command_finished_and_precmd(&mut block_list);

    // We've inserted 3 blocks (indices 2, 3, 4). 4 has no output grid.

    // Start: PromptAndCommand grid of block 3
    // Expected End: Output grid of block 3
    let a = block_list
        .seek_down_to_next_grid(3.into(), GridType::PromptAndCommand, 0, true)
        .unwrap();
    assert_eq!(a.block_index, 3.into());
    assert_eq!(a.grid, GridType::Output);
    assert_eq!(a.inner.row, 0);

    // Start: Output grid of block 3
    // Expected End: PromptAndCommand grid of block 2
    let a = block_list
        .seek_down_to_next_grid(3.into(), GridType::Output, 0, true)
        .unwrap();
    assert_eq!(a.block_index, 2.into());
    assert_eq!(a.grid, GridType::PromptAndCommand);
    assert_eq!(a.inner.row, 0);

    // Start: Output grid of block 2
    // Expected End:: None
    let b = block_list.seek_down_to_next_grid(2.into(), GridType::Output, 0, true);
    assert_eq!(b, None);

    // Start: PromptAndCommand grid of block 4
    // Expected End: PromptAndCommand grid of block 4 (since there's no output grid in block 4)
    let c = block_list
        .seek_down_to_next_grid(4.into(), GridType::PromptAndCommand, 0, true)
        .unwrap();
    assert_eq!(c.block_index, 3.into());
    assert_eq!(c.grid, GridType::PromptAndCommand);
    assert_eq!(c.inner.row, 0);
}

#[test]
pub fn test_emits_after_block_completed_event() {
    let (events_tx, events_rx) = async_channel::unbounded();

    let mut block_list = new_bootstrapped_block_list(
        None,
        None,
        ChannelEventListener::builder_for_test()
            .with_terminal_events_tx(events_tx)
            .build(),
    );
    block_list.start_active_block_for_in_band_command();
    block_list.preexec(PreexecValue {
        command: "warp_run_generator_command 1234 foo".to_owned(),
        session_id: None,
    });
    command_finished_and_precmd(&mut block_list);

    block_list.start_active_block();
    block_list.preexec(PreexecValue {
        command: "some user command".to_owned(),
        session_id: None,
    });
    command_finished_and_precmd(&mut block_list);

    let mut after_block_completed_events = Vec::new();
    while let Ok(event) = events_rx.try_recv() {
        if let Event::AfterBlockCompleted(event) = event
            && (matches!(event.block_type, BlockType::InBandCommand)
                || matches!(event.block_type, BlockType::User(..)))
        {
            after_block_completed_events.push(event);
        }
    }
    assert_eq!(after_block_completed_events.len(), 2);
    assert!(matches!(
        after_block_completed_events[0].block_type,
        BlockType::InBandCommand
    ));
    assert!(matches!(
        after_block_completed_events[1].block_type,
        BlockType::User(..)
    ));
}

fn run_in_band_command(block_list: &mut BlockList) {
    block_list.start_active_block_for_in_band_command();
    block_list.preexec(PreexecValue {
        command: "warp_run_generator_command 1234 foo".to_owned(),
        session_id: None,
    });
    command_finished_and_precmd(block_list);
}

fn assert_block_indices_are_consistent(block_list: &BlockList) {
    for (index, block) in block_list.blocks().iter().enumerate() {
        assert_eq!(block.index(), BlockIndex::from(index));
        assert_eq!(
            block_list.block_index_for_id(block.id()),
            Some(BlockIndex::from(index))
        );
    }
}

#[test]
fn test_finished_in_band_blocks_are_dropped() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());
    insert_block(&mut block_list, "command\n", "output\n");
    let blocks_before = block_list.blocks().len();
    let height_before = block_list.block_heights().summary().height;

    // Warp runs these on its own, many per tab switch and per key press.
    for _ in 0..100 {
        run_in_band_command(&mut block_list);
    }

    assert_eq!(block_list.blocks().len(), blocks_before);
    assert_eq!(block_list.block_heights().summary().height, height_before);
    assert!(!block_list.active_block().is_in_band_command_block());
    assert!(!block_list.is_writing_or_executing_in_band_command());
    assert_block_indices_are_consistent(&block_list);

    // The session keeps working for the user afterwards.
    let index = insert_block(&mut block_list, "next command\n", "next output\n");
    assert_eq!(block_list.blocks().len(), blocks_before + 1);
    assert_eq!(
        block_list.block_at(index).unwrap().command_to_string(),
        "next command"
    );
    assert_block_indices_are_consistent(&block_list);
}

#[test]
fn test_in_band_block_is_dropped_while_a_background_block_is_live() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());
    insert_block(&mut block_list, "command\n", "output\n");
    input_string(&mut block_list, "background");
    let blocks_before = block_list.blocks().len();

    run_in_band_command(&mut block_list);
    run_in_band_command(&mut block_list);

    // The background block is still the one right before the active block.
    assert_eq!(block_list.blocks().len(), blocks_before);
    assert!(block_list.background_block_mut().is_some());
    assert_block_indices_are_consistent(&block_list);
}

#[test]
fn test_shown_in_band_blocks_are_kept() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());
    block_list.set_show_in_band_command_blocks(true);
    let blocks_before = block_list.blocks().len();

    run_in_band_command(&mut block_list);

    assert_eq!(block_list.blocks().len(), blocks_before + 1);
    assert_block_indices_are_consistent(&block_list);
}

#[test]
fn test_dropped_in_band_block_still_supplies_the_previous_exit_code() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());

    // A user command that fails.
    block_list.start_active_block();
    block_list.preexec(PreexecValue {
        command: "false".to_owned(),
        session_id: None,
    });
    block_list.complete_active_block_and_advance(ansi::CompletionMetadata {
        exit_code: 1.into(),
        next_block_id: BlockId::new(),
    });
    block_list.apply_precmd_to_active(PromptMetadata::default());
    assert_eq!(block_list.previous_command_exit_code(), Some(1.into()));

    // The in-band command after it succeeds. Duplicate completion hooks are detected by
    // comparing against the exit code of the command that just finished, which is the
    // in-band one even though its block is gone.
    run_in_band_command(&mut block_list);
    assert_eq!(block_list.previous_command_exit_code(), Some(0.into()));

    // The next user command reports its own exit code again.
    block_list.start_active_block();
    block_list.preexec(PreexecValue {
        command: "false".to_owned(),
        session_id: None,
    });
    block_list.complete_active_block_and_advance(ansi::CompletionMetadata {
        exit_code: 2.into(),
        next_block_id: BlockId::new(),
    });
    assert_eq!(block_list.previous_command_exit_code(), Some(2.into()));
}

#[test]
fn test_dropped_in_band_block_id_still_collides() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());
    let in_band_block_id = block_list.active_block_id().clone();

    run_in_band_command(&mut block_list);

    // A late or repeated hook that names the dropped block must not start a new block.
    assert!(block_list.block_with_id(&in_band_block_id).is_none());
    assert_eq!(
        block_list.classify_next_block_id(&in_band_block_id),
        NextBlockIdDisposition::ExistingCollision
    );
}

#[test]
fn test_dropped_in_band_block_is_forgotten_when_the_active_block_is_replaced() {
    let (events_tx, events_rx) = async_channel::unbounded();
    let mut block_list = new_bootstrapped_block_list(
        None,
        None,
        ChannelEventListener::builder_for_test()
            .with_terminal_events_tx(events_tx)
            .build(),
    );
    insert_block(&mut block_list, "command\n", "output\n");

    // An in-band command that fails, so its exit code can be told apart.
    block_list.start_active_block_for_in_band_command();
    block_list.preexec(PreexecValue {
        command: "warp_run_generator_command 1234 foo".to_owned(),
        session_id: None,
    });
    block_list.complete_active_block_and_advance(ansi::CompletionMetadata {
        exit_code: 7.into(),
        next_block_id: BlockId::new(),
    });
    block_list.apply_precmd_to_active(PromptMetadata {
        is_after_in_band_command: true,
        ..Default::default()
    });
    assert_eq!(block_list.previous_command_exit_code(), Some(7.into()));

    // A shell re-init replaces the active block without a command finishing.
    block_list.reinit_shell(None);
    while events_rx.try_recv().is_ok() {}

    assert_eq!(block_list.previous_command_exit_code(), Some(0.into()));
    block_list.apply_precmd_to_active(PromptMetadata::default());
    while let Ok(event) = events_rx.try_recv() {
        if let Event::AfterBlockCompleted(event) = event {
            assert!(!matches!(event.block_type, BlockType::InBandCommand));
        }
    }
    assert_block_indices_are_consistent(&block_list);
}

#[test]
fn test_in_band_block_is_dropped_after_the_screen_was_cleared() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());
    insert_block(&mut block_list, "command\n", "output\n");
    // Clearing leaves a gap item next to the active block in the height tree.
    block_list.set_next_gap_height_in_lines(17.0.into_lines());
    block_list.clear_visible_screen();
    assert!(block_list.active_gap().is_some());
    let blocks_before = block_list.blocks().len();
    let summary_before = block_list.block_heights().summary();

    for _ in 0..3 {
        run_in_band_command(&mut block_list);
    }

    let summary_after = block_list.block_heights().summary();
    assert_eq!(block_list.blocks().len(), blocks_before);
    assert_eq!(summary_after.block_count, summary_before.block_count);
    assert_eq!(summary_after.total_count, summary_before.total_count);
    assert_eq!(summary_after.height, summary_before.height);
    assert!(block_list.active_gap().is_some());
    assert_block_indices_are_consistent(&block_list);

    let index = insert_block(&mut block_list, "next command\n", "next output\n");
    assert_eq!(
        block_list.block_at(index).unwrap().command_to_string(),
        "next command"
    );
    assert_block_indices_are_consistent(&block_list);
}

#[test]
fn test_dropped_in_band_block_reports_completion_at_every_prompt() {
    let (events_tx, events_rx) = async_channel::unbounded();
    let mut block_list = new_bootstrapped_block_list(
        None,
        None,
        ChannelEventListener::builder_for_test()
            .with_terminal_events_tx(events_tx)
            .build(),
    );
    insert_block(&mut block_list, "command\n", "output\n");
    while events_rx.try_recv().is_ok() {}

    run_in_band_command(&mut block_list);
    // A second prompt without a command in between, as the shell sends on a redraw.
    block_list.apply_precmd_to_active(PromptMetadata::default());

    let mut block_types = Vec::new();
    while let Ok(event) = events_rx.try_recv() {
        if let Event::AfterBlockCompleted(event) = event {
            block_types.push(event.block_type);
        }
    }
    // Both prompts report the in-band block, never the user block before it.
    assert_eq!(block_types.len(), 2);
    assert!(
        block_types
            .iter()
            .all(|block_type| matches!(block_type, BlockType::InBandCommand))
    );
}

#[test]
fn test_background_blocks_finished() {
    let (events_tx, events_rx) = async_channel::unbounded();
    let mut block_list = new_bootstrapped_block_list(
        None,
        None,
        ChannelEventListener::builder_for_test()
            .with_terminal_events_tx(events_tx)
            .build(),
    );
    command_finished_and_precmd(&mut block_list);

    // Flush events from bootstrapping.
    while let Ok(_event) = events_rx.try_recv() {}

    // The block list should contain the bootstrap blocks, one completed user
    // block, a live background block, and the active block.
    insert_block(&mut block_list, "command\n", "output\n");
    input_string(&mut block_list, "background");

    let mut block_completed_events = vec![];
    while let Ok(event) = events_rx.try_recv() {
        if let Event::AfterBlockCompleted(event_content) = event {
            block_completed_events.push(event_content);
        }
    }

    // At this point, the user block has completed, but not the background block.
    assert_eq!(block_completed_events.len(), 1);
    match &block_completed_events[0].block_type {
        BlockType::User(block) => {
            assert_eq!(block.command.get(&block_list).as_str(), "command");
            assert_eq!(
                block
                    .output_truncated_with_obfuscated_secrets
                    .get(&block_list)
                    .as_str(),
                "output"
            );
        }
        other => panic!("Expected BlockType::User, but was {other:?}"),
    }

    // Running an in-band command should not finish the background block.
    block_list.start_active_block_for_in_band_command();
    block_list.preexec(PreexecValue {
        command: "warp_run_generator_command abc".to_owned(),
        session_id: None,
    });
    command_finished_and_precmd(&mut block_list);

    while let Ok(event) = events_rx.try_recv() {
        if let Event::AfterBlockCompleted(event_content) = event {
            assert!(matches!(event_content.block_type, BlockType::InBandCommand));
        }
    }

    // When this block finishes, it also finishes the previous background block.
    insert_block(&mut block_list, "next command\n", "next command output\n");

    while let Ok(event) = events_rx.try_recv() {
        if let Event::AfterBlockCompleted(event_content) = event {
            block_completed_events.push(event_content);
        }
    }
    // There's now a completion event for the first user block, one for the
    // background block, and one for the second user block. Likewise, the block
    // list now contains the bootstrap blocks, the first user block, the background
    // block, the second user block, and the active block. The in-band generator
    // block was dropped when it finished.
    assert_eq!(block_completed_events.len(), 3);
    assert_eq!(block_list.blocks().len(), 7);

    match &block_completed_events[1].block_type {
        BlockType::Background(block) => {
            assert!(block.is_background);
            assert!(block.stylized_command.is_empty());
            assert_eq!(
                std::str::from_utf8(&block.stylized_output),
                Ok("background\r\n")
            );
        }
        other => panic!("Expected BlockType::BackgroundOutput, but was {other:?}"),
    }

    match &block_completed_events[2].block_type {
        BlockType::User(block) => {
            assert_eq!(block.command.get(&block_list).as_str(), "next command");
            assert_eq!(
                block
                    .output_truncated_with_obfuscated_secrets
                    .get(&block_list)
                    .as_str(),
                "next command output"
            );
        }
        other => panic!("Expected BlockType::User, but was {other:?}"),
    }
}

/// Regression test: `UserBlockCompleted`'s deferred fields must resolve by the block's stable
/// `BlockId`, not by the `BlockIndex` captured at construction time. Removing an earlier block
/// (e.g. clearing agent-attached command blocks) shifts every later block's `BlockIndex` down;
/// resolving by the stale index alone would silently return whatever block now occupies it,
/// even though the original block is still alive elsewhere in the list.
#[test]
fn deferred_fields_resolve_by_block_id_after_reindex() {
    let (events_tx, events_rx) = async_channel::unbounded();
    let event_proxy = ChannelEventListener::builder_for_test()
        .with_terminal_events_tx(events_tx)
        .build();

    let mut model = TerminalModel::mock(None, None);
    *model.block_list_mut() = new_bootstrapped_block_list(None, None, event_proxy);
    let model = FairMutex::new(model);

    command_finished_and_precmd(model.lock().block_list_mut());
    // Flush events from bootstrapping.
    while let Ok(_event) = events_rx.try_recv() {}

    // A throwaway block that will be removed later, to reindex everything after it.
    let throwaway_index = insert_block(
        model.lock().block_list_mut(),
        "throwaway_command\n",
        "throwaway_output\n",
    );

    let first_index = insert_block(
        model.lock().block_list_mut(),
        "first_command\n",
        "first_output\n",
    );

    let mut first_completed = None;
    while let Ok(event) = events_rx.try_recv() {
        if let Event::AfterBlockCompleted(event_content) = event
            && let BlockType::User(user_block) = event_content.block_type
        {
            first_completed = Some(user_block);
        }
    }
    let first_completed =
        first_completed.expect("expected an AfterBlockCompleted event for the first block");

    insert_block(
        model.lock().block_list_mut(),
        "second_command\n",
        "second_output\n",
    );

    // Removing the throwaway block shifts every later block's `BlockIndex` down by one, so
    // `first_completed`'s original index now belongs to "second_command" instead -- while the
    // original block itself is still alive, just at a new index.
    model
        .lock()
        .block_list_mut()
        .remove_command_blocks_at_indices(vec![throwaway_index]);

    // Confirm the collision: a genuinely different, still-existing block now sits at
    // `first_index`.
    assert_eq!(
        model
            .lock()
            .block_list()
            .block_at(first_index)
            .expect("a block should still exist at the reused index")
            .command_to_string(),
        "second_command"
    );

    // Despite that, resolving `first_completed`'s deferred fields (by its stable `BlockId`, not
    // the stale `first_index`) must still return its own data.
    assert_eq!(
        first_completed.command.get_with(|compute| {
            let model = model.lock();
            compute(model.block_list())
        }),
        "first_command"
    );
    assert_eq!(
        first_completed
            .output_truncated_with_obfuscated_secrets
            .get_with(|compute| {
                let model = model.lock();
                compute(model.block_list())
            }),
        "first_output"
    );
}

#[test]
fn test_interleaves_background_with_gaps() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());
    block_list.set_next_gap_height_in_lines(17.0.into_lines());

    insert_block(&mut block_list, "some background command &\n", "\n");
    input_string(&mut block_list, "bg1");
    block_list.carriage_return();
    block_list.linefeed();
    block_list.clear_visible_screen();
    assert_lines_approx_eq!(block_list.active_gap().unwrap().height(), 17.0);
    input_string(&mut block_list, "bg2");
    block_list.carriage_return();
    block_list.linefeed();
    block_list.on_finish_byte_processing(&ansi::ProcessorInput::new(&[]));

    // There are 2 bootstrap blocks, 1 command block, 2 background blocks, and 1 active block.
    assert_eq!(block_list.blocks.len(), 6);

    assert_eq!(
        &block_list.blocks[2].command_to_string(),
        "some background command &"
    );
    assert_eq!(&block_list.blocks[3].output_to_string(), "bg1");
    assert!(block_list.blocks[3].is_background());
    assert!(block_list.blocks[3].finished());
    // The second background block isn't finished, so the trailing \n has not
    // been stripped off yet.
    assert_eq!(&block_list.blocks[4].output_to_string(), "bg2\n");
    assert!(block_list.blocks[4].is_background());
    assert!(!block_list.blocks[4].finished());

    let expected_heights = [
        BlockHeightItem::Block(0.0.into()),
        BlockHeightItem::Block(0.0.into()),
        BlockHeightItem::Block(7.5.into()),
        // The first background block should be before the gap.
        BlockHeightItem::Block(2.2.into()),
        // The second background block should have shrunk the gap.
        BlockHeightItem::Gap(14.6.into()),
        BlockHeightItem::Block(2.4.into()),
        // The active block has 0 height.
        BlockHeightItem::Block(0.0.into()),
    ];
    assert_eq!(
        block_list.block_heights.items().len(),
        expected_heights.len()
    );
    for (actual, expected) in block_list
        .block_heights
        .items()
        .iter()
        .zip(expected_heights.iter())
    {
        // Make sure the items are of the same type.
        assert_eq!(
            std::mem::discriminant(actual),
            std::mem::discriminant(expected)
        );
        // Make sure the heights are the same.
        assert_approx_eq!(
            Lines,
            actual.height().into_lines(),
            expected.height().into_lines()
        );
    }
}

#[test]
fn test_remove_background_block_with_active_gap() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());

    block_list.set_next_gap_height_in_lines(17.0.into_lines());
    block_list.clear_visible_screen();

    input_string(&mut block_list, "echo foo");

    assert!(block_list.active_gap().is_some());

    // This is the real part of the test: if the fix is not working properly,
    // this will panic on a debug_assert
    block_list.remove_background_block();

    assert!(block_list.active_gap().is_some());
}

#[test]
fn test_device_status_uses_active_block_if_no_typeahead() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());

    insert_block(&mut block_list, "command\n", "output\n");
    let active_block = block_list.active_block_mut();
    let grid = active_block
        .grid_of_type_mut(active_block.active_grid_type())
        .expect("should have grid");
    grid.grid_handler_mut().update_cursor(|cursor| {
        cursor.point.col = 20;
    });
    assert_eq!(
        block_list.active_block().grid_handler().cursor_point(),
        Point { row: 0, col: 20 }
    );

    let mut writer = Vec::new();

    block_list.device_status(&mut writer, 6);

    assert_eq!(writer, "\x1b[1;21R".as_bytes());
}

#[test]
fn agent_transcript_navigable_items_include_prompts_and_user_shell_blocks() {
    let _agent_view_flag = FeatureFlag::AgentView.override_enabled(true);
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());
    let conversation_id = AIConversationId::new();
    block_list.enter_conversation_context(conversation_id, false, false);

    // User-query AI segment (navigable).
    let prompt_1 = EntityId::new();
    let mut prompt_1_item = RichContentItem::new_with_agent_transcript_user_query(
        Some(RichContentType::AIBlock),
        prompt_1,
        Some(conversation_id),
        false,
        true,
    );
    prompt_1_item.last_laid_out_height = BlockHeight::from(2.0);
    block_list.append_rich_content(prompt_1_item, false);

    // Real agent-requested run-shell shape: hidden initially, then unhidden after execution
    // via set_visibility_of_block_for_ai_action (production unhide path).
    let tool_action_id: AIAgentActionId = "tool-action".to_owned().into();
    let tool_block_index = insert_block(&mut block_list, "tool-call", "tool-result");
    {
        let block = &mut block_list.blocks_mut()[tool_block_index.0];
        block.set_conversation_id(conversation_id);
        block.set_agent_interaction_mode(AgentInteractionMetadata::new_hidden(
            tool_action_id.clone(),
            conversation_id,
        ));
    }
    block_list.set_visibility_of_block_for_ai_action(&tool_action_id, true);

    // Post-tool-call agent-reply AI segment mounted as a separate AIBlock (not navigable).
    // Production Agent Mode with run-shell mounts query + reply as two AI rich-content items.
    let agent_reply = EntityId::new();
    let mut agent_reply_item = RichContentItem::new_with_agent_transcript_user_query(
        Some(RichContentType::AIBlock),
        agent_reply,
        Some(conversation_id),
        false,
        false,
    );
    agent_reply_item.last_laid_out_height = BlockHeight::from(3.0);
    block_list.append_rich_content(agent_reply_item, false);

    // Agent-monitored long-running shape: InteractionMode::Agent without requested_command_action_id.
    let monitored_block_index = insert_block(&mut block_list, "agent-monitored", "still running");
    {
        let block = &mut block_list.blocks_mut()[monitored_block_index.0];
        block.set_conversation_id(conversation_id);
        block.set_agent_interaction_mode(AgentInteractionMetadata::new(
            None,
            conversation_id,
            None,
            None,
            false,
            false,
        ));
    }

    // User-executed shell command in the agent conversation (InteractionMode::User).
    let user_shell_index = insert_block(&mut block_list, "user-shell", "shell-output");
    {
        let block = &mut block_list.blocks_mut()[user_shell_index.0];
        block.set_conversation_id(conversation_id);
    }

    let prompt_2 = EntityId::new();
    let mut prompt_2_item = RichContentItem::new_with_agent_transcript_user_query(
        Some(RichContentType::AIBlock),
        prompt_2,
        Some(conversation_id),
        false,
        true,
    );
    prompt_2_item.last_laid_out_height = BlockHeight::from(2.0);
    block_list.append_rich_content(prompt_2_item, false);

    // Another agent-reply segment after prompt 2 must also be skipped.
    let agent_reply_2 = EntityId::new();
    let mut agent_reply_2_item = RichContentItem::new_with_agent_transcript_user_query(
        Some(RichContentType::AIBlock),
        agent_reply_2,
        Some(conversation_id),
        false,
        false,
    );
    agent_reply_2_item.last_laid_out_height = BlockHeight::from(2.0);
    block_list.append_rich_content(agent_reply_2_item, false);

    block_list.set_transcript_scope(TranscriptScope::Conversation(conversation_id));

    let items = block_list.agent_transcript_navigable_items();
    assert!(
        !items.iter().any(|item| {
            matches!(
                item,
                AgentTranscriptNavigableItem::ShellBlock(idx)
                    if *idx == tool_block_index || *idx == monitored_block_index
            ) || matches!(
                item,
                AgentTranscriptNavigableItem::AiBlock { view_id }
                    if *view_id == agent_reply || *view_id == agent_reply_2
            )
        }),
        "agent-driven shell/reply blocks must not be navigable: {items:?}"
    );
    assert_eq!(
        items,
        vec![
            AgentTranscriptNavigableItem::AiBlock { view_id: prompt_1 },
            AgentTranscriptNavigableItem::ShellBlock(user_shell_index),
            AgentTranscriptNavigableItem::AiBlock { view_id: prompt_2 },
        ]
    );
}

/// Runs a command that prints `lines` lines, most of which scroll into flat storage
fn insert_block_with_output_lines(
    block_list: &mut BlockList,
    command: &str,
    lines: usize,
) -> BlockId {
    let output = vec!["0123456"; lines].join("\n");
    let index = insert_block(block_list, command, &output);
    block_list.block_at(index).unwrap().id().clone()
}

/// What the memory budget counts in `block_list` right now
fn droppable_history_bytes(block_list: &BlockList) -> usize {
    let active_block_index = block_list.active_block_index();
    block_list
        .blocks()
        .iter()
        .filter(|block| {
            block.index() != active_block_index && BlockList::can_drop_for_memory_budget(block)
        })
        .map(estimated_history_memory_bytes)
        .sum()
}

fn history_bytes_of(block_list: &BlockList, ids: &[BlockId]) -> usize {
    ids.iter()
        .map(|id| {
            let index = block_list.block_index_for_id(id).unwrap();
            estimated_history_memory_bytes(block_list.block_at(index).unwrap())
        })
        .sum()
}

fn blocks_dropped_events(events_rx: &async_channel::Receiver<Event>) -> Vec<BlocksDroppedEvent> {
    drain_terminal_events(events_rx)
        .into_iter()
        .filter_map(|event| match event {
            Event::BlocksDropped(event) => Some(event),
            _ => None,
        })
        .collect()
}

/// Ids map to indices, every block has one height item that matches it, and the helpers that
/// walk the block list by index and by height still work
fn assert_block_list_is_consistent(block_list: &mut BlockList) {
    assert_block_indices_are_consistent(block_list);
    assert_eq!(
        block_list.block_id_to_block_index.len(),
        block_list.blocks().len()
    );

    let transcript_scope = *block_list.transcript_scope();
    let mut block_heights = Vec::new();
    let mut total_height = 0.;
    for item in block_list.block_heights().cursor::<TotalIndex, ()>() {
        total_height += item.height().as_f64();
        if let BlockHeightItem::Block(height) = item {
            block_heights.push(height.as_f64());
        }
    }
    let summary = block_list.block_heights().summary().clone();
    assert_eq!(summary.block_count, block_list.blocks().len());
    assert_eq!(block_heights.len(), block_list.blocks().len());
    assert_approx_eq!(f64, summary.height.as_f64(), total_height, epsilon = 0.001);
    for (block, height) in block_list.blocks().iter().zip(block_heights) {
        assert_approx_eq!(
            f64,
            block.height(&transcript_scope).as_f64(),
            height,
            epsilon = 0.001
        );
    }

    for index in 0..block_list.blocks().len() {
        let point = WithinBlock::new(Point::new(0, 0), BlockIndex(index), GridType::Output);
        BlockListPoint::from_within_block_point(&point, block_list);
    }
    block_list.first_non_hidden_block_by_index();
    block_list.last_non_hidden_block_by_index();
    let active_block_index = block_list.active_block_index();
    block_list.seek_up_to_next_grid(active_block_index, GridType::PromptAndCommand, 0, false);

    // A selection over the whole block list renders
    block_list.start_selection(
        BlockListPoint::new(0., 0),
        SelectionType::Simple,
        Side::Left,
    );
    block_list.update_selection(BlockListPoint::new(summary.height, 0), Side::Right);
    let semantic_selection = SemanticSelection::mock(false, "");
    assert!(
        block_list
            .renderable_selection(&semantic_selection, false)
            .is_some()
    );
    block_list.clear_selection();
}

#[test]
fn test_history_memory_budget_keeps_every_block_when_unlimited_or_under_budget() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());
    let mut ids = Vec::new();
    for i in 0..5 {
        ids.push(insert_block_with_output_lines(
            &mut block_list,
            &format!("command {i}"),
            100,
        ));
    }
    let blocks_before = block_list.blocks().len();

    // No limit is the default
    assert_eq!(block_list.max_history_memory_bytes, 0);
    block_list.update_max_history_memory(0);
    insert_block_with_output_lines(&mut block_list, "unlimited", 100);
    assert_eq!(block_list.blocks().len(), blocks_before + 1);
    assert!(block_list.history_block_memory_bytes.is_empty());

    // Exactly at the budget is still under it
    let budget = droppable_history_bytes(&block_list);
    block_list.set_max_history_memory_bytes(budget);
    assert_eq!(block_list.blocks().len(), blocks_before + 1);

    block_list.set_max_history_memory_bytes(budget * 3);
    insert_block_with_output_lines(&mut block_list, "under budget", 100);
    assert_eq!(block_list.blocks().len(), blocks_before + 2);
    for id in &ids {
        assert!(block_list.block_index_for_id(id).is_some());
    }

    // The setting is in megabytes
    block_list.update_max_history_memory(1);
    assert_eq!(block_list.max_history_memory_bytes, 1024 * 1024);
}

#[test]
fn test_history_memory_budget_drops_the_oldest_blocks_down_to_the_target() {
    let (events_tx, events_rx) = async_channel::unbounded();
    let mut block_list = new_bootstrapped_block_list(
        None,
        None,
        ChannelEventListener::builder_for_test()
            .with_terminal_events_tx(events_tx)
            .build(),
    );
    let mut ids = Vec::new();
    for i in 0..8 {
        ids.push(insert_block_with_output_lines(
            &mut block_list,
            &format!("command {i}"),
            200,
        ));
    }
    drain_terminal_events(&events_rx);
    let indices_before = ids
        .iter()
        .map(|id| block_list.block_index_for_id(id).unwrap())
        .collect_vec();
    let sizes = ids
        .iter()
        .map(|id| history_bytes_of(&block_list, std::slice::from_ref(id)))
        .collect_vec();
    let height_before = block_list.block_heights().summary().height;

    // One byte over the budget drops down to 90% of it, not just under it
    let budget = droppable_history_bytes(&block_list) - 1;
    let target = budget / 100 * HISTORY_MEMORY_TARGET_PERCENT;
    block_list.set_max_history_memory_bytes(budget);

    let dropped = ids
        .iter()
        .take_while(|id| block_list.block_index_for_id(id).is_none())
        .count();
    assert!(dropped >= 1);
    assert!(dropped < ids.len());
    // Only a prefix of the oldest blocks went
    for id in &ids[dropped..] {
        assert!(block_list.block_index_for_id(id).is_some());
    }
    let remaining = droppable_history_bytes(&block_list);
    assert!(remaining <= target);
    // It stopped as soon as it reached the target
    assert!(remaining + sizes[dropped - 1] > target);

    let events = blocks_dropped_events(&events_rx);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].indices, indices_before[..dropped].to_vec());
    assert_approx_eq!(
        f64,
        (height_before - block_list.block_heights().summary().height).as_f64(),
        events[0].height.as_f64(),
        epsilon = 0.001
    );
    // The view moves its state by the same rule
    assert_eq!(
        events[0].index_after_drop(indices_before[dropped]),
        block_list.block_index_for_id(&ids[dropped])
    );
    assert_eq!(events[0].index_after_drop(indices_before[0]), None);

    // The next few commands do not drop again
    insert_block_with_output_lines(&mut block_list, "next", 1);
    assert!(blocks_dropped_events(&events_rx).is_empty());
    assert_block_list_is_consistent(&mut block_list);
}

#[test]
fn test_history_memory_budget_keeps_the_active_block_and_a_live_background_block() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());
    let mut ids = Vec::new();
    for i in 0..4 {
        ids.push(insert_block_with_output_lines(
            &mut block_list,
            &format!("command {i}"),
            100,
        ));
    }
    // Output with no command running goes to a background block that stays open
    input_string(&mut block_list, "background");
    let background_index = block_list.background_block_mut().unwrap().index();
    let background_id = block_list.block_at(background_index).unwrap().id().clone();
    let active_id = block_list.active_block_id().clone();

    block_list.set_max_history_memory_bytes(1);

    assert!(block_list.block_index_for_id(&active_id).is_some());
    let background_index = block_list.block_index_for_id(&background_id).unwrap();
    assert!(!block_list.block_at(background_index).unwrap().finished());
    assert!(block_list.background_block_mut().is_some());
    // The newest finished block is kept even when it alone is over the budget
    for id in &ids[..3] {
        assert!(block_list.block_index_for_id(id).is_none());
    }
    assert!(block_list.block_index_for_id(&ids[3]).is_some());
    assert_block_list_is_consistent(&mut block_list);
}

#[test]
fn test_history_memory_budget_keeps_a_running_command() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());
    let mut ids = Vec::new();
    for i in 0..4 {
        ids.push(insert_block_with_output_lines(
            &mut block_list,
            &format!("command {i}"),
            100,
        ));
    }

    // A long-running command that is still printing when the limit is lowered
    block_list.start_active_block();
    input_string(&mut block_list, "tail -f log");
    block_list.preexec(Default::default());
    for _ in 0..50 {
        input_string(&mut block_list, "0123456");
        block_list.carriage_return();
        block_list.linefeed();
    }
    block_list.on_finish_byte_processing(&ansi::ProcessorInput::new(&[]));
    let running_id = block_list.active_block_id().clone();

    block_list.set_max_history_memory_bytes(1);

    assert_eq!(block_list.active_block_id(), &running_id);
    assert!(!block_list.active_block().finished());
    assert!(block_list.block_index_for_id(&ids[0]).is_none());
    assert!(block_list.block_index_for_id(&ids[3]).is_some());
    assert_block_list_is_consistent(&mut block_list);

    // The command finishes into the right block afterwards
    command_finished_and_precmd(&mut block_list);
    let running_index = block_list.block_index_for_id(&running_id).unwrap();
    assert!(block_list.block_at(running_index).unwrap().finished());
    assert_block_list_is_consistent(&mut block_list);
}

#[test]
fn test_history_memory_budget_keeps_blocks_that_other_features_hold() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());
    let bootstrap_ids = block_list.blocks()[..2]
        .iter()
        .map(|block| block.id().clone())
        .collect_vec();
    let conversation_id = AIConversationId::new();

    let plain_old = insert_block_with_output_lines(&mut block_list, "plain old", 100);

    let requested = insert_block_with_output_lines(&mut block_list, "requested", 100);
    {
        let index = block_list.block_index_for_id(&requested).unwrap();
        let block = &mut block_list.blocks_mut()[index.0];
        block.set_conversation_id(conversation_id);
        block.set_agent_interaction_mode(AgentInteractionMetadata::new_hidden(
            "action".to_owned().into(),
            conversation_id,
        ));
    }

    let agent_view = insert_block_with_output_lines(&mut block_list, "agent view", 100);
    {
        let index = block_list.block_index_for_id(&agent_view).unwrap();
        block_list.blocks_mut()[index.0].set_conversation_id(conversation_id);
    }

    let pending_context = insert_block_with_output_lines(&mut block_list, "pending context", 100);
    {
        let index = block_list.block_index_for_id(&pending_context).unwrap();
        block_list.blocks_mut()[index.0].add_pending_conversation_id(conversation_id);
    }

    // The block mutations above skip the height tree
    block_list.update_blocks_and_sumtree(None, None, |_| {}, |_| {});

    let plain_middle = insert_block_with_output_lines(&mut block_list, "plain middle", 100);
    let plain_newest = insert_block_with_output_lines(&mut block_list, "plain newest", 100);

    block_list.set_max_history_memory_bytes(1);

    assert!(block_list.block_index_for_id(&plain_old).is_none());
    assert!(block_list.block_index_for_id(&plain_middle).is_none());
    for id in bootstrap_ids
        .iter()
        .chain([&requested, &agent_view, &pending_context, &plain_newest])
    {
        assert!(block_list.block_index_for_id(id).is_some());
    }
    assert_block_list_is_consistent(&mut block_list);
}

#[test]
fn test_history_memory_budget_leaves_rich_content_and_banners_in_place() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());
    let old = insert_block_with_output_lines(&mut block_list, "old", 100);
    let view_id = EntityId::new();
    block_list.append_rich_content(RichContentItem::new_for_test(None, view_id, None), false);
    let newer = insert_block_with_output_lines(&mut block_list, "newer", 100);
    let newest = insert_block_with_output_lines(&mut block_list, "newest", 100);
    let total_count_before = block_list.block_heights().summary().total_count;

    block_list.set_max_history_memory_bytes(1);

    assert!(block_list.block_index_for_id(&old).is_none());
    assert!(block_list.block_index_for_id(&newer).is_none());
    assert!(block_list.block_index_for_id(&newest).is_some());
    assert_eq!(
        block_list.block_heights().summary().total_count,
        total_count_before - 2
    );
    assert!(
        block_list
            .removable_blocklist_item_positions
            .contains_key(&RemovableBlocklistItem::RichContent(view_id))
    );
    assert_block_list_is_consistent(&mut block_list);
}

#[test]
fn test_lowering_the_history_memory_limit_drops_blocks_right_away() {
    let (events_tx, events_rx) = async_channel::unbounded();
    let mut block_list = new_bootstrapped_block_list(
        None,
        None,
        ChannelEventListener::builder_for_test()
            .with_terminal_events_tx(events_tx)
            .build(),
    );
    let mut ids = Vec::new();
    for i in 0..6 {
        ids.push(insert_block_with_output_lines(
            &mut block_list,
            &format!("command {i}"),
            100,
        ));
    }
    let budget = droppable_history_bytes(&block_list);
    block_list.set_max_history_memory_bytes(budget);
    // A selection that would point at the wrong rows once blocks move is cleared
    block_list.start_selection(
        BlockListPoint::new(0., 0),
        SelectionType::Simple,
        Side::Left,
    );
    drain_terminal_events(&events_rx);
    let blocks_before = block_list.blocks().len();

    // No command runs, the lower limit applies on its own
    block_list.set_max_history_memory_bytes(budget / 2);

    assert!(block_list.blocks().len() < blocks_before);
    assert!(block_list.block_index_for_id(&ids[0]).is_none());
    assert!(droppable_history_bytes(&block_list) <= budget / 2);
    assert!(block_list.selection().is_none());
    assert_eq!(blocks_dropped_events(&events_rx).len(), 1);
    assert_block_list_is_consistent(&mut block_list);

    // Turning the limit off keeps what is left
    let blocks_after = block_list.blocks().len();
    block_list.update_max_history_memory(0);
    insert_block_with_output_lines(&mut block_list, "more", 100);
    assert_eq!(block_list.blocks().len(), blocks_after + 1);
    assert!(blocks_dropped_events(&events_rx).is_empty());
}

#[test]
fn test_history_memory_is_measured_once_per_block() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());
    block_list.set_max_history_memory_bytes(usize::MAX);
    let id = insert_block_with_output_lines(&mut block_list, "command", 100);
    let measured = block_list.history_block_memory_bytes[&id];
    assert_eq!(
        measured,
        history_bytes_of(&block_list, std::slice::from_ref(&id))
    );
    // Long output lives in flat storage, which the plain estimate leaves out
    let index = block_list.block_index_for_id(&id).unwrap();
    assert!(
        measured
            > block_list
                .block_at(index)
                .unwrap()
                .estimated_memory_usage_bytes()
    );

    // A cached value is reused, not measured again
    block_list.history_block_memory_bytes.insert(id.clone(), 7);
    insert_block_with_output_lines(&mut block_list, "next", 1);
    assert_eq!(block_list.history_block_memory_bytes[&id], 7);

    // Blocks removed some other way are forgotten
    block_list.clear_screen(ClearMode::ResetAndClear);
    insert_block_with_output_lines(&mut block_list, "after clear", 1);
    assert!(!block_list.history_block_memory_bytes.contains_key(&id));
}

fn history_memory_measured(events_rx: &async_channel::Receiver<Event>) -> Vec<usize> {
    drain_terminal_events(events_rx)
        .into_iter()
        .filter_map(|event| match event {
            Event::HistoryMemoryMeasured(bytes) => Some(bytes),
            _ => None,
        })
        .collect()
}

fn block_list_with_events() -> (BlockList, async_channel::Receiver<Event>) {
    let (events_tx, events_rx) = async_channel::unbounded();
    let block_list = new_bootstrapped_block_list(
        None,
        None,
        ChannelEventListener::builder_for_test()
            .with_terminal_events_tx(events_tx)
            .build(),
    );
    (block_list, events_rx)
}

#[test]
fn test_history_memory_level_lets_the_panes_holding_the_most_give_up_first() {
    const MB: usize = BYTES_PER_MEGABYTE;
    assert_eq!(history_memory_level([MB, 20 * MB], 0), None);
    // Exactly at the limit is still within it
    assert_eq!(
        history_memory_level([3 * MB, 3 * MB, 4 * MB], 10),
        Some(usize::MAX)
    );
    assert_eq!(history_memory_level([], 10), Some(usize::MAX));
    // One pane goes down to 90% of the limit
    assert_eq!(history_memory_level([20 * MB], 10), Some(9_437_130));
    // The two small panes stay whole and the two large ones split what is left
    assert_eq!(
        history_memory_level([20 * MB, MB, 10 * MB, 2 * MB], 10),
        Some(3_145_701)
    );
    assert_eq!(history_memory_level([4 * MB; 3], 10), Some(3_145_710));
    assert_eq!(history_memory_level([MB, 30 * MB], 10), Some(8_388_554));
}

#[test]
fn test_history_memory_level_drops_a_pane_over_it_down_to_it() {
    let (mut block_list, events_rx) = block_list_with_events();
    let mut ids = Vec::new();
    for i in 0..8 {
        ids.push(insert_block_with_output_lines(
            &mut block_list,
            &format!("command {i}"),
            200,
        ));
    }
    // Without a limit on all panes the pane reports nothing
    assert!(history_memory_measured(&events_rx).is_empty());
    let total = droppable_history_bytes(&block_list);
    let sizes = ids
        .iter()
        .map(|id| history_bytes_of(&block_list, std::slice::from_ref(id)))
        .collect_vec();

    // A pane at or under its level keeps everything
    block_list.update_history_memory_level(Some(usize::MAX));
    block_list.update_history_memory_level(Some(total));
    for id in &ids {
        assert!(block_list.block_index_for_id(id).is_some());
    }
    assert_eq!(history_memory_measured(&events_rx), vec![total, total]);

    // Over it, the oldest go until the pane is at the level, not 90% of it
    let level = total / 2;
    block_list.update_history_memory_level(Some(level));
    let dropped = ids
        .iter()
        .take_while(|id| block_list.block_index_for_id(id).is_none())
        .count();
    assert!(dropped >= 1);
    for id in &ids[dropped..] {
        assert!(block_list.block_index_for_id(id).is_some());
    }
    let remaining = droppable_history_bytes(&block_list);
    assert!(remaining <= level);
    assert!(remaining + sizes[dropped - 1] > level);
    assert_eq!(history_memory_measured(&events_rx), vec![remaining]);
    assert_block_list_is_consistent(&mut block_list);

    // The newest finished block stays whatever the level
    block_list.update_history_memory_level(Some(0));
    for id in &ids[..ids.len() - 1] {
        assert!(block_list.block_index_for_id(id).is_none());
    }
    assert!(block_list.block_index_for_id(ids.last().unwrap()).is_some());
    assert_eq!(
        history_memory_measured(&events_rx),
        vec![sizes[ids.len() - 1]]
    );

    // A level that goes back up has nothing to drop, so the pane does not measure again
    block_list.update_history_memory_level(Some(usize::MAX));
    assert!(history_memory_measured(&events_rx).is_empty());

    // Clearing the pane tells the other panes its history is gone
    block_list.clear_screen(ClearMode::ResetAndClear);
    assert_eq!(history_memory_measured(&events_rx), vec![0]);
}

#[test]
fn test_history_memory_pane_budget_applies_when_it_is_below_the_level() {
    let (mut block_list, events_rx) = block_list_with_events();
    let mut ids = Vec::new();
    for i in 0..8 {
        ids.push(insert_block_with_output_lines(
            &mut block_list,
            &format!("command {i}"),
            200,
        ));
    }
    let total = droppable_history_bytes(&block_list);
    let sizes = ids
        .iter()
        .map(|id| history_bytes_of(&block_list, std::slice::from_ref(id)))
        .collect_vec();

    // The level leaves the pane alone, its own budget still drops it to 90% of the budget
    block_list.update_history_memory_level(Some(total));
    let budget = total - 1;
    let target = budget / 100 * HISTORY_MEMORY_TARGET_PERCENT;
    block_list.set_max_history_memory_bytes(budget);
    let dropped = ids
        .iter()
        .take_while(|id| block_list.block_index_for_id(id).is_none())
        .count();
    let remaining = droppable_history_bytes(&block_list);
    assert!(remaining <= target);
    assert!(remaining + sizes[dropped - 1] > target);
    assert_eq!(history_memory_measured(&events_rx).last(), Some(&remaining));

    // A level below that wins
    block_list.update_history_memory_level(Some(remaining / 2));
    assert!(droppable_history_bytes(&block_list) <= remaining / 2);
}

#[test]
fn test_idle_pane_shrinks_when_another_pane_grows() {
    use crate::terminal::history_memory_ledger::HistoryMemoryLedger;
    use crate::terminal::settings::TerminalSettings;
    use crate::test_util::settings::initialize_settings_for_tests;
    use settings::Setting as _;
    use warpui::SingletonEntity as _;

    fn level_bytes(app: &App) -> Option<usize> {
        HistoryMemoryLedger::handle(app).read(app, |ledger, _| ledger.level_bytes())
    }

    // The first half of what a terminal view does: pass the pane's history on to the ledger
    fn report(app: &mut App, pane: EntityId, events_rx: &async_channel::Receiver<Event>) {
        for bytes in history_memory_measured(events_rx) {
            HistoryMemoryLedger::handle(app).update(app, |ledger, ctx| {
                ledger.update_pane(pane, bytes, ctx);
            });
        }
    }

    App::test((), |mut app| async move {
        initialize_settings_for_tests(&mut app);
        TerminalSettings::handle(&app).update(&mut app, |settings, ctx| {
            let _ = settings.maximum_total_history_memory_mb.set_value(1, ctx);
        });
        let limit = BYTES_PER_MEGABYTE;
        let target = limit / 100 * HISTORY_MEMORY_TARGET_PERCENT;
        let (idle_pane, busy_pane) = (EntityId::new(), EntityId::new());
        let (mut idle, idle_rx) = block_list_with_events();
        let (mut busy, busy_rx) = block_list_with_events();
        idle.update_history_memory_level(level_bytes(&app));
        busy.update_history_memory_level(level_bytes(&app));

        let mut idle_ids = Vec::new();
        while droppable_history_bytes(&idle) < limit * 6 / 10 {
            let command = format!("idle {}", idle_ids.len());
            idle_ids.push(insert_block_with_output_lines(&mut idle, &command, 200));
        }
        report(&mut app, idle_pane, &idle_rx);
        assert_eq!(level_bytes(&app), Some(usize::MAX));

        // The busy pane runs commands until the two together are over the limit
        let mut commands = 0;
        while level_bytes(&app) == Some(usize::MAX) {
            insert_block_with_output_lines(&mut busy, &format!("busy {commands}"), 200);
            report(&mut app, busy_pane, &busy_rx);
            commands += 1;
        }
        let idle_bytes = droppable_history_bytes(&idle);
        let busy_bytes = droppable_history_bytes(&busy);
        assert!(idle_bytes + busy_bytes > limit);
        let level = level_bytes(&app).unwrap();
        assert!(level < idle_bytes);
        assert_eq!(idle_bytes.min(level) + busy_bytes.min(level), target);

        // The idle pane runs nothing and still gives up its oldest blocks
        idle.update_history_memory_level(Some(level));
        busy.update_history_memory_level(Some(level));
        assert!(droppable_history_bytes(&idle) <= level);
        assert!(idle.block_index_for_id(&idle_ids[0]).is_none());
        assert!(idle.block_index_for_id(idle_ids.last().unwrap()).is_some());
        assert!(droppable_history_bytes(&idle) + droppable_history_bytes(&busy) <= target);
        assert_block_list_is_consistent(&mut idle);

        // Once both report, they are within the limit and the level is lifted
        report(&mut app, idle_pane, &idle_rx);
        report(&mut app, busy_pane, &busy_rx);
        assert_eq!(level_bytes(&app), Some(usize::MAX));
    });
}

#[test]
fn test_block_selection_follows_blocks_dropped_before_it() {
    let event = BlocksDroppedEvent {
        indices: vec![BlockIndex(1), BlockIndex(3)],
        height: Lines::zero(),
    };
    assert_eq!(event.index_after_drop(BlockIndex(0)), Some(BlockIndex(0)));
    assert_eq!(event.index_after_drop(BlockIndex(1)), None);
    assert_eq!(event.index_after_drop(BlockIndex(2)), Some(BlockIndex(1)));
    assert_eq!(event.index_after_drop(BlockIndex(5)), Some(BlockIndex(3)));

    let mut selected = SelectedBlocks::default();
    selected.reset_to_single(BlockIndex(2));
    selected.range_select(BlockIndex(5));
    assert!(selected.remap_indices(|index| event.index_after_drop(index)));
    assert_eq!(
        selected.block_indices().sorted().collect_vec(),
        vec![BlockIndex(1), BlockIndex(2), BlockIndex(3)]
    );

    // A range that ends on a dropped block is left for the caller to clear
    selected.reset_to_single(BlockIndex(3));
    assert!(!selected.remap_indices(|index| event.index_after_drop(index)));
    assert!(selected.is_selected(BlockIndex(3)));
}

#[test]
fn test_scroll_position_keeps_its_lines_after_old_blocks_are_dropped() {
    let height = 10.0.into_lines();
    let fixed = |scroll_lines| ScrollPosition::FixedAtPosition { scroll_lines };

    assert_eq!(
        fixed(ScrollLines::ScrollTop(25.0.into_lines())).after_oldest_lines_removed(height, false),
        fixed(ScrollLines::ScrollTop(15.0.into_lines()))
    );
    // Scrolled into the dropped blocks, it lands at the top
    assert_eq!(
        fixed(ScrollLines::ScrollTop(4.0.into_lines())).after_oldest_lines_removed(height, false),
        fixed(ScrollLines::ScrollTop(Lines::zero()))
    );
    // In an inverted block list the oldest blocks are at the bottom
    assert_eq!(
        fixed(ScrollLines::ScrollBottom(25.0.into_lines()))
            .after_oldest_lines_removed(height, true),
        fixed(ScrollLines::ScrollBottom(15.0.into_lines()))
    );
    assert_eq!(
        fixed(ScrollLines::ScrollTop(25.0.into_lines())).after_oldest_lines_removed(height, true),
        fixed(ScrollLines::ScrollTop(25.0.into_lines()))
    );
    assert_eq!(
        ScrollPosition::FollowsBottomOfMostRecentBlock.after_oldest_lines_removed(height, false),
        ScrollPosition::FollowsBottomOfMostRecentBlock
    );
}

#[test]
fn test_history_memory_budget_drops_blocks_after_the_screen_was_cleared() {
    let mut block_list =
        new_bootstrapped_block_list(None, None, ChannelEventListener::new_for_test());
    let mut ids = Vec::new();
    for i in 0..6 {
        ids.push(insert_block_with_output_lines(
            &mut block_list,
            &format!("command {i}"),
            200,
        ));
    }
    // Clearing leaves a gap item next to the active block in the height tree
    block_list.set_next_gap_height_in_lines(17.0.into_lines());
    block_list.clear_visible_screen();
    assert!(block_list.active_gap().is_some());

    let budget = droppable_history_bytes(&block_list) / 2;
    block_list.set_max_history_memory_bytes(budget);

    assert!(block_list.block_index_for_id(&ids[0]).is_none());
    assert!(block_list.block_index_for_id(ids.last().unwrap()).is_some());
    assert!(droppable_history_bytes(&block_list) <= budget);
    assert!(block_list.active_gap().is_some());
    assert_block_list_is_consistent(&mut block_list);

    // The pane keeps working afterwards
    let id = insert_block_with_output_lines(&mut block_list, "next command", 5);
    assert!(block_list.block_index_for_id(&id).is_some());
    assert_block_list_is_consistent(&mut block_list);
}

#[test]
fn test_completed_block_is_found_by_id_after_older_blocks_are_dropped() {
    let (events_tx, events_rx) = async_channel::unbounded();
    let mut block_list = new_bootstrapped_block_list(
        None,
        None,
        ChannelEventListener::builder_for_test()
            .with_terminal_events_tx(events_tx)
            .build(),
    );
    for i in 0..6 {
        insert_block_with_output_lines(&mut block_list, &format!("command {i}"), 200);
    }
    drain_terminal_events(&events_rx);
    // The next command to finish puts the pane over its budget
    block_list.max_history_memory_bytes = droppable_history_bytes(&block_list) + 1;

    // The index this returns is from before the drop, so the block is found by position
    let output = vec!["0123456"; 200].join("\n");
    insert_block(&mut block_list, "newest command", &output);
    let newest = block_list.blocks()[block_list.blocks().len() - 2]
        .id()
        .clone();

    // Its completed event was sent in the same prompt as the drop, before the drop
    let mut completed = None;
    let mut dropped = 0;
    while let Ok(event) = events_rx.try_recv() {
        match event {
            Event::AfterBlockCompleted(event) => {
                if let BlockType::User(block) = event.block_type {
                    completed = Some(block);
                }
            }
            Event::BlocksDropped(event) => dropped += event.indices.len(),
            _ => {}
        }
    }
    let completed = completed.expect("the newest block reported its completion");
    assert!(dropped >= 1);

    // The index in the event is where the block was. Its id still finds it
    assert_eq!(completed.id, newest);
    assert_ne!(block_list.block_index_for_id(&newest), Some(completed.index));
    assert_eq!(
        block_list
            .block_with_id(&completed.id)
            .unwrap()
            .command_to_string(),
        "newest command"
    );
    assert_eq!(completed.command.get(&block_list).as_str(), "newest command");
}

/// Runs `ls` after a two line prompt. Its output has `lines` lines that start with a red word,
/// then one line that wraps.
fn insert_coloured_block(block_list: &mut BlockList, lines: usize) -> BlockIndex {
    block_list.prompt_only_precmd(PromptMetadata {
        ps1: Some(hex::encode("~/src\nuser% ")),
        honor_ps1: Some(true),
        ..Default::default()
    });
    block_list.prompt_marker(ansi::PromptMarker::StartPrompt {
        kind: ansi::PromptKind::Initial,
    });
    input_string(block_list, "~/src");
    block_list.carriage_return();
    block_list.linefeed();
    input_string(block_list, "user% ");
    block_list.prompt_marker(ansi::PromptMarker::EndPrompt);

    block_list.start_active_block();
    let block_index = block_list.active_block_index();
    input_string(block_list, "ls");
    block_list.preexec(Default::default());

    let red = ansi::Attr::Foreground(ansi::Color::Named(ansi::NamedColor::Red));
    for i in 0..lines {
        block_list.terminal_attribute(red);
        input_string(block_list, "red");
        block_list.terminal_attribute(ansi::Attr::Reset);
        input_string(block_list, &format!(" {i}"));
        block_list.carriage_return();
        block_list.linefeed();
    }
    input_string(block_list, "a line that wraps");
    block_list.carriage_return();
    block_list.linefeed();
    command_finished_and_precmd(block_list);

    block_index
}

#[test]
fn test_block_in_flat_storage_saves_and_restores_the_same() {
    use warp_terminal::model::grid::Dimensions as _;

    // What a block saves, the output of the block restored from it, what that one saves, and how
    // many output rows both keep in grid storage
    let save_and_restore = || {
        let mut block_list =
            new_bootstrapped_block_list(None, Some(true), ChannelEventListener::new_for_test());
        let index = insert_coloured_block(&mut block_list, 5);
        let block = block_list.block_at(index).unwrap();
        let saved = SerializedBlock::from(block);

        let items: [SerializedBlockListItem; 1] = [saved.clone().into()];
        let restored_list = TestBlockListBuilder::new()
            .with_restored_blocks(&items)
            .build();
        let restored = &restored_list.blocks()[0];
        (
            saved,
            restored.output_grid().contents_to_string(true, None),
            SerializedBlock::from(restored),
            [block, restored].map(|block| block.output_grid().grid_storage().total_rows()),
        )
    };

    let (saved, restored_output, resaved, rows) = save_and_restore();
    assert!(String::from_utf8_lossy(&saved.stylized_output).contains("\x1b[31mred"));
    assert!(rows[0] > 1 && rows[1] > 1);

    let _flag = FeatureFlag::MaximizeFlatStorage.override_enabled(true);
    let (saved_flat, restored_output_flat, resaved_flat, rows_flat) = save_and_restore();
    assert_eq!(rows_flat, [1, 1]);
    assert_eq!(saved_flat.stylized_command, saved.stylized_command);
    assert_eq!(saved_flat.stylized_output, saved.stylized_output);
    assert_eq!(saved_flat.ps1, saved.ps1);
    assert_eq!(restored_output_flat, restored_output);
    assert_eq!(resaved_flat.stylized_command, resaved.stylized_command);
    assert_eq!(resaved_flat.stylized_output, resaved.stylized_output);
}

#[test]
fn test_history_estimate_of_blocks_in_flat_storage() {
    // A one line command and a ten line one, 180 columns wide. Returns what the history budget
    // counts for each and how many rows they keep in grid storage
    let measure = || {
        let mut block_sizes = test_utils::block_size();
        block_sizes.size = crate::terminal::SizeInfo::new_without_font_metrics(40, 180);
        let mut block_list = new_bootstrapped_block_list(
            Some(block_sizes),
            None,
            ChannelEventListener::new_for_test(),
        );
        [1, 10].map(|lines| {
            let output = "0123456\n".repeat(lines);
            let index = insert_block(&mut block_list, "echo", &output);
            let block = block_list.block_at(index).unwrap();
            (
                history_bytes_of(&block_list, std::slice::from_ref(block.id())),
                block.grid_storage_lines(),
                block.flat_storage_heap_bytes(),
            )
        })
    };

    let [
        (one_line, one_line_rows, one_line_flat_bytes),
        (ten_lines, ten_lines_rows, _),
    ] = measure();
    assert!(one_line_rows > 4);
    assert!(ten_lines_rows > 10);
    // Empty flat storage allocates nothing, and its struct is counted with the block
    assert_eq!(one_line_flat_bytes, 0);

    let _flag = FeatureFlag::MaximizeFlatStorage.override_enabled(true);
    let [
        (one_line_flat, one_line_rows_flat, _),
        (ten_lines_flat, ten_lines_rows_flat, _),
    ] = measure();
    // One row for each of the four grids
    assert_eq!(one_line_rows_flat, 4);
    assert_eq!(ten_lines_rows_flat, 4);
    assert!(one_line_flat < one_line);
    assert!(ten_lines_flat < ten_lines / 2);
}
