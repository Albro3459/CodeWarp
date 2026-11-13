// The code in this file is adapted from the alacritty_terminal crate under the
// Apache license; see: crates/warp_terminal/src/model/LICENSE-ALACRITTY.

//! Defines the Row type which makes up lines in the grid.
use std::cmp::{max, min};
use std::ops::{Index, IndexMut, Range, RangeFrom, RangeFull, RangeTo, RangeToInclusive};
use std::slice;
use std::sync::{Mutex, PoisonError};

use serde::ser::SerializeStruct;
use serde::{Deserialize, Serialize, Serializer};

use crate::model::ansi::Color;
use crate::model::grid::cell::{Cell, ResetDiscriminant};

/// A row in the grid.
///
/// A new row holds no cells. Its cells read as the default cell and are
/// allocated on the first write, so the blank rows of a grid the size of the
/// screen cost next to nothing.
#[derive(Deserialize, Default, Clone, Debug)]
#[serde(from = "SerializedRow")]
pub struct Row {
    inner: Vec<Cell>,

    /// Maximum number of occupied entries.
    ///
    /// This is the upper bound on the number of elements in the row, which have been modified
    /// since the last reset. All cells after this point are guaranteed to be equal.
    ///
    /// TODO(visibility): This should be changed to `pub(crate)` when possible.
    pub occ: usize,

    /// Number of columns of a row whose cells are not allocated yet. It is 0
    /// once the row has cells, and `inner` is empty while it is not.
    blank_len: usize,
}

/// The form rows are serialized in, the same as before rows could be blank
#[derive(Deserialize)]
#[serde(rename = "Row")]
struct SerializedRow {
    inner: Vec<Cell>,
    occ: usize,
}

impl From<SerializedRow> for Row {
    fn from(row: SerializedRow) -> Row {
        Row::from_vec(row.inner, row.occ)
    }
}

impl Serialize for Row {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut row = serializer.serialize_struct("Row", 2)?;
        row.serialize_field("inner", &self[..])?;
        row.serialize_field("occ", &self.occ)?;
        row.end()
    }
}

impl PartialEq for Row {
    fn eq(&self, other: &Self) -> bool {
        self[..] == other[..]
    }
}

/// The cell that reads of a blank row return
static BLANK_CELL: Cell = Cell::DEFAULT;

/// Default cells that slices of blank rows borrow from.
///
/// It grows to the widest blank row read as a slice. The buffers it outgrows
/// are leaked, which is bounded because each one at least doubles.
fn blank_cells(len: usize) -> &'static [Cell] {
    static WIDEST: Mutex<&'static [Cell]> = Mutex::new(&[]);

    let mut widest = WIDEST.lock().unwrap_or_else(PoisonError::into_inner);
    if widest.len() < len {
        *widest = Vec::leak(vec![Cell::default(); len.next_power_of_two()]);
    }
    &widest[..len]
}

impl Row {
    /// Create a new terminal row.
    pub fn new(usizes: usize) -> Row {
        debug_assert!(usizes >= 1);

        Row {
            inner: Vec::new(),
            occ: 0,
            blank_len: usizes,
        }
    }

    /// Allocate the cells of a blank row before it is written to
    #[inline]
    fn materialize(&mut self) {
        if self.blank_len != 0 {
            self.allocate_cells();
        }
    }

    // Kept out of line so writes to rows that have cells stay small
    #[cold]
    #[inline(never)]
    fn allocate_cells(&mut self) {
        if self.blank_len == 0 {
            return;
        }
        let mut inner = Vec::with_capacity(self.blank_len);
        inner.resize_with(self.blank_len, Cell::default);
        self.inner = inner;
        self.blank_len = 0;
    }

    /// The cells of the row, which borrow shared default cells while it is blank
    #[inline]
    fn cells(&self) -> &[Cell] {
        if self.blank_len == 0 {
            &self.inner
        } else {
            blank_cells(self.blank_len)
        }
    }

    /// The cells of the row for writing, allocated first if it is blank
    #[inline]
    fn cells_mut(&mut self) -> &mut [Cell] {
        self.materialize();
        &mut self.inner
    }

    /// Increase the number of usizes in the row.
    #[inline]
    pub fn grow(&mut self, cols: usize) {
        if self.blank_len != 0 {
            self.blank_len = max(self.blank_len, cols);
            return;
        }
        if self.inner.len() >= cols {
            return;
        }

        self.inner.resize_with(cols, Cell::default);
    }

    /// Reduce the number of usizes in the row.
    ///
    /// This will return all non-empty cells that were removed.
    pub fn shrink(&mut self, cols: usize) -> Option<Vec<Cell>> {
        if self.blank_len != 0 {
            self.blank_len = min(self.blank_len, cols);
            self.occ = min(self.occ, cols);
            return None;
        }
        if self.inner.len() <= cols {
            return None;
        }

        // Split off cells for a new row.
        let mut new_row = self.inner.split_off(cols);
        let index = new_row
            .iter()
            // NOTE: We do NOT want to treat the "end of prompt" cell as empty in this case - we
            // want to preserve the marker in the Cell's `extra` field and carry it over for the row shrinking
            // in the context of a resize.
            .rposition(|c| !c.is_empty() || c.is_end_of_prompt())
            .map(|i| i + 1)
            .unwrap_or(0);
        new_row.truncate(index);

        self.occ = min(self.occ, cols);

        if new_row.is_empty() {
            None
        } else {
            Some(new_row)
        }
    }

    /// Truncate row to desired number of columns.
    pub fn truncate(&mut self, cols: usize) {
        if self.blank_len != 0 {
            self.blank_len = min(self.blank_len, cols);
        }
        self.inner.truncate(cols);
    }

    /// Reset all cells in the row to the `template` cell.
    #[inline]
    pub fn reset(&mut self, template: &Cell) {
        // A blank row stays blank unless the template has a background to fill in
        if self.blank_len != 0 {
            if template.discriminant() == BLANK_CELL.discriminant() {
                self.occ = 0;
                return;
            }
            self.materialize();
        }

        debug_assert!(!self.inner.is_empty());

        // Mark all cells as dirty if template cell changed.
        let len = self.inner.len();
        if self.inner[len - 1].discriminant() != template.discriminant() {
            self.occ = len;
        }

        // Reset every dirty cell in the row.
        for item in &mut self.inner[0..self.occ] {
            item.reset(template);
        }

        self.occ = 0;
    }

    /// Set the cells in `range` to empty cells with the background `bg`.
    ///
    /// A blank row stays blank when `bg` is the default background, because
    /// its cells already read as that.
    #[inline]
    pub(crate) fn clear<R>(&mut self, range: R, bg: Color)
    where
        Row: IndexMut<R, Output = [Cell]>,
    {
        if self.blank_len != 0 && bg == BLANK_CELL.bg {
            return;
        }
        for cell in &mut self[range] {
            *cell = bg.into();
        }
    }

    pub fn get(&self, index: usize) -> Option<&Cell> {
        if index < self.len() {
            Some(&self[index])
        } else {
            None
        }
    }

    pub fn get_mut(&mut self, index: usize) -> Option<&mut Cell> {
        if index < self.len() {
            Some(&mut self[index])
        } else {
            None
        }
    }

    /// Blank rows count as nothing because they have no cells allocated
    pub fn estimated_heap_usage_bytes(&self) -> usize {
        self.inner.capacity() * std::mem::size_of::<Cell>()
    }

    pub fn estimated_memory_usage_bytes(&self) -> usize {
        // size of struct on the stack
        std::mem::size_of::<Self>()
            // size of heap-allocated data in self.inner
            + self.estimated_heap_usage_bytes()
    }
}

#[allow(clippy::len_without_is_empty)]
impl Row {
    #[inline]
    pub fn from_vec(vec: Vec<Cell>, occ: usize) -> Row {
        Row {
            inner: vec,
            occ,
            blank_len: 0,
        }
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.inner.len() + self.blank_len
    }

    #[inline]
    pub fn last(&self) -> Option<&Cell> {
        if self.blank_len != 0 {
            return Some(&BLANK_CELL);
        }
        self.inner.last()
    }

    #[inline]
    pub fn last_mut(&mut self) -> Option<&mut Cell> {
        self.materialize();
        self.occ = self.inner.len();
        self.inner.last_mut()
    }

    #[inline]
    pub fn append(&mut self, vec: &mut Vec<Cell>) {
        self.materialize();
        self.occ += vec.len();
        self.inner.append(vec);
    }

    #[inline]
    pub fn append_front(&mut self, mut vec: Vec<Cell>) {
        self.materialize();
        self.occ += vec.len();

        vec.append(&mut self.inner);
        self.inner = vec;
    }

    /// Check if all cells in the row are empty.
    #[inline]
    pub fn is_clear(&self) -> bool {
        self.blank_len != 0 || self.inner.iter().all(Cell::is_empty)
    }

    /// Returns `true` if no cells in the row contain an end of prompt marker
    /// and `false` otherwise.
    #[inline]
    pub fn has_no_end_of_prompt_marker(&self) -> bool {
        self.blank_len != 0 || self.inner.iter().all(|cell| !Cell::is_end_of_prompt(cell))
    }

    #[inline]
    pub fn front_split_off(&mut self, at: usize) -> Vec<Cell> {
        self.materialize();
        self.occ = self.occ.saturating_sub(at);

        let mut split = self.inner.split_off(at);
        std::mem::swap(&mut split, &mut self.inner);
        split
    }

    /// Returns the set of cells that have been dirtied since the row was last
    /// reset.
    ///
    /// This is guaranteed to return all cells that contain content that should
    /// be rendered, but may also return some additional cells after the last
    /// actually-relevant cell.
    ///
    /// This returns a slice instead of an [`Iterator`] as a small performance
    /// optimization.
    pub(crate) fn dirty_cells(&self) -> &[Cell] {
        // A blank row can have a nonzero `occ` because callers may set it directly.
        &self.inner[0..min(self.occ, self.inner.len())]
    }
}

impl<'a> IntoIterator for &'a mut Row {
    type Item = &'a mut Cell;
    type IntoIter = slice::IterMut<'a, Cell>;

    #[inline]
    fn into_iter(self) -> slice::IterMut<'a, Cell> {
        self.materialize();
        self.occ = self.len();
        self.inner.iter_mut()
    }
}

impl Index<usize> for Row {
    type Output = Cell;

    #[inline]
    fn index(&self, index: usize) -> &Cell {
        match self.inner.get(index) {
            Some(cell) => cell,
            None if index < self.blank_len => &BLANK_CELL,
            None => out_of_range(index, self.len()),
        }
    }
}

#[cold]
#[inline(never)]
fn out_of_range(index: usize, len: usize) -> ! {
    panic!("index {index} out of range for row of length {len}")
}

impl IndexMut<usize> for Row {
    #[inline]
    fn index_mut(&mut self, index: usize) -> &mut Cell {
        self.occ = max(self.occ, index + 1);
        // One compare on the path every written character takes. It also
        // stands in for the bounds check.
        if index < self.inner.len() {
            return &mut self.inner[index];
        }
        self.allocate_cells();
        &mut self.inner[index]
    }
}

impl Index<Range<usize>> for Row {
    type Output = [Cell];

    #[inline]
    fn index(&self, index: Range<usize>) -> &[Cell] {
        &self.cells()[(index.start)..(index.end)]
    }
}

impl IndexMut<Range<usize>> for Row {
    #[inline]
    fn index_mut(&mut self, index: Range<usize>) -> &mut [Cell] {
        self.occ = max(self.occ, index.end);
        &mut self.cells_mut()[(index.start)..(index.end)]
    }
}

impl Index<RangeTo<usize>> for Row {
    type Output = [Cell];

    #[inline]
    fn index(&self, index: RangeTo<usize>) -> &[Cell] {
        &self.cells()[..(index.end)]
    }
}

impl IndexMut<RangeTo<usize>> for Row {
    #[inline]
    fn index_mut(&mut self, index: RangeTo<usize>) -> &mut [Cell] {
        self.occ = max(self.occ, index.end);
        &mut self.cells_mut()[..(index.end)]
    }
}

impl Index<RangeFrom<usize>> for Row {
    type Output = [Cell];

    #[inline]
    fn index(&self, index: RangeFrom<usize>) -> &[Cell] {
        &self.cells()[(index.start)..]
    }
}

impl IndexMut<RangeFrom<usize>> for Row {
    #[inline]
    fn index_mut(&mut self, index: RangeFrom<usize>) -> &mut [Cell] {
        self.occ = self.len();
        &mut self.cells_mut()[(index.start)..]
    }
}

impl Index<RangeFull> for Row {
    type Output = [Cell];

    #[inline]
    fn index(&self, _: RangeFull) -> &[Cell] {
        self.cells()
    }
}

impl IndexMut<RangeFull> for Row {
    #[inline]
    fn index_mut(&mut self, _: RangeFull) -> &mut [Cell] {
        self.occ = self.len();
        self.cells_mut()
    }
}

impl Index<RangeToInclusive<usize>> for Row {
    type Output = [Cell];

    #[inline]
    fn index(&self, index: RangeToInclusive<usize>) -> &[Cell] {
        &self.cells()[..=(index.end)]
    }
}

impl IndexMut<RangeToInclusive<usize>> for Row {
    #[inline]
    fn index_mut(&mut self, index: RangeToInclusive<usize>) -> &mut [Cell] {
        self.occ = max(self.occ, index.end + 1);
        &mut self.cells_mut()[..=(index.end)]
    }
}
