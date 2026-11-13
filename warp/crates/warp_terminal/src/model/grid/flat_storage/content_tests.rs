use super::*;

#[test]
fn test_large_grapheme_starts_new_chunk() {
    let mut content = Content::new();
    let a = Grapheme::new_from_str("a");
    for _ in 0..Chunk::CHUNK_SIZE - 1 {
        content.push_grapheme(&a);
    }

    assert!(content.filled_chunks.is_empty());

    let grapheme = Grapheme::new_from_str("🚀");
    assert!(grapheme.len().as_usize() > 1);
    assert!(content.end_offset() + grapheme.len().as_usize() > Chunk::CHUNK_SIZE);

    content.push_grapheme(&grapheme);

    assert_eq!(content.filled_chunks.len(), 1);
    let active_chunk = content.active_chunk.as_ref().unwrap();
    assert_eq!(grapheme.len().as_usize(), active_chunk.len());
    assert_eq!(
        active_chunk.start_offset,
        ByteOffset::from(Chunk::CHUNK_SIZE - 1)
    );
}

#[test]
fn test_truncate_front_drops_old_chunks() {
    let mut content = Content::new();
    let a = Grapheme::new_from_str("a");
    for _ in 0..Chunk::CHUNK_SIZE - 1 {
        content.push_grapheme(&a);
    }
    let grapheme = Grapheme::new_from_str("🚀");
    content.push_grapheme(&grapheme);

    let active_chunk_start = content.active_chunk.as_ref().unwrap().start_offset;

    // Drop everything before the active chunk except for one byte.
    content.truncate_front(active_chunk_start - 1);
    // This should't affect the one filled chunk.
    assert_eq!(content.filled_chunks.len(), 1);

    // Drop everything before the active chunk.
    content.truncate_front(active_chunk_start);
    // Ensure the filled chunk was dropped.
    assert!(content.filled_chunks.is_empty());
}

#[test]
fn test_size_counts_the_bytes_in_filled_chunks() {
    let mut content = Content::new();
    let a = Grapheme::new_from_str("a");
    let bytes = 100 * Chunk::CHUNK_SIZE;
    for _ in 0..bytes {
        content.push_grapheme(&a);
    }

    // Each chunk is one allocation a little larger than the bytes it holds, and the map only
    // adds a key and a pointer per chunk.
    let size = content.get_size();
    assert!(size >= bytes, "{size} B for {bytes} B of content");
    assert!(size <= bytes + bytes / 10, "{size} B for {bytes} B of content");
}

#[test]
fn test_size_shrinks_when_old_chunks_are_dropped() {
    let mut content = Content::new();
    let a = Grapheme::new_from_str("a");
    for _ in 0..100 * Chunk::CHUNK_SIZE {
        content.push_grapheme(&a);
    }
    let size_before = content.get_size();

    content.truncate_front(ByteOffset::from(90 * Chunk::CHUNK_SIZE));

    assert!(content.get_size() < size_before / 5);
}

#[test]
fn test_empty_content_allocates_nothing() {
    let mut content = Content::new();
    assert_eq!(content.get_heap_size(), 0);
    assert_eq!(content.end_offset(), 0);
    assert_eq!(&content[ByteOffset::zero()..ByteOffset::zero()], "");

    // Truncating before anything was pushed leaves it empty.
    content.truncate(ByteOffset::zero());
    content.truncate_front(ByteOffset::zero());
    assert_eq!(content.get_heap_size(), 0);

    content.push_grapheme(&Grapheme::new_from_str("a"));
    assert_eq!(content.end_offset(), 1);
    assert_eq!(&content[ByteOffset::zero()..ByteOffset::from(1)], "a");
    assert!(content.get_heap_size() >= Chunk::CHUNK_SIZE);
}

#[test]
fn test_push_after_truncating_everything() {
    let mut content = Content::new();
    let a = Grapheme::new_from_str("a");
    for _ in 0..3 * Chunk::CHUNK_SIZE {
        content.push_grapheme(&a);
    }

    content.truncate(ByteOffset::zero());
    assert_eq!(content.end_offset(), 0);
    assert!(content.filled_chunks.is_empty());

    content.push_grapheme(&Grapheme::new_from_str("b"));
    assert_eq!(content.end_offset(), 1);
    assert_eq!(&content[ByteOffset::zero()..ByteOffset::from(1)], "b");
}
