use super::*;

/// Serialized block JSON with byte fields encoded as base64 strings, as produced by `to_json`.
const BASE64_JSON: &str = r#"{
    "id": "test-block-1",
    "stylized_command": "ZWNobyBoZWxsbw==",
    "stylized_output": "aGVsbG8gd29ybGQ=",
    "pwd": null,
    "git_head": null,
    "virtual_env": null,
    "conda_env": null,
    "node_version": null,
    "exit_code": 0,
    "did_execute": true,
    "completed_ts": null,
    "start_ts": null,
    "ps1": null,
    "rprompt": null,
    "honor_ps1": false,
    "is_background": false,
    "session_id": null,
    "shell_host": null,
    "prompt_snapshot": null,
    "ai_metadata": null
}"#;

/// Serialized block JSON with byte fields as integer arrays, as produced by plain `serde_json`.
const ARRAY_JSON: &str = r#"{
    "id": "test-block-1",
    "stylized_command": [101,99,104,111,32,104,101,108,108,111],
    "stylized_output": [104,101,108,108,111,32,119,111,114,108,100],
    "pwd": null,
    "git_head": null,
    "virtual_env": null,
    "conda_env": null,
    "node_version": null,
    "exit_code": 0,
    "did_execute": true,
    "completed_ts": null,
    "start_ts": null,
    "ps1": null,
    "rprompt": null,
    "honor_ps1": false,
    "is_background": false,
    "session_id": null,
    "shell_host": null,
    "prompt_snapshot": null,
    "ai_metadata": null
}"#;

#[test]
fn from_json_accepts_base64_encoded_bytes() {
    let block = SerializedBlock::from_json(BASE64_JSON.as_bytes()).unwrap();
    assert_eq!(block.stylized_command, b"echo hello");
    assert_eq!(block.stylized_output, b"hello world");
}

#[test]
fn from_json_accepts_integer_array_bytes() {
    let block = SerializedBlock::from_json(ARRAY_JSON.as_bytes()).unwrap();
    assert_eq!(block.stylized_command, b"echo hello");
    assert_eq!(block.stylized_output, b"hello world");
}

#[test]
fn text_json_round_trips_through_serde_json() {
    let command = "echo \"\u{1b}[31mred\u{1b}[0m\" \\ tab\there";
    let output = "\u{1b}[38;5;196mcaf\u{e9} \u{1f680}\u{1b}[0m\r\nline two\u{0}\u{7f}\r\n";
    let block = SerializedBlock::new_for_test(command.into(), output.into());

    let json = block.to_text_json().unwrap();
    // Text, where serde_json alone writes `[27,91,51,...]`
    assert!(
        json.contains(r#""stylized_output":"\u001b[38;5;196mcaf"#),
        "{json}"
    );

    // This is how the web build reads saved blocks back
    let restored: SerializedBlock = serde_json::from_str(&json).unwrap();
    assert_eq!(restored.stylized_command, command.as_bytes());
    assert_eq!(restored.stylized_output, output.as_bytes());
    assert_eq!(restored.start_ts, block.start_ts);
}

#[test]
fn text_json_keeps_bytes_that_are_not_text_as_numbers() {
    let block = SerializedBlock::new_for_test(b"ls".to_vec(), vec![0xff, 0xfe, b'a']);

    let json = block.to_text_json().unwrap();
    assert!(json.contains(r#""stylized_command":"ls""#), "{json}");
    assert!(json.contains(r#""stylized_output":[255,254,97]"#), "{json}");

    let restored: SerializedBlock = serde_json::from_str(&json).unwrap();
    assert_eq!(restored.stylized_output, vec![0xff, 0xfe, b'a']);
}
