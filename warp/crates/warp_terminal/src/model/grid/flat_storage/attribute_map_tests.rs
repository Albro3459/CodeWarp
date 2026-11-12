use itertools::Itertools as _;

use super::*;

type TestAttributeMap = AttributeMap<usize>;

#[test]
fn test_iterate_over_empty_map() {
    // Values:
    // * [0, ): 0
    let map = TestAttributeMap::new(0);

    assert_eq!(
        map.iter_from(ByteOffset::zero()).next(),
        Some(usize::default())
    );
    assert_eq!(
        map.iter_from(ByteOffset::from(25625)).next(),
        Some(usize::default())
    );
}

#[test]
fn test_iterate_across_attribute_change() {
    // Values:
    // * [0, 2): 0
    // * [2, ): 1
    let mut map = TestAttributeMap::new(0);
    map.push_attribute_change(ByteOffset::from(2).., 1);

    let iter = map.iter_from(ByteOffset::zero());

    assert_eq!(iter.take(4).collect_vec(), vec![0, 0, 1, 1]);
}

/// Values:
/// * [0, 2): 0
/// * [2, 5): 1
/// * [5, 9): 2
/// * [9, ): 3
fn map_with_four_ranges() -> TestAttributeMap {
    let mut map = TestAttributeMap::new(0);
    map.push_attribute_change(ByteOffset::from(2).., 1);
    map.push_attribute_change(ByteOffset::from(5).., 2);
    map.push_attribute_change(ByteOffset::from(9).., 3);
    map
}

#[test]
fn test_iterate_from_inside_a_range() {
    let map = map_with_four_ranges();

    assert_eq!(
        map.iter_from(ByteOffset::from(4)).take(7).collect_vec(),
        vec![1, 2, 2, 2, 2, 3, 3]
    );
    // The first offset of a range belongs to that range.
    assert_eq!(map.iter_from(ByteOffset::from(5)).next(), Some(2));
    assert_eq!(map.iter_from(ByteOffset::from(100)).next(), Some(3));
}

#[test]
fn test_skipping_ahead_crosses_ranges() {
    let map = map_with_four_ranges();

    let mut iter = map.iter_from(ByteOffset::zero());
    assert_eq!(iter.nth(6), Some(2));
    assert_eq!(iter.nth(1), Some(2));
    assert_eq!(iter.next(), Some(3));
}

#[test]
fn test_truncate_makes_the_cut_range_the_tail() {
    // Cutting inside [5, 9) drops the range after it and leaves that one open.
    let mut map = map_with_four_ranges();
    map.truncate(ByteOffset::from(7));
    assert_eq!(map.tail(), 2);
    assert_eq!(
        map.iter_from(ByteOffset::zero()).take(12).collect_vec(),
        vec![0, 0, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2]
    );

    // A range that ends exactly at the new length is kept whole.
    let mut map = map_with_four_ranges();
    map.truncate(ByteOffset::from(5));
    assert_eq!(map.tail(), 2);
    assert_eq!(
        map.iter_from(ByteOffset::zero()).take(6).collect_vec(),
        vec![0, 0, 1, 1, 1, 2]
    );

    // New ranges can follow a truncation.
    map.push_attribute_change(ByteOffset::from(6).., 7);
    assert_eq!(
        map.iter_from(ByteOffset::from(4)).take(4).collect_vec(),
        vec![1, 2, 7, 7]
    );

    let mut map = map_with_four_ranges();
    map.truncate(ByteOffset::zero());
    assert_eq!(map.tail(), 0);
    assert_eq!(map.iter_from(ByteOffset::zero()).next(), Some(0));
}

#[test]
fn test_push_right_after_a_truncated_range_adds_no_empty_range() {
    // Cutting at 5 keeps [2, 5) whole and leaves the tail, 2, covering nothing.
    let mut map = map_with_four_ranges();
    map.truncate(ByteOffset::from(5));
    map.push_attribute_change(ByteOffset::from(5).., 7);

    assert_eq!(
        map.iter_from(ByteOffset::zero()).take(7).collect_vec(),
        vec![0, 0, 1, 1, 1, 7, 7]
    );
    assert_eq!(map.ends.len(), 2);
}

#[test]
fn test_push_after_the_front_was_truncated_away() {
    let mut map = map_with_four_ranges();
    map.truncate_front(ByteOffset::from(50));
    map.push_attribute_change(ByteOffset::from(60).., 4);

    assert_eq!(
        map.iter_from(ByteOffset::from(58)).take(4).collect_vec(),
        vec![3, 3, 4, 4]
    );
}

#[test]
fn test_truncate_beyond_the_last_range_changes_nothing() {
    let mut map = map_with_four_ranges();
    map.truncate(ByteOffset::from(20));

    assert_eq!(map.tail(), 3);
    assert_eq!(
        map.iter_from(ByteOffset::from(8)).take(3).collect_vec(),
        vec![2, 3, 3]
    );
}

#[test]
fn test_truncate_front_keeps_offsets_stable() {
    let mut map = map_with_four_ranges();
    map.truncate_front(ByteOffset::from(6));

    // Offsets before the new start are never read again. The rest still
    // resolve to the same values.
    assert_eq!(
        map.iter_from(ByteOffset::from(6)).take(5).collect_vec(),
        vec![2, 2, 2, 3, 3]
    );

    map.truncate_front(ByteOffset::from(50));
    assert_eq!(map.iter_from(ByteOffset::from(50)).next(), Some(3));
}

#[test]
fn test_size_is_what_the_deques_reserve() {
    let mut map = TestAttributeMap::new(0);
    assert_eq!(map.get_heap_size(), 0);

    let ranges = 10_000;
    for i in 1..=ranges {
        map.push_attribute_change(ByteOffset::from(i * 8).., i);
    }

    // An offset and a value per range, and the deques grow by doubling.
    let entry_size = std::mem::size_of::<ByteOffset>() + std::mem::size_of::<usize>();
    let size = map.get_heap_size();
    assert!(size >= ranges * entry_size, "{size} B for {ranges} ranges");
    assert!(size <= 2 * ranges * entry_size, "{size} B for {ranges} ranges");
}
