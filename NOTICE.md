# Notices

CodeWarp is an unofficial fork based on the T3 Code source code, with Warp's terminal. It is not affiliated with, endorsed by or supported by T3 Tools Inc. (T3 Code) or Denver Technologies, Inc. (Warp). "T3 Code" and "Warp" are names and trademarks of their owners. This project uses them only to say what it is built from, and uses its own icons in place of theirs.

## Licenses

| Folder | License | Imported from |
| --- | --- | --- |
| `t3code/` | MIT, in [`t3code/LICENSE`](t3code/LICENSE) | [pingdotgg/t3code](https://github.com/pingdotgg/t3code) |
| `warp/` | AGPL-3.0-only, in [`warp/LICENSE-AGPL`](warp/LICENSE-AGPL). The `warpui_core` and `warpui` crates are MIT, in [`warp/LICENSE-MIT`](warp/LICENSE-MIT) | [warpdotdev/warp](https://github.com/warpdotdev/warp) |
| `panelwarp/` | AGPL-3.0-only, in [`panelwarp/LICENSE`](panelwarp/LICENSE). Its fonts are covered in [`panelwarp/NOTICE.md`](panelwarp/NOTICE.md) | [Albro3459/panelwarp](https://github.com/Albro3459/panelwarp) |
| Everything else | AGPL-3.0-only, in [`LICENSE`](LICENSE) | |

Changes this project makes inside a folder are under that folder's license. Copyright (C) 2026 Alex Brodsky for those changes and the files outside the three folders.

## Release builds

A release build contains code from all three folders, so it is distributed under AGPL-3.0-only as a whole. Each release is built from the tag of the same name in this repository, and that tag is its complete source.

Its parts keep their own notices. In a release archive:

- `LICENSE-T3CODE` is T3 Code's license.
- `warp/LICENSE-AGPL` is Warp's AGPL license with its copyright line. `warp/LICENSE-MIT` covers only the `warpui_core` and `warpui` crates.
- `LICENSE-NODE` is the license of the Node.js runtime inside the executable, with the notices of the libraries Node bundles.
- `warp/THIRD_PARTY_LICENSES.txt` and `resource-monitor/THIRD_PARTY_LICENSES.txt` list the Rust crates compiled into Warp's wasm and T3 Code's resource monitor with their licenses, Warp's git dependencies included.
- T3 Code's web client lists its own third-party notices.
- Warp's fallback fonts ship with their licenses beside them: `OFL.txt` (SIL Open Font License 1.1) for the Noto fonts and `hack-nerd-font/LICENSE.md` for Hack Nerd Font.

The `@albro3459/codewarp` npm package is only a launcher, made of T3 Code's MIT code, and carries T3 Code's license with its own short notice. The release archive it downloads is the AGPL build above.

The archive also includes Cursor's SDK (`@cursor/sdk` and its native package), which T3 Code uses to run Cursor's agent. It isn't open source, and the AGPL doesn't cover it: Anysphere Inc. reserves all rights to it, and its use is subject to Cursor's terms. T3 Code's own release builds include it the same way.

Section 13 of the AGPL applies when you change this project and let other people use it over a network: you must offer them the source of your version. A release offers its own with the Source link next to the version in Settings.
