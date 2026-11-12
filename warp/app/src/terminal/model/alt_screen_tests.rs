use warpui::units::IntoLines as _;

use super::*;
use crate::terminal::SizeUpdateReason;
use crate::terminal::model::ansi::Handler as _;
use crate::terminal::model::cell::Cell;

fn default_size() -> SizeInfo {
    SizeInfo::new_without_font_metrics(10, 7)
}

fn new_alt_screen(size: SizeInfo) -> AltScreen {
    AltScreen::new(
        size,
        1_000, /* max_scroll_limit */
        ChannelEventListener::new_for_test(),
        ObfuscateSecrets::No,
    )
}

#[test]
fn test_alt_screen_resize_clears_selection() {
    let original_size = default_size();
    let mut screen = new_alt_screen(original_size);

    screen.start_selection(Point::new(2, 6), SelectionType::Simple, Side::Left);
    screen.update_selection(Point::new(4, 4), Side::Right);
    let semantic_selection = SemanticSelection::mock(false, "");

    assert_eq!(
        screen.selection_range(&semantic_selection),
        Some(ExpandedSelectionRange::Regular {
            start: Point::new(2, 6),
            end: Point::new(4, 4),
            reversed: false,
        })
    );

    // Resizing with same number of rows / cols should not clear selections.
    let size_update = SizeUpdate {
        update_reason: SizeUpdateReason::Refresh,
        last_size: original_size,
        new_size: original_size,
        new_gap_height: None,
        natural_rows: original_size.rows(),
        natural_cols: original_size.columns(),
    };
    screen.resize(&size_update);
    assert_eq!(
        screen.selection_range(&semantic_selection),
        Some(ExpandedSelectionRange::Regular {
            start: Point::new(2, 6),
            end: Point::new(4, 4),
            reversed: false,
        })
    );

    // Resizing with diff size should clear selections.
    let new_size =
        default_size().with_rows_and_columns(original_size.rows() + 1, original_size.columns() + 1);
    let size_update = SizeUpdate {
        update_reason: SizeUpdateReason::Refresh,
        last_size: original_size,
        new_size,
        new_gap_height: None,
        natural_rows: new_size.rows(),
        natural_cols: new_size.columns(),
    };
    screen.resize(&size_update);
    assert!(screen.selection_range(&semantic_selection).is_none());
}

#[test]
fn test_alt_screen_single_cell_selection() {
    let mut screen = new_alt_screen(default_size());

    screen.start_selection(Point::new(2, 6), SelectionType::Simple, Side::Left);
    screen.update_selection(Point::new(2, 7), Side::Left);
    let semantic_selection = SemanticSelection::mock(false, "");

    assert_eq!(
        screen.selection_range(&semantic_selection),
        Some(ExpandedSelectionRange::Regular {
            start: Point::new(2, 6),
            end: Point::new(2, 6),
            reversed: false,
        })
    );
}

#[test]
fn test_accumulate_lines_to_scroll() {
    let mut screen = new_alt_screen(default_size());

    assert_eq!(screen.accumulate_lines_to_scroll(-0.9.into_lines()), 0);
    assert_lines_approx_eq!(screen.pending_lines_to_scroll(), -0.9);

    assert_eq!(screen.accumulate_lines_to_scroll(-3.2.into_lines()), -4);
    assert_lines_approx_eq!(screen.pending_lines_to_scroll(), -0.1);

    assert_eq!(screen.accumulate_lines_to_scroll(5.0.into_lines()), 4);
    assert_lines_approx_eq!(screen.pending_lines_to_scroll(), 0.9);
}

fn grid_heap_bytes(screen: &AltScreen) -> usize {
    screen
        .grid_handler()
        .grid_storage()
        .estimated_heap_usage_bytes()
}

#[test]
fn test_alt_screen_holds_cells_only_for_rows_drawn_on() {
    let mut screen = new_alt_screen(SizeInfo::new_without_font_metrics(38, 180));
    let row_bytes = 180 * std::mem::size_of::<Cell>();
    let empty = grid_heap_bytes(&screen);
    assert!(empty < row_bytes);

    screen.goto(VisibleRow(20), 5);
    screen.input('x');
    assert_eq!(grid_heap_bytes(&screen), empty + row_bytes);
    let storage = screen.grid_handler().grid_storage();
    assert_eq!(storage[VisibleRow(20)][5].c, 'x');
    assert_eq!(storage[VisibleRow(19)][5], Cell::default());
    assert_eq!(storage[VisibleRow(37)][179], Cell::default());

    // Clearing with the default background leaves blank rows blank.
    screen.clear_screen(ClearMode::All);
    assert_eq!(grid_heap_bytes(&screen), empty + row_bytes);
    assert_eq!(
        screen.grid_handler().grid_storage()[VisibleRow(20)][5],
        Cell::default()
    );

    // Clearing with a background colour has to fill every row.
    let red = ansi::Color::Named(ansi::NamedColor::Red);
    screen.terminal_attribute(Attr::Background(red));
    screen.clear_screen(ClearMode::All);
    assert_eq!(grid_heap_bytes(&screen), empty + 38 * row_bytes);
    let storage = screen.grid_handler().grid_storage();
    for row in 0..38 {
        assert!(
            storage[VisibleRow(row)][..]
                .iter()
                .all(|cell| *cell == Cell::from(red))
        );
    }
}

#[test]
fn test_alt_screen_resize_keeps_blank_rows_blank() {
    let original_size = SizeInfo::new_without_font_metrics(20, 40);
    let mut screen = new_alt_screen(original_size);
    screen.goto(VisibleRow(2), 1);
    screen.input('x');

    let mut last_size = original_size;
    for (rows, columns) in [(30, 80), (10, 20), (20, 40)] {
        let new_size = original_size.with_rows_and_columns(rows, columns);
        screen.resize(&SizeUpdate {
            update_reason: SizeUpdateReason::Refresh,
            last_size,
            new_size,
            new_gap_height: None,
            natural_rows: rows,
            natural_cols: columns,
        });
        last_size = new_size;

        let storage = screen.grid_handler().grid_storage();
        let allocated: Vec<usize> = (0..storage.total_rows())
            .filter(|&row| storage[row].estimated_heap_usage_bytes() > 0)
            .collect();
        assert_eq!(allocated.len(), 1, "after resizing to {rows}x{columns}");
        assert_eq!(storage[allocated[0]][1].c, 'x');
        assert_eq!(storage[allocated[0]].len(), columns);
    }
}
