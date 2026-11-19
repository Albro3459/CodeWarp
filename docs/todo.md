# TODO

Work found and put off, with where it should land.

## Warp gets the focus back when you return to a thread

For #7 (`warp-tab-isolation`). Found while merging T3 Code v0.1.10 on Nov 18, 2026.

v0.1.10 puts the caret back where it was when you open a thread (`restoreFocusOnThreadEnter` in `t3code/apps/web/src/lib/terminalFocus.ts`). It tracks `focusin` events and only knows the composer and T3's own terminals. Warp's iframe is neither, so coming back to a thread where you were typing in Warp puts the caret in the composer, or in the terminal drawer when it's open. The panel still shows Warp, and you have to click it to type there again.

Fix: record Warp as the thread's last focus when its frame takes focus. On the way back in, call `requestWarpFocus` when the panel shows Warp and `warpDisabledReason` is null. #7 ties Warp tabs to threads, so it decides what returning to Warp means.

Read from the code. Not reproduced in the dev page yet.
