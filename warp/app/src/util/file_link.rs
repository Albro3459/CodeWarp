use std::path::PathBuf;

use warp_util::path::LineAndColumnArg;

use crate::terminal::model::grid::grid_handler::{ContainsPoint, Link};
use crate::terminal::model::index::Point;

/// A file path detected in terminal output.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileLink {
    pub link: Link,
    /// This path has been converted (if needed) into a native path from the shell.
    pub absolute_path: PathBuf,
    pub is_dir: bool,
    pub line_and_column_num: Option<LineAndColumnArg>,
    /// Set when the path is on the other end of a Warpified SSH session
    pub remote: Option<RemoteFileHost>,
}

/// The machine a remote file link's path is on, reached through the ControlMaster socket of the
/// SSH session Warp's wrapper started. The host runs its commands through that socket.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFileHost {
    pub socket_path: String,
    pub user: String,
    pub hostname: String,
    /// The remote home folder, for `~` paths
    pub home: Option<String>,
}

impl FileLink {
    pub fn absolute_path(&self) -> Option<PathBuf> {
        Some(self.absolute_path.clone())
    }
}

impl ContainsPoint for FileLink {
    fn contains(&self, point: Point) -> bool {
        self.link.contains(point)
    }
}
