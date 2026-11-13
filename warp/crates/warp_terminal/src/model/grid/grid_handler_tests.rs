// The code in this file is adapted from the alacritty_terminal crate under the
// Apache license; see: crates/warp_terminal/src/model/LICENSE-ALACRITTY.

use std::ops::BitOrAssign;
use std::sync::Arc;

use warp_util::path::LineAndColumnArg;
use warpui_core::text::words::is_default_word_boundary;

use super::*;
use crate::model::blockgrid::BlockGrid;
use crate::model::char_or_str::CharOrStr;
use crate::model::secrets::{IsObfuscated, ObfuscateSecrets, SecretLevel};
use crate::test_util::mock_blockgrid;

const MAX_SCROLL_LIMIT: usize = 1000;

fn has_wide_char_character(blockgrid: &BlockGrid) -> bool {
    let mut point = Point { row: 0, col: 0 };

    while let Some(cell_type) = blockgrid.grid_handler().cell_type(point) {
        if matches!(cell_type, CellType::WideChar) {
            return true;
        }
        point = point.wrapping_add(blockgrid.grid_handler().columns(), 1);
    }

    false
}

#[test]
fn test_line_selection() {
    let blockgrid = mock_blockgrid(
        "\
        hello\r\n:)\nearth!",
    );

    // This will create a blockgrid with the following cells:
    // // [h][e][l][l][o][ ]
    // // [:][)][ ][ ][ ][ ] <- WRAPLINE flag set
    // // [e][a][r][t][h][!]
    assert_eq!(
        blockgrid.grid_handler.line_search_left(Point::new(0, 2)),
        Point::new(0, 0)
    );
    assert_eq!(
        blockgrid.grid_handler.line_search_left(Point::new(1, 2)),
        Point::new(1, 0)
    );
    assert_eq!(
        blockgrid.grid_handler.line_search_left(Point::new(2, 2)),
        Point::new(1, 0)
    );
    assert_eq!(
        blockgrid.grid_handler.line_search_right(Point::new(0, 5)),
        Point::new(0, 5)
    );
    assert_eq!(
        blockgrid.grid_handler.line_search_right(Point::new(1, 2)),
        Point::new(2, 5)
    );
}

#[test]
fn regex_left_on_line_wrap() {
    #[rustfmt::skip]
    let blockgrid = mock_blockgrid("aat\nest\r\n111");

    // Check regex across wrapped and unwrapped lines.
    let dfas = RegexDFAs::new("t.*st").unwrap();
    let start = Point::new(1, 2);
    let end = Point::new(0, 0);
    let match_start = Point::new(0, 2);
    let match_end = Point::new(1, 2);
    assert_eq!(
        blockgrid
            .grid_handler
            .regex_search_leftwards(&dfas, start, end),
        Some(match_start..=match_end)
    );
}

#[test]
fn regex_right() {
    #[rustfmt::skip]
    let blockgrid = mock_blockgrid("\
        testing66\r\n\
        Warp\n\
        123\r\n\
        Warp\r\n\
        123\
    ");

    // Check regex across wrapped and unwrapped lines.
    let dfas = RegexDFAs::new("Wa.*123").unwrap();
    let start = Point::new(1, 0);
    let end = Point::new(4, 2);
    let match_start = Point::new(1, 0);
    let match_end = Point::new(2, 2);
    assert_eq!(
        blockgrid
            .grid_handler
            .regex_search_rightwards(&dfas, start, end),
        Some(match_start..=match_end)
    );
}

#[test]
fn regex_left() {
    #[rustfmt::skip]
    let blockgrid = mock_blockgrid("\
        testing66\r\n\
        Warp\n\
        123\r\n\
        Warp\r\n\
        123\
    ");

    // Check regex across wrapped and unwrapped lines.
    let dfas = RegexDFAs::new("Wa.*123").unwrap();
    let start = Point::new(4, 2);
    let end = Point::new(1, 0);
    let match_start = Point::new(1, 0);
    let match_end = Point::new(2, 2);
    assert_eq!(
        blockgrid
            .grid_handler
            .regex_search_leftwards(&dfas, start, end),
        Some(match_start..=match_end)
    );
}

#[test]
fn nested_regex() {
    #[rustfmt::skip]
    let blockgrid = mock_blockgrid("\
        Wa -> Warp -> rp\r\n\
        rp\
    ");

    // Greedy stopped at linebreak.
    let dfas = RegexDFAs::new("Wa.*rp").unwrap();
    let start = Point::new(0, 0);
    let end = Point::new(0, 15);
    assert_eq!(
        blockgrid
            .grid_handler
            .regex_search_rightwards(&dfas, start, end),
        Some(start..=end)
    );

    // Greedy stopped at dead state.
    let dfas = RegexDFAs::new("Wa[^y]*rp").unwrap();
    let start = Point::new(0, 0);
    let end = Point::new(0, 9);
    assert_eq!(
        blockgrid
            .grid_handler
            .regex_search_rightwards(&dfas, start, end),
        Some(start..=end)
    );
}

#[test]
fn regex_word_boundary() {
    #[rustfmt::skip]
    let blockgrid = mock_blockgrid("\
        echo foo-bar foobar foo
    ");

    // Greedy stopped at linebreak.
    let dfas = RegexDFAs::new("\\bfoo\\b").unwrap();
    let end = Point::new(0, 22);
    assert_eq!(
        blockgrid
            .grid_handler
            .regex_search_rightwards(&dfas, Point::new(0, 0), end),
        Some(Point::new(0, 5)..=Point::new(0, 7))
    );
    assert_eq!(
        blockgrid
            .grid_handler
            .regex_search_rightwards(&dfas, Point::new(0, 8), end),
        Some(Point::new(0, 20)..=Point::new(0, 22))
    );
}

#[test]
fn no_match_right() {
    #[rustfmt::skip]
    let blockgrid = mock_blockgrid("\
        first line\n\
        broken second\r\n\
        third\
    ");

    let dfas = RegexDFAs::new("nothing").unwrap();
    let start = Point::new(2, 0);
    let end = Point::new(0, 4);
    assert_eq!(
        blockgrid
            .grid_handler
            .regex_search_rightwards(&dfas, start, end),
        None
    );
}

#[test]
fn no_match_left() {
    #[rustfmt::skip]
    let blockgrid = mock_blockgrid("\
        first line\n\
        broken second\r\n\
        third\
    ");

    let dfas = RegexDFAs::new("nothing").unwrap();
    let start = Point::new(0, 4);
    let end = Point::new(2, 0);
    assert_eq!(
        blockgrid
            .grid_handler
            .regex_search_leftwards(&dfas, start, end),
        None
    );
}

#[test]
fn include_linebreak_left() {
    #[rustfmt::skip]
    let blockgrid = mock_blockgrid("\
        testing123\r\n\
        xxx\
    ");

    // Make sure the cell containing the linebreak is not skipped.
    let dfas = RegexDFAs::new("te.*123").unwrap();
    let start = Point::new(1, 0);
    let end = Point::new(0, 0);
    let match_start = Point::new(0, 0);
    let match_end = Point::new(0, 9);
    assert_eq!(
        blockgrid
            .grid_handler
            .regex_search_leftwards(&dfas, start, end),
        Some(match_start..=match_end)
    );
}

#[test]
fn include_linebreak_right() {
    #[rustfmt::skip]
    let blockgrid = mock_blockgrid("\
        xxx\r\n\
        testing123\
    ");

    // Make sure the cell containing the linebreak is not skipped.
    let dfas = RegexDFAs::new("te.*123").unwrap();
    let start = Point::new(0, 2);
    let end = Point::new(1, 9);
    let match_start = Point::new(1, 0);
    assert_eq!(
        blockgrid
            .grid_handler
            .regex_search_rightwards(&dfas, start, end),
        Some(match_start..=end)
    );
}

#[test]
fn skip_dead_cell() {
    let blockgrid = mock_blockgrid("hellooo");

    // Make sure dead state cell is skipped when reversing.
    let dfas = RegexDFAs::new("hello").unwrap();
    let start = Point::new(0, 0);
    let end = Point::new(0, 4);
    assert_eq!(
        blockgrid
            .grid_handler
            .regex_search_rightwards(&dfas, start, end),
        Some(start..=end)
    );
}

#[test]
fn reverse_search_dead_recovery() {
    let blockgrid = mock_blockgrid("zooo lense");

    // Make sure the reverse DFA operates the same as a forward DFA.
    let dfas = RegexDFAs::new("zoo").unwrap();
    let start = Point::new(0, 9);
    let end = Point::new(0, 0);
    let match_start = Point::new(0, 0);
    let match_end = Point::new(0, 2);
    assert_eq!(
        blockgrid
            .grid_handler
            .regex_search_leftwards(&dfas, start, end),
        Some(match_start..=match_end)
    );
}

#[test]
fn multibyte_unicode() {
    let blockgrid = mock_blockgrid("testвосибing");

    let dfas = RegexDFAs::new("te.*ing").unwrap();
    let start = Point::new(0, 0);
    let end = Point::new(0, 11);
    assert_eq!(
        blockgrid
            .grid_handler
            .regex_search_rightwards(&dfas, start, end),
        Some(start..=end)
    );

    let dfas = RegexDFAs::new("te.*ing").unwrap();
    let start = Point::new(0, 11);
    let end = Point::new(0, 0);
    assert_eq!(
        blockgrid
            .grid_handler
            .regex_search_leftwards(&dfas, start, end),
        Some(end..=start)
    );
}

#[test]
fn double_width_chars() {
    let blockgrid = mock_blockgrid("大家好😀");

    let mut dfas = RegexDFAs::new("大家好").unwrap();
    let start = Point::new(0, 0);
    let end = Point::new(0, 7);
    assert_eq!(
        blockgrid
            .grid_handler
            .regex_search_rightwards(&dfas, start, end),
        Some(Point::new(0, 0)..=Point::new(0, 5))
    );
    assert_eq!(
        blockgrid
            .grid_handler
            .regex_search_leftwards(&dfas, end, start),
        Some(Point::new(0, 0)..=Point::new(0, 5))
    );

    dfas = RegexDFAs::new("😀").unwrap();
    assert_eq!(
        blockgrid
            .grid_handler
            .regex_search_rightwards(&dfas, start, end),
        Some(Point::new(0, 6)..=Point::new(0, 7))
    );
    assert_eq!(
        blockgrid
            .grid_handler
            .regex_search_leftwards(&dfas, end, start),
        Some(Point::new(0, 6)..=Point::new(0, 7))
    );

    dfas = RegexDFAs::new("大").unwrap();
    assert_eq!(
        blockgrid
            .grid_handler
            .regex_search_rightwards(&dfas, start, end),
        Some(Point::new(0, 0)..=Point::new(0, 1))
    );
    assert_eq!(
        blockgrid
            .grid_handler
            .regex_search_leftwards(&dfas, end, start),
        Some(Point::new(0, 0)..=Point::new(0, 1))
    );
}

#[test]
fn wrapping() {
    #[rustfmt::skip]
    let blockgrid = mock_blockgrid("\
        xxx\r\n\
        xxx\
    ");

    let dfas = RegexDFAs::new("xxx").unwrap();
    let start = Point::new(0, 2);
    let end = Point::new(1, 2);
    let match_start = Point::new(1, 0);
    assert_eq!(
        blockgrid
            .grid_handler
            .regex_search_rightwards(&dfas, start, end),
        Some(match_start..=end)
    );

    let dfas = RegexDFAs::new("xxx").unwrap();
    let start = Point::new(1, 0);
    let end = Point::new(0, 0);
    let match_end = Point::new(0, 2);
    assert_eq!(
        blockgrid
            .grid_handler
            .regex_search_leftwards(&dfas, start, end),
        Some(end..=match_end)
    );
}

#[test]
fn test_basic_input_and_newline() {
    let size = SizeInfo::new_without_font_metrics(5, 5);

    let mut grid = GridHandler::new(
        size,
        MAX_SCROLL_LIMIT,
        ChannelEventListener::new_for_test(),
        false,
        ObfuscateSecrets::No,
        PerformResetGridChecks::default(),
    );
    grid.input('a');
    grid.linefeed();
    grid.carriage_return();
    grid.input('b');

    assert_eq!(
        grid.bounds_to_string(
            Point::new(0, 0),
            Point::new(4, 4),
            true,
            RespectObfuscatedSecrets::No,
            false, /*  */
            RespectDisplayedOutput::No
        ),
        "a\r\nb\r\n\r\n\r\n\r\n"
    );
}

#[test]
fn test_empty_grid_bounds_to_string() {
    let size = SizeInfo::new_without_font_metrics(0, 0);

    let grid_handler = GridHandler::new(
        size,
        MAX_SCROLL_LIMIT,
        ChannelEventListener::new_for_test(),
        false,
        ObfuscateSecrets::No,
        PerformResetGridChecks::No,
    );
    assert_eq!(
        grid_handler.bounds_to_string(
            Point::new(0, 0),
            Point::new(0, 0),
            true,
            RespectObfuscatedSecrets::No,
            false,
            RespectDisplayedOutput::No
        ),
        ""
    );
}

#[test]
fn test_semantic_search() {
    let blockgrid =
        mock_blockgrid("/usr/local/bin\r\nword_with_underscores\r\nвосибing\r\nsome«quotes»");

    // Left search
    assert_eq!(
        blockgrid
            .grid_handler
            .semantic_search_left(Point::new(0, 7), is_default_word_boundary),
        Point::new(0, 5)
    );
    assert_eq!(
        blockgrid
            .grid_handler
            .semantic_search_left(Point::new(1, 7), is_default_word_boundary),
        Point::new(1, 0)
    );
    assert_eq!(
        blockgrid
            .grid_handler
            .semantic_search_left(Point::new(2, 4), is_default_word_boundary),
        Point::new(2, 0)
    );

    // Right search
    assert_eq!(
        blockgrid
            .grid_handler
            .semantic_search_right(Point::new(0, 7), is_default_word_boundary),
        Point::new(0, 9)
    );
    assert_eq!(
        blockgrid
            .grid_handler
            .semantic_search_left(Point::new(1, 20), is_default_word_boundary),
        Point::new(1, 0)
    );
    assert_eq!(
        blockgrid
            .grid_handler
            .semantic_search_left(Point::new(2, 7), is_default_word_boundary),
        Point::new(2, 0)
    );
    assert_eq!(
        blockgrid
            .grid_handler
            .semantic_search_left(Point::new(3, 9), is_default_word_boundary),
        Point::new(3, 5)
    );
}

#[test]
fn test_line_to_fragments() {
    let blockgrid = mock_blockgrid("ab,c\\восиб file link\r\nnext line");
    assert_eq!(
        blockgrid
            .grid_handler
            .line_to_fragments(0, 0..8, IncludeFirstWideChar::Yes),
        vec![
            Fragment {
                content: "ab".to_string(),
                total_cell_width: 2,
            },
            Fragment {
                content: ",".to_string(),
                total_cell_width: 1,
            },
            Fragment {
                content: "c".to_string(),
                total_cell_width: 1,
            },
            Fragment {
                content: "\\".to_string(),
                total_cell_width: 1,
            },
            Fragment {
                content: "воси".to_string(),
                total_cell_width: 4,
            }
        ]
    );
    assert_eq!(
        blockgrid
            .grid_handler
            .line_to_fragments(0, 9..10, IncludeFirstWideChar::No),
        vec![
            Fragment {
                content: "б".to_string(),
                total_cell_width: 1,
            },
            Fragment {
                content: " ".to_string(),
                total_cell_width: 1,
            },
        ]
    );
}

#[test]
fn test_secrets_serialization() {
    let mut blockgrid = mock_blockgrid("foo zach@warp.dev bar");
    blockgrid.maybe_enable_secret_obfuscation(ObfuscateSecrets::Yes);
    blockgrid.grid_handler_mut().mark_secret_range(
        Point::new(0, 4)..=Point::new(0, 16),
        IsObfuscated::Yes,
        "zach@warp.dev".to_string(),
        SecretLevel::User,
    );

    assert_eq!(
        "foo ************* bar",
        blockgrid.grid_handler.bounds_to_string(
            Point::new(0, 0),
            Point::new(0, 21),
            false,
            RespectObfuscatedSecrets::Yes,
            false, /* force_secrets_obfuscated */
            RespectDisplayedOutput::No
        )
    );

    let (handle, _) = blockgrid
        .grid_handler()
        .secret_at_displayed_point(Point::new(0, 4))
        .expect("handle should be defined");

    blockgrid
        .grid_handler_mut()
        .unobfuscate_secret(handle)
        .expect("should unobfuscate secret");

    assert_eq!(
        "foo zach@warp.dev bar",
        blockgrid.grid_handler.bounds_to_string(
            Point::new(0, 0),
            Point::new(0, 21),
            false,
            RespectObfuscatedSecrets::Yes,
            false, /* force_secrets_obfuscated */
            RespectDisplayedOutput::No
        )
    );
}

#[test]
fn test_finds_url_in_grid() {
    // Test url in one line.
    let blockgrid = mock_blockgrid("https://google.com");
    assert_eq!(
        blockgrid
            .grid_handler
            .url_at_point(Point { row: 0, col: 0 }),
        Some(Link {
            range: Point { row: 0, col: 0 }..=Point { row: 0, col: 17 },
            is_empty: false
        })
    );
    assert_eq!(
        blockgrid
            .grid_handler
            .url_at_point(Point { row: 0, col: 17 }),
        Some(Link {
            range: Point { row: 0, col: 0 }..=Point { row: 0, col: 17 },
            is_empty: false
        })
    );

    // Test url with some other texts.
    let blockgrid = mock_blockgrid("abc https://google.com");
    assert_eq!(
        blockgrid
            .grid_handler
            .url_at_point(Point { row: 0, col: 0 }),
        None
    );
    assert_eq!(
        blockgrid
            .grid_handler
            .url_at_point(Point { row: 0, col: 10 }),
        Some(Link {
            range: Point { row: 0, col: 4 }..=Point { row: 0, col: 21 },
            is_empty: false
        })
    );
}

#[test]
fn test_find_url_line_wrapping() {
    let blockgrid = mock_blockgrid("abc https://goog\nle.com");
    assert_eq!(
        blockgrid
            .grid_handler
            .url_at_point(Point { row: 1, col: 0 }),
        Some(Link {
            range: Point { row: 0, col: 4 }..=Point { row: 1, col: 5 },
            is_empty: false
        })
    );
    assert_eq!(
        blockgrid
            .grid_handler
            .url_at_point(Point { row: 0, col: 15 }),
        Some(Link {
            range: Point { row: 0, col: 4 }..=Point { row: 1, col: 5 },
            is_empty: false
        })
    );
}

#[test]
fn test_find_url_with_delimiter() {
    let blockgrid = mock_blockgrid("https://google.com'");
    // Should not include the trailing delimiter.
    assert_eq!(
        blockgrid
            .grid_handler
            .url_at_point(Point { row: 0, col: 0 }),
        Some(Link {
            range: Point { row: 0, col: 0 }..=Point { row: 0, col: 17 },
            is_empty: false
        })
    );

    let blockgrid = mock_blockgrid("https://google.com，");
    assert_eq!(
        blockgrid
            .grid_handler
            .url_at_point(Point { row: 0, col: 0 }),
        Some(Link {
            range: Point { row: 0, col: 0 }..=Point { row: 0, col: 17 },
            is_empty: false
        })
    );
    assert_eq!(
        blockgrid
            .grid_handler
            .url_at_point(Point { row: 0, col: 18 }),
        None
    );

    let blockgrid = mock_blockgrid("https://google.com/search?q=warp");
    assert_eq!(
        blockgrid
            .grid_handler
            .url_at_point(Point { row: 0, col: 0 }),
        Some(Link {
            range: Point { row: 0, col: 0 }..=Point { row: 0, col: 31 },
            is_empty: false
        })
    );
}

#[test]
fn test_find_url_line_breaks() {
    let blockgrid = mock_blockgrid("abc https://goog\r\nle.com");
    assert_eq!(
        blockgrid
            .grid_handler
            .url_at_point(Point { row: 1, col: 0 }),
        None
    );
}

#[test]
fn test_find_url_wide_characters() {
    let blockgrid = mock_blockgrid("https://google.com/啊啊啊啊");
    assert!(has_wide_char_character(&blockgrid));
    assert_eq!(
        blockgrid
            .grid_handler
            .url_at_point(Point { row: 0, col: 5 }),
        Some(Link {
            range: Point { row: 0, col: 0 }..=Point { row: 0, col: 25 },
            is_empty: false
        })
    );
}

#[test]
fn test_find_url_omits_trailing_periods() {
    // Test that it omits a single trailing period.
    let blockgrid = mock_blockgrid("Visit https://github.com/warpdotdev/Warp/issues.");
    assert_eq!(
        blockgrid
            .grid_handler
            .url_at_point(Point { row: 0, col: 10 }),
        Some(Link {
            range: Point { row: 0, col: 6 }..=Point { row: 0, col: 46 },
            is_empty: false
        })
    );
    assert_eq!(
        blockgrid
            .grid_handler
            .url_at_point(Point { row: 0, col: 47 }),
        None
    );

    // Test that it omits multiple trailing periods.
    let blockgrid = mock_blockgrid("Visit https://github.com/warpdotdev/Warp/issues...");
    assert_eq!(
        blockgrid
            .grid_handler
            .url_at_point(Point { row: 0, col: 10 }),
        Some(Link {
            range: Point { row: 0, col: 6 }..=Point { row: 0, col: 46 },
            is_empty: false
        })
    );
    assert_eq!(
        blockgrid
            .grid_handler
            .url_at_point(Point { row: 0, col: 48 }),
        None
    );

    // Test that it handles a period in the middle of the URL path somewhere.
    let blockgrid = mock_blockgrid("Visit https://github.com/warp.dev/Warp/issues.");
    assert_eq!(
        blockgrid
            .grid_handler
            .url_at_point(Point { row: 0, col: 10 }),
        Some(Link {
            range: Point { row: 0, col: 6 }..=Point { row: 0, col: 44 },
            is_empty: false
        })
    );
    assert_eq!(
        blockgrid
            .grid_handler
            .url_at_point(Point { row: 0, col: 33 }),
        Some(Link {
            range: Point { row: 0, col: 6 }..=Point { row: 0, col: 44 },
            is_empty: false
        })
    );
}

#[test]
fn test_find_url_with_percent() {
    let blockgrid = mock_blockgrid("url with percent https://example.com/search?q=hello%20world");
    assert_eq!(
        blockgrid
            .grid_handler
            .url_at_point(Point { row: 0, col: 55 }),
        Some(Link {
            range: Point { row: 0, col: 17 }..=Point { row: 0, col: 58 },
            is_empty: false
        })
    );
}

#[test]
fn test_find_long_url() {
    let blockgrid = mock_blockgrid(
        "\
this is long https://very-long-subdomain-name-123456789.another-long-subdomain-p\n\
art-123456789.example.com/this/is/a/very/long/path/with/many/segments/and/we/nee\n\
d/to/make/it/longer/still/so/adding/more/segments/here/and/there/plus/some/query\n\
/parameters?user=john&id=123456789&token=abcdef",
    );
    assert_eq!(
        blockgrid
            .grid_handler
            .url_at_point(Point { row: 3, col: 14 }),
        Some(Link {
            range: Point { row: 0, col: 13 }..=Point { row: 3, col: 46 },
            is_empty: false
        })
    );
}

#[test]
fn test_find_super_long_url() {
    let blockgrid = mock_blockgrid(
        "\
this is long https://very-long-subdomain-name-123456789.another-long-subdomain-p\n\
art-123456789.example.com/this/is/a/very/long/path/with/many/segments/and/we/nee\n\
d/to/make/it/longer/still/so/adding/more/segments/here/and/there/plus/some/query\n\
/parameters?user=john&id=123456789&token=abcdefsdfdsfpiojdsfpojsdfpojsdfpojsdfpo\n\
dfdsfvcvhoudfhyouhcvjudshvouhdvouhdfouhsddfhsdfouhsdofuhrouvnvoreuenreovundsvoun\n\
dfdsfvcvhoudfhyouhcvjudshvouhdvouhdfouhsddfhsdfouhsdofuhrouvnvoreuenreovundsvoun\n\
dfdsfvcvhoudfhyouhcvjudshvouhdvouhdfouhsddfhsdfouhsdofuhrouvnvoreuenreovundsvoun\n\
dfdsfvcvhoudfhyouhcvjudshvouhdvouhdfouhsddfhsdfouhsdofuhrouvnvoreuenreovundsvoun\n\
dfdsfvcvhoudfhyouhcvjudshvouhdvouhdfouhsddfhsdfouhsdofuhrouvnvoreuenreovundsvoun\n\
dfdsfvcvhoudfhyouhcvjudshvouhdvouhdfouhsddfhsdfouhsdofuhrouvnvoreuenreovundsvoun\n\
dfdsfvcvhoudfhyouhcvjudshvouhdvouhdfouhsddfhsdfouhsdofuhrouvnvoreuenreovundsvoun\n\
dfdsfvcvhoudfhyouhcvjudshvouhdvouhdfouhsddfhsdfouhsdofuhrouvnvoreuenreovundsvoun\n\
dfdsfvcvhoudfhyouhcvjudshvouhdvouhdfouhsqwertyuioplkj and then it ends and there\n\
s some more content over here\n\
",
    );
    assert_eq!(
        blockgrid
            .grid_handler
            .url_at_point(Point { row: 12, col: 52 }),
        Some(Link {
            range: Point { row: 0, col: 13 }..=Point { row: 12, col: 52 },
            is_empty: false
        })
    );
}

#[test]
fn test_find_super_duper_long_url() {
    let blockgrid = mock_blockgrid(
        "\
this is long https://very-long-subdomain-name-123456789.another-long-subdomain-p\n\
art-123456789.example.com/this/is/a/very/long/path/with/many/segments/and/we/nee\n\
d/to/make/it/longer/still/so/adding/more/segments/here/and/there/plus/some/query\n\
/parameters?user=john&id=123456789&token=abcdefsdfdsfpiojdsfpojsdfpojsdfpojsdfpo\n\
dfdsfvcvhoudfhyouhcvjudshvouhdvouhdfouhsddfhsdfouhsdofuhrouvnvoreuenreovundsvoun\n\
dfdsfvcvhoudfhyouhcvjudshvouhdvouhdfouhsddfhsdfouhsdofuhrouvnvoreuenreovundsvoun\n\
dfdsfvcvhoudfhyouhcvjudshvouhdvouhdfouhsddfhsdfouhsdofuhrouvnvoreuenreovundsvoun\n\
dfdsfvcvhoudfhyouhcvjudshvouhdvouhdfouhsddfhsdfouhsdofuhrouvnvoreuenreovundsvoun\n\
dfdsfvcvhoudfhyouhcvjudshvouhdvouhdfouhsddfhsdfouhsdofuhrouvnvoreuenreovundsvoun\n\
dfdsfvcvhoudfhyouhcvjudshvouhdvouhdfouhsddfhsdfouhsdofuhrouvnvoreuenreovundsvoun\n\
dfdsfvcvhoudfhyouhcvjudshvouhdvouhdfouhsddfhsdfouhsdofuhrouvnvoreuenreovundsvoun\n\
dfdsfvcvhoudfhyouhcvjudshvouhdvouhdfouhsddfhsdfouhsdofuhrouvnvoreuenreovundsvoun\n\
dfdsfvcvhoudfhyouhcvjudshvouhdvouhdfouhsddfhsdfouhsdofuhrouvnvoreuenreovundsvoun\n\
dfdsfvcvhoudfhyouhcvjudshvouhdvouhdfouhsqwertyuioplkj and then it ends and there\n\
s some more content over here\n\
",
    );
    assert_eq!(
        blockgrid
            .grid_handler
            .url_at_point(Point { row: 0, col: 40 }),
        None,
    );
}

#[test]
fn test_possible_file_paths() {
    let blockgrid = mock_blockgrid("file link: src/восиб,abcвосиб");
    let valid_path = vec![
        PossiblePath {
            path: CleanPathResult {
                path: "file link: src/восиб,abcвосиб".into(),
                line_and_column_num: None,
            },
            range: Point { row: 0, col: 0 }..=Point { row: 0, col: 28 },
        },
        PossiblePath {
            path: CleanPathResult {
                path: "file link: src/восиб,".into(),
                line_and_column_num: None,
            },
            range: Point { row: 0, col: 0 }..=Point { row: 0, col: 20 },
        },
        PossiblePath {
            path: CleanPathResult {
                path: "file link: src/восиб".into(),
                line_and_column_num: None,
            },
            range: Point { row: 0, col: 0 }..=Point { row: 0, col: 19 },
        },
        PossiblePath {
            path: CleanPathResult {
                path: " link: src/восиб,abcвосиб".into(),
                line_and_column_num: None,
            },
            range: Point { row: 0, col: 4 }..=Point { row: 0, col: 28 },
        },
        PossiblePath {
            path: CleanPathResult {
                path: " link: src/восиб,".into(),
                line_and_column_num: None,
            },
            range: Point { row: 0, col: 4 }..=Point { row: 0, col: 20 },
        },
        PossiblePath {
            path: CleanPathResult {
                path: " link: src/восиб".into(),
                line_and_column_num: None,
            },
            range: Point { row: 0, col: 4 }..=Point { row: 0, col: 19 },
        },
        PossiblePath {
            path: CleanPathResult {
                path: "link: src/восиб,abcвосиб".into(),
                line_and_column_num: None,
            },
            range: Point { row: 0, col: 5 }..=Point { row: 0, col: 28 },
        },
        PossiblePath {
            path: CleanPathResult {
                path: "link: src/восиб,".into(),
                line_and_column_num: None,
            },
            range: Point { row: 0, col: 5 }..=Point { row: 0, col: 20 },
        },
        PossiblePath {
            path: CleanPathResult {
                path: "link: src/восиб".into(),
                line_and_column_num: None,
            },
            range: Point { row: 0, col: 5 }..=Point { row: 0, col: 19 },
        },
        PossiblePath {
            path: CleanPathResult {
                path: ": src/восиб,abcвосиб".into(),
                line_and_column_num: None,
            },
            range: Point { row: 0, col: 9 }..=Point { row: 0, col: 28 },
        },
        PossiblePath {
            path: CleanPathResult {
                path: ": src/восиб,".into(),
                line_and_column_num: None,
            },
            range: Point { row: 0, col: 9 }..=Point { row: 0, col: 20 },
        },
        PossiblePath {
            path: CleanPathResult {
                path: ": src/восиб".into(),
                line_and_column_num: None,
            },
            range: Point { row: 0, col: 9 }..=Point { row: 0, col: 19 },
        },
        PossiblePath {
            path: CleanPathResult {
                path: " src/восиб,abcвосиб".into(),
                line_and_column_num: None,
            },
            range: Point { row: 0, col: 10 }..=Point { row: 0, col: 28 },
        },
        PossiblePath {
            path: CleanPathResult {
                path: " src/восиб,".into(),
                line_and_column_num: None,
            },
            range: Point { row: 0, col: 10 }..=Point { row: 0, col: 20 },
        },
        PossiblePath {
            path: CleanPathResult {
                path: " src/восиб".into(),
                line_and_column_num: None,
            },
            range: Point { row: 0, col: 10 }..=Point { row: 0, col: 19 },
        },
        PossiblePath {
            path: CleanPathResult {
                path: "src/восиб,abcвосиб".into(),
                line_and_column_num: None,
            },
            range: Point { row: 0, col: 11 }..=Point { row: 0, col: 28 },
        },
        PossiblePath {
            path: CleanPathResult {
                path: "src/восиб,".into(),
                line_and_column_num: None,
            },
            range: Point { row: 0, col: 11 }..=Point { row: 0, col: 20 },
        },
        PossiblePath {
            path: CleanPathResult {
                path: "src/восиб".into(),
                line_and_column_num: None,
            },
            range: Point { row: 0, col: 11 }..=Point { row: 0, col: 19 },
        },
    ];

    // Hover on "s" in src/восиб.
    assert_eq!(
        blockgrid
            .grid_handler
            .possible_file_paths_at_point(Point { row: 0, col: 11 }),
        valid_path
    );

    // Hover on a single "." in one line.
    let blockgrid = mock_blockgrid(".");
    assert_eq!(
        blockgrid
            .grid_handler
            .possible_file_paths_at_point(Point { row: 0, col: 0 }),
        vec![PossiblePath {
            path: CleanPathResult {
                path: ".".into(),
                line_and_column_num: None
            },
            range: Point { row: 0, col: 0 }..=Point { row: 0, col: 0 }
        }]
    );

    // Hover on a file path with line and column numbers.
    let blockgrid = mock_blockgrid("восиб:100");
    assert_eq!(
        blockgrid
            .grid_handler
            .possible_file_paths_at_point(Point { row: 0, col: 6 }),
        vec![
            PossiblePath {
                path: CleanPathResult {
                    path: "восиб".into(),
                    line_and_column_num: Some(LineAndColumnArg {
                        line_num: 100,
                        column_num: None
                    })
                },
                range: Point { row: 0, col: 0 }..=Point { row: 0, col: 8 }
            },
            PossiblePath {
                path: CleanPathResult {
                    path: "".into(),
                    line_and_column_num: Some(LineAndColumnArg {
                        line_num: 100,
                        column_num: None
                    })
                },
                range: Point { row: 0, col: 5 }..=Point { row: 0, col: 8 }
            },
            PossiblePath {
                path: CleanPathResult {
                    path: "100".into(),
                    line_and_column_num: None
                },
                range: Point { row: 0, col: 6 }..=Point { row: 0, col: 8 }
            },
        ]
    );
}

#[test]
fn test_possible_file_paths_across_wrapped_lines() {
    let first_line = "src/modules/core/internal/utils/wrappers/adapters/";
    let second_line = "interfaces/implementations/factories/README.md";
    let full_path = format!("{first_line}{second_line}");
    let expected_range = Point { row: 0, col: 0 }..=Point {
        row: 1,
        col: second_line.len() - 1,
    };
    let blockgrid = mock_blockgrid(&format!("{first_line}\n{second_line}"));

    for hover_point in [
        Point {
            row: 0,
            col: first_line.len() - 2,
        },
        Point { row: 1, col: 0 },
    ] {
        let possible_paths = blockgrid
            .grid_handler
            .possible_file_paths_at_point(hover_point);

        assert!(
            possible_paths.iter().any(|possible_path| {
                possible_path.path.path.as_str() == full_path.as_str()
                    && possible_path.path.line_and_column_num.is_none()
                    && possible_path.range == expected_range
            }),
            "expected wrapped file path candidate at {hover_point:?} in {possible_paths:?}"
        );
    }
}

#[test]
fn test_possible_file_paths_across_multiple_wrapped_lines() {
    let first_line = "src/core/";
    let second_line = "wrappers/";
    let third_line = "adapters/";
    let fourth_line = "README.md";
    let full_path = format!("{first_line}{second_line}{third_line}{fourth_line}");
    let blockgrid = mock_blockgrid(&format!(
        "{first_line}\n{second_line}\n{third_line}\n{fourth_line}"
    ));

    for hover_point in [
        Point { row: 0, col: 5 },
        Point { row: 1, col: 8 },
        Point { row: 2, col: 5 },
        Point { row: 3, col: 5 },
    ] {
        let possible_paths = blockgrid
            .grid_handler
            .possible_file_paths_at_point(hover_point);

        assert!(
            possible_paths.iter().any(|possible_path| {
                possible_path.path.path.as_str() == full_path.as_str()
                    && possible_path.path.line_and_column_num.is_none()
                    && possible_path.range.contains(&hover_point)
            }),
            "expected multi-line wrapped file path candidate at {hover_point:?} in {possible_paths:?}"
        );
    }
}

/// Regression test for issue #9193: a long file path that soft-wraps in a
/// *wide* terminal must be detected end to end, even when the hover point is
/// more than a single visual row away from the wrap boundary. The cross-wrap
/// scan budget used to be smaller than one visual row, so detection stopped at
/// the first wrap and the wrapped continuation (here `README.md`) was missed in
/// realistic wide terminals (the earlier wrapped-line tests above only used a
/// narrow grid, so they didn't catch this).
#[test]
fn test_possible_file_paths_across_wide_wrapped_line() {
    // `first_line` is the widest row (so it sets the grid width) and is wider
    // than the previous cross-wrap scan budget, mirroring a real wide terminal
    // where a single visual row already exceeds that budget.
    let first_line = "/home/user/workspace/projects/application/src/modules/core/";
    let second_line = "internal/utils/wrappers/adapters/factories/README.md";
    let full_path = format!("{first_line}{second_line}");
    let expected_range = Point { row: 0, col: 0 }..=Point {
        row: 1,
        col: second_line.len() - 1,
    };
    let blockgrid = mock_blockgrid(&format!("{first_line}\n{second_line}"));

    // Hover points deliberately far from the wrap boundary in both directions.
    for hover_point in [
        Point { row: 0, col: 5 },
        Point {
            row: 1,
            col: second_line.len() - 1,
        },
    ] {
        let possible_paths = blockgrid
            .grid_handler
            .possible_file_paths_at_point(hover_point);

        assert!(
            possible_paths.iter().any(|possible_path| {
                possible_path.path.path.as_str() == full_path.as_str()
                    && possible_path.path.line_and_column_num.is_none()
                    && possible_path.range == expected_range
            }),
            "expected wide wrapped file path candidate at {hover_point:?} in {possible_paths:?}"
        );
    }
}

/// Regression test for issue #9193 covering the core purpose of the change: a
/// path that soft-wraps across *more than two* visual rows in a *wide* terminal
/// must be detected end to end. This combines both conditions that the other
/// tests only exercise separately — `test_possible_file_paths_across_wide_wrapped_line`
/// is wide but only 2 rows, and `test_possible_file_paths_across_multiple_wrapped_lines`
/// is multi-row but narrow — so neither alone proves a wide, >2-row wrap works.
#[test]
fn test_possible_file_paths_across_wide_multiple_wrapped_lines() {
    // The first two rows must be exactly the grid width (the widest row) so they
    // are fully filled and soft-wrap into one another with no trailing empty
    // cells; the last row is shorter. Each row is wider than the previous
    // cross-wrap scan budget, so a single visual row already exceeds it.
    let first_line = "/home/user/workspace/projects/applications/services/backend/";
    let second_line = "components/internal/utilities/wrappers/adapters/factory/lib/";
    let third_line = "implementations/interfaces/definitions/README.md";
    // The two non-final rows must be equal length so both equal the grid width
    // (otherwise the shorter one would leave separator-like empty cells and the
    // path would not reconstruct across the wrap).
    assert_eq!(
        first_line.len(),
        second_line.len(),
        "non-final wrapped rows must be the same (max) width"
    );
    let full_path = format!("{first_line}{second_line}{third_line}");
    let expected_range = Point { row: 0, col: 0 }..=Point {
        row: 2,
        col: third_line.len() - 1,
    };
    let blockgrid = mock_blockgrid(&format!("{first_line}\n{second_line}\n{third_line}"));

    // Hover points on every row, deliberately far from the wrap boundaries.
    for hover_point in [
        Point { row: 0, col: 5 },
        Point { row: 1, col: 30 },
        Point { row: 2, col: 45 },
    ] {
        let possible_paths = blockgrid
            .grid_handler
            .possible_file_paths_at_point(hover_point);

        assert!(
            possible_paths.iter().any(|possible_path| {
                possible_path.path.path.as_str() == full_path.as_str()
                    && possible_path.path.line_and_column_num.is_none()
                    && possible_path.range == expected_range
            }),
            "expected wide multi-line wrapped file path candidate at {hover_point:?} in {possible_paths:?}"
        );
    }
}

/// Perf guard for issue #9193: hovering over separator-dense content must not
/// produce a candidate list that grows quadratically with the line length. The
/// candidate search is O(prefix_fragments * suffix_fragments), so it is capped
/// at `MAX_LINK_PATH_FRAGMENTS` fragments per side regardless of how many
/// fragments the surrounding text has.
#[test]
fn test_possible_file_paths_candidate_count_is_bounded() {
    // 300 single-character, space-separated fragments on each side of the point.
    let line = "a ".repeat(300);
    let blockgrid = mock_blockgrid(&line);
    let possible_paths = blockgrid
        .grid_handler
        .possible_file_paths_at_point(Point { row: 0, col: 300 });

    // Candidates = at most (kept prefix fragments + 1 dummy) * kept suffix
    // fragments. Without the cap this would be on the order of 150 * 150.
    let max_candidates = (MAX_LINK_PATH_FRAGMENTS + 1) * MAX_LINK_PATH_FRAGMENTS;
    assert!(
        possible_paths.len() <= max_candidates,
        "expected at most {max_candidates} candidates, got {}",
        possible_paths.len()
    );
}

#[test]
fn test_fragment_boundary_at_point() {
    let assert_fragment_boundary =
        |blockgrid: &BlockGrid,
         (cursor_row, cursor_col),
         expected_fragment: Range<(usize, usize)>| {
            let cursor_point = Point {
                row: cursor_row,
                col: cursor_col,
            };
            let expected_fragment_start = Point {
                row: expected_fragment.start.0,
                col: expected_fragment.start.1,
            };
            let expected_fragment_end = Point {
                row: expected_fragment.end.0,
                col: expected_fragment.end.1,
            };
            let actual_fragment = blockgrid
                .grid_handler
                .fragment_boundary_at_point(&cursor_point)
                .0;
            assert_eq!(
                actual_fragment,
                expected_fragment_start..expected_fragment_end
            );
        };

    let blockgrid = mock_blockgrid("/abc\\text gef");
    assert_fragment_boundary(&blockgrid, (0, 2), (0, 0)..(0, 4)); // Should give boundary of fragment "/abc"
    assert_fragment_boundary(&blockgrid, (0, 4), (0, 4)..(0, 5)); // Should give boundary of fragment "\"
    assert_fragment_boundary(&blockgrid, (0, 7), (0, 5)..(0, 9)); // Should give boundary of fragment "text"
    assert_fragment_boundary(&blockgrid, (0, 10), (0, 10)..(0, 13)); // Should give boundary of fragment "gef"

    // If hovering over the line length boundary, we should return the boundary
    // of the empty fragment from end of line to the max column length.
    assert_fragment_boundary(&blockgrid, (0, 13), (0, 13)..(0, 13));

    let blockgrid = mock_blockgrid("line one\r\nline two");
    assert_fragment_boundary(&blockgrid, (0, 6), (0, 5)..(0, 8)); // Should give boundary of fragment "one"
    assert_fragment_boundary(&blockgrid, (1, 3), (1, 0)..(1, 4)); // Should give boundary of fragment "line"

    // The `ls` command performs indenting via a tab '\t' followed by a series of null characters '\0'
    let blockgrid = mock_blockgrid("migrations\t\0\0\0resources");
    assert_fragment_boundary(&blockgrid, (0, 5), (0, 0)..(0, 10)); // Should give boundary of fragment "migrations"
    assert_fragment_boundary(&blockgrid, (0, 10), (0, 10)..(0, 11)); // Should give boundary of fragment "\t"
    assert_fragment_boundary(&blockgrid, (0, 13), (0, 13)..(0, 14)); // Should give boundary of fragment "\0"
    assert_fragment_boundary(&blockgrid, (0, 16), (0, 14)..(0, 23)); // Should give boundary of fragment "resources"
}

#[test]
fn test_serializing_string() {
    let style_sequence = |cell: &Cell| GridHandler::cell_style_sequence(cell).unwrap();

    // a
    let a = Cell::from('a');
    assert_eq!(GridHandler::cell_style_sequence(&a), None);

    // b, red foreground
    let mut b = Cell::from('b');
    b.fg = Color::Named(NamedColor::Red);
    assert_eq!(style_sequence(&b), "\x1b[31m");

    // c, blue foreground, white background
    let mut c = Cell::from('c');
    c.fg = Color::Named(NamedColor::Blue);
    c.bg = Color::Named(NamedColor::White);
    assert_eq!(style_sequence(&c), "\x1b[34;47m");

    // d, bold
    let mut d = Cell::from('d');
    d.flags = Flags::BOLD;
    assert_eq!(style_sequence(&d), "\x1b[1m");

    // e, italic, underline, strike
    let mut e = Cell::from('e');
    e.flags = Flags::ITALIC | Flags::UNDERLINE | Flags::STRIKEOUT;
    assert_eq!(style_sequence(&e), "\x1b[3;4;9m");

    // f, italic, green background
    let mut f = Cell::from('f');
    f.bg = Color::Named(NamedColor::Green);
    f.flags = Flags::ITALIC;
    assert_eq!(style_sequence(&f), "\x1b[42;3m");

    // g, yellow background, white foreground, underline, strike
    let mut g = Cell::from('g');
    g.bg = Color::Named(NamedColor::Yellow);
    g.fg = Color::Named(NamedColor::White);
    g.flags = Flags::UNDERLINE | Flags::STRIKEOUT;
    assert_eq!(style_sequence(&g), "\x1b[37;43;4;9m");

    // h, named fg, 256-color bg
    let mut h = Cell::from('h');
    h.bg = Color::Indexed(196);
    h.fg = Color::Named(NamedColor::Cyan);
    assert_eq!(style_sequence(&h), "\x1b[36;48;5;196m");

    // i, true-color fg, named bg
    let mut i = Cell::from('i');
    i.bg = Color::Named(NamedColor::Magenta);
    i.fg = Color::Spec(ColorU::new(24, 143, 3, 255));
    assert_eq!(style_sequence(&i), "\x1b[38;2;24;143;3;45m");

    // j, 256-color fg, true-color bg
    let mut j = Cell::from('j');
    j.bg = Color::Spec(ColorU::new(130, 32, 10, 255));
    j.fg = Color::Indexed(67);
    assert_eq!(style_sequence(&j), "\x1b[38;5;67;48;2;130;32;10m");

    // k, default fg and bg
    let mut k = Cell::from('k');
    k.bg = Color::Named(NamedColor::Background);
    k.fg = Color::Named(NamedColor::Foreground);
    assert_eq!(GridHandler::cell_style_sequence(&k), None);

    // l, bright colors
    let mut l = Cell::from('l');
    l.bg = Color::Named(NamedColor::BrightBlue);
    l.fg = Color::Named(NamedColor::BrightRed);
    assert_eq!(style_sequence(&l), "\x1b[91;104m");

    // m, handles an exceptional case with impossible colors
    let mut m = Cell::from('m');
    // background color should never be NamedColor::Foreground, and vice versa
    m.bg = Color::Named(NamedColor::Foreground);
    m.fg = Color::Named(NamedColor::Background);
    // should not crash. should fall back to default codes for fg/bg
    assert_eq!(style_sequence(&m), "\x1b[39;49m");

    // n, dim colors preserved
    let mut n = Cell::from('n');
    n.fg = Color::Named(NamedColor::Red);
    n.flags = Flags::DIM;
    assert_eq!(style_sequence(&n), "\x1b[31;2m");
}

#[test]
fn test_cells_that_look_the_same_share_one_escape_sequence() {
    let mut grid = GridHandler::new_for_test(3, 10);
    let red = ansi::Attr::Foreground(Color::Named(NamedColor::Red));
    let line = |grid: &GridHandler, row| {
        grid.bounds_to_string(
            Point::new(row, 0),
            Point::new(row, 9),
            true,
            RespectObfuscatedSecrets::No,
            false,
            RespectDisplayedOutput::No,
        )
    };

    // Two red cells, two plain ones, then a red and a bold red one
    grid.terminal_attribute(red);
    grid.input('a');
    grid.input('b');
    grid.terminal_attribute(ansi::Attr::Reset);
    grid.input('c');
    grid.input('d');
    grid.terminal_attribute(red);
    grid.input('e');
    grid.terminal_attribute(ansi::Attr::Bold);
    grid.input('f');
    assert_eq!(
        line(&grid, 0),
        "\x1b[31mab\x1b[0mcd\x1b[31me\x1b[0m\x1b[31;1mf\x1b[0m\r\n"
    );

    // A run ends with its line, and the next line starts its own
    grid.carriage_return();
    grid.linefeed();
    grid.input('g');
    assert_eq!(line(&grid, 1), "\x1b[31;1mg\x1b[0m\r\n");
}

#[test]
fn test_split_block_grid() {
    // Sanity check splitting a block grid works correctly.
    // Note that we have more comprehensive tests at the Grid level for splitting as well.
    #[rustfmt::skip]
    let blockgrid = mock_blockgrid("\
        aaaa\r\n\
        bbbb\n\
        cccccc\r\n\
        dd\r\n\
        eeeeeeee\
    ");

    let (top_grid, bottom_grid) =
        blockgrid.split(NonZeroUsize::new(2).expect("should not be zero"));
    let bottom_grid = bottom_grid.expect("Expected Some() response from splitting blockgrid!");

    let g1 = top_grid.grid_storage();
    let g2 = bottom_grid.grid_storage();

    // Check row counts
    assert_eq!(g1.total_rows(), 2);
    assert_eq!(g1.visible_rows(), 2);
    assert_eq!(g1.raw.len(), 2);

    assert_eq!(g2.total_rows(), 3);
    assert_eq!(g2.visible_rows(), 3);
    assert_eq!(g2.raw.len(), 3);

    // Verify character content for grid1 and grid2
    assert_eq!(g1[0][0].c, 'a');
    assert_eq!(g1[0][1].c, 'a');
    assert_eq!(g1[1][0].c, 'b');

    assert_eq!(g2[0][0].c, 'c');
    assert_eq!(g2[0][1].c, 'c');
    assert_eq!(g2[1][0].c, 'd');
    assert_eq!(g2[2][0].c, 'e');

    // Check if scroll_region got adjusted correctly
    // Note that these ranges are EXCLUSIVE of the last index (hence # of rows)
    assert_eq!(
        *top_grid.grid_handler.scroll_region(),
        VisibleRow(0)..VisibleRow(2)
    );
    assert_eq!(
        *bottom_grid.grid_handler.scroll_region(),
        VisibleRow(0)..VisibleRow(3)
    );
}

/// Tests whether we correctly handle emoji variation selectors (to turn 1-width character
/// into a 2-width character).
#[test]
fn test_emoji_variation_selector() {
    // Manually create BlockGrid so we can use input() to insert characters.
    let size = SizeInfo::new_without_font_metrics(2, 10);

    let mut blockgrid = BlockGrid::new(
        size,
        MAX_SCROLL_LIMIT,
        ChannelEventListener::new_for_test(),
        ObfuscateSecrets::No,
        PerformResetGridChecks::default(),
    );

    blockgrid.start();
    blockgrid.input('a');
    // ☁️ should be a wide character - it is \0x2601\0xFE0F (uses emoji variation selector from Unicode).
    // See https://www.unicode.org/reports/tr51/#def_emoji_presentation_selector.
    blockgrid.input('\u{2601}');
    blockgrid.input('\u{FE0F}');
    blockgrid.input('b');
    blockgrid.input('c');

    assert!(has_wide_char_character(&blockgrid));
    let grid = blockgrid.grid_storage();
    assert_eq!(grid[0][0].c, 'a');
    // Not this is only \0x2601, without the variation selector.
    assert_eq!(grid[0][1].c, '☁');
    // Assert that it is a String (has zerowidth characters).
    assert!(matches!(
        grid[0][1].content_for_display(),
        CharOrStr::Str(_)
    ));
    assert!(grid[0][1].flags.intersects(Flags::WIDE_CHAR));
    assert_eq!(grid[0][2].c, '\0');
    assert!(grid[0][2].flags.intersects(Flags::WIDE_CHAR_SPACER));
    assert_eq!(grid[0][3].c, 'b');
    assert_eq!(grid[0][4].c, 'c');
}

#[test]
fn emoji_variation_selector_wraps_width_promotion_at_last_column() {
    let mut grid = GridHandler::new_for_test(2, 4);
    grid.input('a');
    grid.input('b');
    grid.input('c');
    grid.input('\u{26A0}');

    grid.input('\u{FE0F}');

    let storage = grid.grid_storage();
    assert_eq!(storage[VisibleRow(0)][3].c, '\0');
    assert!(
        storage[VisibleRow(0)][3]
            .flags
            .contains(Flags::LEADING_WIDE_CHAR_SPACER)
    );
    assert!(storage[VisibleRow(0)][3].flags.contains(Flags::WRAPLINE));
    assert!(matches!(
        storage[VisibleRow(1)][0].content_for_display(),
        CharOrStr::Str("⚠️")
    ));
    assert!(storage[VisibleRow(1)][0].flags.contains(Flags::WIDE_CHAR));
    assert!(
        storage[VisibleRow(1)][1]
            .flags
            .contains(Flags::WIDE_CHAR_SPACER)
    );
    assert_eq!(grid.cursor_point(), Point::new(1, 2));
}

#[test]
fn emoji_variation_selector_drops_width_promotion_when_line_wrap_is_disabled() {
    let mut grid = GridHandler::new_for_test(2, 4);
    grid.unset_mode(ansi::Mode::LineWrap);
    grid.input('a');
    grid.input('b');
    grid.input('c');
    grid.input('\u{26A0}');

    grid.input('\u{FE0F}');

    let storage = grid.grid_storage();
    assert!(matches!(
        storage[VisibleRow(0)][3].content_for_display(),
        CharOrStr::Char('⚠')
    ));
    assert!(
        !storage[VisibleRow(0)][3].flags.intersects(
            Flags::WIDE_CHAR | Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER
        )
    );
    assert_eq!(grid.cursor_point(), Point::new(0, 3));
}

#[test]
fn emoji_variation_selector_does_not_advance_already_wide_grapheme() {
    let mut grid = GridHandler::new_for_test(2, 6);
    grid.input('😀');

    grid.input('\u{FE0F}');
    grid.input('x');

    let storage = grid.grid_storage();
    assert!(matches!(
        storage[VisibleRow(0)][0].content_for_display(),
        CharOrStr::Str("😀️")
    ));
    assert!(storage[VisibleRow(0)][0].flags.contains(Flags::WIDE_CHAR));
    assert!(
        storage[VisibleRow(0)][1]
            .flags
            .contains(Flags::WIDE_CHAR_SPACER)
    );
    assert_eq!(storage[VisibleRow(0)][2].c, 'x');
    assert!(
        !storage[VisibleRow(0)][2]
            .flags
            .contains(Flags::WIDE_CHAR_SPACER)
    );
    assert_eq!(grid.cursor_point(), Point::new(0, 3));
}

#[test]
fn wide_character_spacers_inherit_the_base_cell_hyperlink() {
    let mut grid = GridHandler::new_for_test(2, 8);
    input_hyperlinked(&mut grid, "https://wide.example.com", "😀");
    input_hyperlinked(&mut grid, "https://promoted.example.com", "\u{26A0}");

    grid.input('\u{FE0F}');

    let storage = grid.grid_storage();
    let wide_hyperlink_id = storage[VisibleRow(0)][0]
        .hyperlink_id()
        .expect("wide character should have a hyperlink");
    assert_eq!(
        storage[VisibleRow(0)][1].hyperlink_id(),
        Some(wide_hyperlink_id)
    );

    let promoted_hyperlink_id = storage[VisibleRow(0)][2]
        .hyperlink_id()
        .expect("promoted character should have a hyperlink");
    assert_ne!(wide_hyperlink_id, promoted_hyperlink_id);
    assert_eq!(
        storage[VisibleRow(0)][3].hyperlink_id(),
        Some(promoted_hyperlink_id)
    );
}

#[test]
fn leading_wide_character_spacer_is_not_hyperlinked() {
    let mut grid = GridHandler::new_for_test(2, 2);
    grid.input('a');
    input_hyperlinked(&mut grid, "https://example.com", "😀");

    let storage = grid.grid_storage();
    assert_eq!(storage[VisibleRow(0)][1].hyperlink_id(), None);
    let hyperlink_id = storage[VisibleRow(1)][0]
        .hyperlink_id()
        .expect("wide character should have a hyperlink");
    assert_eq!(storage[VisibleRow(1)][1].hyperlink_id(), Some(hyperlink_id));
}

#[test]
pub fn test_grid_agnostic_point() {
    let mut grid = mock_blockgrid(
        "\
        This is a wrap.\r\n\
        Short line\r\n\
        Another long line.\r\n",
    );
    grid.resize(SizeInfo::new_without_font_metrics(10, 10));

    let grid_handler = grid.grid_handler();

    let grid_agnostic_point = grid_handler.grid_agnostic_point(Point { row: 0, col: 0 });
    assert_eq!(grid_agnostic_point, Point { row: 0, col: 0 });

    let grid_agnostic_point = grid_handler.grid_agnostic_point(Point { row: 0, col: 9 });
    assert_eq!(grid_agnostic_point, Point { row: 0, col: 9 });

    let grid_agnostic_point = grid_handler.grid_agnostic_point(Point { row: 1, col: 0 });
    assert_eq!(grid_agnostic_point, Point { row: 0, col: 10 });

    let grid_agnostic_point = grid_handler.grid_agnostic_point(Point { row: 4, col: 0 });
    assert_eq!(grid_agnostic_point, Point { row: 2, col: 10 });

    let grid_agnostic_point = grid_handler.grid_agnostic_point(Point { row: 4, col: 7 });
    assert_eq!(grid_agnostic_point, Point { row: 2, col: 17 });
}

#[test]
pub fn test_compatible_point() {
    let mut grid = mock_blockgrid(
        "\
        This is a wrap.\r\n\
        Short line\r\n\
        Another long line.\r\n",
    );
    grid.resize(SizeInfo::new_without_font_metrics(10, 10));

    let grid_handler = grid.grid_handler();

    let compatible_point = grid_handler.compatible_point(Point { row: 0, col: 0 });
    assert_eq!(compatible_point, Point { row: 0, col: 0 });

    let compatible_point = grid_handler.compatible_point(Point { row: 0, col: 11 });
    assert_eq!(compatible_point, Point { row: 1, col: 1 });

    let compatible_point = grid_handler.compatible_point(Point { row: 2, col: 10 });
    assert_eq!(compatible_point, Point { row: 4, col: 0 });
}

#[test]
fn multibyte_char_offset() {
    let blockgrid = mock_blockgrid(
        "\
        echo 汉字 yo\r\n\
        hi",
    );

    assert_eq!(
        blockgrid
            .grid_handler()
            .byte_offset_between_points(Point::new(0, 0), Point::new(1, 0)),
        14.into()
    );
}

#[test]
fn advance_point_by_bytes() {
    let blockgrid = mock_blockgrid(
        "\
        echo 汉字 yo\r\n\
        hi",
    );

    assert_eq!(
        blockgrid
            .grid_handler()
            .advance_point_by_bytes(Point::new(0, 0), ByteOffset::from(12)),
        Point::new(0, 10)
    );
}

#[test]
fn test_grid_bottommost_nonempty_row_partial_grid() {
    let mut grid = GridHandler::new_for_test_with_scroll_limit(4, 6, 4);

    grid.grid_storage_mut().populate_from_array(&[
        &['a', 'a', '\0', '\0', '\0', '\0'],
        &['b', 'b', '\0', '\0', '\0', '\0'],
        &['c', 'c', 'c', 'c', '\0', '\0'],
        &['\0', '\0', '\0', '\0', '\0', '\0'],
    ]);

    assert_eq!(grid.bottommost_nonempty_row(), Some(2));
}

#[test]
fn test_grid_bottommost_nonempty_row_full_grid() {
    let mut grid = GridHandler::new_for_test_with_scroll_limit(4, 6, 4);

    grid.grid_storage_mut().populate_from_array(&[
        &['a', 'a', '\0', '\0', '\0', '\0'],
        &['b', 'b', '\0', '\0', '\0', '\0'],
        &['c', 'c', 'c', 'c', '\0', '\0'],
        &['d', '\0', '\0', '\0', '\0', '\0'],
    ]);

    assert_eq!(grid.bottommost_nonempty_row(), Some(3));
}

#[test]
fn test_grid_bottommost_nonempty_row_empty_grid() {
    let mut grid = GridHandler::new_for_test_with_scroll_limit(4, 6, 4);

    grid.grid_storage_mut().populate_from_array(&[]);

    assert_eq!(grid.bottommost_nonempty_row(), None);
}

#[test]
fn test_grid_rightmost_visible_nonempty_cell_in_row() {
    let mut grid1 = GridHandler::new_for_test_with_scroll_limit(1, 6, 1);
    assert_eq!(grid1.rightmost_visible_nonempty_cell_in_row(0), None);

    grid1.grid_storage_mut()[0][0].c = 'a';
    assert_eq!(grid1.rightmost_visible_nonempty_cell_in_row(0), Some(0));

    // An explicit space (as opposed to '\0') should not be considered a visible, non-empty cell.
    grid1.grid_storage_mut()[0][1].c = ' ';
    assert_eq!(grid1.rightmost_visible_nonempty_cell_in_row(0), Some(0));

    grid1.grid_storage_mut()[0][1].c = 'b';
    assert_eq!(grid1.rightmost_visible_nonempty_cell_in_row(0), Some(1));

    grid1.grid_storage_mut()[0][2]
        .flags
        .bitor_assign(Flags::UNDERLINE);
    assert_eq!(grid1.rightmost_visible_nonempty_cell_in_row(0), Some(2));

    grid1.grid_storage_mut()[0][3].bg = Color::Named(NamedColor::Red);
    assert_eq!(grid1.rightmost_visible_nonempty_cell_in_row(0), Some(3));

    let mut grid2 = GridHandler::new_for_test_with_scroll_limit(6, 6, 6);
    grid2.grid_storage_mut()[0][3].c = 'a';
    grid2.grid_storage_mut()[1][1].c = 'b';
    grid2.grid_storage_mut()[3][4].c = 'c';
    grid2.grid_storage_mut()[3][2].c = 'd';
    grid2.grid_storage_mut()[4][0].c = 'e';
    grid2.grid_storage_mut()[5][5].c = '\t';
    assert_eq!(grid2.rightmost_visible_nonempty_cell_in_row(3), Some(4));

    grid2.grid_storage_mut()[5][5].c = 'f';
    assert_eq!(grid2.rightmost_visible_nonempty_cell_in_row(5), Some(5));

    assert_eq!(grid2.rightmost_visible_nonempty_cell_in_row(4), Some(0));
    assert_eq!(grid2.rightmost_visible_nonempty_cell_in_row(3), Some(4));
    assert_eq!(grid2.rightmost_visible_nonempty_cell_in_row(2), None);
    assert_eq!(grid2.rightmost_visible_nonempty_cell_in_row(1), Some(1));
    assert_eq!(grid2.rightmost_visible_nonempty_cell_in_row(0), Some(3));
}

#[test]
fn test_grid_rightmost_nonempty_cell() {
    let mut grid1 = GridHandler::new_for_test_with_scroll_limit(1, 6, 1);
    assert_eq!(grid1.rightmost_nonempty_cell(None), None);

    grid1.grid_storage_mut()[0][0].c = 'a';
    assert_eq!(grid1.rightmost_nonempty_cell(None), Some(0));

    // An explicit space (as opposed to '\0') should be not considered a visible, non-empty cell.
    grid1.grid_storage_mut()[0][1].c = ' ';
    assert_eq!(grid1.rightmost_nonempty_cell(None), Some(0));

    grid1.grid_storage_mut()[0][1].c = 'b';
    assert_eq!(grid1.rightmost_nonempty_cell(None), Some(1));

    grid1.grid_storage_mut()[0][2]
        .flags
        .bitor_assign(Flags::UNDERLINE);
    assert_eq!(grid1.rightmost_nonempty_cell(None), Some(2));

    grid1.grid_storage_mut()[0][3].bg = Color::Named(NamedColor::Red);
    assert_eq!(grid1.rightmost_nonempty_cell(None), Some(3));

    let mut grid2 = GridHandler::new_for_test_with_scroll_limit(6, 6, 6);
    grid2.grid_storage_mut()[0][3].c = 'a';
    grid2.grid_storage_mut()[1][1].c = 'b';
    grid2.grid_storage_mut()[3][4].c = 'c';
    grid2.grid_storage_mut()[3][2].c = 'd';
    grid2.grid_storage_mut()[4][0].c = 'e';
    grid2.grid_storage_mut()[5][5].c = '\t';
    assert_eq!(grid2.rightmost_nonempty_cell(None), Some(4));

    grid2.grid_storage_mut()[5][5].c = 'f';
    assert_eq!(grid2.rightmost_nonempty_cell(None), Some(5));

    // Testing `max_row` (last row it looks at).
    assert_eq!(grid2.rightmost_nonempty_cell(Some(5)), Some(5));
    assert_eq!(grid2.rightmost_nonempty_cell(Some(4)), Some(4));
    assert_eq!(grid2.rightmost_nonempty_cell(Some(3)), Some(4));
    assert_eq!(grid2.rightmost_nonempty_cell(Some(2)), Some(3));
    assert_eq!(grid2.rightmost_nonempty_cell(Some(1)), Some(3));
    assert_eq!(grid2.rightmost_nonempty_cell(Some(0)), Some(3));
}

/// Asserts that no orphaned WIDE_CHAR or WIDE_CHAR_SPACER flags exist in
/// the visible row of a GridHandler.
fn assert_no_orphaned_wide_chars(grid: &GridHandler, visible_row: VisibleRow) {
    let num_cols = grid.columns();
    let row = &grid.grid_storage()[visible_row];
    for col in 0..num_cols {
        if row[col].flags.contains(Flags::WIDE_CHAR) {
            assert!(
                col + 1 < num_cols && row[col + 1].flags.contains(Flags::WIDE_CHAR_SPACER),
                "Orphaned WIDE_CHAR at column {col}: next cell is not a WIDE_CHAR_SPACER."
            );
        }
        if row[col].flags.contains(Flags::WIDE_CHAR_SPACER) {
            assert!(
                col > 0 && row[col - 1].flags.contains(Flags::WIDE_CHAR),
                "Orphaned WIDE_CHAR_SPACER at column {col}: previous cell is not a WIDE_CHAR."
            );
        }
    }
}

#[test]
fn test_input_overwriting_wide_char_spacer_resets_wide_char() {
    // Input a wide char at col 0-1, move cursor to col 1 (the spacer),
    // then input a narrow char.  The WIDE_CHAR at col 0 must be cleared.
    let mut grid = GridHandler::new_for_test(5, 10);
    grid.input('\u{1F600}'); // Cols 0 (WIDE_CHAR) and 1 (SPACER).
    grid.goto(VisibleRow(0), 1);
    grid.input('x');

    assert_no_orphaned_wide_chars(&grid, VisibleRow(0));
    assert!(
        !grid.grid_storage()[VisibleRow(0)][0]
            .flags
            .contains(Flags::WIDE_CHAR)
    );
    assert_eq!(grid.grid_storage()[VisibleRow(0)][1].c, 'x');
}

#[test]
fn test_input_overwriting_wide_char_resets_spacer() {
    // Input a wide char at col 0-1, move cursor back to col 0 (the
    // WIDE_CHAR), then input a narrow char.  The spacer at col 1 must be
    // cleared.
    let mut grid = GridHandler::new_for_test(5, 10);
    grid.input('\u{1F600}');
    grid.goto(VisibleRow(0), 0);
    grid.input('y');

    assert_no_orphaned_wide_chars(&grid, VisibleRow(0));
    assert_eq!(grid.grid_storage()[VisibleRow(0)][0].c, 'y');
    assert!(
        !grid.grid_storage()[VisibleRow(0)][1]
            .flags
            .contains(Flags::WIDE_CHAR_SPACER)
    );
}

#[test]
fn test_erase_chars_at_wide_char_spacer_boundary() {
    // Input a wide char at col 0-1, then move cursor to col 1 (the spacer)
    // and erase one char.  The WIDE_CHAR at col 0 must be cleared.
    let mut grid = GridHandler::new_for_test(5, 10);
    grid.input('\u{1F600}');
    grid.input('a');
    grid.goto(VisibleRow(0), 1);
    grid.erase_chars(1);

    assert_no_orphaned_wide_chars(&grid, VisibleRow(0));
    assert!(
        !grid.grid_storage()[VisibleRow(0)][0]
            .flags
            .contains(Flags::WIDE_CHAR)
    );
}

#[test]
fn test_erase_chars_at_wide_char_end_boundary() {
    // Input narrow chars then a wide char at col 2-3, then erase from col 1
    // to col 3.  The end of the erase range falls on the spacer at col 3,
    // so the WIDE_CHAR at col 2 must also be cleared.
    let mut grid = GridHandler::new_for_test(5, 10);
    grid.input('a');
    grid.input('b');
    grid.input('\u{1F600}'); // Cols 2 (WIDE_CHAR), 3 (SPACER).
    grid.input('c');
    grid.goto(VisibleRow(0), 1);
    grid.erase_chars(2); // Erases cols 1..3.

    assert_no_orphaned_wide_chars(&grid, VisibleRow(0));
}

#[test]
fn test_delete_chars_at_wide_char_spacer_boundary() {
    // Input a wide char at col 0-1, then move cursor to col 1 (spacer)
    // and delete one char.  The WIDE_CHAR at col 0 must be cleared.
    let mut grid = GridHandler::new_for_test(5, 10);
    grid.input('\u{1F600}');
    grid.input('a');
    grid.goto(VisibleRow(0), 1);
    grid.delete_chars(1);

    assert_no_orphaned_wide_chars(&grid, VisibleRow(0));
    assert!(
        !grid.grid_storage()[VisibleRow(0)][0]
            .flags
            .contains(Flags::WIDE_CHAR)
    );
}

#[test]
fn test_insert_blank_at_wide_char_spacer_boundary() {
    // Input a wide char at col 0-1, move cursor to col 1 (spacer), and
    // insert a blank.  The WIDE_CHAR at col 0 must be cleared.
    let mut grid = GridHandler::new_for_test(5, 10);
    grid.input('\u{1F600}');
    grid.input('a');
    grid.goto(VisibleRow(0), 1);
    grid.insert_blank(1);

    assert_no_orphaned_wide_chars(&grid, VisibleRow(0));
    assert!(
        !grid.grid_storage()[VisibleRow(0)][0]
            .flags
            .contains(Flags::WIDE_CHAR)
    );
}

#[test]
fn test_clear_line_right_at_wide_char_spacer() {
    // Input a wide char at col 0-1, move cursor to col 1 (spacer), and
    // clear line right.  The WIDE_CHAR at col 0 must be cleared.
    let mut grid = GridHandler::new_for_test(5, 10);
    grid.input('\u{1F600}');
    grid.input('a');
    grid.goto(VisibleRow(0), 1);
    grid.clear_line(ansi::LineClearMode::Right);

    assert_no_orphaned_wide_chars(&grid, VisibleRow(0));
    assert!(
        !grid.grid_storage()[VisibleRow(0)][0]
            .flags
            .contains(Flags::WIDE_CHAR)
    );
}

#[test]
fn test_clear_line_left_at_wide_char() {
    // Input narrow chars then a wide char at col 2-3, move cursor to col 2
    // (the WIDE_CHAR), and clear line left.  The spacer at col 3 must be
    // cleared.
    let mut grid = GridHandler::new_for_test(5, 10);
    grid.input('a');
    grid.input('b');
    grid.input('\u{1F600}'); // Cols 2 (WIDE_CHAR), 3 (SPACER).
    grid.input('c');
    grid.goto(VisibleRow(0), 2);
    grid.clear_line(ansi::LineClearMode::Left);

    assert_no_orphaned_wide_chars(&grid, VisibleRow(0));
    assert!(
        !grid.grid_storage()[VisibleRow(0)][3]
            .flags
            .contains(Flags::WIDE_CHAR_SPACER)
    );
}

#[test]
fn test_clear_screen_below_at_wide_char_spacer() {
    // Input a wide char at col 0-1, move cursor to col 1 (spacer), and
    // clear screen below.  The WIDE_CHAR at col 0 must be cleared.
    let mut grid = GridHandler::new_for_test(5, 10);
    grid.input('\u{1F600}');
    grid.input('a');
    grid.goto(VisibleRow(0), 1);
    grid.clear_screen(ansi::ClearMode::Below);

    assert_no_orphaned_wide_chars(&grid, VisibleRow(0));
    assert!(
        !grid.grid_storage()[VisibleRow(0)][0]
            .flags
            .contains(Flags::WIDE_CHAR)
    );
}

#[test]
fn test_clear_screen_above_at_wide_char() {
    // Input narrow chars then a wide char at col 2-3, move cursor to col 2
    // (the WIDE_CHAR), and clear screen above.  The spacer at col 3 must
    // be cleared.
    let mut grid = GridHandler::new_for_test(5, 10);
    grid.input('a');
    grid.input('b');
    grid.input('\u{1F600}'); // Cols 2 (WIDE_CHAR), 3 (SPACER).
    grid.input('c');
    grid.goto(VisibleRow(0), 2);
    grid.clear_screen(ansi::ClearMode::Above);

    assert_no_orphaned_wide_chars(&grid, VisibleRow(0));
    assert!(
        !grid.grid_storage()[VisibleRow(0)][3]
            .flags
            .contains(Flags::WIDE_CHAR_SPACER)
    );
}

fn assert_visible_grid_blank(grid: &GridHandler) {
    for row in 0..grid.visible_rows() {
        for col in 0..grid.columns() {
            assert_eq!(grid.grid_storage()[VisibleRow(row)][col].c, '\0');
        }
    }
}

fn write_two_visible_rows(grid: &mut GridHandler) {
    grid.input_at_cursor("abc");
    grid.carriage_return();
    grid.linefeed();
    grid.input_at_cursor("def");
}

#[test]
fn test_clear_screen_all_primary_preserves_visible_rows_in_history_by_default() {
    let mut grid = GridHandler::new_for_test_with_scroll_limit(3, 5, MAX_SCROLL_LIMIT);
    write_two_visible_rows(&mut grid);

    grid.clear_screen(ansi::ClearMode::All);

    assert!(grid.history_size() > 0);
    assert_visible_grid_blank(&grid);
}

#[test]
fn test_clear_screen_all_primary_with_full_grid_clear_behavior_clears_in_place() {
    let mut grid = GridHandler::new_for_test_with_scroll_limit(3, 5, MAX_SCROLL_LIMIT);
    write_two_visible_rows(&mut grid);
    grid.enable_full_grid_clear_behavior();

    grid.clear_screen(ansi::ClearMode::All);

    assert_eq!(grid.history_size(), 0);
    assert_visible_grid_blank(&grid);
}

#[test]
fn test_clear_screen_all_alt_screen_clears_in_place() {
    let mut grid = GridHandler::new_for_alt_screen_test(3, 5);
    write_two_visible_rows(&mut grid);

    grid.clear_screen(ansi::ClearMode::All);

    assert_eq!(grid.history_size(), 0);
    assert_visible_grid_blank(&grid);
}

#[test]
fn test_resize_primary_preserves_visible_rows_in_history_by_default() {
    let mut grid = GridHandler::new_for_test_with_scroll_limit(1, 5, MAX_SCROLL_LIMIT);
    grid.input_at_cursor("12345");

    grid.resize(SizeInfo::new_without_font_metrics(1, 2));

    assert!(grid.history_size() > 0);
}

#[test]
fn test_resize_primary_with_full_grid_clear_behavior_keeps_visible_rows_in_place() {
    let mut grid = GridHandler::new_for_test_with_scroll_limit(1, 5, MAX_SCROLL_LIMIT);
    grid.input_at_cursor("12345");
    grid.enable_full_grid_clear_behavior();
    grid.resize(SizeInfo::new_without_font_metrics(1, 2));

    assert_eq!(grid.history_size(), 0);
}

#[test]
fn test_resize_finished_primary_with_full_grid_clear_behavior_uses_scrollback() {
    let mut grid = GridHandler::new_for_test_with_scroll_limit(1, 5, MAX_SCROLL_LIMIT);
    grid.input_at_cursor("12345");
    grid.finish();
    grid.enable_full_grid_clear_behavior();

    grid.resize(SizeInfo::new_without_font_metrics(1, 2));

    assert!(grid.history_size() > 0);
}

#[test]
fn test_clear_line_left_preserves_adjacent_wide_char() {
    // Wide char at cols 2-3, cursor at col 1.  Clearing left should only
    // affect cols 0-1 and must not touch the wide char at cols 2-3.
    let mut grid = GridHandler::new_for_test(5, 10);
    grid.input('a');
    grid.input('b');
    grid.input('\u{1F600}'); // Cols 2 (WIDE_CHAR), 3 (SPACER).
    grid.input('c');
    grid.goto(VisibleRow(0), 1);
    grid.clear_line(ansi::LineClearMode::Left);

    assert_no_orphaned_wide_chars(&grid, VisibleRow(0));
    // The wide char at cols 2-3 must be preserved.
    assert!(
        grid.grid_storage()[VisibleRow(0)][2]
            .flags
            .contains(Flags::WIDE_CHAR),
        "WIDE_CHAR at col 2 was incorrectly cleared."
    );
    assert!(
        grid.grid_storage()[VisibleRow(0)][3]
            .flags
            .contains(Flags::WIDE_CHAR_SPACER),
        "WIDE_CHAR_SPACER at col 3 was incorrectly cleared."
    );
}

#[test]
fn test_erase_chars_preserves_adjacent_wide_char_at_end() {
    // Wide char at cols 2-3, cursor at col 0.  Erasing 2 chars clears
    // cols 0-1 and must not touch the wide char at cols 2-3.
    let mut grid = GridHandler::new_for_test(5, 10);
    grid.input('a');
    grid.input('b');
    grid.input('\u{1F600}'); // Cols 2 (WIDE_CHAR), 3 (SPACER).
    grid.input('c');
    grid.goto(VisibleRow(0), 0);
    grid.erase_chars(2);

    assert_no_orphaned_wide_chars(&grid, VisibleRow(0));
    // The wide char at cols 2-3 must be preserved.
    assert!(
        grid.grid_storage()[VisibleRow(0)][2]
            .flags
            .contains(Flags::WIDE_CHAR),
        "WIDE_CHAR at col 2 was incorrectly cleared."
    );
    assert!(
        grid.grid_storage()[VisibleRow(0)][3]
            .flags
            .contains(Flags::WIDE_CHAR_SPACER),
        "WIDE_CHAR_SPACER at col 3 was incorrectly cleared."
    );
}

#[test]
fn test_delete_chars_preserves_adjacent_wide_char_at_end() {
    // Wide char at cols 2-3, cursor at col 0.  Deleting 2 chars shifts
    // the wide char left to cols 0-1, which must remain intact.
    let mut grid = GridHandler::new_for_test(5, 10);
    grid.input('a');
    grid.input('b');
    grid.input('\u{1F600}'); // Cols 2 (WIDE_CHAR), 3 (SPACER).
    grid.input('c');
    grid.goto(VisibleRow(0), 0);
    grid.delete_chars(2);

    assert_no_orphaned_wide_chars(&grid, VisibleRow(0));
    // The wide char should have been shifted left to cols 0-1.
    assert!(
        grid.grid_storage()[VisibleRow(0)][0]
            .flags
            .contains(Flags::WIDE_CHAR),
        "WIDE_CHAR was not preserved after delete_chars shift."
    );
    assert!(
        grid.grid_storage()[VisibleRow(0)][1]
            .flags
            .contains(Flags::WIDE_CHAR_SPACER),
        "WIDE_CHAR_SPACER was not preserved after delete_chars shift."
    );
}

#[test]
fn test_clear_screen_above_preserves_adjacent_wide_char() {
    // Wide char at cols 2-3, cursor at col 1.  Clearing above should only
    // affect cols 0-1 on the cursor row and must not touch cols 2-3.
    let mut grid = GridHandler::new_for_test(5, 10);
    grid.input('a');
    grid.input('b');
    grid.input('\u{1F600}'); // Cols 2 (WIDE_CHAR), 3 (SPACER).
    grid.input('c');
    grid.goto(VisibleRow(0), 1);
    grid.clear_screen(ansi::ClearMode::Above);

    assert_no_orphaned_wide_chars(&grid, VisibleRow(0));
    // The wide char at cols 2-3 must be preserved.
    assert!(
        grid.grid_storage()[VisibleRow(0)][2]
            .flags
            .contains(Flags::WIDE_CHAR),
        "WIDE_CHAR at col 2 was incorrectly cleared."
    );
    assert!(
        grid.grid_storage()[VisibleRow(0)][3]
            .flags
            .contains(Flags::WIDE_CHAR_SPACER),
        "WIDE_CHAR_SPACER at col 3 was incorrectly cleared."
    );
}

#[test]
fn test_insert_mode_at_spacer_resets_wide_char() {
    // Wide char at cols 0-1, cursor at col 1 (spacer), INSERT mode.
    // The INSERT mode shift moves the spacer away before write_at_cursor
    // runs, so the start boundary must be checked before the shift.
    let mut grid = GridHandler::new_for_test(5, 10);
    grid.input('\u{1F600}'); // Cols 0 (WIDE_CHAR), 1 (SPACER).
    grid.input('a');
    grid.goto(VisibleRow(0), 1);
    grid.set_mode(ansi::Mode::Insert);
    grid.input('x');

    assert_no_orphaned_wide_chars(&grid, VisibleRow(0));
}

#[test]
fn test_insert_mode_pushes_wide_char_off_end() {
    // Wide char at cols 8-9 in a 10-column row.  Inserting a character
    // at col 0 in INSERT mode shifts cells right, pushing the spacer
    // off the end and orphaning the WIDE_CHAR.
    let mut grid = GridHandler::new_for_test(5, 10);
    grid.input('a');
    grid.input('b');
    grid.input('c');
    grid.input('d');
    grid.input('e');
    grid.input('f');
    grid.input('g');
    grid.input('h');
    grid.input('\u{1F600}'); // Cols 8 (WIDE_CHAR), 9 (SPACER).
    grid.goto(VisibleRow(0), 0);
    grid.set_mode(ansi::Mode::Insert);
    grid.input('x');

    assert_no_orphaned_wide_chars(&grid, VisibleRow(0));
}

#[test]
fn test_write_at_cursor_clears_leading_wide_char_spacer() {
    // Fill a 6-column row up to col 4, then write a wide char that does
    // not fit.  This places a LEADING_WIDE_CHAR_SPACER at the last column
    // of row 0 and wraps the wide char to row 1 cols 0-1.  Overwriting
    // col 0 on row 1 must clear the stale LEADING_WIDE_CHAR_SPACER on
    // the previous row.
    let mut grid = GridHandler::new_for_test(5, 6);
    grid.input('a');
    grid.input('b');
    grid.input('c');
    grid.input('d');
    grid.input('e');
    // Cursor at col 5 (last column).  Wide char does not fit.
    grid.input('\u{1F600}');

    // Verify the setup is correct.
    assert!(
        grid.grid_storage()[VisibleRow(0)][5]
            .flags
            .contains(Flags::LEADING_WIDE_CHAR_SPACER),
        "Expected LEADING_WIDE_CHAR_SPACER at row 0 col 5."
    );
    assert!(
        grid.grid_storage()[VisibleRow(1)][0]
            .flags
            .contains(Flags::WIDE_CHAR),
        "Expected WIDE_CHAR at row 1 col 0."
    );

    // Move cursor back to row 1 col 0 and overwrite the wide char.
    grid.goto(VisibleRow(1), 0);
    grid.input('x');

    // The LEADING_WIDE_CHAR_SPACER on row 0 col 5 must be cleared.
    assert!(
        !grid.grid_storage()[VisibleRow(0)][5]
            .flags
            .contains(Flags::LEADING_WIDE_CHAR_SPACER),
        "LEADING_WIDE_CHAR_SPACER was not cleared on previous row."
    );
    assert_no_orphaned_wide_chars(&grid, VisibleRow(0));
    assert_no_orphaned_wide_chars(&grid, VisibleRow(1));
}

#[test]
fn test_write_at_cursor_clears_leading_wide_char_spacer_at_col_1() {
    // Same setup as test_write_at_cursor_clears_leading_wide_char_spacer,
    // but overwrite at col 1 (the spacer) instead of col 0.  The
    // LEADING_WIDE_CHAR_SPACER on the previous row must still be cleared.
    let mut grid = GridHandler::new_for_test(5, 6);
    grid.input('a');
    grid.input('b');
    grid.input('c');
    grid.input('d');
    grid.input('e');
    grid.input('\u{1F600}');

    grid.goto(VisibleRow(1), 1);
    grid.input('x');

    assert!(
        !grid.grid_storage()[VisibleRow(0)][5]
            .flags
            .contains(Flags::LEADING_WIDE_CHAR_SPACER),
        "LEADING_WIDE_CHAR_SPACER was not cleared when overwriting col 1."
    );
    assert_no_orphaned_wide_chars(&grid, VisibleRow(0));
    assert_no_orphaned_wide_chars(&grid, VisibleRow(1));
}

#[test]
fn test_wide_char_wrap_preserves_own_leading_spacer() {
    // Wrapping a wide char must preserve the LEADING_WIDE_CHAR_SPACER it
    // just placed on the previous row.  The cleanup logic in
    // write_at_cursor must not fire during the normal wrapping flow.
    let mut grid = GridHandler::new_for_test(5, 6);
    grid.input('a');
    grid.input('b');
    grid.input('c');
    grid.input('d');
    grid.input('e');
    grid.input('\u{1F600}');

    assert!(
        grid.grid_storage()[VisibleRow(0)][5]
            .flags
            .contains(Flags::LEADING_WIDE_CHAR_SPACER),
        "LEADING_WIDE_CHAR_SPACER was incorrectly removed during wrap."
    );
    assert!(
        grid.grid_storage()[VisibleRow(1)][0]
            .flags
            .contains(Flags::WIDE_CHAR),
        "Wide char was not placed at row 1 col 0."
    );
    assert!(
        grid.grid_storage()[VisibleRow(1)][1]
            .flags
            .contains(Flags::WIDE_CHAR_SPACER),
        "Wide char spacer was not placed at row 1 col 1."
    );
}

#[test]
fn test_insert_blank_resets_wide_char_pushed_off_end() {
    // Wide char at cols 5-6 in an 8-column row.  Inserting 2 blanks at
    // col 0 shifts cells right; the spacer at col 6 is pushed past the
    // row end, which would leave an orphaned WIDE_CHAR at col 7.
    let mut grid = GridHandler::new_for_test(5, 8);
    grid.input('a');
    grid.input('b');
    grid.input('c');
    grid.input('d');
    grid.input('e');
    grid.input('\u{1F600}'); // Cols 5 (WIDE_CHAR), 6 (SPACER).
    grid.input('g');
    grid.goto(VisibleRow(0), 0);
    grid.insert_blank(2);

    assert_no_orphaned_wide_chars(&grid, VisibleRow(0));
}

// ─── content_len / trailing blank row trimming ───────────────────────

#[test]
fn content_len_interspersed_blanks_preserved() {
    // Blank rows between content are interior, not trailing.
    // "line1\n\n\nline4" → content_len() == 4
    let mut grid = GridHandler::new_for_test(10, 20);
    grid.set_track_content_length(true);
    grid.input_at_cursor("line1");
    grid.carriage_return();
    grid.linefeed();
    // row 1 blank
    grid.linefeed();
    // row 2 blank
    grid.linefeed();
    grid.input_at_cursor("line4");
    assert_eq!(grid.content_len(), 4);
}

#[test]
fn content_len_trailing_blanks_trimmed() {
    // "line1\nline2" then cursor moved to row 4 via goto → content_len() == 2
    let mut grid = GridHandler::new_for_test(10, 20);
    grid.set_track_content_length(true);
    grid.input_at_cursor("line1");
    grid.carriage_return();
    grid.linefeed();
    grid.input_at_cursor("line2");
    // Move cursor below content via CUP (as real TUI apps do)
    grid.goto(VisibleRow(4), 0);
    grid.on_finish_byte_processing(&ansi::ProcessorInput::new(&[]));
    assert_eq!(grid.content_len(), 2);
}

#[test]
fn visible_content_len_for_trimming_ignores_whitespace_rows() {
    let mut grid = GridHandler::new_for_test(10, 20);
    grid.set_track_content_length(true);
    grid.input_at_cursor("line1");
    grid.goto(VisibleRow(4), 0);
    grid.input_at_cursor("   ");
    grid.goto(VisibleRow(6), 0);
    grid.on_finish_byte_processing(&ansi::ProcessorInput::new(&[]));

    assert_eq!(grid.visible_content_len_for_trimming(), Some(1));
    assert_eq!(grid.content_len(), 1);
}

#[test]
fn visible_content_len_for_trimming_ignores_style_only_rows() {
    let mut grid = GridHandler::new_for_test(10, 20);
    grid.set_track_content_length(true);
    grid.input_at_cursor("line1");
    grid.grid_storage_mut()[VisibleRow(4)][0].bg = Color::Named(NamedColor::Red);
    grid.grid_storage_mut()[VisibleRow(4)][1]
        .flags
        .bitor_assign(Flags::UNDERLINE);
    grid.goto(VisibleRow(6), 0);
    grid.on_finish_byte_processing(&ansi::ProcessorInput::new(&[]));

    assert_eq!(grid.visible_content_len_for_trimming(), Some(1));
    assert_eq!(grid.content_len(), 1);
}

#[test]
fn visible_content_len_for_trimming_visible_glyph_after_blanks_restores_height() {
    let mut grid = GridHandler::new_for_test(10, 20);
    grid.set_track_content_length(true);
    grid.input_at_cursor("line1");
    grid.goto(VisibleRow(4), 0);
    grid.input_at_cursor("   ");
    grid.grid_storage_mut()[VisibleRow(5)][0].bg = Color::Named(NamedColor::Red);
    grid.grid_storage_mut()[VisibleRow(5)][1]
        .flags
        .bitor_assign(Flags::UNDERLINE);
    grid.goto(VisibleRow(6), 0);
    grid.on_finish_byte_processing(&ansi::ProcessorInput::new(&[]));

    assert_eq!(grid.visible_content_len_for_trimming(), Some(1));

    grid.input_at_cursor("visible");

    assert_eq!(grid.visible_content_len_for_trimming(), Some(7));
    assert_eq!(grid.content_len(), 7);
}

#[test]
fn content_len_cursor_below_content() {
    // Content on rows 0-2, cursor moved to row 5 via goto → content_len() == 3
    let mut grid = GridHandler::new_for_test(10, 20);
    grid.set_track_content_length(true);
    grid.input_at_cursor("row0");
    grid.carriage_return();
    grid.linefeed();
    grid.input_at_cursor("row1");
    grid.carriage_return();
    grid.linefeed();
    grid.input_at_cursor("row2");
    // Move cursor below content via CUP (as real TUI apps do)
    grid.goto(VisibleRow(5), 0);
    grid.on_finish_byte_processing(&ansi::ProcessorInput::new(&[]));
    assert_eq!(grid.content_len(), 3);
}

#[test]
fn content_len_new_output_restores_height() {
    // After trimming, new content grows content_len()
    let mut grid = GridHandler::new_for_test(10, 20);
    grid.set_track_content_length(true);
    grid.input_at_cursor("row0");
    grid.carriage_return();
    grid.linefeed();
    grid.input_at_cursor("row1");
    // Move cursor below content via CUP
    grid.goto(VisibleRow(4), 0);
    grid.on_finish_byte_processing(&ansi::ProcessorInput::new(&[]));
    assert_eq!(grid.content_len(), 2);
    // Write on row 2
    grid.goto(VisibleRow(2), 0);
    grid.input_at_cursor("row2");
    assert_eq!(grid.content_len(), 3);
}

#[test]
fn content_len_single_trailing_newline() {
    // "line1" then cursor moved to row 1 via goto → content_len() == 1
    let mut grid = GridHandler::new_for_test(10, 10);
    grid.set_track_content_length(true);
    grid.input_at_cursor("line1");
    grid.goto(VisibleRow(1), 0);
    grid.on_finish_byte_processing(&ansi::ProcessorInput::new(&[]));
    assert_eq!(grid.content_len(), 1);
}

#[test]
fn content_len_all_blank_grid() {
    // Grid started but no visible chars → content_len() falls back to
    // max_cursor_point-based length (no trimming to 0).
    let mut grid = GridHandler::new_for_test(10, 10);
    grid.set_track_content_length(true);
    grid.on_finish_byte_processing(&ansi::ProcessorInput::new(&[]));
    let expected = grid.grid_storage().max_cursor_point.row.0 + grid.history_size() + 1;
    assert_eq!(grid.visible_content_len_for_trimming(), None);
    assert_eq!(grid.content_len(), expected);
}

#[test]
fn content_len_equals_len_when_no_trailing_blanks() {
    // No trailing blanks → content_len() == max_cursor-based length
    let mut grid = GridHandler::new_for_test(10, 10);
    grid.set_track_content_length(true);
    grid.input_at_cursor("abc");
    let expected = grid.grid_storage().max_cursor_point.row.0 + grid.history_size() + 1;
    assert_eq!(grid.content_len(), expected);
}

// ─── FullGridClearBehavior::Clear resize + scroll desync ─────────────

#[test]
fn test_full_grid_clear_resize_then_scroll_does_not_panic_on_row_iteration() {
    // Regression test for issue with `FullGridClearBehavior`: make sure that
    // when FullGridClearBehavior::Clear is active, resize_storage
    // resizes the active GridStorage and the flat storage correctly.
    // Before, we didn't set 'flat_storage.set_columns(), and subsequent scrolls pushed
    // wider rows into the narrower flat storage, corrupting the index. Iterating
    // those rows then panicked.
    let old_cols = 10;
    let new_cols = 20;
    let num_rows = 3;

    let mut grid =
        GridHandler::new_for_test_with_scroll_limit(num_rows, old_cols, MAX_SCROLL_LIMIT);
    grid.enable_full_grid_clear_behavior();

    // Resize grid wider.
    grid.resize(SizeInfo::new_without_font_metrics(num_rows, new_cols));

    // Fill visible rows with new-width content and trigger a scroll so
    // a wide row gets pushed into narrow flat storage.
    for _ in 0..num_rows {
        for c in "abcdefghijklmnopqrst".chars() {
            grid.input(c);
        }
        grid.carriage_return();
        grid.linefeed();
    }

    // Iterating flat storage rows should not panic.
    for row_idx in 0..grid.flat_storage.total_rows() {
        let _ = grid.flat_storage.rows_from(row_idx).next();
    }
}

#[test]
fn test_full_grid_clear_resize_narrower_then_scroll_does_not_panic() {
    // Same scenario but resizing to a narrower width.
    let old_cols = 20;
    let new_cols = 10;
    let num_rows = 3;

    let mut grid =
        GridHandler::new_for_test_with_scroll_limit(num_rows, old_cols, MAX_SCROLL_LIMIT);

    // Fill grid with wide content before enabling Clear behavior.
    for _ in 0..num_rows {
        for c in "abcdefghijklmnopqrst".chars() {
            grid.input(c);
        }
        grid.carriage_return();
        grid.linefeed();
    }

    grid.enable_full_grid_clear_behavior();
    grid.resize(SizeInfo::new_without_font_metrics(num_rows, new_cols));

    // Trigger more scrolling with narrow content.
    for _ in 0..num_rows {
        for c in "abcdefghij".chars() {
            grid.input(c);
        }
        grid.carriage_return();
        grid.linefeed();
    }

    for row_idx in 0..grid.flat_storage.total_rows() {
        let _ = grid.flat_storage.rows_from(row_idx).next();
    }
}

#[test]
fn test_full_grid_clear_shrink_cols_does_not_orphan_wide_char_at_boundary() {
    let old_cols = 6;
    let new_cols = 5;
    let num_rows = 1;

    let mut grid =
        GridHandler::new_for_test_with_scroll_limit(num_rows, old_cols, MAX_SCROLL_LIMIT);
    for c in ['a', 'b', 'c', 'd', 'Ｗ'] {
        grid.input(c);
    }
    grid.grid_storage_mut()[VisibleRow(0)][new_cols - 1].bg = Color::Named(NamedColor::Red);

    assert!(
        grid.grid_storage()[VisibleRow(0)][new_cols - 1]
            .flags
            .contains(Flags::WIDE_CHAR)
    );
    assert!(
        grid.grid_storage()[VisibleRow(0)][new_cols]
            .flags
            .contains(Flags::WIDE_CHAR_SPACER)
    );

    grid.enable_full_grid_clear_behavior();
    grid.resize(SizeInfo::new_without_font_metrics(num_rows, new_cols));

    assert_no_orphaned_wide_chars(&grid, VisibleRow(0));

    let retained_row = grid.grid_storage()[VisibleRow(0)].clone();
    grid.flat_storage.push_rows([&retained_row]);
    let materialized_rows = grid.flat_storage.pop_rows(1);

    assert_eq!(materialized_rows.len(), 1);
    assert_eq!(
        grid.grid_storage()[VisibleRow(0)][new_cols - 1],
        Cell::from(Color::Named(NamedColor::Red))
    );
    assert_eq!(
        materialized_rows[0][new_cols - 1],
        Cell::from(Color::Named(NamedColor::Red))
    );
}

#[test]
fn test_full_grid_clear_resize_then_bounds_to_string_does_not_panic() {
    // End-to-end repro via the same code path as block_snapshot:
    // bounds_to_string → line_to_string → row() → RowIterator::next.
    let old_cols = 10;
    let new_cols = 20;
    let num_rows = 3;

    let mut grid =
        GridHandler::new_for_test_with_scroll_limit(num_rows, old_cols, MAX_SCROLL_LIMIT);
    grid.enable_full_grid_clear_behavior();
    grid.resize(SizeInfo::new_without_font_metrics(num_rows, new_cols));

    for _ in 0..num_rows {
        for c in "abcdefghijklmnopqrst".chars() {
            grid.input(c);
        }
        grid.carriage_return();
        grid.linefeed();
    }

    let total = grid.total_rows();
    if total > 0 {
        let _ = grid.bounds_to_string(
            Point::new(0, 0),
            Point::new(total - 1, grid.columns().saturating_sub(1)),
            false,
            RespectObfuscatedSecrets::No,
            false,
            RespectDisplayedOutput::No,
        );
    }
}

/// Write `text` into the grid with `uri` as the active OSC 8 hyperlink, then
/// close the hyperlink. Cells written for `text` carry the interned id.
fn input_hyperlinked(grid: &mut GridHandler, uri: &str, text: &str) {
    grid.set_hyperlink(Some(crate::model::ansi::Hyperlink {
        id: None,
        uri: uri.to_owned(),
    }));
    for c in text.chars() {
        grid.input(c);
    }
    grid.set_hyperlink(None);
}

#[test]
fn test_hyperlink_at_point_spans_contiguous_cells() {
    let _flag = warp_core::features::FeatureFlag::OscHyperlinks.override_enabled(true);
    let mut grid = GridHandler::new_for_test(5, 20);

    // Plain "ab", then a hyperlink over "link", then plain "cd".
    for c in "ab".chars() {
        grid.input(c);
    }
    input_hyperlinked(&mut grid, "https://example.com", "link");
    for c in "cd".chars() {
        grid.input(c);
    }

    // Cols 2..=5 carry the hyperlink; a lookup anywhere inside resolves to the
    // full contiguous span.
    let expected = Link {
        range: Point::new(0, 2)..=Point::new(0, 5),
        is_empty: false,
    };
    assert_eq!(
        grid.hyperlink_at_point(Point::new(0, 2)),
        Some(expected.clone())
    );
    assert_eq!(
        grid.hyperlink_at_point(Point::new(0, 3)),
        Some(expected.clone())
    );
    assert_eq!(grid.hyperlink_at_point(Point::new(0, 5)), Some(expected));

    // Plain cells before and after the span are not part of any hyperlink.
    assert_eq!(grid.hyperlink_at_point(Point::new(0, 1)), None);
    assert_eq!(grid.hyperlink_at_point(Point::new(0, 6)), None);

    // The URI lookup returns the interned destination.
    assert_eq!(
        grid.hyperlink_uri_at_point(Point::new(0, 3)),
        Some("https://example.com")
    );
    assert_eq!(grid.hyperlink_uri_at_point(Point::new(0, 0)), None);
}

#[test]
fn test_adjacent_hyperlinks_with_different_uris_do_not_merge() {
    let _flag = warp_core::features::FeatureFlag::OscHyperlinks.override_enabled(true);
    let mut grid = GridHandler::new_for_test(5, 20);

    input_hyperlinked(&mut grid, "https://a.com", "aa");
    input_hyperlinked(&mut grid, "https://b.com", "bb");

    // Distinct ids mean the two spans stay separate rather than merging into
    // one range across cols 0..=3.
    assert_eq!(
        grid.hyperlink_at_point(Point::new(0, 0)),
        Some(Link {
            range: Point::new(0, 0)..=Point::new(0, 1),
            is_empty: false,
        })
    );
    assert_eq!(
        grid.hyperlink_at_point(Point::new(0, 2)),
        Some(Link {
            range: Point::new(0, 2)..=Point::new(0, 3),
            is_empty: false,
        })
    );
    assert_eq!(
        grid.hyperlink_uri_at_point(Point::new(0, 1)),
        Some("https://a.com")
    );
    assert_eq!(
        grid.hyperlink_uri_at_point(Point::new(0, 2)),
        Some("https://b.com")
    );
}

#[test]
fn test_hyperlink_at_point_short_circuits_when_flag_disabled() {
    let _flag = warp_core::features::FeatureFlag::OscHyperlinks.override_enabled(false);
    let mut grid = GridHandler::new_for_test(5, 20);

    // Even though cells are stamped, both lookups short-circuit to None while
    // the feature flag is off.
    input_hyperlinked(&mut grid, "https://example.com", "link");
    assert_eq!(grid.hyperlink_at_point(Point::new(0, 0)), None);
    assert_eq!(grid.hyperlink_uri_at_point(Point::new(0, 0)), None);
}

#[test]
fn test_full_grid_clear_drops_active_hyperlink() {
    let _flag = warp_core::features::FeatureFlag::OscHyperlinks.override_enabled(true);
    let mut grid = GridHandler::new_for_test_with_scroll_limit(3, 20, MAX_SCROLL_LIMIT);
    grid.enable_full_grid_clear_behavior();

    // Open a hyperlink and write a linked char, but never close it.
    grid.set_hyperlink(Some(crate::model::ansi::Hyperlink {
        id: None,
        uri: "https://example.com".to_owned(),
    }));
    grid.input('a');

    // A full-screen clear of the primary screen must drop the active link so
    // output written afterwards does not inherit the stale URI.
    grid.clear_screen(ansi::ClearMode::All);
    grid.input('b');

    for row in 0..3 {
        for col in 0..20 {
            assert_eq!(grid.hyperlink_uri_at_point(Point::new(row, col)), None);
        }
    }
}

#[test]
fn keyboard_mode_stack_restores_modes_and_keeps_its_depth_limit() {
    let mut grid = GridHandler::new_for_test(2, 4);
    let stack_len = |grid: &GridHandler| grid.ansi_handler_state.keyboard_mode_stack.len();
    assert_eq!(stack_len(&grid), 0);
    // Nothing is reserved until a program pushes a mode.
    assert_eq!(grid.ansi_handler_state.keyboard_mode_stack.capacity(), 0);

    grid.push_keyboard_mode(KeyboardModes::DISAMBIGUATE_ESC_CODES);
    grid.push_keyboard_mode(KeyboardModes::REPORT_EVENT_TYPES);
    assert_eq!(
        grid.ansi_handler_state.keyboard_mode,
        KeyboardModes::REPORT_EVENT_TYPES
    );

    grid.pop_keyboard_modes(1);
    assert_eq!(
        grid.ansi_handler_state.keyboard_mode,
        KeyboardModes::DISAMBIGUATE_ESC_CODES
    );
    grid.pop_keyboard_modes(5);
    assert_eq!(grid.ansi_handler_state.keyboard_mode, KeyboardModes::NO_MODE);
    assert_eq!(stack_len(&grid), 0);

    // The stack is not allocated up front, and still stops growing at its limit.
    for _ in 0..KEYBOARD_MODE_STACK_MAX_DEPTH + 10 {
        grid.push_keyboard_mode(KeyboardModes::REPORT_ALL_KEYS_AS_ESC);
    }
    assert_eq!(stack_len(&grid), KEYBOARD_MODE_STACK_MAX_DEPTH);

    grid.reset_keyboard_mode_state();
    assert_eq!(stack_len(&grid), 0);
    assert_eq!(grid.ansi_handler_state.keyboard_mode_stack.capacity(), 0);
    assert_eq!(grid.ansi_handler_state.keyboard_mode, KeyboardModes::NO_MODE);
}

/// Output of a short command, shorter than the 20 by 20 grid it is printed into. It has colours,
/// bold, a line that wraps, wide characters with one pushed to the next row, an OSC 8 hyperlink,
/// a URL and a file path.
const SHORT_OUTPUT: &str = "plain line\r\n\
    \x1b[31mred\x1b[0m \x1b[1;44mbold on blue\x1b[0m\r\n\
    a line that is longer than twenty columns\r\n\
    世界 wide  世界世界世界\r\n\
    \x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\ https://warp.dev\r\n\
    see src/main.rs:12\r\n";

/// A 20 by 20 grid that printed `output` and finished
fn finished_grid(output: &str) -> GridHandler {
    let mut grid = GridHandler::new_for_test_with_scroll_limit(20, 20, MAX_SCROLL_LIMIT);
    ansi::Processor::new().parse_bytes(&mut grid, output.as_bytes(), &mut std::io::sink());
    grid.finish();
    grid
}

/// What a reader sees of a grid, whichever storage holds its rows
#[derive(Debug, PartialEq)]
struct GridContents {
    cells: Vec<Vec<Cell>>,
    wraps: Vec<bool>,
    cursor: Point,
    text: String,
    text_with_styles: String,
}

fn grid_contents(grid: &GridHandler) -> GridContents {
    let cells = (0..grid.total_rows())
        .map(|row| {
            grid.row(row).expect("row should exist")[..]
                .iter()
                .map(|cell| {
                    let mut cell = cell.clone();
                    // Only set while a resize is in progress
                    cell.flags.remove(Flags::HAS_CURSOR);
                    cell
                })
                .collect_vec()
        })
        .collect_vec();
    let text = |include_esc_sequences| {
        grid.bounds_to_string(
            Point::new(0, 0),
            Point::new(grid.total_rows() - 1, grid.columns() - 1),
            include_esc_sequences,
            RespectObfuscatedSecrets::No,
            false,
            RespectDisplayedOutput::No,
        )
    };
    GridContents {
        cells,
        wraps: (0..grid.total_rows())
            .map(|row| grid.row_wraps(row))
            .collect(),
        cursor: grid.cursor_point(),
        text: text(false),
        text_with_styles: text(true),
    }
}

fn long_output() -> String {
    (0..30)
        .map(|i| format!("\x1b[3{}mline {i}\x1b[0m\r\n", i % 8))
        .collect()
}

#[test]
fn test_finished_grid_moves_to_flat_storage_unchanged() {
    let long_output = long_output();
    let outputs = [SHORT_OUTPUT, "no trailing newline", long_output.as_str()];
    let expected = outputs
        .iter()
        .map(|output| grid_contents(&finished_grid(output)))
        .collect_vec();

    // The comparison covers styles, wide characters and wrapping
    let short = &expected[0];
    assert_eq!(short.cells[1][0].fg, Color::Named(NamedColor::Red));
    assert!(short.cells[1][4].flags.contains(Flags::BOLD));
    assert!(short.cells[5][11].flags.contains(Flags::WIDE_CHAR));
    assert!(
        short.cells[5][19]
            .flags
            .contains(Flags::LEADING_WIDE_CHAR_SPACER)
    );
    assert!(short.wraps[2]);

    let _flag = FeatureFlag::MaximizeFlatStorage.override_enabled(true);
    for (output, expected) in outputs.iter().zip(expected) {
        let grid = finished_grid(output);
        assert_eq!(grid.visible_rows(), 1, "{output:?}");
        assert_eq!(grid.history_size(), grid.total_rows() - 1, "{output:?}");
        assert_eq!(grid_contents(&grid), expected, "{output:?}");
    }
}

#[test]
fn test_finishing_a_one_row_grid_leaves_flat_storage_empty() {
    let _flag = FeatureFlag::MaximizeFlatStorage.override_enabled(true);
    let grid = finished_grid("user % ");
    assert_eq!(grid.total_rows(), 1);
    assert_eq!(grid.history_size(), 0);
    assert_eq!(
        grid.flat_storage.estimated_memory_usage_bytes(),
        FlatStorage::new(20, Some(MAX_SCROLL_LIMIT), None).estimated_memory_usage_bytes()
    );
}

#[test]
fn test_finished_grid_stays_in_flat_storage_across_resizes() {
    // Narrower, so more lines wrap and wide characters move, then wider and taller than before,
    // then back to the first width with fewer rows
    let sizes = [(20, 7), (40, 33), (5, 20)];
    let resize_all = |grid: &mut GridHandler| {
        sizes
            .iter()
            .map(|&(rows, columns)| {
                grid.resize(SizeInfo::new_without_font_metrics(rows, columns));
                grid_contents(grid)
            })
            .collect_vec()
    };
    let original = grid_contents(&finished_grid(SHORT_OUTPUT));
    let expected = resize_all(&mut finished_grid(SHORT_OUTPUT));

    let _flag = FeatureFlag::MaximizeFlatStorage.override_enabled(true);
    let mut grid = finished_grid(SHORT_OUTPUT);
    let resized = resize_all(&mut grid);
    assert_eq!(resized, expected);
    assert_eq!(grid.visible_rows(), 1);
    assert_eq!(grid.history_size(), grid.total_rows() - 1);

    // Each width reflows the same text, and the last one gives back the original rows
    for contents in &resized {
        assert_eq!(contents.text, original.text);
    }
    assert_eq!(resized[2], original);

    // A resize that only changes the height leaves the grid alone
    grid.resize(SizeInfo::new_without_font_metrics(30, 20));
    assert_eq!(grid.visible_rows(), 1);
    assert_eq!(grid_contents(&grid), original);
}

#[test]
fn test_reads_of_a_finished_grid_in_flat_storage() {
    let _hyperlinks = FeatureFlag::OscHyperlinks.override_enabled(true);
    let mut expected = finished_grid(SHORT_OUTPUT);
    let mut grid = {
        let _flag = FeatureFlag::MaximizeFlatStorage.override_enabled(true);
        finished_grid(SHORT_OUTPUT)
    };
    assert_eq!(grid.visible_rows(), 1);

    // A selection from the middle of one line to the middle of a later one
    let selection = |grid: &GridHandler| {
        grid.bounds_to_string(
            Point::new(1, 4),
            Point::new(6, 1),
            false,
            RespectObfuscatedSecrets::No,
            false,
            RespectDisplayedOutput::No,
        )
    };
    assert!(selection(&expected).starts_with("bold on blue\n"));
    assert_eq!(selection(&grid), selection(&expected));

    for row in 0..expected.total_rows() {
        for col in 0..expected.columns() {
            let point = Point::new(row, col);
            assert_eq!(grid.cell_type(point), expected.cell_type(point));
            assert_eq!(grid.url_at_point(point), expected.url_at_point(point));
            assert_eq!(
                grid.hyperlink_at_point(point),
                expected.hyperlink_at_point(point)
            );
            assert_eq!(
                grid.hyperlink_uri_at_point(point),
                expected.hyperlink_uri_at_point(point)
            );
            assert_eq!(
                grid.possible_file_paths_at_point(point),
                expected.possible_file_paths_at_point(point)
            );
            assert_eq!(
                grid.line_search_left(point),
                expected.line_search_left(point)
            );
            assert_eq!(
                grid.line_search_right(point),
                expected.line_search_right(point)
            );
            assert_eq!(
                grid.semantic_search_left(point, is_default_word_boundary),
                expected.semantic_search_left(point, is_default_word_boundary)
            );
            assert_eq!(
                grid.semantic_search_right(point, is_default_word_boundary),
                expected.semantic_search_right(point, is_default_word_boundary)
            );
        }
    }
    // The links the loop compared are there to find
    assert_eq!(
        grid.hyperlink_uri_at_point(Point::new(7, 1)),
        Some("https://example.com")
    );
    assert!(grid.url_at_point(Point::new(7, 10)).is_some());
    assert!(
        !grid
            .possible_file_paths_at_point(Point::new(9, 6))
            .is_empty()
    );

    let dfas = RegexDFAs::new("wide|line").unwrap();
    let matches = grid.find(&dfas).collect_vec();
    assert!(!matches.is_empty());
    assert_eq!(matches, expected.find(&dfas).collect_vec());

    assert_eq!(grid.has_visible_chars(), expected.has_visible_chars());
    assert_eq!(
        grid.rightmost_nonempty_cell(None),
        expected.rightmost_nonempty_cell(None)
    );
    assert_eq!(
        grid.bottommost_nonempty_row(),
        expected.bottommost_nonempty_row()
    );
    assert_eq!(grid.max_content_row(), expected.max_content_row());
    assert_eq!(grid.rows_to_cursor(), expected.rows_to_cursor());

    // Filtering shows the same lines
    for grid in [&mut grid, &mut expected] {
        grid.filter_lines(Arc::new(RegexDFAs::new("line").unwrap()), 0, false);
    }
    assert_eq!(grid.len_displayed(), expected.len_displayed());
    let displayed = |grid: &GridHandler| {
        let rows = grid.len_displayed().expect("grid should be filtered");
        grid.bounds_to_string(
            Point::new(0, 0),
            Point::new(rows - 1, grid.columns() - 1),
            false,
            RespectObfuscatedSecrets::No,
            false,
            RespectDisplayedOutput::Yes,
        )
    };
    assert_eq!(displayed(&grid), displayed(&expected));
}

#[test]
fn test_end_of_prompt_in_flat_storage_survives_resize() {
    let prompt_and_command = || {
        let mut grid = GridHandler::new_for_test_with_scroll_limit(20, 20, MAX_SCROLL_LIMIT);
        let mut processor = ansi::Processor::new();
        processor.parse_bytes(&mut grid, b"~/src/project\r\nuser % ", &mut std::io::sink());
        grid.mark_end_of_prompt(Point::new(1, 6), false);
        processor.parse_bytes(&mut grid, b"ls -la\r\n", &mut std::io::sink());
        grid.finish();
        grid
    };
    let narrow = SizeInfo::new_without_font_metrics(20, 4);

    let mut expected = prompt_and_command();
    let before_resize = expected.prompt_end_point();
    assert_eq!(before_resize, Some(Point::new(1, 6)));
    expected.resize(narrow);

    let _flag = FeatureFlag::MaximizeFlatStorage.override_enabled(true);
    let mut grid = prompt_and_command();
    assert_eq!(grid.visible_rows(), 1);
    assert_eq!(grid.prompt_end_point(), before_resize);
    grid.resize(narrow);
    assert_eq!(grid.prompt_end_point(), expected.prompt_end_point());
    assert_eq!(grid_contents(&grid), grid_contents(&expected));
}

fn new_grid_handler(rows: usize, columns: usize) -> GridHandler {
    GridHandler::new(
        SizeInfo::new_without_font_metrics(rows, columns),
        MAX_SCROLL_LIMIT,
        ChannelEventListener::new_for_test(),
        false,
        ObfuscateSecrets::No,
        PerformResetGridChecks::default(),
    )
}

fn grid_heap_bytes(grid: &GridHandler) -> usize {
    grid.grid_storage().estimated_heap_usage_bytes()
}

#[test]
fn test_fresh_grid_handler_holds_no_cells() {
    let grid = new_grid_handler(38, 180);

    assert!(grid_heap_bytes(&grid) < 180 * mem::size_of::<Cell>());
    let row = grid.row(37).expect("row should exist");
    assert_eq!(row.len(), 180);
    assert!(row[..].iter().all(|cell| *cell == Cell::default()));
}

#[test]
fn test_written_rows_read_back_and_blank_rows_stay_blank() {
    let mut grid = new_grid_handler(5, 10);
    let empty = grid_heap_bytes(&grid);

    for c in "ab".chars() {
        grid.input(c);
    }
    grid.carriage_return();
    grid.linefeed();
    grid.linefeed();
    grid.input('c');

    assert_eq!(
        grid_heap_bytes(&grid),
        empty + 2 * 10 * mem::size_of::<Cell>()
    );
    assert_eq!(
        grid.bounds_to_string(
            Point::new(0, 0),
            Point::new(4, 9),
            true,
            RespectObfuscatedSecrets::No,
            false,
            RespectDisplayedOutput::No
        ),
        "ab\r\n\r\nc\r\n\r\n\r\n"
    );
    let blank = grid.row(1).expect("row should exist");
    assert_eq!(blank.get(9), Some(&Cell::default()));
    assert!(blank.is_clear());
    assert_eq!(
        grid.cell_type(Point::new(1, 4)),
        grid.cell_type(Point::new(4, 4))
    );
}

#[test]
fn test_erasing_blank_rows_keeps_them_blank() {
    let mut grid = new_grid_handler(5, 10);
    grid.input('a');
    let heap = grid_heap_bytes(&grid);

    grid.goto(VisibleRow(2), 3);
    grid.clear_line(ansi::LineClearMode::Right);
    grid.clear_line(ansi::LineClearMode::Left);
    grid.clear_line(ansi::LineClearMode::All);
    grid.erase_chars(4);
    grid.clear_screen(ansi::ClearMode::Below);

    assert_eq!(grid_heap_bytes(&grid), heap);
    assert_eq!(grid.grid_storage()[0][0].c, 'a');

    grid.clear_screen(ansi::ClearMode::Above);
    assert_eq!(grid.grid_storage()[0][0], Cell::default());
    assert_eq!(grid_heap_bytes(&grid), heap);
}

#[test]
fn test_erasing_with_a_background_colour_fills_blank_rows() {
    let red = Color::Named(NamedColor::Red);
    let mut grid = new_grid_handler(3, 4);

    grid.goto(VisibleRow(1), 1);
    grid.terminal_attribute(ansi::Attr::Background(red));
    grid.clear_line(ansi::LineClearMode::Right);

    let storage = grid.grid_storage();
    assert_eq!(storage[1][0], Cell::default());
    for col in 1..4 {
        assert_eq!(storage[1][col], Cell::from(red));
    }
    assert_eq!(storage[0].estimated_heap_usage_bytes(), 0);
    assert_eq!(storage[2].estimated_heap_usage_bytes(), 0);

    grid.clear_screen(ansi::ClearMode::Below);
    let storage = grid.grid_storage();
    assert!(storage[2][..].iter().all(|cell| *cell == Cell::from(red)));
    assert_eq!(storage[0].estimated_heap_usage_bytes(), 0);
}

#[test]
fn test_resizing_keeps_blank_rows_blank() {
    let mut grid = new_grid_handler(4, 8);
    for c in "hello".chars() {
        grid.input(c);
    }
    let one_row = 8 * mem::size_of::<Cell>();
    assert_eq!(
        grid_heap_bytes(&grid),
        grid_heap_bytes(&new_grid_handler(4, 8)) + one_row
    );

    for (rows, columns) in [(4, 20), (10, 20), (10, 8), (3, 8)] {
        grid.resize(SizeInfo::new_without_font_metrics(rows, columns));

        let storage = grid.grid_storage();
        let allocated = (0..storage.total_rows())
            .filter(|&row| storage[row].estimated_heap_usage_bytes() > 0)
            .count();
        assert_eq!(allocated, 1, "after resizing to {rows}x{columns}");
        assert_eq!(
            grid.bounds_to_string(
                Point::new(0, 0),
                Point::new(0, columns - 1),
                true,
                RespectObfuscatedSecrets::No,
                false,
                RespectDisplayedOutput::No
            ),
            "hello\r\n"
        );
    }
}

#[test]
fn test_erase_left_with_a_background_colour_marks_the_cursor_cell_dirty() {
    let red = Color::Named(NamedColor::Red);
    let mut grid = new_grid_handler(3, 10);

    grid.goto(VisibleRow(0), 5);
    grid.terminal_attribute(ansi::Attr::Background(red));
    grid.clear_line(ansi::LineClearMode::Left);

    let row = &grid.grid_storage()[0];
    assert_eq!(row[5], Cell::from(red));
    assert!(row.occ >= 6, "occ is {}", row.occ);
}

/// The row is recycled as the new bottom line when the screen scrolls, and
/// `Row::reset` only resets the cells marked dirty
#[test]
fn test_row_erased_left_with_a_background_colour_is_clean_when_reused() {
    let red = Color::Named(NamedColor::Red);
    let mut grid = new_grid_handler(3, 10);

    grid.goto(VisibleRow(0), 5);
    grid.terminal_attribute(ansi::Attr::Background(red));
    grid.clear_line(ansi::LineClearMode::Left);
    grid.terminal_attribute(ansi::Attr::Reset);

    // Scroll the top row out. Its `Row` becomes the new bottom line.
    grid.goto(VisibleRow(2), 0);
    grid.linefeed();

    let bottom = &grid.grid_storage()[VisibleRow(2)];
    for col in 0..10 {
        assert_eq!(bottom[col], Cell::default(), "col {col}");
    }
}

/// The same row in scrollback: flat storage stores only the cells marked dirty
#[test]
fn test_row_erased_left_with_a_background_colour_keeps_it_in_scrollback() {
    let red = Color::Named(NamedColor::Red);
    let mut grid = new_grid_handler(3, 10);

    grid.goto(VisibleRow(0), 5);
    grid.terminal_attribute(ansi::Attr::Background(red));
    grid.clear_line(ansi::LineClearMode::Left);
    grid.terminal_attribute(ansi::Attr::Reset);

    grid.goto(VisibleRow(2), 0);
    grid.linefeed();

    assert_eq!(grid.history_size(), 1);
    let scrolled = grid.row(0).expect("row should exist");
    for col in 0..=5 {
        assert_eq!(scrolled[col].bg, red, "col {col}");
    }
}

/// Parses `output` into `grid`
fn print(grid: &mut GridHandler, output: &str) {
    ansi::Processor::new().parse_bytes(grid, output.as_bytes(), &mut std::io::sink());
}

/// The text of the whole grid, without escape sequences
fn grid_text(grid: &GridHandler) -> String {
    grid.bounds_to_string(
        Point::new(0, 0),
        Point::new(grid.total_rows() - 1, grid.columns() - 1),
        false,
        RespectObfuscatedSecrets::No,
        false,
        RespectDisplayedOutput::No,
    )
}

#[test]
fn test_bracket_search_in_finished_grid_in_flat_storage() {
    let brackets = || {
        let mut grid = GridHandler::new_for_test_with_scroll_limit(10, 20, MAX_SCROLL_LIMIT);
        print(&mut grid, "fn main() {\r\n  call(a, b);  \r\n}\r\n");
        grid.finish();
        (
            grid.bracket_search(Point::new(0, 10)),
            grid.bracket_search(Point::new(1, 6)),
            grid.bracket_search(Point::new(2, 0)),
            grid.row_has_trailing_whitespace(1, 13),
            grid.row_has_trailing_whitespace(1, 2),
        )
    };
    let expected = brackets();
    assert_eq!(expected.0, Some(Point::new(2, 0)));

    let _flag = FeatureFlag::MaximizeFlatStorage.override_enabled(true);
    assert_eq!(brackets(), expected);
}

#[test]
fn test_finish_keeps_the_spacer_of_a_wide_char_under_the_cursor() {
    // The cursor ends on a wide character, and a cursor saved with a wrap
    // pending sits at the end of the same row
    let finish = |resize_to: Option<usize>| {
        let mut grid = GridHandler::new_for_test_with_scroll_limit(5, 5, MAX_SCROLL_LIMIT);
        print(&mut grid, "line\r\nabcde\x1b7\rz界\x1b[2G");
        grid.finish();
        if let Some(rows) = resize_to {
            grid.resize(SizeInfo::new_without_font_metrics(rows, 5));
        }
        grid_text(&grid)
    };
    assert_eq!(finish(None), "line\nz界");
    assert_eq!(finish(Some(9)), "line\nz界");

    let _flag = FeatureFlag::MaximizeFlatStorage.override_enabled(true);
    assert_eq!(finish(None), "line\nz界");
    assert_eq!(finish(Some(9)), "line\nz界");
}

#[test]
fn test_finish_in_flat_storage_keeps_the_cursor_in_place() {
    let finish = |output: &str| {
        let mut block_grid = BlockGrid::new(
            SizeInfo::new_without_font_metrics(5, 20),
            MAX_SCROLL_LIMIT,
            ChannelEventListener::new_for_test(),
            ObfuscateSecrets::No,
            PerformResetGridChecks::No,
        );
        block_grid.start();
        ansi::Processor::new().parse_bytes(
            &mut block_grid,
            output.as_bytes(),
            &mut std::io::sink(),
        );
        block_grid.finish();
        let grid = block_grid.grid_handler();
        (
            grid.cursor_point(),
            block_grid.len(),
            block_grid.end_point(),
        )
    };
    // A wide character before the cursor, and a cursor after a tab
    let outputs = ["one\r\ntwo 世", "one\r\ntwo\t", "\x1b7one\r\ntwo\r\n"];
    let expected = outputs.map(finish);
    assert_eq!(expected[0].0, Point::new(1, 6));

    let _flag = FeatureFlag::MaximizeFlatStorage.override_enabled(true);
    assert_eq!(outputs.map(finish), expected);
}

#[test]
fn test_output_after_finish_in_flat_storage() {
    // Written again without a reset, a finished grid scrolls at its new bottom row
    let long: String = (0..12).map(|i| format!("line {i}\r\n")).collect();
    let cases = [
        ("a\r\nb\r\n", "c\r\nd\r\n", "a\nb\nc\nd\n"),
        ("a\r\nb", "c\r\nd", "a\nbc\nd"),
        (long.as_str(), "x\r\ny\r\nz\r\n", ""),
    ];
    let write_twice = |first: &str, second: &str| {
        let mut grid = GridHandler::new_for_test_with_scroll_limit(5, 20, MAX_SCROLL_LIMIT);
        print(&mut grid, first);
        grid.finish();
        print(&mut grid, second);
        grid.finish();
        grid_text(&grid)
    };
    let expected = cases.map(|(first, second, _)| write_twice(first, second));
    assert_eq!(expected[0], cases[0].2);
    assert_eq!(expected[1], cases[1].2);
    assert!(expected[2].ends_with("line 11\nx\ny\nz\n"));

    let _flag = FeatureFlag::MaximizeFlatStorage.override_enabled(true);
    assert_eq!(
        cases.map(|(first, second, _)| write_twice(first, second)),
        expected
    );
}

#[test]
fn test_reset_after_finish_in_flat_storage_gives_the_height_back() {
    // A prompt printed again after a reset can move the cursor up to its first line
    let reprints = [
        "top\r\nbottom> ",
        "top\r\nmid\r\nbottom> ",
        "top\r\nbottom> \x1b7\x1b[1A\x1b[10Gright\x1b8",
        "\x1b[Jtop\r\nbottom> \x1b[K",
        "top\r\nbottom> \x1b[1A\x1b[2K\rTOP\x1b[1B\x1b[9G",
    ];
    let reprint = |output: &str| {
        let mut grid = GridHandler::new_for_test_with_scroll_limit(10, 20, MAX_SCROLL_LIMIT);
        print(&mut grid, "top\r\nbottom> ");
        grid.finish();
        ansi::Handler::reset_state(&mut grid);
        print(&mut grid, output);
        grid.finish();
        (grid_text(&grid), grid.cursor_point(), grid.total_rows())
    };
    let expected = reprints.map(reprint);
    assert_eq!(expected[2].0, "top      right\nbottom> ");

    let _flag = FeatureFlag::MaximizeFlatStorage.override_enabled(true);
    assert_eq!(reprints.map(reprint), expected);
}

#[test]
fn test_finish_clears_colored_cells_after_the_cursor() {
    // The line feed after the blue line fills the cursor row with blue. The
    // cursor cell holds nothing, unless the cursor moved back onto the "b".
    let finish_and_narrow = |output: &str| {
        let mut grid = GridHandler::new_for_test_with_scroll_limit(5, 10, MAX_SCROLL_LIMIT);
        print(&mut grid, output);
        grid.finish();
        let cursor_row = grid
            .row(grid.cursor_point().row)
            .expect("cursor row should exist")[..]
            .iter()
            .map(|cell| cell.bg)
            .collect_vec();
        grid.resize(SizeInfo::new_without_font_metrics(5, 4));
        (
            cursor_row,
            grid.total_rows(),
            grid.cursor_point(),
            grid_text(&grid),
        )
    };
    let outputs = ["\x1b[44mblue\r\nab", "\x1b[44mblue\r\nab\x1b[D"];
    let expected = outputs.map(finish_and_narrow);
    let background = Color::Named(NamedColor::Background);
    let blue = Color::Named(NamedColor::Blue);
    assert_eq!(expected[0].0[1], blue);
    assert!(expected[0].0[2..].iter().all(|bg| *bg == background));
    assert_eq!(expected[0].1, 2);
    assert_eq!(expected[1].0[1], blue);
    assert!(expected[1].0[2..].iter().all(|bg| *bg == background));
    assert!(expected[1].3.ends_with("ab"));

    let _flag = FeatureFlag::MaximizeFlatStorage.override_enabled(true);
    assert_eq!(outputs.map(finish_and_narrow), expected);
}

#[test]
fn test_finished_grid_written_again_resizes_like_grid_storage() {
    // The command grid is reset and written again when the shell prints the
    // prompt again, and the pane can change size while it is written
    let rewrite = |rows: usize, columns: usize| {
        let mut block_grid = BlockGrid::new(
            SizeInfo::new_without_font_metrics(24, 40),
            MAX_SCROLL_LIMIT,
            ChannelEventListener::new_for_test(),
            ObfuscateSecrets::No,
            PerformResetGridChecks::No,
        );
        let mut processor = ansi::Processor::new();
        block_grid.start();
        processor.parse_bytes(
            &mut block_grid,
            b"~/src\r\n$ echo typed ahead",
            &mut std::io::sink(),
        );
        block_grid.finish();
        ansi::Handler::reset_state(&mut block_grid);
        block_grid.start();
        processor.parse_bytes(&mut block_grid, b"~/src\r\n$ ", &mut std::io::sink());
        block_grid.resize(SizeInfo::new_without_font_metrics(rows, columns));
        let visible_rows = block_grid.grid_handler().visible_rows();
        // The line editor redraws both lines of the prompt
        processor.parse_bytes(
            &mut block_grid,
            b"\x1b[1A\r\x1b[K~/src (main)\r\n$ ls",
            &mut std::io::sink(),
        );
        block_grid.finish();
        (visible_rows, grid_text(block_grid.grid_handler()))
    };
    // One row taller, the same size, a pane one row high and a narrower one
    let sizes = [(25, 40), (24, 40), (1, 40), (24, 30)];
    let expected = sizes.map(|(rows, columns)| rewrite(rows, columns));
    assert_eq!(expected[0], (2, "~/src (main)\n$ ls".to_owned()));

    let _flag = FeatureFlag::MaximizeFlatStorage.override_enabled(true);
    assert_eq!(
        sizes.map(|(rows, columns)| rewrite(rows, columns)),
        expected
    );
}

#[test]
fn test_split_finished_grid_resizes_like_grid_storage() {
    let split_and_resize = |rows: usize| {
        let mut grid = GridHandler::new_for_test_with_scroll_limit(10, 20, MAX_SCROLL_LIMIT);
        print(&mut grid, "zero\r\none\r\ntwo\r\nthree\r\nfour\r\n");
        grid.finish();
        let (mut top, _) = grid.split(NonZeroUsize::new(3).unwrap());
        top.resize(SizeInfo::new_without_font_metrics(rows, 20));
        (top.visible_rows(), top.total_rows(), grid_text(&top))
    };
    let expected = [1, 5].map(split_and_resize);
    assert_eq!(expected[0].0, 1);

    let _flag = FeatureFlag::MaximizeFlatStorage.override_enabled(true);
    assert_eq!([1, 5].map(split_and_resize), expected);
}

#[test]
fn test_height_only_resize_of_finished_grid_in_flat_storage_changes_nothing() {
    let _flag = FeatureFlag::MaximizeFlatStorage.override_enabled(true);
    let mut grid = GridHandler::new_for_test_with_scroll_limit(10, 20, MAX_SCROLL_LIMIT);
    print(&mut grid, "\x1b[44mone\x1b[0m\r\n世two\r\nthree\r\n");
    grid.finish();
    let snapshot = |grid: &GridHandler| {
        (
            grid_contents(grid),
            format!("{:?}", grid.grid_storage()),
            grid.flat_storage.estimated_memory_usage_bytes(),
            grid.num_lines_truncated(),
        )
    };
    let finished = snapshot(&grid);

    // Taller, shorter and back, with nothing past the scroll limit
    for rows in [12, 4, 10] {
        grid.resize(SizeInfo::new_without_font_metrics(rows, 20));
        assert_eq!(grid.flat_storage.rows_over_max(), rows - 1);
        assert_eq!(snapshot(&grid), finished, "{rows} rows");
    }
}

#[test]
fn test_selection_ending_on_a_leading_wide_char_spacer() {
    // The wide char that did not fit at the end of a row starts the next one,
    // and a selection that ends on its spacer includes it
    let selections = || {
        let mut grid = GridHandler::new_for_test_with_scroll_limit(6, 5, MAX_SCROLL_LIMIT);
        print(&mut grid, "abcd世e\r\nwxyz界q\r\n");
        grid.finish();
        let selection = |row: usize| {
            grid.bounds_to_string(
                Point::new(row, 0),
                Point::new(row, 4),
                false,
                RespectObfuscatedSecrets::No,
                false,
                RespectDisplayedOutput::No,
            )
        };
        (selection(0), selection(2))
    };
    let expected = selections();
    assert_eq!(expected, ("abcd世".to_owned(), "wxyz界".to_owned()));

    let _flag = FeatureFlag::MaximizeFlatStorage.override_enabled(true);
    assert_eq!(selections(), expected);
}

#[test]
fn test_finish_ends_the_wrap_of_the_cursor_row() {
    // The cursor goes back up into a wrapped line, so finish drops the row
    // the line wrapped into
    let finish_and_resize = || {
        let mut grid = GridHandler::new_for_test_with_scroll_limit(5, 4, MAX_SCROLL_LIMIT);
        print(&mut grid, "abcdefgh\x1b[1A");
        grid.finish();
        let finished = (grid.total_rows(), grid.row_wraps(0), grid_text(&grid));
        let resized = [(5, 10), (5, 2), (5, 10)].map(|(rows, columns)| {
            grid.resize(SizeInfo::new_without_font_metrics(rows, columns));
            (grid.total_rows(), grid.cursor_point(), grid_text(&grid))
        });
        (finished, resized)
    };
    let expected = finish_and_resize();
    assert_eq!(expected.0, (1, false, "abcd".to_owned()));
    assert_eq!(expected.1[2], (1, Point::new(0, 3), "abcd".to_owned()));

    let _flag = FeatureFlag::MaximizeFlatStorage.override_enabled(true);
    assert_eq!(finish_and_resize(), expected);
}

#[test]
fn test_tab_does_not_write_into_a_wide_char_spacer() {
    // The second tab starts on the spacer of the wide char
    let mut grid = GridHandler::new_for_test_with_scroll_limit(5, 12, MAX_SCROLL_LIMIT);
    print(&mut grid, "1234567世\r\t\tx");
    grid.finish();
    let row = grid.row(0).expect("row should exist");
    assert!(row[8].flags.contains(Flags::WIDE_CHAR_SPACER));
    assert_eq!(row[8].c, DEFAULT_CHAR);
    drop(row);
    assert_eq!(grid_text(&grid), "1234567世  x");
}

#[test]
fn test_cursor_after_a_wide_char_keeps_its_place_through_resizes() {
    let resize_back_and_forth = || {
        let mut block_grid = finished_block_grid(5, 12, MAX_SCROLL_LIMIT, "one\r\nab界");
        let mut cursors = vec![block_grid.grid_handler().cursor_point()];
        for columns in [9, 12, 5, 12] {
            block_grid.resize(SizeInfo::new_without_font_metrics(5, columns));
            cursors.push(block_grid.grid_handler().cursor_point());
        }
        (cursors, block_grid.len())
    };
    let expected = resize_back_and_forth();
    assert_eq!(expected.0[0], Point::new(1, 4));
    assert_eq!(expected.0[4], Point::new(1, 4));

    let _flag = FeatureFlag::MaximizeFlatStorage.override_enabled(true);
    assert_eq!(resize_back_and_forth(), expected);
}

/// A small random number generator, so the fuzz test below runs the same
/// cases every time
struct Lcg(u64);

impl Lcg {
    fn next(&mut self) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        self.0 >> 33
    }

    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

/// Random output that is mostly text, with colors, wide characters, tabs,
/// erases, and with `cursor_moves` also cursor moves and saved cursors
fn random_output(rng: &mut Lcg, columns: usize, cursor_moves: bool) -> String {
    const TEXT: &[&str] = &[
        "a", "b", "c", " ", " ", "(", ")", "x", "y", "z", "世", "界", "/", ".", "1",
    ];
    let mut output = String::new();
    for _ in 0..1 + rng.below(25) {
        let operation = match rng.below(20) {
            3 | 4 | 7 | 8 if !cursor_moves => 19,
            operation => operation,
        };
        match operation {
            0 => output.push('\r'),
            1 => output.push_str(&format!("\x1b[3{}m", rng.below(8))),
            2 => output.push_str("\x1b[0m"),
            3 => output.push_str(&format!("\x1b[{}A", 1 + rng.below(3))),
            4 => output.push_str(&format!(
                "\x1b[{};{}H",
                1 + rng.below(8),
                1 + rng.below(columns)
            )),
            5 => output.push_str("\x1b[K"),
            6 => output.push_str("\x1b[J"),
            7 => output.push_str("\x1b7"),
            8 => output.push_str("\x1b8"),
            9 => output.push('\t'),
            10 => output.push_str("\r\n"),
            11 => output.push_str("\x1b[1;44m"),
            _ => {
                for _ in 0..rng.below(columns * 2 + 3) {
                    output.push_str(TEXT[rng.below(TEXT.len())]);
                }
                if rng.below(4) != 0 {
                    output.push_str("\r\n");
                }
            }
        }
    }
    output
}

/// What the block list reads of a finished grid
#[derive(Debug, PartialEq)]
struct FinishedGrid {
    cells: Vec<Vec<Cell>>,
    wraps: Vec<bool>,
    cursor: Point,
    len: usize,
    len_displayed: usize,
    has_received_content: bool,
    shows_as_empty: bool,
    end_point: Point,
    max_content_row: usize,
    rightmost_cell: Option<usize>,
}

fn finished_grid_state(block_grid: &BlockGrid) -> FinishedGrid {
    let grid = block_grid.grid_handler();
    let cells = (0..grid.total_rows())
        .map(|row| {
            grid.row(row).expect("row should exist")[..]
                .iter()
                .map(|cell| {
                    let mut cell = cell.clone();
                    cell.flags.remove(Flags::HAS_CURSOR);
                    // Flat storage keeps no content in spacers and gives them the
                    // style of their wide char. In grid storage a tab can write
                    // into one, and a leading spacer can miss the style.
                    let spacer_flags =
                        Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER | Flags::WRAPLINE;
                    if cell
                        .flags
                        .intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER)
                    {
                        let flags = cell.flags & spacer_flags;
                        cell = Cell::default();
                        cell.flags = flags;
                    }
                    cell
                })
                .collect_vec()
        })
        .collect_vec();
    FinishedGrid {
        cells,
        wraps: (0..grid.total_rows())
            .map(|row| grid.row_wraps(row))
            .collect(),
        cursor: grid.cursor_point(),
        len: block_grid.len(),
        len_displayed: block_grid.len_displayed(),
        has_received_content: block_grid.has_received_content(),
        shows_as_empty: block_grid.should_show_as_empty_when_finished(),
        end_point: block_grid.end_point(),
        max_content_row: grid.max_content_row(),
        rightmost_cell: grid.rightmost_nonempty_cell(None),
    }
}

/// The grid's text without its blanks and line breaks, so it says nothing
/// about where they are
fn grid_text_without_blanks(grid: &GridHandler) -> String {
    grid_text(grid)
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect()
}

/// Prints `output` into a grid of `rows` by `columns` that keeps
/// `scroll_limit` rows of scrollback, and finishes it
fn finished_block_grid(
    rows: usize,
    columns: usize,
    scroll_limit: usize,
    output: &str,
) -> BlockGrid {
    let mut block_grid = BlockGrid::new(
        SizeInfo::new_without_font_metrics(rows, columns),
        scroll_limit,
        ChannelEventListener::new_for_test(),
        ObfuscateSecrets::No,
        PerformResetGridChecks::No,
    );
    block_grid.start();
    ansi::Processor::new().parse_bytes(&mut block_grid, output.as_bytes(), &mut std::io::sink());
    block_grid.finish();
    block_grid
}

/// A random case for the fuzz test below: grid size, scroll limit, output
/// and the sizes the grid is resized to
struct FuzzCase {
    rows: usize,
    columns: usize,
    scroll_limit: usize,
    output: String,
    sizes: Vec<(usize, usize)>,
}

fn fuzz_cases(count: usize, cursor_moves: bool) -> Vec<FuzzCase> {
    let mut rng = Lcg(0x5eed_1234_abcd);
    (0..count)
        .map(|_| {
            let rows = 1 + rng.below(12);
            let columns = 3 + rng.below(30);
            let output = random_output(&mut rng, columns, cursor_moves);
            let sizes = (0..rng.below(5))
                .map(|_| (1 + rng.below(20), 2 + rng.below(40)))
                .collect_vec();
            // One case in four keeps a few rows of scrollback
            let scroll_limit = if rng.below(4) == 0 {
                rng.below(4)
            } else {
                MAX_SCROLL_LIMIT
            };
            FuzzCase {
                rows,
                columns,
                scroll_limit,
                output,
                sizes,
            }
        })
        .collect()
}

#[test]
fn test_finished_grids_in_flat_storage_match_grid_storage() {
    // What is read after finish, and the text after each resize. With flat
    // storage it also checks that the grid keeps one visible row and no more
    // rows than the scroll limit and a visible region of the new height.
    let run = |case: &FuzzCase| {
        let mut block_grid =
            finished_block_grid(case.rows, case.columns, case.scroll_limit, &case.output);
        let finished = finished_grid_state(&block_grid);
        let texts = case
            .sizes
            .iter()
            .map(|&(rows, columns)| {
                block_grid.resize(SizeInfo::new_without_font_metrics(rows, columns));
                let grid = block_grid.grid_handler();
                if FeatureFlag::MaximizeFlatStorage.is_enabled() {
                    assert_eq!(grid.visible_rows(), 1, "{:?}", case.output);
                    assert!(
                        grid.total_rows() <= case.scroll_limit + rows,
                        "{:?}",
                        case.output
                    );
                }
                grid_text_without_blanks(grid)
            })
            .collect_vec();
        (finished, texts)
    };

    let cases = fuzz_cases(2000, true);
    let expected = cases.iter().map(run).collect_vec();

    // Right after finish everything matches. After a resize the same
    // characters are there in the same order, but the cursor tracking in a
    // reflow can leave blank cells and rows in different places when the
    // cursor is far from the text. With a small scroll limit those rows
    // decide which old rows are dropped, so only finish is compared.
    let _flag = FeatureFlag::MaximizeFlatStorage.override_enabled(true);
    for (case, expected) in cases.iter().zip(expected) {
        let (finished, texts) = run(case);
        let message = format!(
            "rows={} columns={} scroll_limit={} output={:?} sizes={:?}",
            case.rows, case.columns, case.scroll_limit, case.output, case.sizes
        );
        assert_eq!(finished, expected.0, "{message}");
        if case.scroll_limit == MAX_SCROLL_LIMIT {
            assert_eq!(texts, expected.1, "{message}");
        }
    }
}

#[test]
fn test_finished_grid_in_flat_storage_resizes_the_same_by_any_path() {
    // Resizing through several sizes ends the same as resizing straight to
    // the last one. With cursor moves only the text is the same: a reflow
    // treats the cursor and what was written around it differently from no
    // reflow, and leaves a blank cell or row in another place.
    let _flag = FeatureFlag::MaximizeFlatStorage.override_enabled(true);
    for cursor_moves in [false, true] {
        for case in fuzz_cases(2000, cursor_moves) {
            let Some(&(rows, columns)) = case.sizes.last() else {
                continue;
            };
            // A small scroll limit drops rows on the way that a direct resize keeps
            if case.scroll_limit != MAX_SCROLL_LIMIT {
                continue;
            }
            let mut through =
                finished_block_grid(case.rows, case.columns, case.scroll_limit, &case.output);
            for &(rows, columns) in &case.sizes {
                through.resize(SizeInfo::new_without_font_metrics(rows, columns));
            }
            let mut straight =
                finished_block_grid(case.rows, case.columns, case.scroll_limit, &case.output);
            straight.resize(SizeInfo::new_without_font_metrics(rows, columns));

            let message = format!(
                "rows={} columns={} output={:?} sizes={:?}",
                case.rows, case.columns, case.output, case.sizes
            );
            if cursor_moves {
                assert_eq!(
                    grid_text_without_blanks(through.grid_handler()),
                    grid_text_without_blanks(straight.grid_handler()),
                    "{message}"
                );
            } else {
                assert_eq!(
                    finished_grid_state(&through),
                    finished_grid_state(&straight),
                    "{message}"
                );
            }
        }
    }
}

#[test]
fn test_cursor_on_the_spacer_of_a_wide_char_stays_there_through_a_resize() {
    for output in ["ab界\x08", "ab界\x1b[D", "ab界\x1b[4G"] {
        let mut resized = GridHandler::new_for_test_with_scroll_limit(10, 12, 1000);
        print(&mut resized, output);
        assert_eq!(resized.cursor_point(), Point::new(0, 3), "{output:?}");
        resized.resize(SizeInfo::new_without_font_metrics(10, 9));
        assert_eq!(resized.cursor_point(), Point::new(0, 3), "{output:?}");

        // What is typed next lands where it would have without the resize
        let mut untouched = GridHandler::new_for_test_with_scroll_limit(10, 12, 1000);
        print(&mut untouched, output);
        print(&mut untouched, "Z");
        print(&mut resized, "Z");
        assert_eq!(grid_text(&resized), grid_text(&untouched), "{output:?}");
    }
}

#[test]
fn test_cursor_after_an_erased_wide_char_that_wrapped_follows_the_text() {
    for output in ["abcd世\x08\x08\x1b[K", "abcd世\r\x1b[K", "abcd世\x1b[2D\x1b[J"] {
        for columns in [10, 4, 7] {
            let mut grid = GridHandler::new_for_test_with_scroll_limit(10, 5, 1000);
            print(&mut grid, output);
            grid.resize(SizeInfo::new_without_font_metrics(10, columns));
            print(&mut grid, "Z");
            assert_eq!(
                grid_text_without_blanks(&grid),
                "abcdZ",
                "{output:?} at {columns} columns"
            );
        }
    }
}

#[test]
fn test_finished_grid_written_again_after_a_reset_starts_clean() {
    for flat_storage in [false, true] {
        let _flag = flat_storage.then(|| FeatureFlag::MaximizeFlatStorage.override_enabled(true));
        for keeps_rows in [false, true] {
            for first in ["12345", "ab界\x1b[2D", "abc\x1b[D"] {
                let mut grid = GridHandler::new_for_test_with_scroll_limit(5, 5, 1000);
                if keeps_rows {
                    grid.keep_rows_when_finished();
                }
                print(&mut grid, first);
                grid.finish();
                ansi::Handler::reset_state(&mut grid);
                print(&mut grid, "$ ");
                grid.finish();
                assert_eq!(
                    grid_text(&grid).trim_end(),
                    "$",
                    "{first:?}, flat storage {flat_storage}, keeps rows {keeps_rows}"
                );
            }
        }
    }
}

#[test]
fn test_cursor_row_kept_by_finish_scrolls_out_whole() {
    let run = |flat_storage: bool, output: &str| {
        let _flag = flat_storage.then(|| FeatureFlag::MaximizeFlatStorage.override_enabled(true));
        let mut grid = GridHandler::new_for_test_with_scroll_limit(4, 5, 1000);
        print(&mut grid, "top\r\n");
        print(&mut grid, output);
        grid.finish();
        print(&mut grid, "\r\nX\r\nY\r\nZ\r\nW");
        grid_text(&grid)
    };
    for (output, kept) in [("hello\x1b[2D", "hel"), ("ab界\x1b[2D", "ab界"), ("abcde", "abcde")] {
        let text = run(false, output);
        assert!(text.contains(&format!("{kept}\n")), "{output:?}: {text:?}");
        assert_eq!(run(true, output), text, "{output:?}");
    }
}

#[test]
fn test_late_output_in_flat_storage_keeps_the_cursor_on_its_row_through_a_resize() {
    let run = |flat_storage: bool, output: &str, rows: usize, columns: usize| {
        let _flag = flat_storage.then(|| FeatureFlag::MaximizeFlatStorage.override_enabled(true));
        let mut grid = GridHandler::new_for_test_with_scroll_limit(10, 12, 1000);
        grid.finish();
        for c in output.chars() {
            print(&mut grid, &c.to_string());
        }
        grid.resize(SizeInfo::new_without_font_metrics(rows, columns));
        (grid.cursor_point(), grid_text(&grid))
    };
    for (output, rows, columns) in [
        ("界z1/ ycabx世ya/y(.))世za\r", 14, 26),
        ("\x1b[1;44m", 15, 24),
    ] {
        assert_eq!(
            run(true, output, rows, columns),
            run(false, output, rows, columns),
            "{output:?}"
        );
    }
}
