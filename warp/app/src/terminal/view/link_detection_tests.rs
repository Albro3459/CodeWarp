use std::iter;

use warp_util::path::CleanPathResult;

use super::super::TerminalView;
use super::{GridHighlightedLink, path_without_trailing_sentence_punctuation};
use crate::terminal::model::ansi::{InitShellValue, SSHValue};
use crate::terminal::model::grid::grid_handler::PossiblePath;
use crate::terminal::model::index::Point;
use crate::terminal::model::session::{IsSSHWrapperSession, SessionInfo, Sessions};
use crate::terminal::model::terminal_model::{
    SubshellInitializationInfo, TerminalModel, WithinModel,
};
use crate::terminal::shell::ShellType;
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
    let socket = |id: u64| std::path::PathBuf::from(format!("/home/me/.ssh/{id}"));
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
        TerminalView::remote_file_host(hostname, sessions.get(id.into()).unwrap(), &sessions, false)
    };

    let server = Some(RemoteFileHost {
        socket_path: "/home/me/.ssh/10".to_owned(),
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

#[test]
fn ssh_file_links_use_the_wrapper_parent_when_the_block_has_no_session() {
    let mut sessions = Sessions::new_for_test();
    sessions.register_session_for_test(
        SessionInfo::new_for_test()
            .with_id(1u64)
            .with_hostname("laptop".to_owned()),
    );
    let session_info = SessionInfo::create_pending(
        ShellType::Bash,
        InitShellValue {
            session_id: 2u64.into(),
            hostname: "server".to_owned(),
            user: "me".to_owned(),
            ..Default::default()
        },
        None,
        None,
        Some(SSHValue {
            socket_path: "/home/me/.ssh/1".into(),
            session_id: Some(1),
            remote_session_id: Some(2),
            ..Default::default()
        }),
        None,
        true,
    )
    .with_home_dir("/home/me".to_owned());
    sessions.register_session_for_test(session_info);
    let session = sessions.get(2u64.into()).unwrap();

    assert!(TerminalView::is_on_other_host(
        "server",
        session.clone(),
        &sessions
    ));
    assert_eq!(
        TerminalView::remote_file_host("server", session, &sessions, true),
        Some(RemoteFileHost {
            socket_path: "/home/me/.ssh/1".to_owned(),
            user: "me".to_owned(),
            hostname: "server".to_owned(),
            home: Some("/home/me".to_owned()),
        })
    );
}

#[test]
fn local_subshell_ignores_a_stale_ssh_hook_in_terminal_only() {
    let create_subshell = |terminal_only| {
        SessionInfo::create_pending(
            ShellType::Bash,
            InitShellValue {
                session_id: 2u64.into(),
                hostname: "laptop".to_owned(),
                is_subshell: true,
                ..Default::default()
            },
            Some(SubshellInitializationInfo {
                spawning_command: "bash".to_owned(),
                was_triggered_by_rc_file_snippet: false,
                env_var_collection_name: None,
                ssh_connection_info: None,
            }),
            None,
            Some(SSHValue {
                session_id: Some(3),
                remote_session_id: Some(4),
                ..Default::default()
            }),
            Some(1u64.into()),
            terminal_only,
        )
    };

    let session = create_subshell(true);
    assert_eq!(session.is_ssh_wrapper_session, IsSSHWrapperSession::No);
    assert_eq!(session.spawning_session_id, Some(1u64.into()));
    assert!(matches!(
        create_subshell(false).is_ssh_wrapper_session,
        IsSSHWrapperSession::Yes { .. }
    ));
}

#[test]
fn same_hostname_ssh_file_links_use_the_wrapper_socket() {
    let mut sessions = Sessions::new_for_test();
    sessions.register_session_for_test(
        SessionInfo::new_for_test()
            .with_id(1u64)
            .with_hostname("server".to_owned()),
    );
    for (id, parent, external_control_master) in [
        (2u64, 1u64, false),
        (3, 99, false),
        (5, 1, true),
        (7, 2, false),
    ] {
        sessions.register_session_for_test(SessionInfo {
            spawning_session_id: Some(parent.into()),
            is_ssh_wrapper_session: IsSSHWrapperSession::Yes {
                socket_path: format!("/home/me/.ssh/{id}").into(),
                external_control_master,
            },
            ..SessionInfo::new_for_test()
                .with_id(id)
                .with_hostname("server".to_owned())
                .with_user("me".to_owned())
                .with_home_dir("/home/me".to_owned())
        });
    }
    for (id, parent) in [(4u64, 2u64), (6, 5), (8, 1), (9, 4)] {
        sessions.register_session_for_test(SessionInfo {
            spawning_session_id: Some(parent.into()),
            ..SessionInfo::new_for_test()
                .with_id(id)
                .with_hostname("server".to_owned())
                .with_home_dir("/root".to_owned())
        });
    }
    let remote_host = |hostname, id: u64, terminal_only| {
        TerminalView::file_link_remote_host(
            Some(hostname),
            sessions.get(id.into()),
            sessions.get(1u64.into()),
            &sessions,
            terminal_only,
        )
    };

    let server = RemoteFileHost {
        socket_path: "/home/me/.ssh/2".to_owned(),
        user: "me".to_owned(),
        hostname: "server".to_owned(),
        home: Some("/home/me".to_owned()),
    };
    assert_eq!(remote_host("server", 1, true), Some(None));
    assert_eq!(remote_host("server", 2, true), Some(Some(server.clone())));
    for id in [4, 9] {
        assert_eq!(
            remote_host("server", id, true),
            Some(Some(RemoteFileHost {
                home: Some("/root".to_owned()),
                ..server.clone()
            }))
        );
    }
    for id in [3, 5, 6, 7] {
        assert_eq!(remote_host("server", id, true), None, "{id}");
    }
    assert_eq!(remote_host("server", 8, true), Some(None));
    assert_eq!(remote_host("server", 4, false), Some(None));
    assert_eq!(remote_host("another-host", 2, true), None);
}

#[test]
fn terminal_only_skips_file_link_scope_for_ssh_blocks() {
    let mut model = TerminalModel::mock(None, None);
    model.simulate_long_running_block("cd /tmp && ssh server 'echo /etc/hosts'", "/etc/hosts");
    let block = model.block_list().active_block();
    assert!(!TerminalView::block_allows_file_links(block, true));
    assert!(TerminalView::block_allows_file_links(block, false));
}

#[test]
fn direct_ssh_command_output_has_no_file_links() {
    for command in [
        "ssh server",
        "mosh server",
        "autossh server",
        "et server",
        "sudo ssh server",
        "sudo -u user ssh server",
        "sudo -nu user -g group -h host -p 'password: ' -C 3 -D /tmp -r role -t type -U other ssh server",
        "sudo -T 30 ssh server",
        "/usr/bin/sudo --user=user /usr/bin/ssh server",
        "doas -u user ssh server",
        "env FOO=1 ssh server",
        "env -i -u NAME -C /tmp ssh server",
        "env -P /usr/bin ssh server",
        "env --argv0 name ssh server",
        "env -S '-i ssh' server",
        "FOO='two words' exec ssh server",
        "exec -a name ssh server",
        "time ssh server",
        "time -f '%e' -o /tmp/time ssh server",
        "nohup -- ssh server",
        "nice -n 10 ssh server",
        "timeout 30 ssh server",
        "timeout -s TERM -k 5s 30s ssh server",
        "stdbuf -o L ssh server",
        r"\ssh server",
        "command ssh server",
        "sshpass -p x ssh server",
        "sshpass -pX ssh server",
        "cd x && ssh server",
        "false||ssh server",
        "true; ssh server",
        "echo x|ssh server",
        "/usr/bin/gcloud compute ssh server",
        "eb ssh server",
        "doctl compute ssh server",
        "/usr/bin/ssh server 'find . -type f'",
        r#"echo "${value:-"literal; output"}" && ssh server"#,
        r"echo $'literal\'; output' && ssh server",
    ] {
        assert!(TerminalView::is_ssh_file_link_command(command), "{command}");
    }
    for command in [
        "",
        "ssh-keygen",
        "sshd",
        "echo ssh",
        "echo 'true; ssh server'",
        r#"echo "$(echo "; ssh server")""#,
        r#"echo "`echo "; ssh server"`""#,
        r"echo \; ssh server",
        "echo true # && ssh server",
        "echo true >| ssh",
        "cat <<EOF\ntrue; ssh server\nEOF",
        "command -v ssh server",
        "sudo -l ssh server",
        "sudo -u ssh echo server",
        "env -S 'echo ssh' ssh",
        "timeout -s ssh 30 echo server",
        "gcloud 'compute ssh' server",
        "sshpass -p 'x ssh y' echo ssh",
        "exec -a ssh echo server",
        "time -f ssh echo server",
    ] {
        assert!(
            !TerminalView::is_ssh_file_link_command(command),
            "{command}"
        );
    }
}

#[test]
fn terminal_only_keeps_file_links_when_nested_quotes_contain_ssh_text() {
    for command in [
        r#"printf '%s\n' "${value:-"x; ssh server; y"}" /etc/hosts"#,
        r"printf '%s\n' $'x\'; ssh server; y' /etc/hosts",
    ] {
        let mut model = TerminalModel::mock(None, None);
        model.simulate_long_running_block(command, "/etc/hosts");
        assert!(
            TerminalView::block_allows_file_links(model.block_list().active_block(), true),
            "{command}"
        );
    }
}
