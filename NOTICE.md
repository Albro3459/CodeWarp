# Notices

t3-code-warp is an unofficial fork of T3 Code that adds Warp's terminal. It is not affiliated with, endorsed by or supported by T3 Tools Inc. (T3 Code) or Denver Technologies, Inc. (Warp). "T3 Code" and "Warp" are names and trademarks of their owners. This project uses them only to say what it is built from.

## Licenses

| Folder | License | Imported from |
| --- | --- | --- |
| `t3code/` | MIT, in [`t3code/LICENSE`](t3code/LICENSE) | [pingdotgg/t3code](https://github.com/pingdotgg/t3code) |
| `warp/` | AGPL-3.0-only, in [`warp/LICENSE-AGPL`](warp/LICENSE-AGPL). The `warpui_core` and `warpui` crates are MIT, in [`warp/LICENSE-MIT`](warp/LICENSE-MIT) | [warpdotdev/warp](https://github.com/warpdotdev/warp) |
| `panelwarp/` | AGPL-3.0-only, in [`panelwarp/LICENSE`](panelwarp/LICENSE). Its fonts are covered in [`panelwarp/NOTICE.md`](panelwarp/NOTICE.md) | [Albro3459/panelwarp](https://github.com/Albro3459/panelwarp) |
| Everything else | AGPL-3.0-only, in [`LICENSE`](LICENSE) | |

Changes this project makes inside a folder are under that folder's license. Copyright (C) 2026 Alex Brodsky for those changes and the files outside the three folders.

## Release builds

A release build contains code from all three folders, so it is distributed under AGPL-3.0-only as a whole. The MIT parts keep their own notices: in a release archive, T3 Code's license is `LICENSE-T3CODE`, and `warp/LICENSE-MIT` covers only the `warpui_core` and `warpui` crates. Each release is built from the tag of the same name in this repository, and that tag is its complete source.

The `@albro3459/t3-code-warp` npm package is only a launcher, made of T3 Code's MIT code, and carries T3 Code's license. The release archive it downloads is the AGPL build above.

T3 Code's web client lists its own third-party notices. Warp's fallback fonts ship with their licenses beside them: `OFL.txt` (SIL Open Font License 1.1) for the Noto fonts and `hack-nerd-font/LICENSE.md` for Hack Nerd Font.

Section 13 of the AGPL applies when you change this project and let other people use it over a network: you must offer them the source of your version. A release offers its own with the Source link next to the version in Settings.
