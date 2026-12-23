# Testing in a browser

Agents check CodeWarp in a real page with [br0wser](https://github.com/Albro3459/br0wser). Its sessions run headed Chrome behind the user's windows, so tests don't take focus. It runs agent-browser commands, whose snapshots give exact text and element refs for fewer tokens than screenshots. The br0wser skill covers its commands and limits, like links that open a new tab and bring Chrome forward.

Use it over computer use, and over T3's Browser panel. This guide replaces the app start and Browser panel steps of the upstream `test-t3-app` skill, and that skill's fixture, Replay and verify steps still apply. Use the Browser panel only to show the user something.

The bench drives Chrome with Playwright itself. See [bench/README.md](../bench/README.md).

## Start CodeWarp

Never test against `~/.t3/userdata`. Start the server with `ZDOTDIR` set to a scratch folder holding an empty `.zshrc`, so its shells skip the user's config and keep their history out of `~/.zsh_history`.

- **Release build:** run the `t3` in a release archive's `t3-<version>-darwin-arm64/` folder, with a scratch base dir and a spare port:

  ```sh
  ZDOTDIR=<scratch>/zdotdir t3 serve --base-dir <scratch>/home --port <port> --host 127.0.0.1 --no-browser <scratch>/project > <scratch>/serve.log 2>&1
  ```

- **Dev server:** follow [Running Warp in T3](development.md#running-warp-in-t3), with the same `ZDOTDIR` and its output going to `<scratch>/serve.log`.

T3's terminal drawer gets the server's environment. Warp's shells get the environment the PTY daemon started with, and the daemon outlives server restarts, so `ZDOTDIR` only reaches them through a new daemon. A new base dir, like a scratch home or a new worktree's `.t3`, always starts one. Never stop a daemon you didn't start, since the user's shells may run in it. If you can't start a new one, don't run commands in Warp.

## Drive it

```sh
br0wser start codewarp-1
url=$(sed -nE 's/^ *(Pairing URL|pairingUrl): //p' <scratch>/serve.log | tail -1)
br0wser codewarp-1 -- open "$url" >/dev/null
br0wser codewarp-1 -- snapshot -i
br0wser codewarp-1 -- click @e5 --observe
```

- Run one session per test, named `codewarp-1`, `codewarp-2` and so on. Each has its own profile, so each needs its own pairing URL. Sessions on one server share its projects, threads and server settings.
- A release build issues another pairing URL with `url=$(t3 auth pairing create --base-dir <scratch>/home --base-url http://127.0.0.1:<port> --json | jq -r .pairUrl)`. For the dev server, see [Running Warp in T3](development.md#running-warp-in-t3).
- Keep the pairing token out of output and posts. `open` prints the URL it opened, token included. The server log holds the token in its `Token:`, `Pairing URL:`, `pairingUrl:` and `App link:` lines and its QR code, so read only the line you need.
- `snapshot -i` lists what can be clicked or typed in, about 1k tokens for a full window. A full `snapshot` adds the page's text. `click --observe` returns the changed page with the click.
- Take screenshots only to check layout and visuals, or to read Warp.
- `br0wser focus codewarp-1` brings the window forward when the user needs to look or sign in.
- When you and the user are done with it, stop the session with `br0wser stop codewarp-1` and stop the server.

## Read and type

- **Warp:** it draws on a canvas, so its pane shows in snapshots as an `Iframe "Warp"` with no text. Click the iframe's ref, then send keys with `press`, one key each. `keyboard type` doesn't reach Warp. `batch` sends a whole command in one call. Send one command per batch:

  ```sh
  br0wser codewarp-1 -- batch "click @e86" "press l" "press s" "press Space" "press ." "press Enter"
  ```

  Read the results from files the command writes, or from `screenshot @e86 <scratch>/warp.png`, which captures just the pane. Screenshots show the user and host name, so keep them out of commits and posts.
- **T3's terminal drawer:** a full `snapshot` shows its prompt, commands and output as text. `keyboard type` and `press Enter` work there.
- **File editor:** a textbox holding the file's text. Typing into it autosaves.
- **Files tree:** `wait --text` timed out on a name the tree showed, so check with `snapshot`.
- **Piping:** `snapshot -c` sometimes prints to stderr, so add `2>&1`.
