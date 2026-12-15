# Local build

Fork of [Nolikzero/claude-terminal-panel](https://github.com/Nolikzero/claude-terminal-panel),
renamed to `local.claude-terminal-panel-local` so a Marketplace update cannot overwrite it. It
targets one machine only — there is no publish step, and there must not be one.

`CLAUDE.md` holds the rules and the architecture; this file holds everything about building,
packaging and setting the extension up. Findings and dead ends live in `LEARNINGS.md`.

## Build and install

`vsce` needs Node 20 or newer, but not Node 25 — see Gotchas. The default on this machine is
Node 25, so a usable version goes in front of it. VS Code sits in `/Applications`.

```sh
cd ~/claude-terminal-panel
export PATH="$HOME/.nvm/versions/node/v20.19.0/bin:$PATH"
npm ci
npm run lint && npm run compile
npm run package
"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" \
  --install-extension claude-terminal-panel-local-1.2.0.vsix --force
```

`--force` matters: without it VS Code skips an install whose version is already present, which is
the normal case while iterating on one version.

Then reload the window (`Developer: Reload Window`) or restart VS Code. A manifest change —
commands, menus, settings — only takes effect after that. Note that reloading kills any Claude
session running inside the panel, since it lives in the extension's PTY.

There is **no test suite**: no test script, no framework, no `.vscode-test`. Verification is
`npm run lint && npm run compile`, optionally `npx tsc --noEmit -p tsconfig.json` and
`npx tsc --noEmit -p media/tsconfig.json`, then packaging, installing and exercising the panel by
hand.

## Package contents

`node-pty` loads its binary from `build/Release`, `build/Debug` or `prebuilds/<platform>-<arch>`
only (`node_modules/node-pty/lib/utils.js`), picking the directory from `process.arch`. The
`.vsix` therefore carries **all four** prebuilds — `darwin-x64`, `darwin-arm64`, `win32-x64`,
`win32-arm64` — and no platform tag, so one build installs on Intel and ARM alike. That costs
2.96 MB in total. Everything else is dropped: `.pdb` debug symbols, `bin/`, sources, `deps/`,
`third_party/`.

Two things break silently if they slip:

- **`spawn-helper` must sit next to the loaded `pty.node` and be executable.**
  `lib/unixTerminal.js:29` derives its path from the directory the module came from. `npm ci`
  leaves the file at 644 and `vsce` copies that mode into the archive, so the module loads and
  every spawn dies with `posix_spawnp failed`.
- **A missing prebuild only shows on the machine that needs it**, as
  `Cannot find module './prebuilds/<arch>//pty.node'`.

`scripts/verify-package-payload.js` covers both and runs automatically as `prepackage` and
`postpackage`. It restores the executable bit, refuses an incomplete prebuild set, and fails the
build if `.pdb` files were packaged. To check by hand:

```sh
node scripts/verify-package-payload.js --source
node scripts/verify-package-payload.js --vsix
unzip -Z -l *.vsix | grep spawn-helper       # both darwin entries must read -rwxr-xr-x
npx @vscode/vsce ls | grep -E "resources|dist/extension.js|media/main.js"
```

`resources/panel-statusline.js` must be in that last list — without it the status line silently
stays hidden.

### Linux

`node-pty` 1.1.0 ships **no** Linux prebuild. `scripts/prebuild.js` exits 1 there and the install
falls back to `node-gyp rebuild`, which produces `build/Release/pty.node` and
`build/Release/spawn-helper` — both already negated in `.vscodeignore`. So a `.vsix` packaged **on
Linux** supports Linux with no change to this repository, and one packaged on macOS never can:
there is nothing to bundle. A Linux binary in the archive does no harm on macOS, because
`loadNativeModule` tries `build/Release` first, catches the failure and moves on to `prebuilds/`.

## Differences from upstream

| Area                 | Change                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tab levels           | two: Claude Terminal tabs (groups) in a horizontal bar above the terminal, each holding its own terminal tabs in the vertical bar on the right. A group owns a working directory and its terminals inherit it — see below                                                                                                                                                       |
| Status line          | Claude's status data rendered natively at the bottom edge instead of as text in the scrollback; `claudeTerminal.statusLine` switches it off                                                                                                                                                                                                                                     |
| Title bar            | `Resume Session in Current Tab…` and `Continue Last Session in Current Tab` respawn the **active** tab with `--resume` / `--continue`, in the tab's own directory                                                                                                                                                                                                               |
| Commands             | `New Terminal Tab (Resume Session…)` and `(Continue Last Session)` do the same in an **additional** tab; Command Palette only                                                                                                                                                                                                                                                   |
| Tab tooltip          | shows the working directory, because Claude Code stores session history per directory                                                                                                                                                                                                                                                                                           |
| Engine choice        | asked once per tab group (**Claude Code**, **OpenCode** or **Codex**), never per terminal; a group runs one CLI and every tab in it remembers that engine for restart/resume/continue; each CLI's name, accent and session arguments sit in `ENGINES` (`src/types.ts`); the status line covers Claude and Codex (`src/codexStatus.ts` reads Codex's session file), not OpenCode |
| Editor row           | the open file sits above the status line with its selected range; clicking it puts the **selected code** into the prompt, `@path` only when nothing is selected                                                                                                                                                                                                                 |
| `claudeTerminal.cwd` | fixed working directory independent of the open folder, `~` allowed                                                                                                                                                                                                                                                                                                             |
| File links           | paths outside the workspace and the terminal's cwd ask before opening                                                                                                                                                                                                                                                                                                           |
| Icons                | SF Symbols at SF Pro Medium instead of codicons, in the theme's own grey; regenerate with `scripts/render-icons.sh` — see below                                                                                                                                                                                                                                                 |
| Locale               | the PTY gets `LANG=en_US.UTF-8` when VS Code carries no locale, or Claude Code's copy (`pbcopy`) turns umlauts into Mac Roman garbage                                                                                                                                                                                                                                           |
| Nonce                | `crypto.randomBytes` instead of `Math.random`                                                                                                                                                                                                                                                                                                                                   |
| Build chain          | no `@electron/rebuild`, no `node-abi`, no `postinstall`                                                                                                                                                                                                                                                                                                                         |

## Tab groups

Two levels of tabs. The horizontal `#group-bar` above the terminal holds **Claude Terminal tabs**
(groups); the vertical `#tab-bar` on the right holds the **terminals of the active group**, as it
always has. Both bars are drawn by the webview rather than contributed to the VS Code title bar,
which is what lets the `+` for a new group sit beside the group tabs at all: title-bar actions are
right-aligned there, with no contribution point that would move one next to a tab. It comes behind
the tabs, like the `+` in the inner bar, and is `position: sticky` at `right: 0` so a row of groups
too wide for the panel scrolls under it instead of pushing it out of reach.

A group is **named after the last segment of its working directory** — `claude-terminal-panel`,
`figma-cli`, `designdone.de` — because that is what tells two groups apart; a filesystem root with
no last segment falls back to the CLI label. The name is **never truncated**: `.group-tab-name`
carries no `max-width` and no ellipsis, so a long folder name simply makes the bar scroll sideways,
with the `+` pinned to its right edge. The rename field grows with what is typed for the same
reason.

The CLI shows as colour instead — `#d97757` for Claude, `#9d7cd8` for OpenCode, `#10a37f` for Codex, the same
accents the inner tabs use, on a 2px bar along the group tab's bottom edge (the inner tabs already
own the left edge). The bar is a `::after` pseudo-element fed by a
`--group-accent` custom property rather than a border, because the inactive state dims it to 0.45:
`opacity` on the tab itself would take the name and the waiting-for-input pill down with it. The
**A group runs one CLI.** The engine is chosen once, when the group is created, and the `+` in the
terminal bar opens another terminal of that same CLI without asking again — so a tab
only ever sits in a group of its own CLI, and the group's name and accent describe
every terminal in it rather than just the first. The `+` tooltip names the CLI it will open.
`New Terminal (Resume Session…)` and `(Continue Last Session)` run the group's own CLI: `claude
--resume` / `--continue`, `codex resume` / `resume --last`. They are refused in an OpenCode group,
which has no such start.

There is no way past the rule. `New Terminal with Custom Command` used to be one — it ran whatever
was typed, so `opencode` in a Claude group produced an OpenCode tab there — and it is gone, along
with the help parser and path completion it needed. The panel supports the CLIs in `ENGINES` and nothing
else, so a free-text command line had no remaining job. Per-tab flags go in `claudeTerminal.args`.

**Double-click a group tab to rename it.** The `.group-tab-name` span is swapped for an input in
place — Enter commits, Escape reverts, blur commits — and the host refuses an empty or unchanged
name, answering with a `groupsUpdate` either way so the bar always shows the name that actually
applies. Default names carry no number, because a number would only sit in front of the name you
are about to type.

Two details make the field survive its surroundings. `renderGroupBar` rebuilds the whole bar on
every `groupsUpdate`, and those fire for unrelated reasons (another group's terminal starting to
wait for input), so the renaming group's id and the current draft are held on the webview context
and the field is re-opened after the rebuild — after appending, since a detached element cannot
take focus. And the blur handler checks `input.isConnected`: without it, being torn out by that
same rebuild would read as a blur and commit the half-typed draft.

A group owns a working directory. Creating one asks for it exactly as opening a tab always did
(`PtyManager.selectWorkingDirectory`, a QuickPick only in a multi-root workspace); every terminal
opened in the group then starts there without asking again. That makes a group one project, which
is the unit Claude Code already works in — session history lives per directory, so `--resume` in
any tab of a group offers that group's sessions.

**Terminal ids stay globally unique across groups.** They key `PtyManager.ptys`, the status line's
`<terminalId>.json`, `MY_TAB_ID` / `CLAUDE_PANEL_TAB_ID` in the PTY env, the inter-agent presence
file and the webview's `#terminal-<id>`. Because they never collide, no per-tab message carries a
group id and none of those contracts had to learn about grouping; `groupsUpdate` is the only new
message going out, `newGroup` / `closeGroup` / `switchGroup` the only ones coming back.

Switching groups tears nothing down. `switchToTerminal` already hides every wrapper but one, so the
inactive groups' xterm instances and their scrollback simply stay hidden and survive.

### Behaviour worth knowing

- The last group cannot be closed and renders without a close button; closing a group's last
  terminal closes the group with it, unless it is the only one — then a fresh terminal opens in
  the same directory.
- `Cmd+Alt+Left/Right` cycle terminals **within** the active group, so the shortcut can never land
  in another working directory. `Cmd+Alt+Up/Down` cycle groups.
- A terminal waiting for input in a group that is off screen shows its pill on the **group** tab —
  otherwise that notification would have nowhere to appear.
- The group **shape** survives a window reload; the processes do not. See "Remembering the
  layout" below.
- The group bar has a fixed 28px height and is in the document from the first paint, even while
  empty, so it is part of the box `measureInitialDimensions` measures rather than a later height
  change the PTY would never hear about.

### Remembering the layout

The groups are written to `context.workspaceState` under `claudeTerminal.layout` — workspace scope,
not global, because groups carry working directories and those belong to a project. Saved on
structural change only (create, close, rename, switch), never from `sendGroupsUpdate`, which also
fires whenever a tab starts or stops waiting for input and would turn a prompt flicker into a disk
write.

The record is index-based and free of ids, since ids are minted per run: per group the name, cwd,
engine, workspace folder index, tab count and which tab was on screen, plus which group was active.
It is read back as `unknown` and narrowed field by field — it comes off disk, where an older shape
of the extension or a hand edit could have left anything — with the tab count clamped to 16 so a
corrupt entry cannot open hundreds of terminals, and groups whose directory no longer exists
dropped.

**Restored tabs are cold.** The extension host dies with the window, so the processes are gone and
there is no scrollback or session to bring back; what returns is the shape. Starting a CLI per
restored tab would cost a Claude session per tab on every reload, and those count against the
account's limits — so a restored tab exists in the bar with no process, and starts the first time
it is switched to. Only the one tab that was on screen starts immediately, because switching to it
is exactly what the restore does last.

Waking one goes through the normal measurement path rather than spawning straight away. The webview
sends `terminalReady` once per tab and a cold tab has already spent that report, so the host sends
`startTerminal`, the webview clears `readySent`, re-fits and reports again — which is what the host
was waiting for. That keeps the rule the whole startup path exists for: a process learns its window
size before it paints its first frame. `handleTerminalReady` and `handleResize` both ignore a cold
tab; without that, every reload would log `resize of unknown terminal` once per restored tab and
train you to ignore the one warning that matters.

A **webview** rebuild is a different thing entirely and needs none of this: moving the panel to the
other sidebar or running `Developer: Reload Webviews` leaves the extension host and its PTYs alive,
and `handleReady` finds the tabs still in the state manager and recreates their wrappers. The
scrollback is not replayed — the host forwards PTY output and keeps no copy — so a rebuilt webview
starts every tab empty while the processes carry on. Collapsing the view does not rebuild it
(`retainContextWhenHidden`), so the common case keeps its history.

## Icons

Every icon the fork contributes is an **SF Symbol at SF Pro Medium**, rendered from macOS by
`scripts/render-icons.sh` into `media/icons/`. Regenerating them needs the Swift command line
tools; the script is the only reason those PNGs are reproducible rather than mystery binaries.

| Slot                  | Symbol                   |
| --------------------- | ------------------------ |
| Resume Session        | `clock.arrow.circlepath` |
| Continue Last Session | `forward.frame`          |
| Restart Terminal      | `arrow.clockwise`        |
| View container        | `viewfinder`             |
| Webview `+`           | `plus`                   |
| Webview `×`           | `xmark`                  |

**They are PNGs, not SVGs.** AppKit rasterises a symbol when it draws it — a PDF exported from
`NSImage.draw` contains `/Im1 Do`, an image, with no paths to lift out. They are therefore rendered
at 3x (36pt on a 48×48 canvas) and scaled into VS Code's 16px box. The common square canvas
matters: the symbols have different natural aspect ratios, and without it VS Code would scale each
to a different apparent size.

**Availability follows the OS, not the SF Symbols app.** A name introduced in a later release fails
with `SYMBOL NOT FOUND` even though the app lists it — `clock.arrow.trianglehead.counterclockwise.rotate.90`
does exactly that on macOS 13. Check a new name by running the script before wiring it in.

**Colour.** The three title-bar actions ship a light/dark pair, and VS Code picks by theme type —
so the file named `light` carries the _dark_ grey `#3B3B3B`, the one named `dark` carries
`#CCCCCC`. The view container contributes a single path with no pair, so it uses one balanced grey:
`#797979` measures 4.10:1 on Light Modern's `#F8F8F8` and 4.08:1 on Dark Modern's `#181818`, where
a single `#3B3B3B` would fall to 1.59:1 on dark.

The webview's two buttons carry no colour at all. They are applied as CSS `mask-image` over
`background-color: currentColor`, so one file follows the theme the way a codicon does — which is
also why the webview's CSP had to gain an `img-src`: a mask is an image fetch, and the policy
starts at `default-src 'none'`.

### Why not codicons

The three title-bar actions were codicons and could not be made consistent. VS Code colours the
debug ones globally, through a theming participant that builds its selector with
`ThemeIcon.asCSSSelector` at runtime — which is why the class name appears nowhere in the shipped
bundle, and why `$(debug-continue)` renders blue (`#007ACC` light / `#75BEFF` dark) and
`$(debug-restart)` green (`#388A34` / `#89D185`) even in a view title bar. `$(history)` had no such
colour and fell through to `icon.foreground`, black-ish at `#3B3B3B` in Light Modern.

It was also the lightest of the three. Measured at 16px as summed alpha coverage: `history` 49.4,
`debug-continue` 60.7, `debug-restart` 60.3. Nothing in the coloured debug family combined a
distinct shape, a matching weight and a defensible meaning — `debug-reverse-continue` matched the
weight at 61.7 but is a mirrored Continue, and `debug-step-back` looks distinct but drops to 47.6.
SF Symbols have the weight axis that the codicon set does not.

## Status line

Model, token counts and rate limits are not in the PTY stream. Claude Code hands them only to the
configured `statusLine` command, as JSON on stdin. The source is therefore always a script, and
the extension is the reader:

1. `ptyManager` puts `CLAUDE_PANEL_TAB_ID` and `CLAUDE_PANEL_STATUS_DIR`
   (`<os.tmpdir()>/claude-terminal-panel/status/<window token>`) into every PTY's environment.
2. The producer writes `<tab id>.json` there — its own flat schema, mode 600, atomically through
   a temp file plus rename — and prints nothing.
3. `statusLineWatcher.ts` watches that directory and turns each write into a `statusLine` message
   for the webview, which draws the row.

Since 2026-10-06 a second producer writes next to the first: the `panel-bridge` mod, a Claude Code
function-hooks plugin that runs inside the Claude process and writes `<tab id>.live.json` on every
model request, tool call and state change. The watcher merges the two. See [Live bridge](#live-bridge).

### Providers

`claudeTerminal.statusLineProvider` decides who supplies the producer:

| Value               | Behaviour                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bundled` (default) | The extension appends `--settings` with `resources/panel-statusline.js` at spawn time. Works with no setup; `~/.claude/settings.json` is never modified. An existing `statusLine` command is passed along as `CLAUDE_PANEL_DELEGATE` and run afterwards with the same stdin but without the `CLAUDE_PANEL_*` variables — its side effects survive, its text output is dropped |
| `own`               | Environment variables only. Your own script has to detect `CLAUDE_PANEL_TAB_ID` and write the file. That is the arrangement on this machine: `~/.claude/statusline-command.sh`, backup next to it as `.bak`                                                                                                                                                                   |

The bundled producer runs under VS Code's own Electron binary (`ELECTRON_RUN_AS_NODE=1`), so
neither `node` nor `jq` has to be on `PATH`. That prefix belongs in the command string, never in
the PTY environment — otherwise every Electron app started from that terminal inherits it.
`--settings` is only added when the command's basename is `claude`, so `gemini` and `aider` never
see an unknown flag.

`claudeTerminal.statusLineCompactBudget` sets the target behind the compaction counter
(`Compacted 1/3`); `0` shows the count alone.

### Writing your own producer

With `statusLineProvider: "own"`, write this shape to
`$CLAUDE_PANEL_STATUS_DIR/$CLAUDE_PANEL_TAB_ID.json`:

```json
{
  "model": "Opus 5",
  "effort": "high · fast",
  "cwd": "~/project",
  "usedTokens": 254321,
  "totalTokens": 1000000,
  "usedPercent": 25.4,
  "sessionPercent": 70,
  "sessionResetsAt": 1785940000,
  "sessionResetsInMin": 84,
  "weekPercent": 55,
  "weekResetsAt": "Fri 8:00 PM",
  "compacted": 1,
  "compactBudget": 3,
  "compactAuto": 0,
  "updatedAt": 1785941594
}
```

Only `usedTokens`, `totalTokens` and `usedPercent` are required; anything else may be `null` and
is then left out of the row. Write atomically — the watcher must never see a half-written file.
Print nothing when the panel variables are set, or the line shows up twice.

Write `sessionResetsAt` (Unix seconds) as well as `sessionResetsInMin`: the absolute point is what
survives being remembered, and the minutes are recomputed from it at render time.

### Progress lists

> Contract v1, agreed 2026-11-12. **Tab lists are read and drawn** (`src/progressWatcher.ts`,
> `media/progressChip.ts`); project lists are not read yet.

Each tab list is drawn as a chip under the prompt chip: mark, title, finished / total, run time
and time left; one cell per item; the running or waiting item on the left of the foot, the
failed ones on the right with their notes and logs in the tooltip. A finished or cancelled chip
stays until its × is clicked, which hides that run's chip; the file stays until the tab closes,
so a program reading it from outside (`kuza status`) still finds the last run. `npm run probe` covers both halves
(`progress-list.js`, `progress-chip.js`).

A long-running program (a check runner, a build, a migration) or a project can hand the panel a
list: a title and entries, each with a state. There are two places, one format:

| List    | Path                                                                    | Written by                    | Lives                                                                                                   |
| ------- | ----------------------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------- |
| Tab     | `$CLAUDE_PANEL_STATUS_DIR/progress/$CLAUDE_PANEL_TAB_ID/<list id>.json` | a program running in that tab | until the tab closes or a list with the same `id` replaces it; the writer never deletes it when it ends |
| Project | `<group cwd>/.claude/progress/<list id>.json`                           | the project, committed to git | across sessions; every tab of the group shows it                                                        |

- `<list id>` matches `[a-z0-9-]{1,40}` and equals the file's `id` field.
- **Without both panel variables a program writes nothing** and behaves as before. Any process
  started from a panel tab inherits them, a Bash tool call of Claude included.
- Tab lists live in a subfolder on purpose: the watcher reads every `.json` directly inside
  `$CLAUDE_PANEL_STATUS_DIR` as a tab's snapshot.

```jsonc
{
  "v": 1,
  "id": "kuza-check",
  "title": "kuza check",
  "state": "running", // running | done | failed — for a project list, running = in progress
  "pid": 12345, // tab lists only; running with a dead pid is shown as cancelled
  "startedAt": 1794484219373, // ms
  "updatedAt": 1794484662071, // ms
  "expectedSeconds": 1900, // optional
  "paused": { "reason": "CPU throttled", "since": 1794484650000 }, // optional; absent = not paused
  "detail": "/tmp/kuza-check-ab12", // optional path, absolute; a project list may give it relative to its cwd
  "items": [
    { "id": "test", "label": "test", "state": "ok", "seconds": 71 },
    { "id": "window", "label": "window", "state": "running", "startedAt": 1794484600000 },
    {
      "id": "height",
      "label": "height",
      "state": "failed",
      "note": "…",
      "log": "/tmp/…/height.log"
    },
    { "id": "mail", "label": "mail", "state": "pending" }
  ]
  // item.state: pending | running | ok | failed | blocked | info
  // item fields beyond id, label, state are optional: seconds, startedAt, note, log
}
```

`paused` exists so a wait between two entries (the runner holding off while macOS throttles the
CPU) does not read as a hang. All times are milliseconds, like `.live.json`.

A list cancelled from outside (Ctrl-C, a crash) cannot write its end: it stays `running` with its
running item, and the panel shows it cancelled once its `pid` is dead, with `updatedAt` as the end
and that item as open. `blocked` items need only a `note` saying what is missing.

**Writers**

- Write atomically: a temp file in the same folder whose name does **not** end in `.json`
  (`.<list id>.tmp-<pid>`), then `rename`.
- Create the folder with `mkdir -p`, mode 700; the file gets mode 600.
- A few writes per second at most. Two per entry plus one per pause is the expected rate.
- Unknown fields are ignored; `v` only goes up for an incompatible change.

**What the reader promises**

- The file is as untrusted as terminal output: at most 200 items, `title` and `label` cut at 120
  characters, `note` at 500, everything set as text, never as HTML, and no path is opened without
  asking.
- A file that does not parse is dropped and the last good one stands.
- Closing a tab, or the window's own startup cleanup, removes `progress/<tab id>/`.

**Reading a tab list from outside the panel** (for a `status` command in another terminal): the
newest file by `updatedAt` among
`$TMPDIR/claude-terminal-panel/status/*/progress/*/<list id>.json`. That path shape is part of
the contract.

### Process monitor

Every Bash call Claude makes in a tab shows as a chip in the progress chip's form (Daniel,
2026-11-13; pictures and decisions in `Sessions/Fortschritt-Auftrag.md`). Folded: spinner or
✓/✕, the command, the run time, `exit N` in red when it failed. Open: the command after a `$`, then
its output, read-only, colour codes kept, in a box of fixed height (8 rows) so the terminal does not
refit while the output grows. The box scrolls through the whole output (the host keeps the last 500
lines, `SHELL_LINES`); it follows the newest line while it sits at the end and stays where it is
once scrolled up, across every rebuild of the bar. A foreground call's chip goes when the call ends; a background call's stays,
finished, until its × is clicked. A call that writes a progress list shows no chip of its own: its
output appears inside that list's chip when the chip is open, and stays there after the call ends.

**Where the output comes from.** The `panel-bridge` mod lists the calls under `shells` in the live
file (above). Claude Code writes every Bash call's output, stdout and stderr interleaved, to
`<tmp>/claude-<uid>/<project>/<session id>/tasks/<task id>.output` and appends
`[exited with code N]` when a background call ends, `[killed]` when TaskStop ended it (shown as
failed, without an exit code); it deletes a foreground call's file when the call returns (measured
with Claude Code 2.1.323). The session id in that path is the one the process started with: after a
`/clear` the session has a new id and the folder stays where it was, so the mod sends every id the
process has had (`sessionIds`). `src/shellWatcher.ts` looks for the folders of those ids under
`/tmp`, `/private/tmp`, `os.tmpdir()` and `$CLAUDE_CODE_TMPDIR`, reads each running call's file
every 500 ms from its byte offset and keeps a 16 kB tail. A background call names its task id, and
if none of its own folders holds the file, every session folder is searched for that id (at most
every 5 s); a foreground one does not, so it takes the oldest unclaimed file born after it started,
in its own process's folders only.

**This path is Claude Code's internal layout, not a contract.** If an update moves it, the chips
still appear (the mod's list is ours) and say "Output not readable" after 5 s instead of staying
empty.

**Which call feeds a list.** The newest call that started between 60 s before and 2 s after the
list's `startedAt` and was still running when the list began; an hour-old `npm run watch` is never
taken for the writer.

### Before the first render

Claude Code only runs the statusLine command when it renders its own status line, which happens
after its first output — so a fresh tab has no data for a while. The watcher therefore keeps what
it last saw, under `status/last/`:

| File                 | Contents                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `<sha1 of cwd>.json` | the last full snapshot for that working directory — model, context, everything                                                       |
| `limits.json`        | session and weekly rate limits, which belong to the account rather than a directory, so a first tab in a new folder still shows them |

`limits.json` is a running channel between tabs, not just a starting value. A tab whose Claude is
idle can show a percentage another tab has already superseded: the number exists only in Claude's
payload, so unlike the countdown it cannot be recomputed from the clock. The watcher therefore also
watches `last/` and polls it every 30 s, and hands newer limits to every tab whose own snapshot
predates them. The tab's `updatedAt` stays as it was — model and context really are old, and the
limits row is exempt from the stale dimming anyway.

`limits.json` also fills in live snapshots, not just the initial one: Claude Code leaves
`rate_limits` out of its payload until the session has made a request, so the first snapshots
carry no Session and Week at all. Only fields the snapshot lacks are filled — a live value always
wins over a remembered one.

When a tab is created, the extension sends that combination straight away. Its `updatedAt` is old,
so the row renders greyed out until the first real snapshot replaces it. The session countdown is
recomputed from `sessionResetsAt`, and if that point has already passed the session values are
dropped rather than shown stale — the window reset, so the old percentage says nothing about the
new one. `status/last/` deliberately survives a window reload; the per-tab files do not.

### One directory per window

The per-tab files live in `status/<window token>/`, one directory per extension host, while
`status/last/` stays at the root because sharing it between windows is the point.

They used to share a flat directory, and both cleanups walked it: the one at startup deleted every
file it found, and the one at shutdown walked everything the watcher had _seen_ — which on a shared
directory includes other windows' tabs. Either way a live tab in another window lost its file, the
watcher there read `ENOENT` and reported `null`, and the row collapsed to just the editor line
until Claude next rendered. For an idle tab that is never. Both directions were reproduced against
the real module before this changed.

Two things keep it honest now: a missing file no longer clears a tab the watcher still knows about
(only `removeTerminal` does that), and a window directory is only pruned as abandoned after a day
without a stamp — the same 30 s interval that polls the limits touches its own directory, so a live
but idle window is never mistaken for a dead one. Removing it would take the `fs.watch` with it,
silently, because the watch follows the inode rather than the path.

### Behaviour worth knowing

- **Cancelling the session picker no longer kills the tab.** `claude --resume` ends with exit code
  1 when the list is dismissed with Escape (measured against the real CLI in a PTY), and by then
  the session the tab was running is gone — the resume killed it to make room for the picker. The
  tab therefore carries a recovery plan: on exit code 1 it comes back with `--continue`, the newest
  session of its own directory, which is the one that was running. If that fails too — an empty
  directory answers `No conversation found to continue`, also code 1 — it starts a plain session.
  A tab opened by `New Terminal Tab (Resume Session…)` has no previous session, so its plan is the
  plain start alone. Each step is consumed once, so the third exit prints the familiar
  `[Process exited with code 1]` instead of restarting again; `Restart` and `Continue` drop a
  pending plan, and so does an exit with any other code. Driven end to end against the real
  provider with `vscode` and `node-pty` stubbed out: resume → `--continue` → plain → message, plus
  a plain tab exiting 1 and a resumed tab exiting 0, neither of which respawns.

- The producer's file only updates when Claude re-renders its status line, which is at turn end,
  not per model request (measured, `LEARNINGS.md`). The live bridge below fills the gap inside a
  turn. Idle, the last value stands; `updatedAt` older than 60 s greys the row out, unless the
  live state says `busy` — a two-minute Bash run is not a stale row.
- Tabs running something other than Claude never write a file, so their row stays hidden.
- Showing or hiding the row changes the terminal height, so the webview refits xterm afterwards.
- The stop button leads the main row and writes Escape into the PTY. Its 36px disc is the same
  box a ring uses, so it sets the row height to a constant — one refit, not one per draw.
- Four 36px rings carry context, session limit, weekly limit and compactions. They wrap as a
  group before any of them is dropped — a ring that quietly disappeared would read as a missing
  limit rather than as a narrow panel. Measured in a headless render of the real view:

  | Panel width | Status line | Main row                                          |
  | ----------- | ----------- | ------------------------------------------------- |
  | ≥ 439px     | 103px       | one line: stop, model, all four rings             |
  | 253–438px   | 147px       | two lines, the split moving right as it narrows   |
  | 191–252px   | 191px       | three lines, stop and model still sharing the top |
  | 177–190px   | 191px       | three lines, stop and model alone on the first    |
  | < 177px     | 235px       | four lines                                        |

  The main row is one flat sequence — stop button, model, then a ring group per item — so the
  rings wrap one at a time instead of dropping as a block. The stop button is first in the DOM
  and a flex item cannot wrap backwards, so it holds the head of the first line at every width.

  The steps move with the UI font: they were 20–40px wider before SF Compact Display, which is
  about 10% narrower than a default sans at the same size. Re-measure after any font change.

  They were also measured with the effort badge in its long form, `HIGH · FAST`, which is about
  50px wider than the plain `HIGH` the badge shows without fast mode. These are therefore the
  widths at which the layout is guaranteed to fit; with the short badge each step arrives a
  little later. Re-measuring with `HIGH` will produce smaller numbers — that is not a regression.

- **The main row centres once it fits on one line**, and the leftover width then splits evenly on
  both sides — the design's 500px frame, where the two margins measure 51px each. The file row and
  the working-directory row keep the left edge, in the frame as well as here. The condition is
  measured, not a breakpoint: `StatusLineView.updateCentering()` compares the `offsetTop` of the
  row's items and only sets `.centered` when they all share one, so the trigger moves with the UI
  font and with the length of the effort badge instead of drifting away from a hard-coded width.
  A panel of 400px or less stays left-aligned whatever fits — a snapshot carrying a single ring
  fits on one line in a narrow panel too, and centring it there is not what the design shows. A
  `ResizeObserver` on the status line runs the same check after a resize, because a resize alone
  never rebuilds the row; `justify-content` changes neither the wrap nor the height, so it cannot
  feed itself. Measured over CDP in the headless harness, driving real resizes: 300px three lines
  left, 380/400/401px two lines left, 600px one line with 41.53px on each side, 700px 91.53px,
  800px 141.53px, and the row heights unchanged from the table above at every step.

- The context ring fills against the **threshold**, not against a full window, and so does the
  number in its hole: 32% of the window against a
  threshold of 60 reads as `53%`. It is not capped at 100, because past the threshold the ring
  can only stand full and how far past is the part worth knowing. The absolute percentage and
  the token counts are in the tooltip. Clicking the ring asks for a new threshold (5–95) and
  writes `claudeTerminal.contextThreshold` for the workspace (globally when no folder is open).
  Default 60.
- The row's three controls — the context ring, the stop button and the open-file row — draw no
  focus indicator. That is a deliberate call, and the stylesheet has to say it: deleting the rules
  would only hand the ring back to Chromium, which draws its own on a focused button. They stay
  real buttons with their `aria-label`s, so focus order and screen readers are unchanged; only
  the visible ring is gone. Keyboard focus is therefore invisible in this row.
- The Session ring's label reads `Credits` rather than `Sess` once the five-hour bucket is spent
  (100%): the turns still going through are billed to usage credits, and the remaining time stays
  in the line below it.
- **Blue to 60% of the fill, orange from there, red from 80%.** The level comes off how full the
  ring is, not off the raw percentage. Session and Week fill against 100, so those are the
  numbers on their faces; Session is red from 100% whatever the arithmetic says, because past the
  bucket the ring can only stand full. The context ring fills against the **threshold**, so its
  fractions are fractions of that budget — at the default 60 it turns orange at 36% of the window
  and red at 48%. The compaction ring is the exception: it counts rather than fills, one segment
  normal, the second orange, the third red, whatever budget sits behind it — a fraction would
  move that line with the budget, and the count is the number being judged. Two helpers,
  `StatusLineView.ringLevel` and `segmentLevel`, so the arc and the number in its hole can never
  disagree.
  Only the ring fill is
  set per theme kind off `body.vscode-light` — a blue that carries on Dark Modern's `#181818` is
  not the one that carries on Light Modern's `#F8F8F8`; the orange and the red are single values.
- Contrast is measured, not assumed. Every neutral text colour in the row clears 4.5:1 against
  its own ground in both theme kinds, and every coloured arc clears 3:1 — with three deliberate
  exceptions. The ring track sits below it the way a progress trough does, since the number
  inside each ring carries the value. The warning orange `#FDA400` measures 1.89:1 on a light
  ground: at that hue every tone reaching 4.5:1 has stopped being orange (the yellow it replaced
  had to go to `#8A6200` to get there, which reads brown), and a warning colour that is not
  recognisably a warning colour warns about nothing. And the danger red `#EC1500` measures 4.23:1
  light and 3.95:1 dark — one red for both theme kinds, chosen for the hue over the ratio, and
  also the stop button's hover fill so the row carries a single danger colour rather than two.
- The two lines beside each ring share one colour and separate by weight — 600 for the name, 400
  for the value. A hierarchy built on two greys does not survive the move between light and dark,
  because the distance between two greys is not the same on `#F8F8F8` as on `#181818`.
- Crossing the threshold warns
  once per tab, naming the tab because the warning can come from one that is off screen; the
  warning offers to run `/clear` in that same tab. It re-arms only once the tab falls ten points
  back below the threshold, so a session sitting on the line does not warn every few seconds.
- Two font stacks, both declared at the top of `media/styles.css`. The terminal gets
  `--panel-mono-font` (SF Mono first), everything else `--panel-ui-font` (SF Compact Display
  first); each falls through to VS Code's own token, so a machine without the SF fonts still gets
  the editor's. `ThemeBuilder.getFontFamily()` reads the mono variable off `documentElement`
  rather than keeping its own copy, and the two path rows — the open file and the working
  directory — take the mono stack too. Apple's family is **SF Compact**, not "SF Pro Compact" — SF Pro and SF Compact are
  siblings.
- The terminal's scrollbar is xterm 6's port of VS Code's scrollbar widget, not a native one.
  xterm hard-codes it to "auto" visibility, so it fades out about a second after the last scroll;
  `.terminal-wrapper.has-scrollback` pins it back on, and `ScrollManager.markScrollback` sets
  that class from `buffer.active.baseY`. The class is what keeps an idle terminal from showing a
  full-height grey strip: with nothing to scroll the widget still draws a slider, and it fills
  the whole track. The slider is 10px wide and mixed from the theme's own foreground — 45% of it
  in dark, 60% in light, which is what clears the 3:1 WCAG asks of a graphic element (3.19:1 and
  3.50:1). VS Code's `scrollbarSlider.*` tokens go into the xterm theme as the baseline, but they
  are tuned for a bar that only appears on hover and measure 1.67:1 and 1.80:1 against the
  terminal ground — at 6px and that colour the bar was rendering and still went unnoticed twice.
- Claude's own colours — diff blocks, highlights — are absolute truecolor sequences chosen for
  its `theme` setting. They do not follow the VS Code theme; the extension only supplies
  background, foreground and the 16 ANSI slots. On a light VS Code theme with Claude's dark
  default the result is unreadable; fix it with `/theme` inside the session.

### Per-model weekly limit (Fable)

Fable has its own weekly window next to the account-wide one. In a tab running Fable the week
ring shows Fable's window; in every other tab it shows the account-wide week. The label stays
**Week** either way, because the model name sits in the same row (Daniel's call, 2026-09-18). The
tooltip names the bucket, its reset, and the account-wide percentage for comparison.

Claude Code does not hand this number to the status line. Measured 2026-09-18 with 2.1.277: the
payload carries `rate_limits.five_hour` and `rate_limits.seven_day` only, both from the
`anthropic-ratelimit-unified-5h-*` / `-7d-*` response headers, and no header names a model. The
per-model window exists only in `GET https://api.anthropic.com/api/oauth/usage`, the endpoint
`/usage` calls, as a `limits[]` row with `kind: "weekly_scoped"` and
`scope.model.display_name: "Fable"`.

So the host asks it itself (`src/usageLimits.ts`):

- The OAuth access token is read from Claude Code's keychain item `Claude Code-credentials`,
  read only. It is never refreshed, written or logged; an expired token means no fetch until
  Claude Code has refreshed it.
- Every five minutes (`MODEL_LIMITS_POLL_MS`) while a tab is running, and a window skips its
  turn when another one fetched in the last four. Rows go to `status/last/model-limits.json`,
  shared by every window.
- The watcher swaps the week in on the way out only, when the tab's model starts with the row's
  name (`Fable 5.1` matches `Fable`). `limits.json` and the broadcast to idle tabs keep the
  account-wide value, so an Opus tab never shows Fable's number.
- Any failure — no token, a non-200, an unknown shape — is one line in the Claude Terminal
  output channel and leaves the ring on the account-wide week. The endpoint is undocumented and
  can change with any Claude Code update.

`node scripts/probes/model-week.js` (in `npm run probe`) checks the swap against a scratch status
directory; against the watcher before this change it fails three of seven checks.

### Live bridge

The statusLine command runs at turn end, so inside a turn the Ctx ring stood still while every
tool round trip grew the window, the waiting pill was a regex guess over PTY bytes, compactions
were counted by scanning the transcript, and cost was not shown. Claude Code 2.1.291 has
function-hook plugins ("mods"): a TypeScript module Claude Code loads as written, with hooks on
every model request, tool call, permission dialog, compaction and measurement. `resources/mods/panel-bridge/`
is one. It draws nothing in the terminal; the webview stays the only UI.

**Loading.** `ptyManager` appends the mod's folder to `CLAUDE_CODE_PLUGIN_DIRS` in the PTY
environment for every Claude tab with the status line on, whatever the provider — the mod does
not depend on the producer. The environment variable rather than `--plugin-dir`, because an older
Claude Code ignores an unknown variable but exits on an unknown flag. At `session.start` the mod
takes its own folder out of the variable again for everything the session starts (`$.env.set`), so
a nested `claude -p` from a Bash tool — which inherits `CLAUDE_PANEL_TAB_ID` too — does not load it
and overwrite the tab's file with its own state.

**What it writes**, to `$CLAUDE_PANEL_STATUS_DIR/$CLAUDE_PANEL_TAB_ID.live.json`, at most once per
100 ms (one trailing timer per burst), in one `$.fs.write` call and therefore not atomically — the
watcher drops a file it cannot parse and keeps the previous one:

```jsonc
{
  "v": 1,
  "updatedAt": 1791301234567, // ms — the producer writes seconds; the watcher converts
  "resetAt": 0, // ms of the last /clear the mod saw; 0 if none
  "cwd": "/Users/you/project", // the watcher collapses ~
  "usedTokens": 254321, // input + cache_read + cache_creation of the last main-thread request
  "totalTokens": 1000000, // the model's window, from $.session.usage()
  "usedPercent": 25.4, // the producer's arithmetic, one decimal
  "stepIndex": 7, // which request of the turn the figure came from, 0-based
  "modelId": "claude-fable-5-1", // the id; the producer's `model` keeps the display name
  "effort": "high",
  "state": "busy", // idle | busy | asking
  "stateAt": 1791301234000, // ms the state last changed
  "tool": { "name": "Bash", "summary": "npm run compile", "startedAt": 1791301250000 }, // main-thread tool at work, ms it began
  "agents": 2, // running subagents
  "compacted": 1,
  "compactAuto": 0,
  "sessionPercent": 70,
  "sessionResetsAt": 1791304800, // epoch s, like the producer
  "weekPercent": 55,
  "weekResetsEpoch": 1791760000, // epoch s; the watcher formats it
  "costUsd": 1.27,
  "prompt": "compile it", // the person's last prompt, one line; gone after /clear
  "promptAt": 1791301234000,
  "before": "SIGWINCH-Handler: Beispiel in Python oder C?", // Haiku's line on the answer `prompt` replies to
  "color": "pink", // the tab's /color
  // Bash calls for the process monitor: foreground ones while they run, background ones (at most
  // 20) until the panel drops them. `taskId` only for background calls.
  "shells": [
    {
      "key": "toolu_…",
      "command": "npm test",
      "description": "Run the tests",
      "startedAt": 1791301250000,
      "sessionId": "8158df55-…",
      "background": true,
      "taskId": "b9bxey20n"
    }
  ]
}
```

Every field but `v` and `updatedAt` is optional for the reader. Where it comes from:

| Field                                 | Hook                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `usedTokens`, `stepIndex`, `modelId`  | `turn.step` — the response's `usage` once the stream has ended, main thread only                                                                                                                                                                                                                                                   |
| `state`                               | `turn.start` → busy, `turn.complete` → idle, `classic.PermissionRequest` / `AskUserQuestion` → asking                                                                                                                                                                                                                              |
| `tool`                                | `tool.call` before and after `next(e)`                                                                                                                                                                                                                                                                                             |
| `agents`                              | `agent.spawn` adds, the subagent's `turn.complete` (carrying `agentId`) removes; the main turn's end keeps those `$.agent.list()` still runs                                                                                                                                                                                       |
| `compacted`, `compactAuto`            | `session.compact` after `next(e)`, when it was not skipped; `trigger === 'auto'` counts as auto                                                                                                                                                                                                                                    |
| `sessionPercent`, `weekPercent`, cost | `session.measure` (pushed after each turn and when a window moves a whole point) and `$.session.usage()`                                                                                                                                                                                                                           |
| `resetAt` and the zeros               | `session.end` with `reason: 'clear'`                                                                                                                                                                                                                                                                                               |
| `prompt`, `promptAt`                  | `turn.start`'s `text`, whitespace folded; a skill or a `!` line as typed (`prompt.submit` / `<bash-input>`); empty text, engine markup and local commands (`/context`) keep the last one                                                                                                                                           |
| `before`                              | `turn.complete` (main thread, not a refusal): one `$.model.complete` with `haiku`, not awaited, cancelled by the next answer; the next real prompt takes it, a late one still lands on that prompt; without a reply the answer's first line                                                                                        |
| `color`                               | `session.start`: `CLAUDE_PANEL_COLOR`, set by `PtyManager.sessionColorFor`; `/color` itself runs at the first real prompt (never at the start: it would give a prompt-less tab a transcript that `--continue` reopens); the person's own `/color` through a `command.run` hook (a bare `/color` gets its random pick from the mod) |

**Merge rule** (`mergeLive` in `statusLineWatcher.ts`): fresher wins for everything both files
carry. The producer runs at turn end with the same token figure the last request reported, and
between turn ends only the mod writes, so "fresher" is "live while the mod is alive" with no
liveness window to tune. `model` stays the producer's display name — `withModelWeek` keys on it.
Compactions: the mod's count after a `/clear` the producer predates, else the larger of the two,
because a resumed session's event count starts at zero and the transcript scan is the floor. The
remembered per-directory snapshot (`last/<hash>.json`) is written without the live fields, or a
fresh tab would start out busy.

**Hand-over from the regex detector.** A snapshot with a `state` makes the tab a live tab in
`ClaudeTerminalViewProvider`: `promptDetector.onData` is no longer fed for it, and the pill follows
`state` (`idle` or `asking`, and `stateAt` newer than the last keystroke). Restart, exit and close
call `statusLineWatcher.removeLive`, which unlinks the live file and re-sends the snapshot without
the live fields — so a live file present always belongs to the running process, and the regex path
takes the tab back until the new session writes. OpenCode tabs and older Claude Codes never have
a live file and keep the regex.

**In the row.** While `busy` and a tool or subagent is at work, the cwd row reads
`Bash · npm run compile · 2 agents` in the foreground colour, cut with an ellipsis at the panel's
right edge. A background agent outlives the turn that spawned it, so `1 agent` stays after the
turn end until the agent's own `turn.complete` (the tool does not, and the row is not stale
meanwhile); with nothing at work the path returns, the whole path when it fits and otherwise the most trailing
segments that do (`fitCwd`, measured against the row, again on every resize). The same row, so
the height does not move. `costUsd` is carried but not drawn: it is `/cost`'s figure at
API list prices, which on a subscription says what the tokens would have cost, not what they
cost — no value on this machine (Daniel, 2026-10-06). A label for it after the Comp ring had also
moved the main row's one-line threshold by about 50px (headless measurement, 470 → 520px). The
Ctx tooltip says `Live · request 8 of this turn` or `As of the last turn end`.

**Run time and prompt bar** (Daniel, 2026-11-07, several sessions in parallel). While `busy` the
cwd row starts with a spinner and the run time — the tool's since `tool.startedAt`, between tools
the turn's since `stateAt` — as `42 s`, `1:12`, empty under 2 s; one 1 s timer rewrites only that
text. Above the terminal, `#prompt-bar` shows `prompt` in one line, tinted with the tab's `color`
(`/color`'s RGB from Claude's theme), the whole prompt in the tooltip; hidden without a prompt.
After a window reload it stays hidden until the next prompt, since the mod keeps it per process.
Above the prompt, in the same fill, `before`: Haiku's one line on Claude's answer the prompt replies
to, behind `✻` in Claude's orange — what the session is about and where it stands. One Haiku call
per main-thread turn end on the person's account (measured 2026-11-07: 1.5–2.7 s after the turn,
104–586 input tokens). `scripts/probes/activity-prompt.js` holds all of it.

**Checking the mod itself.** `npm run test:mod` runs `claude plugin validate` (it lists what the
module hooks, calls and reads from the environment, and refuses, among other things, storing or
passing `$`) and the mod's own `register.test.ts` against the engine. `npm run typecheck:mod`
needs the declarations Claude Code writes into `resources/mods/panel-bridge/.claude-plugin/types/`
at every load — on a fresh clone open a Claude tab in the panel once, or run
`claude --plugin-dir resources/mods/panel-bridge -p ok`; the folder is git-ignored and never
packaged. The API is early access and moves between releases; every live field is optional, and
losing the mod degrades to the producer.

`node scripts/probes/live-merge.js` (in `npm run probe`) drives the watcher's `read()` with a
producer file and live files of controlled timestamps; against the watcher before the bridge it
fails at the first check, which maps `<id>.live.json` to the tab.

### Troubleshooting

```sh
ls -l "$TMPDIR/claude-terminal-panel/status/"*/        # <id>.json per Claude tab, <id>.live.json once the mod wrote
ps -o command= -p <pid of the claude process>          # is --settings being passed?
ps -Eo command= -p <pid of the claude process> | tr ' ' '\n' | grep CLAUDE_CODE_PLUGIN_DIRS   # is the mod dir set?
jq -c '{usedTokens,state,tool,agents}' "$TMPDIR"/claude-terminal-panel/status/*/<id>.live.json
```

An empty directory means the producer never ran; files present but no row means the watcher or
the webview. A `<id>.json` without a `<id>.live.json` after the first prompt means the mod did not
load: `claude --debug` and `grep panel-bridge` in `~/.claude/debug/` names the event and the
reason when a hook was skipped or the module refused.

## Editor context

The row above the status line, and the reference command behind it (`src/editorContextTracker.ts`).

### Two sources, because each answers half the question

`vscode.window.activeTextEditor` is the only thing that knows about a selection, but it covers text
editors alone — open an image, a PDF or any other custom editor and it is simply `undefined`.
`window.tabGroups` sees every kind of editor but has no notion of a cursor. So the active tab
decides **which** file, and the text editor contributes the lines when it happens to be showing
that same file. Only `file:` URIs: the output panel and the SCM views are tabs too.

The tab API needs its own listeners (`onDidChangeTabs`, `onDidChangeTabGroups`) — a non-text editor
never fires `onDidChangeActiveTextEditor`.

### What goes into the prompt

A selection becomes the selected code, fenced, headed by `path:lines`. Without a selection it is an
at-mention, `@path`. The at-mention pulls the **whole file** and any line range next to it is only
prose for the model to read — measured on a 270-line file, 7422 bytes for 120 bytes of selection.
Above `MAX_SNIPPET_CHARS` (8000) the mention wins anyway, being smaller and more readable than the
block.

Two traps live here:

- **A `\n` written into the PTY submits the prompt.** Multi-line text has to go in wrapped in the
  bracketed paste markers `\x1b[200~` … `\x1b[201~` — what a real paste sends, and Claude Code turns
  the mode on. Without them a five-line snippet fires five half-written prompts.
- **The fence must outlast anything inside it**: longest run of backticks in the selection plus one,
  minimum three, or a template literal ends the block early.

The caret follows the text (`view.show(false)` plus a `focusTerminal` message, because showing the
view only gets as far as the webview and xterm listens on its own textarea). Nothing is ever
submitted.

### Why Claude Code's own IDE channel is not used

The official `anthropic.claude-code` extension runs an MCP server over WebSocket on `127.0.0.1`,
writes `~/.claude/ide/<port>.lock` (`{pid, workspaceFolders, ideName, transport, authToken}`, mode 0600) and injects `CLAUDE_CODE_SSE_PORT` through `environmentVariableCollection`. It serves
`getCurrentSelection`, `getOpenEditors`, `openDiff` and pushes `selection_changed`.

That variable only reaches terminals VS Code creates — this panel spawns its PTY through `node-pty`
directly, so it never arrives. Reading the lock file and passing the port through would work, but it
was deliberately not done: it makes the panel depend on another extension's undocumented internals,
and it would hand Claude the file and selection on every turn, for context it can read on request.
Do not "fix" this by wiring it up without asking.

## Paste

Cmd+V and Ctrl+V in a tab are the host's, not the browser's (macOS only; elsewhere xterm pastes
as before). The webview sends `pasteRequest`, `src/clipboardPaste.ts` reads the pasteboard and the
answer comes back as `pasteText` into xterm's own `paste()` — so the bracketed-paste markers are
added exactly when the CLI has switched them on, and the bytes take the same route as typing.

The reason is a file copied in Finder. On the pasteboard it is three things at once: the file
URL, the file's icon as an image, and the bare file name as text. A browser paste delivers the
name; Claude Code's Ctrl+V takes the image — and that is the generic 1024×1024 PNG document icon,
not the screenshot. Measured 2026-09-15 with Claude Code 2.1.272: `osascript -e 'the clipboard
as «class PNGf»'` on a copied `.png` returns the icon, and the two images that reached Claude
that way were that icon, byte for byte. The representation that leads to the real file is the
URL, and Claude Code reads a pasted image path itself (it even resolves a bare name against the
pasteboard's file URL) — the same node-pty probe that pasted the name as text received the real
390×172 screenshot.

What a paste becomes, in order:

| Pasteboard                                                     | Result                                    |
| -------------------------------------------------------------- | ----------------------------------------- |
| text that looks like a file name, and a file URL that resolves | the absolute path (Finder copy)           |
| any other text                                                 | the text, unchanged                       |
| no text, but an image                                          | Ctrl+V into the PTY; Claude Code reads it |
| nothing                                                        | nothing                                   |

Latency: `readText` is in-process; every `osascript` call is 0.4–0.8 s here (the pasteboard
access, not the interpreter — `osascript -e 1` takes 0.06 s). So the file URL is looked up only
when the text has the shape of a file name, and the image check runs only when there is no text.
A plain text paste never waits. Several files copied at once yield the first one only.

Deliberate change: Ctrl+V with text on the pasteboard now pastes the text instead of sending a
bare Ctrl+V. Ctrl+V with an image stays what it was.

One gesture, one request. `preventDefault` on the keydown stops Chromium's paste, but VS Code
runs its own paste command against a focused webview, and that one arrives as a `paste` event
regardless — with a Finder copy on the pasteboard, an _empty_ one, which Claude Code answers by
reading the clipboard image. Measured 2026-09-15 on the first build of this change: one Cmd+V
delivered the icon and the real screenshot in the same message. So the webview also captures
every `paste` event on the terminal and turns it into the same request; requests within 300 ms
for the same tab fold into one. A paste from the context menu takes this route too.

**Drag and drop** onto the terminal area: the iframe gets the bytes of a dropped file but not its
path (that left Electron's `File` with version 32), so the webview sends them as `dropFiles`, the
host writes them under `<tmpdir>/claude-terminal-panel/drops/<tab id>/` and pastes the paths. A
drop that carries only text is pasted as it is.

**Hold Shift while dropping.** VS Code sets `pointer-events: none` on every webview iframe for
the duration of a drag — on `dragstart`, `drag` and `dragover` over the workbench — so that its
own drop targets (editor groups, the explorer) win; a drop without Shift never reaches the panel,
it opens the file in an editor instead. The one exception is built in: with Shift held the
workbench unblocks the iframe (`n.shiftKey ? unblock : block` in `workbench.desktop.main.js`,
VS Code 1.136.1, read 2026-09-15). One `console.info` line in the webview dev tools
(`[webview] drop: types=… files=…`) shows what arrives.

`node scripts/probes/clipboard-paste.js` runs the reader against whatever is on the pasteboard:
with a Finder copy it must answer the absolute path where `pbpaste` shows only the name.
`scripts/probes/paste-webview.py` (in `npm run probe:ui`) drives the webview headless: Cmd+V and
Ctrl+V post `pasteRequest` and nothing into the PTY, `pasteText` is bracketed only once the CLI
sent `CSI ?2004h`, and a dropped file arrives as `dropFiles` byte for byte. Against the build
before this change it fails seven of eight checks.

## Gotchas

- **The PTY hears a size once it has settled, never per frame.** xterm is fitted in every frame
  (the webview has to look right), but `resize` goes to the host 150 ms after the last change,
  and the host passes it to `pty.resize` only when it differs from the tab's last size. Every
  SIGWINCH makes Claude Code redraw its whole UI — on the main screen since at least 2.1.291
  (no `?1049h` at startup, measured), about 2 KB with twelve new lines of scrollback per redraw.
  Measured 2026-10-06 in the output channel, a sidebar drag produced 45 of them in 7 s and
  maximizing the secondary sidebar with another part open `308x68 → 151x29 → 71x10 → 150x29`
  within 107 ms — the "terminal scrolls wildly" report. The viewport snaps to the bottom once,
  at the settle, if that is where it was when the gesture began; never per frame. `scripts/probes/resize-settle.js` (in `npm run probe`) drives the headless webview
  over CDP through both sequences and expects one report each.
- **The bottom visible line stays the bottom visible line through a re-wrap.** xterm anchors the
  viewport to the bottom only while it sits exactly there; scrolled up, it keeps a line index, so
  a narrower re-wrap pushes the content down and a wider one lets the buffer's base catch up until
  the viewport lands on the prompt (measured: scrolled up 20 lines, one widening step did it).
  `fitTerminal` marks the first row of the logical line at the bottom before each fit (a marker
  on a continuation row is disposed when the wider layout deletes that row) and puts that line's
  last row back at the bottom after it. The correction is synchronous but has to be computed from
  the pre-fit viewport: xterm 6 scrolls through VS Code's scrollable element, which still holds
  the pre-fit position and height until xterm's next refresh, so a plain `scrollToLine` landed on
  the base. `scripts/probes/reflow-anchor.js` (in `npm run probe`) holds both positions through
  16 width steps.
- **Avoid Node 25.** `vsce` 3.9.2 collects zero files there and then reports
  `Extension entrypoint(s) missing`, which points at the wrong cause. `vsce ls` printing nothing
  is the tell. Node 20 and 22 both work; the earlier instruction to pin exactly 20 was too narrow,
  and that nvm install no longer exists on this machine.
- **`.vscodeignore` beats `.gitignore`.** While `.vscodeignore` exists, `vsce` ignores
  `.gitignore` entirely — measured. Anything that must stay out of the `.vsix` needs its own line
  in `.vscodeignore`.
- **Never publish.** No `vsce publish`, no Marketplace, no `VSCE_PAT`. `npm run package` builds a
  `.vsix`; installing is a separate, explicit step.
