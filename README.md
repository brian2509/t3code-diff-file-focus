# t3code-diff-file-focus

**Works with T3 Code Nightly, tested up to `0.1.16-nightly.20261210.6017` (Windows).** Stable
releases are untested.

An unofficial mod for the [T3 Code](https://github.com/pingdotgg/t3code) desktop app on Windows.
It changes the Diff panel and the PR Code tab to show one file at a time, with keyboard
stepping, zoom and a denser, higher-contrast diff.

> [!WARNING]
> **Experimental and unreviewed. Use at your own risk.**
>
> - This is a quick personal hack. Nobody reviewed the code line by line; it was built and
>   tested by trying it, not designed.
> - It rewrites files inside your installed T3 Code (`resources\server.asar`). With `-Watch` it
>   also runs a background task that closes and restarts T3 Code after updates. Any of that can
>   break the app, lose unsaved work in it, or stop working after any T3 Code update.
> - It is not affiliated with or endorsed by T3 Code or its authors. Do not report problems
>   you hit with it to them.
> - No warranty of any kind. If something goes wrong, run the undo below or reinstall T3 Code.

## What it does

- **One file at a time.** The Diff panel and the PR Code tab open on the first changed file. A
  bar above the diff shows the path, "3 of 12", `‹` `›` buttons and **All files**, which
  switches back to the full stream (**One file** returns). Clicking a file in the tree shows
  that file.
- **`f` / `F`** step to the next / previous file when focus is in the diff or the file tree.
  Typing in the composer or a comment box is untouched. With both views on screen, the one
  that holds focus steps.
- **Ctrl+wheel** over the diff zooms it, 60–250%, remembered across restarts. The % chip in the
  bar resets it.
- **Denser diff.** 12 px code on 20 px rows at 100%, no gaps around "unchanged lines"
  separators, separators one row tall, 20 px file tree rows.
- **Word highlights** inside changed lines, on soft green and red rows with grey line numbers.
- **The tree follows along.** Its selection moves with `f` / `F` and the arrows.
- **Files load ahead.** The Diff panel fetches each file's patch only when it scrolls near view,
  which one file at a time never does. The mod fetches the neighbours of the file on screen
  right away and the rest of the diff (up to 300 files) in the background, 4 every 400 ms. The
  PR Code tab pages its file list from GitHub; the mod keeps fetching pages while one file is
  shown.

## Requirements

- Windows, with T3 Code installed per user in `%LOCALAPPDATA%\Programs\t3code`.
- Windows PowerShell 5.1 (built in). Node.js on `PATH` is used when present; otherwise T3 Code's
  own Electron runs the patcher.
- T3 Code Nightly; tested on the December 2026 nightlies up to `0.1.16-nightly.20261210.6017`.
  Stable installs to the same folder, so the scripts find it, but its code is untested. When a
  build does not match, the patcher refuses and changes nothing.

## Install

Clone or download this repository anywhere. Then pick one:

```powershell
# Apply once. A T3 Code update removes the mod; run this again afterwards.
powershell -ExecutionPolicy Bypass -File .\install.ps1

# Apply and keep it applied: also installs the watcher described below.
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Watch
```

Either way the script waits for you to quit T3 Code (File > Quit or the tray icon), patches
`server.asar`, clears the app's HTTP cache, and starts T3 Code again. A plain run keeps a
watcher you installed earlier. With `-Watch`, keep the folder where it is; the watcher runs the
scripts from there.

`patch.mjs` refuses to patch when the app's minified code no longer has the shape it expects,
and leaves the app as is. When only the PR Code tab no longer matches, it patches the rest and
prints a warning.

## Staying applied (`-Watch`)

An update replaces `server.asar` and drops the mod. `watch.ps1` runs at logon as the scheduled
task "T3 Code diff mod watcher" (no console window) and checks the archive every 5 s:

- T3 Code closed: it patches right away.
- T3 Code just relaunched by the updater (started under 2 minutes ago, right after the archive
  changed): it closes T3 Code, patches, and starts it again.
- T3 Code open longer: it shows a notification and patches the moment T3 Code quits.
- The new build no longer matches the mod: it shows a notification and leaves T3 Code alone
  until `patch.mjs` changes.

A new version of `patch.mjs` counts as a change too: the watcher applies it the same way.
`watch.log` records what it did. To stop auto-reapplying but keep the mod, run
`powershell -ExecutionPolicy Bypass -File .\watch.ps1 -Uninstall`.

## Undo

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Restore
```

This removes the watcher and puts the original `server.asar` back from `server.asar.orig`.
Reinstalling T3 Code also undoes everything except the watcher; remove that with
`watch.ps1 -Uninstall`.

## How it works

`patch.mjs` patches four chunks of the web client inside `resources\server.asar`, found by
regex so minified names may change between builds:

| Chunk                    | Change                                                                   |
| ------------------------ | ------------------------------------------------------------------------ |
| `DiffPanel-*.js`         | Focus state, bar, f / F, zoom, prefetch, word highlights, metrics, CSS   |
| `PullRequestCodeTab-*`   | The same for the PR Code tab, plus page loading and tree selection      |
| tree chunk               | `itemHeight: 20` on the diff file tree (shared by both views)            |
| thread key handler chunk | Lets f / F from either view through instead of into the composer         |

It appends the patched chunks to the archive and points the asar header at them, so
`server.asar.unpacked` stays valid. The original is kept as `server.asar.orig`; a newer version
of this script re-patches from it. `node patch.mjs --check` only reports whether it applies.
A lock file next to the archive keeps the watcher and the installer from patching at once.

The diff scroller positions rows from its own size model, so the CSS sizes and the
`itemMetrics` passed to it must agree: lines and separators `round(20 × zoom)` px, file headers
32 px at every zoom, no block spacing. The code view compares options shallowly and re-renders
every diff when one changes, so the metrics object is rebuilt only when the zoom changes.

`tools/dump-asset.mjs` copies client chunks out of an archive for reading.

## License

[MIT](LICENSE)
