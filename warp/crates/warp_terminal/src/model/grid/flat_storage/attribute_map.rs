use std::collections::VecDeque;
use std::ops::RangeFrom;

use get_size::GetSize;
use string_offset::ByteOffset;

/// A structure that efficiently stores and retrieves the value of some grid
/// attribute.
///
/// This internally coalesces ranges to store the data in a space-efficient
/// manner.
///
/// Ranges are only added at the end and removed from either end, so they
/// stay sorted in a pair of deques.  A lookup is a binary search and a scan
/// walks forward from there.  An entry takes 9 bytes on wasm for a color,
/// where the `BTreeMap` this replaced took about 20.  The deques are left
/// at the sizes they grew to: a block that is dropped then frees buffers
/// that the next one can reuse whole, which matters where memory never
/// shrinks.
#[derive(Debug, Default, Clone)]
pub struct AttributeMap<A> {
    /// The _ending_ byte offset (inclusive) of each range, in ascending
    /// order.
    ends: VecDeque<ByteOffset>,
    /// The attribute value for each range in `ends`.  Kept apart from the
    /// offsets so that neither is padded to the other's alignment.
    values: VecDeque<A>,
    /// The attribute value for all offsets beyond the last end offset stored
    /// in the map.
    tail_value: A,
}

impl<A> AttributeMap<A> {
    pub fn new(starting_value: A) -> Self {
        Self {
            ends: Default::default(),
            values: Default::default(),
            tail_value: starting_value,
        }
    }

    /// Truncates the attribute map to the given content offset.
    pub fn truncate(&mut self, new_len: ByteOffset) {
        // Drop any ranges that end after our new length.
        let kept = self.index_of_range_containing(new_len);
        self.ends.truncate(kept);
        // If we dropped any ranges, the first of them defines our new tail value.
        if let Some(tail_value) = self.values.drain(kept..).next() {
            self.tail_value = tail_value;
        }
    }

    /// Truncates the attribute map to start at the given content offset.
    pub fn truncate_front(&mut self, new_start_offset: ByteOffset) {
        let dropped = self.index_of_range_containing(new_start_offset);
        self.ends.drain(..dropped);
        self.values.drain(..dropped);
    }

    /// Returns the index of the range that contains the given offset, which
    /// is the number of ranges if the offset is past the last one.
    fn index_of_range_containing(&self, offset: ByteOffset) -> usize {
        self.ends.partition_point(|end| *end < offset)
    }

    /// Returns the end offset of the last range in the map.
    fn last_end_offset(&self) -> ByteOffset {
        self.ends.back().copied().unwrap_or(ByteOffset::zero())
    }
}

impl<A: PartialEq + std::fmt::Debug> AttributeMap<A> {
    /// Updates the map with the fact that the attribute value changes at the
    /// given byte offset.
    ///
    /// The start of the provided range must be after the end of the last range
    /// in the map.
    pub fn push_attribute_change(&mut self, range: RangeFrom<ByteOffset>, value: A) {
        if value == self.tail_value {
            return;
        }

        let prev_tail_value = std::mem::replace(&mut self.tail_value, value);

        if range.start == ByteOffset::zero() {
            debug_assert!(self.ends.is_empty());
        } else {
            debug_assert!(
                range.start > self.last_end_offset(),
                "cannot push attribute change starting at {} when last end offset is {}.  attribute map: {:?}",
                range.start,
                self.last_end_offset(),
                self,
            );
            // After a truncation that cut at the end of a range, the old tail
            // covers nothing and leaves no range behind.
            if self.ends.back() != Some(&(range.start - 1)) {
                self.ends.push_back(range.start - 1);
                self.values.push_back(prev_tail_value);
            }
        }
    }
}

impl<A> GetSize for AttributeMap<A> {
    fn get_heap_size(&self) -> usize {
        // The values are small `Copy` types that own nothing on the heap
        self.ends.capacity() * std::mem::size_of::<ByteOffset>()
            + self.values.capacity() * std::mem::size_of::<A>()
    }
}

impl<A: Copy> AttributeMap<A> {
    /// Returns an iterator over per-byte attribute values starting at the
    /// given byte offset.
    pub fn iter_from(&self, start_offset: ByteOffset) -> impl Iterator<Item = A> + '_ {
        Iter::new(self, start_offset)
    }

    /// Returns the tail (current) value of the given attribute.
    pub fn tail(&self) -> A {
        self.tail_value
    }
}

/// An iterator over an attribute map.
struct Iter<'a, A> {
    cur_offset: ByteOffset,
    cur_range: (ByteOffset, A),
    map: &'a AttributeMap<A>,
    /// The index of the range after `cur_range`.
    next_index: usize,
}

impl<'a, A: Copy> Iter<'a, A> {
    fn new(map: &'a AttributeMap<A>, start_offset: ByteOffset) -> Self {
        let mut iter = Self {
            cur_offset: start_offset,
            cur_range: (ByteOffset::zero(), map.tail_value),
            map,
            next_index: map.index_of_range_containing(start_offset),
        };
        iter.cur_range = iter.next_range();
        iter
    }

    /// Returns the end point and value for the next range.
    fn next_range(&mut self) -> (ByteOffset, A) {
        let Some(end) = self.map.ends.get(self.next_index) else {
            // If there are no more ranges in the map, return an "open" range
            // with the tail attribute value.
            return (ByteOffset::from(usize::MAX), self.map.tail_value);
        };
        let range = (*end, self.map.values[self.next_index]);
        self.next_index += 1;
        range
    }
}

impl<A> Iterator for Iter<'_, A>
where
    A: Copy,
{
    type Item = A;

    fn next(&mut self) -> Option<Self::Item> {
        self.nth(0)
    }

    fn nth(&mut self, n: usize) -> Option<Self::Item> {
        // Skip over the next n items.
        self.cur_offset += n;
        // While the offset of the next item is outside the current range, get
        // the next range from the map.
        while self.cur_offset > self.cur_range.0 {
            self.cur_range = self.next_range();
        }

        // Get the value and advance the iterator by one, in preparation for
        // the next call.
        let val = self.cur_range.1;
        self.cur_offset += 1;
        Some(val)
    }
}

#[cfg(test)]
#[path = "attribute_map_tests.rs"]
mod tests;
