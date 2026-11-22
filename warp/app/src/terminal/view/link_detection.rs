use std::ops::Deref;

use serde::{Serialize, Serializer};
use warpui::ViewContext;
use warpui::platform::Cursor;

use crate::terminal::TerminalModel;
use crate::terminal::model::RespectObfuscatedSecrets;
use crate::terminal::model::grid::grid_handler::Link;
use crate::terminal::model::index::Point;
use crate::terminal::model::terminal_model::{WithinBlock, WithinModel};

cfg_if::cfg_if! {
    if #[cfg(feature = "file_links")] {
        use crate::{
            terminal::model::grid::grid_handler,
            util::file_link::{FileLink, RemoteFileHost},
        };
        use std::path::PathBuf;
        use unicode_general_category::{get_general_category, GeneralCategory};
        use unicode_width::UnicodeWidthChar;
        use warp_util::path::CleanPathResult;
        use warp_util::path::LineAndColumnArg;
    }
}

#[cfg(all(feature = "file_links", any(test, not(feature = "local_fs"))))]
use {
    crate::terminal::model::block::Block,
    crate::terminal::model::session::{IsSSHWrapperSession, Session, Sessions},
    crate::terminal::ssh::util::SshWarpifyCommand,
    itertools::Itertools,
    std::{
        collections::{HashSet, VecDeque},
        sync::Arc,
    },
};

cfg_if::cfg_if! {
    if #[cfg(feature = "local_fs")] {
        use crate::{
            util::file::{absolute_path_if_valid, ShellPathType},
            util::openable_file_type::FileTarget,
        };
        use warp_errors::report_error;
        use crate::terminal::ShellLaunchData;
    }
}

use super::{FindLinkArg, TerminalEditor};

// "a/" and "b/" are prefixes specific to Git Diff
#[cfg(feature = "file_links")]
const PREFIXES_TO_REMOVE: [&str; 2] = ["a/", "b/"];

/// "@" is a suffix that can be added to symlinks. It appears in Git Bash's default configuration
/// for `ls`.
#[cfg(feature = "file_links")]
const SUFFIXES_TO_REMOVE: [&str; 1] = ["@"];

#[cfg(feature = "file_links")]
struct TrimmedSentencePunctuation<'a> {
    path: &'a str,
    removed_width: usize,
}

#[cfg(feature = "file_links")]
fn is_trailing_sentence_punctuation(c: char) -> bool {
    if c == '.' {
        return true;
    }
    if c.is_ascii() {
        return false;
    }
    matches!(
        get_general_category(c),
        GeneralCategory::ClosePunctuation
            | GeneralCategory::FinalPunctuation
            | GeneralCategory::OtherPunctuation
    )
}

/// Strips trailing sentence punctuation from a captured path token when the
/// punctuation is prose around the path rather than a meaningful path component.
///
/// File paths written at the end of a sentence frequently capture the trailing
/// punctuation (e.g. `notes/README.md.` or `notes/README.md，`). On Windows the
/// NT path normalizer silently strips a trailing `.` during path resolution, so
/// without trimming, the captured token keeps the period in both the highlight
/// range and the file extension, defeating extension-based classification (e.g.
/// opening markdown in the viewer instead of as raw text).
///
/// Returns `None` when there is no trailing sentence punctuation, or when a
/// trailing period is part of a `.`/`..` path component (e.g. `.`, `..`, `foo/.`,
/// `foo/..`), which are legitimate path segments and must be preserved.
#[cfg(feature = "file_links")]
fn path_without_trailing_sentence_punctuation(
    path: &str,
) -> Option<TrimmedSentencePunctuation<'_>> {
    let mut trimmed = path;
    let mut removed_width = 0;

    while let Some(c) = trimmed.chars().next_back() {
        if !is_trailing_sentence_punctuation(c) {
            break;
        }

        let new_trimmed = trimmed.strip_suffix(c)?;
        if new_trimmed.is_empty() {
            break;
        }

        if c == '.' {
            match new_trimmed.chars().next_back() {
                // Empty (`.`) or a dot/separator immediately before the trailing
                // `.` means the period is a real path component (`..`, `foo/.`,
                // `foo\.`), not sentence punctuation.
                None | Some('.') | Some('/') | Some('\\') => break,
                _ => {}
            }
        }

        trimmed = new_trimmed;
        removed_width += UnicodeWidthChar::width(c).unwrap_or(1);
    }

    (removed_width > 0).then_some(TrimmedSentencePunctuation {
        path: trimmed,
        removed_width,
    })
}

/// Highlighted link within a terminal model grid.
#[derive(Debug, Clone)]
pub enum GridHighlightedLink {
    Url(WithinModel<Link>),
    #[cfg(feature = "file_links")]
    File(WithinModel<FileLink>),
    /// OSC 8 hyperlink span. Carries the URI directly because — unlike `Url`
    /// — it isn't recoverable from the cell text.
    Hyperlink {
        link: WithinModel<Link>,
        uri: String,
    },
}

impl GridHighlightedLink {
    pub fn contains(&self, position: &WithinModel<Point>) -> bool {
        match self {
            GridHighlightedLink::Url(url) => url.contains(position),
            #[cfg(feature = "file_links")]
            GridHighlightedLink::File(file_link) => file_link.contains(position),
            GridHighlightedLink::Hyperlink { link, .. } => link.contains(position),
        }
    }

    pub fn tooltip_text(&self) -> &'static str {
        match &self {
            #[cfg(feature = "file_links")]
            GridHighlightedLink::File(file_link) if file_link.get_inner().is_dir => "Open folder",
            #[cfg(feature = "file_links")]
            GridHighlightedLink::File(_) => "Open file",
            GridHighlightedLink::Url(_) => "Open link",
            GridHighlightedLink::Hyperlink { .. } => "Open link",
        }
    }
}

impl Serialize for GridHighlightedLink {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match &self {
            GridHighlightedLink::Url(_) => {
                serializer.serialize_unit_variant("HighlightedLink", 0, "Url")
            }
            #[cfg(feature = "file_links")]
            GridHighlightedLink::File(_) => {
                serializer.serialize_unit_variant("HighlightedLink", 1, "File")
            }
            GridHighlightedLink::Hyperlink { .. } => {
                serializer.serialize_unit_variant("HighlightedLink", 2, "Hyperlink")
            }
        }
    }
}

impl TryFrom<GridHighlightedLink> for Link {
    type Error = anyhow::Error;

    fn try_from(value: GridHighlightedLink) -> Result<Self, Self::Error> {
        match value {
            GridHighlightedLink::Url(WithinModel::AltScreen(url)) => Ok(url),
            #[cfg(feature = "file_links")]
            GridHighlightedLink::File(WithinModel::AltScreen(file_link)) => Ok(file_link.link),
            GridHighlightedLink::Hyperlink {
                link: WithinModel::AltScreen(link),
                ..
            } => Ok(link),
            _ => Err(anyhow::anyhow!(
                "HighlightedLink is not within the alt screen"
            )),
        }
    }
}

impl TryFrom<GridHighlightedLink> for WithinBlock<Link> {
    type Error = anyhow::Error;

    fn try_from(value: GridHighlightedLink) -> Result<Self, Self::Error> {
        match value {
            GridHighlightedLink::Url(WithinModel::BlockList(url)) => Ok(url),
            #[cfg(feature = "file_links")]
            GridHighlightedLink::File(WithinModel::BlockList(file_link)) => {
                Ok(file_link.map(|file_link| file_link.link))
            }
            GridHighlightedLink::Hyperlink {
                link: WithinModel::BlockList(link),
                ..
            } => Ok(link),
            _ => Err(anyhow::anyhow!(
                "HighlightedLink is not within the block list"
            )),
        }
    }
}

/// The highlighted_link state is synced with both the BlockList and AltScreen so that they can
/// use the highlighted_link to override the normal smart-selection behavior. The
/// highlighted_link can, for example, verify that a file path actually exists on disk, and
/// include file paths with spaces. Smart-select can do neither of those things.
/// Since this value must be kept in sync, we need to prevent any mutation of the value outside
/// of this wrapper.
#[derive(Debug, Default)]
pub struct HighlightedLinkOption {
    inner: Option<GridHighlightedLink>,
    /// True if the underlying content has changed such that the link may no longer be valid.
    invalidated: bool,
}

#[derive(Clone, Debug)]
pub enum RichContentLink {
    Url(String),
    #[cfg(feature = "local_fs")]
    FilePath {
        absolute_path: PathBuf,
        line_and_column_num: Option<LineAndColumnArg>,
        target_override: Option<FileTarget>,
    },
}

impl RichContentLink {
    pub fn tooltip_text(&self) -> &'static str {
        match &self {
            #[cfg(feature = "local_fs")]
            RichContentLink::FilePath { absolute_path, .. } if absolute_path.is_dir() => {
                "Open folder"
            }
            #[cfg(feature = "local_fs")]
            RichContentLink::FilePath { .. } => "Open file",
            RichContentLink::Url(_) => "Open link",
        }
    }
}

#[derive(Clone, Debug)]
pub struct RichContentLinkTooltipInfo {
    pub link: RichContentLink,
    pub position_id: String,
}

impl HighlightedLinkOption {
    /// Assigns the inner value and syncs it with the BlockList and AltScreen
    pub fn set(&mut self, link: GridHighlightedLink, model: &mut TerminalModel) {
        match &link {
            GridHighlightedLink::Url(within_model) => match within_model {
                WithinModel::BlockList(within_block) => {
                    let point_range = WithinBlock::new(
                        within_block.inner.range.clone(),
                        within_block.block_index,
                        within_block.grid,
                    );
                    model
                        .block_list_mut()
                        .set_smart_select_override(point_range);
                }
                WithinModel::AltScreen(link) => {
                    model
                        .alt_screen_mut()
                        .set_smart_select_override(link.range.clone());
                }
            },
            #[cfg(feature = "file_links")]
            GridHighlightedLink::File(within_model) => match within_model {
                WithinModel::BlockList(within_block) => {
                    let point_range = WithinBlock::new(
                        within_block.inner.link.range.clone(),
                        within_block.block_index,
                        within_block.grid,
                    );
                    model
                        .block_list_mut()
                        .set_smart_select_override(point_range);
                }
                WithinModel::AltScreen(file_link) => {
                    model
                        .alt_screen_mut()
                        .set_smart_select_override(file_link.link.range.clone());
                }
            },
            GridHighlightedLink::Hyperlink {
                link: within_model, ..
            } => match within_model {
                WithinModel::BlockList(within_block) => {
                    let point_range = WithinBlock::new(
                        within_block.inner.range.clone(),
                        within_block.block_index,
                        within_block.grid,
                    );
                    model
                        .block_list_mut()
                        .set_smart_select_override(point_range);
                }
                WithinModel::AltScreen(link) => {
                    model
                        .alt_screen_mut()
                        .set_smart_select_override(link.range.clone());
                }
            },
        }
        self.inner = Some(link);
    }

    /// Wrapper method for Option::take that also keeps the derived state in the BlockList and
    /// AltScreen in sync
    pub fn take(&mut self, model: &mut TerminalModel) -> Option<GridHighlightedLink> {
        model.block_list_mut().clear_smart_select_override();
        model.alt_screen_mut().clear_smart_select_override();
        self.invalidated = false;
        self.inner.take()
    }

    pub fn invalidate(&mut self) {
        self.invalidated = true;
    }

    pub fn is_invalidated(&self) -> bool {
        self.invalidated
    }

    pub fn clone_inner(&self) -> Option<GridHighlightedLink> {
        self.inner.clone()
    }
}

impl Deref for HighlightedLinkOption {
    type Target = Option<GridHighlightedLink>;

    fn deref(&self) -> &Self::Target {
        &self.inner
    }
}

impl super::TerminalView {
    pub(super) fn maybe_link_hover(
        &mut self,
        position: &Option<WithinModel<Point>>,
        from_editor: TerminalEditor,
        ctx: &mut ViewContext<Self>,
    ) {
        // Do not highlight the url while selecting text or blocks, or if the window is not active.
        if self.terminal_is_selecting(&self.model.lock(), ctx)
            || self.is_navigated_away_from_window(ctx)
        {
            if self.highlighted_link.take(&mut self.model.lock()).is_some() {
                ctx.reset_cursor();
                ctx.notify();
            }
            return;
        }

        // If the mouse isn't in the terminal view, we're not hovering any link.
        let Some(position) = position else {
            if self.highlighted_link.take(&mut self.model.lock()).is_some() {
                ctx.reset_cursor();
                // Clear last_hover_fragment_boundary when mouse is out of block bounds.
                self.last_hover_fragment_boundary = None;
                ctx.notify();
            }
            return;
        };

        // If the mouse is still on top of the previous highlighted link and that link is
        // still valid, we can keep highlighting it.
        if let Some(link) = self.highlighted_link.as_ref()
            && link.contains(position)
            && !self.highlighted_link.is_invalidated()
        {
            // If already hovering on a highlighted link, return.
            return;
        }

        // Updating the cursor shape repeatedly can cause flashing, so we only set it once, and only
        // when necessary.
        let mut new_cursor_shape = None;

        // If a link is highlighted and it's invalidated or we're not hovering it, remove that
        // hover and look for a new one.
        if self.highlighted_link.is_some() {
            // Remove the current highlighted link because we are no longer
            // hovering over it.
            self.highlighted_link.take(&mut self.model.lock());
            new_cursor_shape = Some(Cursor::Arrow);
        }

        let (hyperlink_at_point, url_at_point, new_fragment_boundary) = {
            let model = self.model.lock();
            // OSC 8 wins over auto-detected URLs on the same cell, so check for
            // a hyperlink first and only run the urlocator scan when no OSC 8
            // span covers `position`.
            let hyperlink_at_point = model.hyperlink_at_point(position);
            let url_at_point = if hyperlink_at_point.is_none() {
                model.url_at_point(position)
            } else {
                None
            };
            (
                hyperlink_at_point,
                url_at_point,
                model.fragment_boundary_at_point(position),
            )
        };

        match (
            hyperlink_at_point,
            url_at_point,
            &self.last_hover_fragment_boundary,
        ) {
            (Some((link, uri)), _, _) => {
                self.highlighted_link.set(
                    GridHighlightedLink::Hyperlink { link, uri },
                    &mut self.model.lock(),
                );
                new_cursor_shape = Some(Cursor::PointingHand);
            }
            (None, Some(url), _) => {
                self.highlighted_link
                    .set(GridHighlightedLink::Url(url), &mut self.model.lock());
                new_cursor_shape = Some(Cursor::PointingHand);
            }
            // Only scan for links if the mouse hovered on a new word.
            (_, _, Some(last_hover_fragment_boundary))
                if !last_hover_fragment_boundary.contains(position) =>
            {
                // Use try_send to return an error directly when the channel is full
                // instead of blocking main thread.
                let _ = self.find_link_tx.try_send(FindLinkArg {
                    position: *position,
                    from_editor,
                });
            }
            // If there's no last hover fragment boundary, we scan for links.
            (_, _, None) => {
                let _ = self.find_link_tx.try_send(FindLinkArg {
                    position: *position,
                    from_editor,
                });
            }
            _ => (),
        };

        if let Some(new_cursor_shape) = new_cursor_shape {
            ctx.set_cursor_shape(new_cursor_shape);
            ctx.notify();
        }

        self.last_hover_fragment_boundary = Some(new_fragment_boundary);
    }

    #[cfg_attr(not(feature = "file_links"), allow(unused_variables))]
    pub(super) fn handle_find_link(
        &mut self,
        find_link_arg: FindLinkArg,
        ctx: &mut ViewContext<Self>,
    ) {
        let FindLinkArg {
            position,
            from_editor,
        } = find_link_arg;

        // Already highlighted the hovered link, returning.
        if self
            .highlighted_link
            .as_ref()
            .is_some_and(|url| url.contains(&position))
        {
            #[cfg_attr(not(feature = "file_links"), allow(clippy::needless_return))]
            return;
        }

        #[cfg(feature = "file_links")]
        self.scan_for_file_path(position, from_editor, ctx);
    }

    pub(super) fn open_highlighted_link(
        &mut self,
        link: &GridHighlightedLink,
        ctx: &mut ViewContext<Self>,
    ) {
        self.dismiss_tooltips(ctx);
        ctx.focus(&self.input);
        ctx.notify();

        match link {
            #[cfg(feature = "file_links")]
            GridHighlightedLink::File(link) => self.open_file_link(link.get_inner(), ctx),
            GridHighlightedLink::Url(url) => {
                let uri = self
                    .model
                    .lock()
                    .link_at_range(url, RespectObfuscatedSecrets::No);
                ctx.open_url(&uri);
            }
            GridHighlightedLink::Hyperlink { uri, .. } => {
                self.open_hyperlink_uri(uri, ctx);
            }
        };
    }

    pub(super) fn open_rich_content_link(
        &mut self,
        link: &RichContentLink,
        ctx: &mut ViewContext<Self>,
    ) {
        self.dismiss_tooltips(ctx);
        ctx.focus(&self.input);
        ctx.notify();

        match link {
            #[cfg(feature = "local_fs")]
            RichContentLink::FilePath {
                absolute_path,
                line_and_column_num,
                target_override,
            } => {
                if let Some(target_override) = target_override {
                    self.open_file_path_with_target(
                        absolute_path.clone(),
                        target_override.clone(),
                        *line_and_column_num,
                        ctx,
                    );
                } else {
                    self.open_file_path(absolute_path.clone(), *line_and_column_num, ctx);
                }
            }
            RichContentLink::Url(url) => {
                ctx.open_url(url);
            }
        };
    }
}

/// Where the paths in a block are: the folder relative paths start from, and the machine when
/// it isn't this one.
#[cfg(feature = "file_links")]
struct FileLinkScope {
    cwd: String,
    #[cfg(not(feature = "local_fs"))]
    remote: Option<RemoteFileHost>,
}

/// A path to check for a possible file link, with the grid range it would highlight.
#[cfg(feature = "file_links")]
struct PathCandidate {
    path: CleanPathResult,
    range: std::ops::RangeInclusive<Point>,
    /// Index into the possible paths the candidate came from.
    possible_path_index: usize,
}

// Detecting file paths in terminal output. Natively the paths are checked on the local file
// system; on the web (remote_tty) the host app checks them.
#[cfg(feature = "file_links")]
impl super::TerminalView {
    /// Scans the terminal model at the given position to see if it is
    /// contained within a path that should be linkified.
    fn scan_for_file_path(
        &mut self,
        position: WithinModel<Point>,
        from_editor: TerminalEditor,
        ctx: &mut ViewContext<Self>,
    ) {
        match self.file_link_scope(position, ctx) {
            // Check if we are hovering on any file path. Don't scan for file path
            // if user is hovering from an editor like vim or nano.
            Some(scope) if matches!(from_editor, TerminalEditor::No) => {
                let possible_paths: Vec<_> = self
                    .model
                    .lock()
                    .possible_file_paths_at_point(position)
                    .collect();
                let max_columns = self.size_info.columns;
                let candidates = Self::path_candidates(&possible_paths, max_columns);
                self.validate_path_candidates(scope, possible_paths, candidates, ctx);
            }
            _ if self.highlighted_link.take(&mut self.model.lock()).is_some() => {
                ctx.reset_cursor();
                ctx.notify();
            }
            _ => (),
        };
    }

    /// The directory relative paths at `position` are relative to.
    #[cfg(feature = "local_fs")]
    fn file_link_scope(
        &self,
        position: WithinModel<Point>,
        ctx: &mut ViewContext<Self>,
    ) -> Option<FileLinkScope> {
        // For AltScreen we scan for relative path with the current working directory.
        // For BlockList we scan for relative path with the pwd of the hovered block.
        let cwd = match position {
            WithinModel::AltScreen(_) => self.pwd_if_local(ctx),
            WithinModel::BlockList(inner) => self
                .model
                .lock()
                .block_list()
                .block_at(inner.block_index)
                .filter(|block| !self.is_block_considered_remote(block.session_id(), None, ctx)) // Don't scan for file links if the block is on remote sessions
                .and_then(|block| block.pwd().map(String::from)),
        }?;
        Some(FileLinkScope { cwd })
    }

    /// The directory relative paths at `position` are relative to, and their machine. Every
    /// session counts as remote over the remote PTY, so this compares hostnames instead. Blocks
    /// from a session Warp's SSH wrapper started on this machine link through its SSH connection,
    /// and blocks from other remote sessions, like containers, get no file links. In the
    /// terminal-only build, blocks running SSH commands also get no file links.
    #[cfg(not(feature = "local_fs"))]
    fn file_link_scope(
        &self,
        position: WithinModel<Point>,
        ctx: &mut ViewContext<Self>,
    ) -> Option<FileLinkScope> {
        let model = self.model.lock();
        let block_list = model.block_list();
        let block = match position {
            WithinModel::AltScreen(_) => Some(block_list.active_block()),
            WithinModel::BlockList(inner) => block_list.block_at(inner.block_index),
        }?;
        let terminal_only = cfg!(feature = "terminal_only");
        if !Self::block_allows_file_links(block, terminal_only) {
            return None;
        }
        let sessions = self.sessions.as_ref(ctx);
        let block_session = block.session_id().and_then(|id| sessions.get(id));
        // A restored block keeps its host, but its session may never be registered again
        let hostname = block
            .shell_host()
            .map(|host| host.hostname)
            .or_else(|| Some(block_session.as_ref()?.hostname().to_owned()));
        // Between commands the prompt's block has no session yet, and the block's own session
        // leads up to the same first session
        let active_session = block_list
            .active_block()
            .session_id()
            .and_then(|id| sessions.get(id))
            .or_else(|| block_session.clone());
        let remote = Self::file_link_remote_host(
            hostname.as_deref(),
            block_session,
            active_session,
            sessions,
            terminal_only,
        )?;
        Some(FileLinkScope {
            cwd: block.pwd()?.to_owned(),
            remote,
        })
    }

    /// Returns `Some(None)` for local files, `Some(Some(host))` for files over SSH,
    /// or `None` when file links are unavailable
    #[cfg(any(test, not(feature = "local_fs")))]
    pub(super) fn file_link_remote_host(
        hostname: Option<&str>,
        block_session: Option<Arc<Session>>,
        active_session: Option<Arc<Session>>,
        sessions: &Sessions,
        terminal_only: bool,
    ) -> Option<Option<RemoteFileHost>> {
        let Some(hostname) = hostname else {
            return Some(None);
        };
        // SSH to the same hostname still needs the wrapper's socket
        let is_ssh = terminal_only && Self::has_ssh_wrapper(block_session.clone(), sessions);
        if is_ssh
            || active_session
                .is_some_and(|session| Self::is_on_other_host(hostname, session, sessions))
        {
            return Some(Some(Self::remote_file_host(
                hostname,
                block_session?,
                sessions,
                terminal_only,
            )?));
        }
        Some(None)
    }

    #[cfg(any(test, not(feature = "local_fs")))]
    fn block_allows_file_links(block: &Block, terminal_only: bool) -> bool {
        !terminal_only || !Self::is_ssh_file_link_command(&block.command_to_string())
    }

    /// Best effort check for SSH command blocks, which can contain remote paths.
    /// Warp cannot resolve shell aliases or functions here
    #[cfg(any(test, not(feature = "local_fs")))]
    pub(super) fn is_ssh_file_link_command(command: &str) -> bool {
        #[derive(Clone, Copy)]
        enum Quote {
            Single,
            Double,
            AnsiC,
            Backtick,
        }

        let mut start = 0;
        let mut quote = None;
        let mut nested = Vec::new();
        let mut quote_before_backtick = None;
        let mut at_word_start = true;
        let mut chars = command.char_indices().peekable();
        while let Some((offset, ch)) = chars.next() {
            match (quote, ch) {
                (Some(Quote::Backtick), '`') => quote = quote_before_backtick.take(),
                (Some(Quote::Single | Quote::AnsiC), '\'') | (Some(Quote::Double), '"') => {
                    quote = None;
                }
                (Some(Quote::Single), _) => {}
                (_, '\\') => {
                    if chars.next().is_some_and(|(_, next)| next != '\n') {
                        at_word_start = false;
                    }
                }
                (None | Some(Quote::Double), '`') => {
                    quote_before_backtick = quote.replace(Quote::Backtick);
                    at_word_start = false;
                }
                (None | Some(Quote::Double), '$') => {
                    at_word_start = false;
                    match chars.peek().map(|&(_, next)| next) {
                        Some('(') => {
                            chars.next();
                            nested.push((')', quote.take()));
                            at_word_start = true;
                        }
                        Some('{') => {
                            chars.next();
                            nested.push(('}', quote.take()));
                        }
                        Some('\'') if quote.is_none() => {
                            chars.next();
                            quote = Some(Quote::AnsiC);
                        }
                        _ => {}
                    }
                }
                (Some(_), _) => {}
                (None, '\'' | '"') => {
                    quote = Some(if ch == '\'' { Quote::Single } else { Quote::Double });
                    at_word_start = false;
                }
                (None, close) if nested.last().is_some_and(|&(end, _)| end == close) => {
                    quote = nested.pop().and_then(|(_, outer_quote)| outer_quote);
                    at_word_start = false;
                }
                (None, _) if matches!(nested.last(), Some(('}', _))) => {}
                (None, '#') if at_word_start => {
                    while chars.next_if(|(_, next)| *next != '\n').is_some() {}
                }
                (None, '(') => {
                    nested.push((')', None));
                    at_word_start = true;
                }
                (None, '<') if chars.peek().is_some_and(|(_, next)| *next == '<') => {
                    // A here-document can contain arbitrary shell text
                    return Self::is_ssh_simple_command(&command[start..offset]);
                }
                (None, '<' | '>') => {
                    chars.next_if(|(_, next)| matches!(next, '&' | '|'));
                    at_word_start = true;
                }
                (None, '&') if chars.peek().is_some_and(|(_, next)| *next == '>') => {
                    at_word_start = false;
                }
                (None, '&' | '|' | ';' | '\n') if nested.is_empty() => {
                    if Self::is_ssh_simple_command(&command[start..offset]) {
                        return true;
                    }
                    if matches!(ch, '&' | '|') {
                        chars.next_if(|(_, next)| *next == ch || (ch == '|' && *next == '&'));
                    }
                    start = chars.peek().map_or(command.len(), |(index, _)| *index);
                    at_word_start = true;
                }
                (None, _) => at_word_start = ch.is_whitespace(),
            }
        }
        Self::is_ssh_simple_command(&command[start..])
    }

    #[cfg(any(test, not(feature = "local_fs")))]
    fn is_ssh_simple_command(command: &str) -> bool {
        let mut lexer = shlex::Shlex::new(command);
        let mut words: VecDeque<_> = lexer.by_ref().collect();
        if lexer.had_error {
            return false;
        }
        while let Some(word) = words.pop_front() {
            if word.split_once('=').is_some_and(|(name, _)| {
                name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
                    && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
            }) {
                continue;
            }
            let program = word.rsplit('/').next().unwrap_or(&word);
            let (short_values, long_values): (&str, &[&str]) = match program {
                "sudo" => (
                    "ughpCDrtURT",
                    &[
                        "user",
                        "group",
                        "host",
                        "prompt",
                        "close-from",
                        "chdir",
                        "role",
                        "type",
                        "other-user",
                        "chroot",
                        "command-timeout",
                    ],
                ),
                "doas" => ("u", &[]),
                "env" => ("auCPS", &["argv0", "unset", "chdir", "split-string"]),
                "command" | "nohup" => ("", &[]),
                "exec" => ("a", &[]),
                "time" => ("fo", &["format", "output"]),
                "nice" => ("n", &["adjustment"]),
                "timeout" => ("sk", &["signal", "kill-after"]),
                "stdbuf" => ("ioe", &["input", "output", "error"]),
                "sshpass" => ("dfpP", &[]),
                "gcloud" | "eb" | "doctl" => {
                    let command = std::iter::once(program.into())
                        .chain(words.iter().map(|word| shell_words::quote(word)))
                        .join(" ");
                    return SshWarpifyCommand::matches(&command).is_some();
                }
                _ => return Self::is_ssh_program(program),
            };
            while words.front().is_some_and(|word| word.starts_with('-')) {
                let option = words.pop_front().unwrap();
                if option == "--" {
                    break;
                }
                let (takes_value, split_string, attached) = if let Some(option) =
                    option.strip_prefix("--")
                {
                    let (name, attached) = option
                        .split_once('=')
                        .map_or((option, None), |(name, value)| (name, Some(value)));
                    if matches!(name, "help" | "version")
                        || (program == "sudo"
                            && matches!(name, "list" | "edit" | "validate" | "remove-timestamp"))
                    {
                        return false;
                    }
                    (
                        long_values.contains(&name),
                        program == "env" && name == "split-string",
                        attached,
                    )
                } else {
                    let flags = &option[1..];
                    let mut value_flag = None;
                    for (index, flag) in flags.char_indices() {
                        if (program == "command" && matches!(flag, 'v' | 'V'))
                            || (program == "sudo" && matches!(flag, 'e' | 'l' | 'v' | 'V' | 'K'))
                            || (program == "doas" && flag == 'C')
                        {
                            return false;
                        }
                        if short_values.contains(flag) {
                            let attached = &flags[index + flag.len_utf8()..];
                            value_flag = Some((flag, (!attached.is_empty()).then_some(attached)));
                            break;
                        }
                    }
                    value_flag.map_or((false, false, None), |(flag, attached)| {
                        (true, program == "env" && flag == 'S', attached)
                    })
                };
                if takes_value {
                    let value = attached.map(String::from).or_else(|| words.pop_front());
                    if split_string {
                        let Some(split) = value.as_deref().and_then(shlex::split) else {
                            return false;
                        };
                        for word in split.into_iter().rev() {
                            words.push_front(word);
                        }
                    }
                }
            }
            if program == "timeout" {
                words.pop_front();
            }
        }
        false
    }

    #[cfg(any(test, not(feature = "local_fs")))]
    fn has_ssh_wrapper(mut session: Option<Arc<Session>>, sessions: &Sessions) -> bool {
        let mut seen = HashSet::new();
        while let Some(current) = session.filter(|session| seen.insert(session.id())) {
            if current.is_ssh_wrapper_session() {
                return true;
            }
            session = current
                .spawning_session_id()
                .and_then(|id| sessions.get(id));
        }
        false
    }

    /// The SSH connection a block on `hostname` can reach its files through: the first session
    /// Warp's SSH wrapper started, walking up from `session` while the hostname stays the same.
    /// Only a wrapper run on this machine has its ControlMaster socket here, and only one Warp
    /// owns gives a socket the host accepts. None for anything else, like a container. `~` is
    /// the block's own session's home, which differs after `sudo -i`.
    #[cfg(any(test, not(feature = "local_fs")))]
    pub(super) fn remote_file_host(
        hostname: &str,
        session: Arc<Session>,
        sessions: &Sessions,
        terminal_only: bool,
    ) -> Option<RemoteFileHost> {
        let home = session.home_dir().map(String::from);
        let mut session = session;
        let mut seen = HashSet::new();
        while seen.insert(session.id()) && session.hostname().eq_ignore_ascii_case(hostname) {
            let parent = session
                .spawning_session_id()
                .and_then(|id| sessions.get(id));
            if let IsSSHWrapperSession::Yes {
                socket_path,
                external_control_master,
            } = session.ssh_wrapper_session()
            {
                let parent = parent?;
                if *external_control_master
                    || (terminal_only && Self::has_ssh_wrapper(Some(parent.clone()), sessions))
                    || Self::is_on_other_host(parent.hostname(), parent.clone(), sessions)
                {
                    return None;
                }
                return Some(RemoteFileHost {
                    socket_path: socket_path.to_string_lossy().into_owned(),
                    user: session.user().to_owned(),
                    hostname: session.hostname().to_owned(),
                    home: home.or_else(|| session.home_dir().map(String::from)),
                });
            }
            session = parent?;
        }
        None
    }

    /// Whether `hostname` is another machine than the pane's first session, found by following
    /// spawning sessions up from `session`. An unknown hostname counts as the same machine.
    #[cfg(any(test, not(feature = "local_fs")))]
    pub(super) fn is_on_other_host(
        hostname: &str,
        session: Arc<Session>,
        sessions: &Sessions,
    ) -> bool {
        let mut first_session = session;
        let mut seen = HashSet::new();
        while seen.insert(first_session.id())
            && let Some(parent) = first_session
                .spawning_session_id()
                .and_then(|id| sessions.get(id))
        {
            first_session = parent;
        }
        let first_hostname = first_session.hostname();
        !hostname.is_empty()
            && !first_hostname.is_empty()
            && !hostname.eq_ignore_ascii_case(first_hostname)
    }

    /// The paths to check, in order of preference, for each possible path (longest first): the
    /// path without trailing sentence punctuation, the path as is, then without a Git diff
    /// prefix (`a/`, `b/`) or a symlink suffix (`@`).
    fn path_candidates(
        possible_paths: &[WithinModel<grid_handler::PossiblePath>],
        max_columns: usize,
    ) -> Vec<PathCandidate> {
        let mut candidates = vec![];
        for (possible_path_index, within_model_possible_path) in possible_paths.iter().enumerate() {
            let possible_path = within_model_possible_path.get_inner();
            let line_and_column_num = possible_path.path.line_and_column_num;
            let mut push = |path: &str, range: std::ops::RangeInclusive<Point>| {
                candidates.push(PathCandidate {
                    path: CleanPathResult {
                        path: path.into(),
                        line_and_column_num,
                    },
                    range,
                    possible_path_index,
                });
            };

            // A file path at the end of a sentence often captures trailing prose
            // punctuation (e.g. `notes/README.md.` or `notes/README.md，`). Try the
            // punctuation-trimmed candidate first so the resolved file, highlight
            // range, and extension-based classification all exclude it. This must
            // run before the untrimmed lookup because on Windows the NT path
            // normalizer strips trailing dots, so the untrimmed path would
            // otherwise resolve and leave the period inside the captured link.
            if let Some(trimmed_path) =
                path_without_trailing_sentence_punctuation(&possible_path.path.path)
            {
                let new_end_point = possible_path
                    .range
                    .end()
                    .wrapping_sub(max_columns, trimmed_path.removed_width);
                push(
                    trimmed_path.path,
                    *possible_path.range.start()..=new_end_point,
                );
            }

            push(&possible_path.path.path, possible_path.range.clone());

            for prefix in PREFIXES_TO_REMOVE {
                if let Some(new_possible_path) = possible_path.path.path.strip_prefix(prefix) {
                    let new_start_point = possible_path
                        .range
                        .start()
                        .wrapping_add(max_columns, prefix.len());
                    push(
                        new_possible_path,
                        new_start_point..=*possible_path.range.end(),
                    );
                }
            }

            for suffix in SUFFIXES_TO_REMOVE {
                if let Some(new_possible_path) = possible_path.path.path.strip_suffix(suffix) {
                    let new_end_point = possible_path
                        .range
                        .end()
                        .wrapping_sub(max_columns, suffix.len());
                    push(
                        new_possible_path,
                        *possible_path.range.start()..=new_end_point,
                    );
                }
            }
        }
        candidates
    }

    /// The link for the first candidate that exists on disk.
    #[cfg(feature = "local_fs")]
    fn first_existing_candidate(
        working_directory: &str,
        candidates: Vec<PathCandidate>,
        possible_paths: &[WithinModel<grid_handler::PossiblePath>],
        shell_launch_data: Option<&ShellLaunchData>,
    ) -> Option<WithinModel<FileLink>> {
        candidates.into_iter().find_map(|candidate| {
            let absolute_path = absolute_path_if_valid(
                &candidate.path,
                ShellPathType::ShellNative(working_directory.to_owned()),
                shell_launch_data,
            )?;
            let is_dir = absolute_path.is_dir();
            Some(Self::create_valid_link(
                absolute_path,
                is_dir,
                None,
                candidate,
                possible_paths,
            ))
        })
    }

    /// Candidates and validation in one synchronous step, for tests.
    #[cfg(all(test, feature = "local_fs"))]
    pub(super) fn compute_valid_paths(
        working_directory: &str,
        possible_paths: impl Iterator<Item = WithinModel<grid_handler::PossiblePath>>,
        max_columns: usize,
        shell_launch_data: Option<ShellLaunchData>,
    ) -> Option<GridHighlightedLink> {
        let possible_paths: Vec<_> = possible_paths.collect();
        let candidates = Self::path_candidates(&possible_paths, max_columns);
        Self::first_existing_candidate(
            working_directory,
            candidates,
            &possible_paths,
            shell_launch_data.as_ref(),
        )
        .map(GridHighlightedLink::File)
    }

    /// Highlights the first candidate that exists, checking on a thread.
    #[cfg(feature = "local_fs")]
    fn validate_path_candidates(
        &mut self,
        scope: FileLinkScope,
        possible_paths: Vec<WithinModel<grid_handler::PossiblePath>>,
        candidates: Vec<PathCandidate>,
        ctx: &mut ViewContext<Self>,
    ) {
        let shell_launch_data = self
            .active_block_session_id()
            .and_then(|active_session_id| self.sessions.as_ref(ctx).get(active_session_id))
            .and_then(|active_session| active_session.launch_data().cloned());

        // Using the thread builder instead of ctx.spawn here so that the previous
        // scanning job will be dropped once there is a new scanning job created.
        let (tx, rx) = futures::channel::oneshot::channel();
        self.file_link_scanning_join_handle = std::thread::Builder::new()
            .name("Compute file paths".into())
            .spawn(move || {
                let link = Self::first_existing_candidate(
                    &scope.cwd,
                    candidates,
                    &possible_paths,
                    shell_launch_data.as_ref(),
                );
                let _ = tx.send(link.map(GridHighlightedLink::File));
            })
            .map_err(|e| {
                report_error!(anyhow::Error::new(e).context("Unable to spawn thread"));
            })
            .ok();

        let _ = ctx.spawn(
            async move { rx.await.ok().flatten() },
            Self::handle_file_link_completed,
        );
    }

    /// Highlights the first candidate that exists, as checked by the host app, on the remote
    /// machine for a remote scope. A newer scan aborts the previous one.
    #[cfg(not(feature = "local_fs"))]
    fn validate_path_candidates(
        &mut self,
        scope: FileLinkScope,
        possible_paths: Vec<WithinModel<grid_handler::PossiblePath>>,
        candidates: Vec<PathCandidate>,
        ctx: &mut ViewContext<Self>,
    ) {
        if let Some(handle) = self.file_link_scan_handle.take() {
            handle.abort();
        }
        let paths = candidates
            .iter()
            .map(|candidate| candidate.path.path.clone())
            .collect();
        let remote_json = scope
            .remote
            .as_ref()
            .and_then(|remote| serde_json::to_string(remote).ok());
        let remote = scope.remote;
        self.file_link_scan_handle = Some(ctx.spawn(
            crate::platform::wasm::resolve_paths_in_host(scope.cwd, paths, remote_json),
            move |me, resolved, ctx| {
                let link =
                    candidates
                        .into_iter()
                        .zip(resolved)
                        .find_map(|(candidate, resolved)| {
                            let resolved = resolved?;
                            Some(Self::create_valid_link(
                                PathBuf::from(resolved.absolute_path),
                                resolved.is_dir,
                                remote.clone(),
                                candidate,
                                &possible_paths,
                            ))
                        });
                me.handle_file_link_completed(link.map(GridHighlightedLink::File), ctx);
            },
        ));
    }

    fn create_valid_link(
        absolute_path: PathBuf,
        is_dir: bool,
        remote: Option<RemoteFileHost>,
        candidate: PathCandidate,
        possible_paths: &[WithinModel<grid_handler::PossiblePath>],
    ) -> WithinModel<FileLink> {
        let inner_link = FileLink {
            link: Link {
                range: candidate.range,
                is_empty: false,
            },
            absolute_path,
            is_dir,
            line_and_column_num: candidate.path.line_and_column_num,
            remote,
        };

        match &possible_paths[candidate.possible_path_index] {
            WithinModel::AltScreen(_) => WithinModel::AltScreen(inner_link),
            WithinModel::BlockList(inner) => {
                WithinModel::BlockList(WithinBlock::new(inner_link, inner.block_index, inner.grid))
            }
        }
    }

    fn handle_file_link_completed(
        &mut self,
        link_result: Option<GridHighlightedLink>,
        ctx: &mut ViewContext<Self>,
    ) {
        let mut model = self.model.lock();
        if self.highlighted_link.take(&mut model).is_some() {
            ctx.reset_cursor();
            ctx.notify();
        }

        if let Some(new_link) = link_result {
            self.highlighted_link.set(new_link, &mut model);
            ctx.set_cursor_shape(Cursor::PointingHand);
            ctx.notify();
        }
    }

    /// Opens a detected file path: natively per the user's editor settings, on the web in the
    /// host's editor.
    pub(super) fn open_file_link(&mut self, link: &FileLink, ctx: &mut ViewContext<Self>) {
        #[cfg(feature = "local_fs")]
        self.open_file_path(link.absolute_path.clone(), link.line_and_column_num, ctx);
        #[cfg(not(feature = "local_fs"))]
        {
            // The host takes the focus before the mouse-up can end the selection this click
            // began, and the next click back in Warp would stretch it from the link
            self.end_text_selection(ctx);
            let (line, column) = link
                .line_and_column_num
                .map(|arg| (Some(arg.line_num as u32), arg.column_num.map(|c| c as u32)))
                .unwrap_or((None, None));
            let path = link.absolute_path.to_string_lossy();
            match &link.remote {
                Some(remote) => {
                    if let Ok(remote_json) = serde_json::to_string(remote) {
                        crate::platform::wasm::open_remote_file_in_host(
                            &remote_json,
                            &path,
                            line,
                            column,
                        );
                    }
                }
                None => {
                    crate::platform::wasm::open_file_in_host(&path, line, column);
                }
            }
        }
    }
}

#[cfg(all(test, feature = "file_links"))]
#[path = "link_detection_tests.rs"]
mod tests;
