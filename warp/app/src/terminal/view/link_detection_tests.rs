use std::iter;

use warp_util::path::CleanPathResult;

use super::super::TerminalView;
use super::{GridHighlightedLink, path_without_trailing_sentence_punctuation};
use crate::terminal::model::grid::grid_handler::PossiblePath;
use crate::terminal::model::index::Point;
use crate::terminal::model::session::{IsSSHWrapperSession, SessionInfo, Sessions};
use crate::terminal::model::terminal_model::WithinModel;
use crate::util::file_link::RemoteFileHost;

#[test]
fn strips_only_sentence_periods() {
    // A trailing period after a real file name is sentence punctuation.
    assert_eq!(
        path_without_trailing_sentence_punctuation("notes/README.md.").map(|trimmed| trimmed.path),
        Some("notes/README.md")
    );
    assert_eq!(
        path_without_trailing_sentence_punctuation(".gitignore.").map(|trimmed| trimmed.path),
        Some(".gitignore")
    );
    assert_eq!(
        path_without_trailing_sentence_punctuation("C:/Users/c/warp-md-test.md.")
            .map(|trimmed| trimmed.path),
        Some("C:/Users/c/warp-md-test.md")
    );

    // No trailing period -> nothing to trim.
    assert_eq!(
        path_without_trailing_sentence_punctuation("notes/README.md").map(|trimmed| trimmed.path),
        None
    );

    // `.`/`..` path components must be preserved, not treated as punctuation.
    assert_eq!(
        path_without_trailing_sentence_punctuation(".").map(|trimmed| trimmed.path),
        None
    );
    assert_eq!(
        path_without_trailing_sentence_punctuation("..").map(|trimmed| trimmed.path),
        None
    );
    assert_eq!(
        path_without_trailing_sentence_punctuation("foo/.").map(|trimmed| trimmed.path),
        None
    );
    assert_eq!(
        path_without_trailing_sentence_punctuation("foo/..").map(|trimmed| trimmed.path),
        None
    );
    assert_eq!(
        path_without_trailing_sentence_punctuation("foo..").map(|trimmed| trimmed.path),
        None
    );
}

#[test]
fn strips_trailing_fullwidth_sentence_punctuation() {
    let trimmed = path_without_trailing_sentence_punctuation("notes/README.md，")
        .expect("fullwidth comma should be stripped");
    assert_eq!(trimmed.path, "notes/README.md");
    assert_eq!(trimmed.removed_width, 2);

    let trimmed = path_without_trailing_sentence_punctuation("notes/README.md。！？")
        .expect("CJK sentence punctuation should be stripped");
    assert_eq!(trimmed.path, "notes/README.md");
    assert_eq!(trimmed.removed_width, 6);
}

// Regression test for https://github.com/warpdotdev/warp/issues/11477:
// a `.md` path at the end of a sentence captured the trailing period, so the
// resolved file and the highlight range ended in `.md.` and the file failed
// markdown classification. The trailing period must be excluded from both.
#[test]
fn compute_valid_paths_excludes_trailing_sentence_period() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("warp-md-test.md");
    std::fs::write(&file, "# Hello\n").unwrap();

    // The captured token as it would appear in `Drafted at <abs path>.`
    let token = format!("{}.", file.to_string_lossy());
    let end_col = token.chars().count() - 1;
    let candidate = WithinModel::AltScreen(PossiblePath {
        path: CleanPathResult {
            path: token,
            line_and_column_num: None,
        },
        range: Point { row: 0, col: 0 }..=Point {
            row: 0,
            col: end_col,
        },
    });

    let link = TerminalView::compute_valid_paths(
        dir.path().to_str().unwrap(),
        iter::once(candidate),
        1000,
        None,
    )
    .expect("the markdown file should be detected as a link");

    let GridHighlightedLink::File(file_link) = link else {
        panic!("expected a file link");
    };
    let file_link = file_link.get_inner();

    // The resolved file excludes the trailing period (so it classifies as `.md`)...
    assert_eq!(
        file_link.absolute_path.file_name().unwrap(),
        "warp-md-test.md"
    );
    // ...and the highlighted range stops before the trailing period.
    assert_eq!(
        *file_link.link.range().end(),
        Point {
            row: 0,
            col: end_col - 1,
        }
    );
}

#[test]
fn compute_valid_paths_excludes_trailing_fullwidth_sentence_punctuation() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("warp-md-test.md");
    std::fs::write(&file, "# Hello\n").unwrap();

    let token = format!("{}，", file.to_string_lossy());
    let punctuation_width = 2;
    let end_col = token.chars().count();
    let candidate = WithinModel::AltScreen(PossiblePath {
        path: CleanPathResult {
            path: token,
            line_and_column_num: None,
        },
        range: Point { row: 0, col: 0 }..=Point {
            row: 0,
            col: end_col,
        },
    });

    let link = TerminalView::compute_valid_paths(
        dir.path().to_str().unwrap(),
        iter::once(candidate),
        1000,
        None,
    )
    .expect("the markdown file should be detected as a link");

    let GridHighlightedLink::File(file_link) = link else {
        panic!("expected a file link");
    };
    let file_link = file_link.get_inner();

    assert_eq!(
        file_link.absolute_path.file_name().unwrap(),
        "warp-md-test.md"
    );
    assert_eq!(
        *file_link.link.range().end(),
        Point {
            row: 0,
            col: end_col - punctuation_width,
        }
    );
}

#[test]
fn compute_valid_paths_keeps_trailing_fullwidth_punctuation_when_it_is_the_filename() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("warp-md-test.md，");
    std::fs::write(&file, "# Hello\n").unwrap();

    let token = file.to_string_lossy().to_string();
    let end_col = token.chars().count();
    let candidate = WithinModel::AltScreen(PossiblePath {
        path: CleanPathResult {
            path: token,
            line_and_column_num: None,
        },
        range: Point { row: 0, col: 0 }..=Point {
            row: 0,
            col: end_col,
        },
    });

    let link = TerminalView::compute_valid_paths(
        dir.path().to_str().unwrap(),
        iter::once(candidate),
        1000,
        None,
    )
    .expect("the file with fullwidth punctuation should be detected as a link");

    let GridHighlightedLink::File(file_link) = link else {
        panic!("expected a file link");
    };
    let file_link = file_link.get_inner();

    assert_eq!(
        file_link.absolute_path.file_name().unwrap(),
        "warp-md-test.md，"
    );
    assert_eq!(
        *file_link.link.range().end(),
        Point {
            row: 0,
            col: end_col,
        }
    );
}

#[test]
fn sessions_on_another_host_than_the_first_session() {
    let mut sessions = Sessions::new_for_test();
    for (id, hostname, spawning_session_id) in [
        (1u64, "laptop", None::<u64>),
        (2, "laptop", Some(1)),
        (3, "server", Some(2)),
        (4, "server", Some(3)),
        (5, "server", Some(5)),
        (6, "server", Some(99)),
        (7, "", None),
        (8, "server", Some(7)),
    ] {
        sessions.register_session_for_test(SessionInfo {
            spawning_session_id: spawning_session_id.map(Into::into),
            ..SessionInfo::new_for_test()
                .with_id(id)
                .with_hostname(hostname.to_owned())
        });
    }
    // A block's hostname, with the prompt in `active_id`
    let is_on_other_host = |hostname: &str, active_id: u64| {
        TerminalView::is_on_other_host(hostname, sessions.get(active_id.into()).unwrap(), &sessions)
    };

    // Blocks on the first session's machine, with the prompt in a local subshell or over SSH
    assert!(!is_on_other_host("laptop", 2));
    assert!(!is_on_other_host("Laptop", 4));
    // Blocks from SSH, also after the SSH session ended
    assert!(is_on_other_host("server", 4));
    assert!(is_on_other_host("server", 1));
    // Unknown hostnames, the block's or the first session's
    assert!(!is_on_other_host("", 4));
    assert!(!is_on_other_host("server", 8));
    // A session that names itself as its spawner, or a spawner that isn't registered, ends the walk
    assert!(!is_on_other_host("server", 5));
    assert!(!is_on_other_host("server", 6));
}

#[test]
fn remote_file_hosts_only_for_ssh_wrapper_sessions_started_here() {
    let socket = |id: u64| std::path::PathBuf::from(format!("/Users/me/.ssh/{id}"));
    let mut sessions = Sessions::new_for_test();
    let mut register = |id: u64, hostname: &str, spawning_session_id: Option<u64>| {
        let info = SessionInfo {
            spawning_session_id: spawning_session_id.map(Into::into),
            ..SessionInfo::new_for_test()
                .with_id(id)
                .with_hostname(hostname.to_owned())
                .with_user("me".to_owned())
                .with_home_dir(format!("/home/{hostname}"))
        };
        sessions.register_session_for_test(info);
    };
    // A local shell, a local subshell, a docker exec shell and a plain remote shell
    register(1, "laptop", None);
    register(2, "laptop", Some(1));
    register(3, "container", Some(1));
    register(4, "server", Some(1));
    let mut register_ssh = |id: u64, hostname: &str, parent: u64, external_control_master| {
        let info = SessionInfo {
            spawning_session_id: Some(parent.into()),
            is_ssh_wrapper_session: IsSSHWrapperSession::Yes {
                socket_path: socket(id),
                external_control_master,
            },
            ..SessionInfo::new_for_test()
                .with_id(id)
                .with_hostname(hostname.to_owned())
                .with_user("me".to_owned())
                .with_home_dir(format!("/home/{hostname}"))
        };
        sessions.register_session_for_test(info);
    };
    // ssh from the local subshell, then a subshell on the server
    register_ssh(10, "server", 2, false);
    // ssh into a second server from the first one, whose socket is on the first server
    register_ssh(20, "inner", 10, false);
    // ssh attached to the user's own ControlMaster
    register_ssh(30, "other", 1, true);
    let mut register_subshell = |id: u64, hostname: &str, parent: u64| {
        let info = SessionInfo {
            spawning_session_id: Some(parent.into()),
            ..SessionInfo::new_for_test()
                .with_id(id)
                .with_hostname(hostname.to_owned())
                .with_user("root".to_owned())
                .with_home_dir("/root".to_owned())
        };
        sessions.register_session_for_test(info);
    };
    register_subshell(11, "server", 10);
    let remote_file_host = |hostname: &str, id: u64| {
        TerminalView::remote_file_host(hostname, sessions.get(id.into()).unwrap(), &sessions)
    };

    let server = Some(RemoteFileHost {
        socket_path: "/Users/me/.ssh/10".to_owned(),
        user: "me".to_owned(),
        hostname: "server".to_owned(),
        home: Some("/home/server".to_owned()),
    });
    assert_eq!(remote_file_host("server", 10), server);
    // A subshell that switched user still goes through the SSH user's connection, and its `~` is
    // its own home
    assert_eq!(
        remote_file_host("Server", 11),
        Some(RemoteFileHost {
            home: Some("/root".to_owned()),
            ..server.clone().unwrap()
        })
    );
    assert_eq!(remote_file_host("inner", 20), None);
    assert_eq!(remote_file_host("other", 30), None);
    assert_eq!(remote_file_host("container", 3), None);
    assert_eq!(remote_file_host("server", 4), None);
    assert_eq!(remote_file_host("laptop", 2), None);
}
