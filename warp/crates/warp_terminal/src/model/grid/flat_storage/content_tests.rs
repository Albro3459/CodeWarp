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
    assert_eq!(grapheme.len().as_usize(), content.active_chunk.len());
    assert_eq!(
        content.active_chunk.start_offset,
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

    // Drop everything before the active chunk except for one byte.
    content.truncate_front(content.active_chunk.start_offset - 1);
    // This should't affect the one filled chunk.
    assert_eq!(content.filled_chunks.len(), 1);

    // Drop everything before the active chunk.
    content.truncate_front(content.active_chunk.start_offset);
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

    // Chunks keep their bytes inline, so the estimate has to count the chunks themselves. The
    // map's nodes are a little over half full, which is where the upper bound comes from.
    let size = content.get_size();
    assert!(size >= bytes, "{size} B for {bytes} B of content");
    assert!(size <= bytes * 2, "{size} B for {bytes} B of content");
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
fn test_size_counts_a_whole_node_for_the_first_filled_chunk() {
    let mut content = Content::new();
    let a = Grapheme::new_from_str("a");
    for _ in 0..Chunk::CHUNK_SIZE + 1 {
        content.push_grapheme(&a);
    }
    assert_eq!(content.filled_chunks.len(), 1);

    // The map allocates a node with room for 11 chunks to hold the first one.
    assert!(content.get_heap_size() >= 11 * Chunk::CHUNK_SIZE);
}
