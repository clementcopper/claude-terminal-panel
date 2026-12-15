# Changelog

All notable changes to the "Claude Terminal Panel" extension will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Codex as a third CLI.** The `+` of the group bar offers Codex next to Claude Code and OpenCode,
  with its own accent (`#10a37f`) and `claudeTerminal.codexCommand`. Resume and Continue, in place
  or in an extra tab, run `codex resume` and `codex resume --last`. Codex always gets
  `--no-daemon`, so it ends with its tab. Name, accent and session
  arguments of every CLI now sit in one table, `ENGINES` in `src/types.ts`. `npm run probe` gains
  `engine-sessions.js`.
- **The status row in Codex tabs.** Model, effort, context ring, limits and directory, read from the
  session file Codex writes (`src/codexStatus.ts`), live per request and empty again after `/clear`.
  A limit window that is not a week names itself: Free has one of 30 days, shown as `Month`. Codex's
  limits never mix with Claude's shared ones. No `Comp` ring yet. `npm run probe` gains
  `codex-status.js`.

- **The status row is live inside a turn.** A Claude Code mod (`resources/mods/panel-bridge/`,
  loaded through `CLAUDE_CODE_PLUGIN_DIRS`) writes `<tab id>.live.json` on every model request,
  tool call and state change; the watcher merges it over the producer's file. The Ctx ring moves
  per request instead of per turn, the waiting pill follows the session's real state (idle, or a
  permission dialog or question waiting) instead of a regex over PTY bytes, the cwd row names the
  tool at work (`Bash · npm run compile · 2 agents`) while a turn runs, compactions are counted
  from the event. The session's cost rides along in the file but is not drawn: at API list
  prices it says nothing to a subscription. Everything the mod adds is
  optional: an older Claude Code, OpenCode or a tab whose session has not written yet keeps
  today's behaviour. `npm run probe` gains `live-merge.js`; `npm run test:mod` and
  `npm run typecheck:mod` check the mod itself. README.local.md § Live bridge has the contract.
- **The week ring shows Fable's own weekly limit in a Fable tab**; other models keep the
  account-wide week. The label stays `Week`, the tooltip names the bucket. Claude Code's status line payload carries no per-model window, so
  the host reads it from `/api/oauth/usage` every five minutes with the OAuth token from the
  keychain, read only (`src/usageLimits.ts`). Failure falls back to the account-wide week.

### Fixed

- **A background subagent stays in the cwd row until it ends.** Claude Code runs the Agent tool
  in the background, so the main turn ends while the agent works; the panel-bridge mod dropped
  every agent at that turn end and the row showed the path for the agent's whole run. The mod now
  asks `$.agent.list()` at the main turn end and keeps the ones still running until their own
  `turn.complete`; the row shows `N agents` while idle and is not marked stale meanwhile. Found
  and measured in FigmaClaude's copy of the mod (figma-claude `858fc8a`).

- **The terminal no longer "scrolls wildly" on a sidebar drag or maximize.** Every layout frame
  used to reach the PTY as its own resize — 45 in 7 s for a drag, four within 107 ms for a
  maximize with another part open, among them a `71x10` and a `308x68` — and Claude Code redraws
  its whole UI on each (about 2 KB and twelve new lines of scrollback, measured against 2.1.291,
  which runs on the main screen). The webview now reports the size 150 ms after it stopped
  moving, snaps the viewport to the bottom once at that moment instead of once per frame, and
  the host passes only a changed size on. `npm run probe` gains `resize-settle.js`.
- **The bottom edge stays put while the width changes; the content grows upward.** xterm kept a
  line index when scrolled up, so re-wrapping pushed the text down or let the viewport fall to
  the prompt. A marker on the logical line at the bottom now survives the reflow and is put back
  at the bottom after every fit. `npm run probe` gains `reflow-anchor.js`.

- **A file copied in Finder pastes as the file, not as its icon.** Cmd+V and Ctrl+V go through the
  host (`src/clipboardPaste.ts`), which prefers the pasteboard's file URL and pastes the absolute
  path; Claude Code reads the image from it. Before, Ctrl+V handed Claude Code the generic
  1024×1024 PNG document icon and Cmd+V the bare name. Plain text pastes are unchanged and still
  wait for nothing; an image-only pasteboard becomes the Ctrl+V Claude Code expects. macOS only.
- Files dropped on the terminal are written to a temp directory and their paths pasted, since the
  webview never sees a dropped file's path. `npm run probe` gains `clipboard-paste.js`.

## [1.2.0] - 2026-09-05

Everything since 1.1.0 — the two-level tabs and the review that followed. The `.vsix` is
`claude-terminal-panel-local-1.2.0.vsix`.

### Added

- **Two levels of tabs.** Claude Terminal tabs (groups) each hold their own terminal tabs. The
  group bar runs horizontally above the terminal, its `+` behind the tabs; the vertical bar on the
  right keeps showing the active group's terminals. A group owns a working directory and every
  terminal opened in it starts there, so a group is effectively one project.
- Group commands: `Claude Terminal: New Terminal Tab`, `Close Terminal Tab`, `Next Terminal Tab`
  (`Cmd+Alt+Down`) and `Previous Terminal Tab` (`Cmd+Alt+Up`).
- A group is **named after its working directory** — `claude-terminal-panel`, `figma-cli` — and
  coloured by the CLI it runs, on a 2px accent bar along the group tab's bottom edge. The bar is a
  pseudo-element rather than a border, so dimming it for an inactive group leaves the tab's name
  and its notification pill at full contrast. Names are never truncated; the bar scrolls sideways
  instead, with the `+` pinned to its right edge.
- **The tab layout is remembered per workspace.** Group names, directories, CLIs, order, tab counts
  and which tab was on screen go into `workspaceState`, so a window reload or a VS Code restart
  comes back to the same groups. Only the shape returns — the processes die with the extension
  host, so every restored tab is **cold**: it holds its place in the bar and starts its CLI the
  first time it is switched to. A reload with four groups therefore costs one session, not four.
  A group whose directory has since disappeared is dropped rather than restored.
- **Double-click a group tab to rename it.** The name turns into a text field in place: Enter
  commits, Escape reverts, clicking away commits. An empty name is refused. A rename in progress
  survives a redraw of the bar, so an unrelated group's notification cannot eat what you typed.
- A terminal waiting for input in a group that is off screen shows its pill on the group tab.
- Choose the engine when opening a tab group: `Claude Terminal: New Terminal Tab` and the `+` in
  the group bar ask **Claude Code** or **OpenCode**. The answer fixes that group's CLI, and the
  first group after the panel opens starts the configured engine without asking.
- Each tab remembers its engine (`claude` / `opencode`); `Restart`, `Resume` and `Continue` reuse
  the tab's own engine instead of falling back to the configured Claude command.
- `claudeTerminal.opencodeCommand` (default `opencode`) — the command an OpenCode tab runs.
- Tab tooltips show the engine alongside the working directory.

### Changed

- The `$(add)` button left the view title bar — VS Code right-aligns title-bar actions, so a `+`
  beside the group tabs had to be drawn by the webview. The title bar keeps Resume, Continue and
  Restart.
- ``Cmd+Shift+` `` is now `New Terminal` (a tab inside the current group); `New Terminal Tab`
  opens a group. `Close`/`Next`/`Previous Terminal` were renamed to match.
- **A tab group runs one CLI.** The `+` in the terminal bar and ``Cmd+Shift+` `` no longer ask which
  engine to run — they open another terminal of the group's own, so Claude tabs only ever sit in
  Claude groups and OpenCode tabs in OpenCode groups. The engine question moved up one level, to
  where a group is created, and the `+` tooltip names the CLI it will open.
- `New Terminal (Resume Session…)` and `(Continue Last Session)` are refused in an OpenCode group
  with a message instead of dropping a Claude tab into it — `--resume` / `--continue` are
  Claude-only flags.
- **The panel's icons are SF Symbols**, rendered from macOS by `scripts/render-icons.sh`:
  `clock.arrow.circlepath` for Resume, `forward.frame` for Continue, `arrow.clockwise` for Restart,
  `viewfinder` for the view container, `plus` and `xmark` for the webview's buttons — all at SF Pro
  Medium.

  The codicons they replace could not be made consistent. VS Code colours the debug ones globally
  through a theming participant (Continue `#007ACC`/`#75BEFF`, Restart `#388A34`/`#89D185`) while
  `$(history)` fell through to `icon.foreground` — `#3B3B3B` in Light Modern, which reads as black
  beside them — and it was also the lightest of the three: measured at 16px it carried 49.4 ink
  against 60.7 and 60.3. Nothing in the coloured debug family combined a distinct shape, a matching
  weight and a sensible meaning; SF Symbols have the weight axis that makes the set consistent.

  All six are now the theme's own grey, so no icon stands out from the workbench. AppKit rasterises
  symbols when it draws them, so these are PNGs at 3x rather than SVGs. The webview's `plus` and
  `xmark` are applied as CSS `mask-image` with `background-color: currentColor`, which keeps one
  file per icon and lets them follow the theme the way a codicon does — the webview CSP gained an
  `img-src` for that.

- Cycling tabs stays inside the active group, so the shortcut cannot land in another directory.
- A new terminal inherits its group's working directory instead of asking again; the directory is
  asked for once, when the group is created.

### Removed

- **`New Terminal with Custom Command`**, and the four modules only it reached —
  `commandInputPicker`, `commandHelpParser`, `pathAutocompleteProvider`, `helpExecutor`, 1,144
  lines together — plus the `claudeTerminal.preloadHelp` setting that fed them. The panel supports
  Claude Code and OpenCode and nothing else, so a free-text command line had no remaining job, and
  it was the last way to put a tab of one CLI inside a group of the other. The right-hand bar keeps
  one button, the `+`. Per-tab flags go in `claudeTerminal.args`; `New Terminal (Resume Session…)`
  and `(Continue Last Session)` are unaffected. The extension bundle drops from 122 KB to 95 KB.

### Fixed

- **Restart/resume/continue on a tab still waiting for its first `terminalReady`** left the
  measured spawn armed; it fired afterwards with the plain config, dropped the `--resume` /
  `--continue` flags and started the session twice.
- Closing the last tab of a lone OpenCode group opened a Claude tab inside it.
- The inter-agent reader mixed byte offsets with UTF-16 offsets; any non-ASCII character in an
  inbox file made it re-deliver old lines on the next window start. It now reads only the
  appended bytes, up to the last complete line.
- With `directMode: false` the `--settings` JSON went into the shell unquoted.
- A window reload brought back each group's _last_ tab instead of the one that was on screen, and
  a saved group whose directory had vanished shifted the active group by one.
- `claudeTerminal.statusLine: false` did not hide the row when an own producer kept writing it.
- A process exiting while the webview was being rebuilt lost its recovery plan; the tab stayed
  dead with no message.
- Cancelling the working-directory picker still created a group in the first workspace folder.
- The inactive-tab dimming took the waiting-for-input pill down to 40 % with it; the accent and
  the number dim, the pill does not.
- Closing a tab inside its 80 ms ready window reported a size for a disposed terminal.
- File links were underlined one cell too far.
- Switching the prompt notification off left pills that were already showing.
- `media/*.ts` and `media/tsconfig.json` shipped in every `.vsix` (43 KB of source); the payload
  guard now refuses any TypeScript in the archive, checks a compiled `build/Release` pair and
  requires both stylesheets.
- Unbounded maps: `PtyManager.startedAt` kept an entry per closed tab.
- `fs.watch` handles had no error listener; an error after setup was an uncaught exception.
- Presence entries of tabs whose window died never expired; every broadcast kept writing them a
  copy. Entries older than five minutes are dropped, a heartbeat keeps live ones stamped.
- Files shared across windows (`last/limits.json`, `presence.json`) used one temp name for every
  window; the name carries the pid now.
- A group rename restored after a redraw of the bar selected the whole draft, so the next
  keystroke replaced it. The caret is kept.
- Two `+` presses before the first group existed opened two pickers and two groups.
- A `path:line` link in a window with no folder and no tab directory opened without asking.
- A corrupt saved layout could restore hundreds of groups; capped at 16, like tabs per group.
- The measuring terminal and the real one share one options object, so the first size report
  cannot drift from the terminal it is for.
- The waiting pill has a text alternative on the tab's and the group's `aria-label`.
- `npm run probe` / `npm run probe:ui`: three checked-in probes (presence prune, producer cache,
  tab bar) that were red on the builds before their fixes.

### Changed

- **Web links in the terminal open through VS Code** (`env.openExternal`, http(s) only), so the
  trusted-domains prompt applies — the output is model-generated.
- Tabs and group tabs are reachable by keyboard: `role="tab"`, `Tab` to focus, Enter/Space to
  activate, a focus ring inside the bar, named close buttons.
- The status line producer remembers each transcript's compaction count with the byte offset it
  was taken at (`<tmpdir>/claude-terminal-panel/compactions/`) and scans only what was appended
  since. Measured on a 17 MB transcript: 440–1040 ms per render before, 110 ms after (of which
  Node's own start-up is most).
- A switch the user did not ask for (the webview coming back) no longer takes the caret.
- `npm run typecheck` covers both halves and runs in `vscode:prepublish` and CI; prettier covers
  `resources/`, `scripts/` and the ESLint config; `vsce` is pinned.
- The first row count handed to a new PTY is measured against a real `.terminal-wrapper` in the
  terminals container instead of being reconstructed from the viewport. The old arithmetic
  hardcoded the tab bar's 36px and ignored the wrapper's 10px/6px insets: measured at a 320px ×
  600px panel it reported 37 rows where the wrapper fits 34 — and it would have missed the new
  group bar on top of that. The estimate now matches the tab's own `terminalReady` exactly.

### Notes

- OpenCode tabs get no status line (that row is Claude-specific), and the Claude-only
  `--resume` / `--continue` session flags do not apply to them.
- A window reload brings the groups back, but not their processes: restored tabs are cold and
  start their CLI the first time they are looked at.

## [1.1.0] - 2026-08-05

Local fork, published nowhere: built and installed as `local.claude-terminal-panel-local`.

### Added

- Status line rendered natively at the bottom of the panel — model, effort, working directory and
  four rings for context, session limit, weekly limit and compactions. The context ring fills
  against the threshold and asks for a new one when clicked
- Per-window status directory (`status/<window token>`), so one VS Code window can no longer
  delete another window's live snapshots and blank its status line
- Bundled status line producer (`resources/panel-statusline.js`), handed to Claude Code per
  session through `--settings`, so the row works without touching `~/.claude/settings.json`
- `claudeTerminal.statusLine`, `claudeTerminal.statusLineProvider` (`bundled` / `own`) and
  `claudeTerminal.statusLineCompactBudget`
- `Resume Session in Current Tab…` and `Continue Last Session in Current Tab` — both in the view
  title bar, both respawning the active tab instead of opening another one
- `New Terminal Tab (Resume Session…)` and `New Terminal Tab (Continue Last Session)`, Command
  Palette only
- `claudeTerminal.cwd` to pin the working directory, `~` allowed — Claude Code stores session
  history per directory, so this keeps `/resume` showing the same sessions
- `claudeTerminal.preloadHelp` to opt into probing other CLI agents for `--help`

### Changed

- The terminal fills its column edge to edge; the remaining inset carries the terminal
  background instead of showing the page behind it as a frame
- Terminals follow VS Code theme changes live, including while the theme picker is browsed
- `Restart Terminal` respawns in the tab's own working directory rather than the first workspace
  folder, which silently changed which session history applied
- Tab tooltips show the working directory
- Help probing runs without a shell and only for command names matching `^[A-Za-z0-9._@/-]+$`;
  probing other agents is now off by default
- File links pointing outside the workspace and the terminal's directory ask before opening —
  terminal output is partly model-generated
- The webview nonce comes from `crypto.randomBytes` instead of `Math.random`

### Fixed

- The `.vsix` is installable on Intel and ARM alike. It carried only the `darwin-arm64` prebuild
  behind a `--target darwin-arm64` tag, so on an Intel machine the panel died at startup with
  `Cannot find module './prebuilds/darwin-x64//pty.node'`. All four prebuilds ship now —
  `darwin-x64`, `darwin-arm64`, `win32-x64`, `win32-arm64` — without a platform tag, 2.96 MB total
- `spawn-helper` ships executable. It arrived at 644 from `npm ci` and `vsce` stored that mode, so
  `pty.node` loaded and every spawn failed with `posix_spawnp failed`

### Added

- `scripts/verify-package-payload.js`, run as `prepackage` and `postpackage`: restores the
  executable bit, rejects an incomplete prebuild set, and keeps `.pdb` debug symbols (55 MB) out
- An editor row above the status line: the open file, plus the selected line range when there is
  one. Clicking it — or `Claude Terminal: Add Editor Selection to Prompt`, `cmd+alt+k` — puts the
  selected code into Claude's input as a fenced block headed by `path:line`, and `@path` when
  nothing is selected. A mention would pull the whole file: measured on a 270-line file, 7422
  bytes for 120 bytes of selection. Nothing is attached automatically;
  `claudeTerminal.editorContext` hides the row and leaves the command working

### Removed

- `@electron/rebuild`, `node-abi` and the `postinstall` script. `node-pty` 1.1.0 is N-API and
  therefore ABI-independent: the same `pty.node` loads under Node ABI 115, 141 and 146

## [1.0.10] - 2026-01-14

### Added

- Path autocomplete for command flags that accept file/directory paths
- Smart detection of path-accepting flags via value hints (`<path>`, `<file>`, `<directory>`, `<directories...>`)
- Hidden file support when user explicitly types a dot prefix
- Support for `~/` home directory paths with proper tilde notation in suggestions

## [1.0.9] - 2026-01-12

### Added

- Clickable file path links in terminal output
- File paths with line:column format support (e.g., `src/file.ts:10:5`)
- Navigation to specific line and column when clicking file paths
- Respects terminal's working directory for relative path resolution

## [1.0.8] - 2026-01-08

### Changed

- Improved scrollbar styling for xterm terminal with better visibility and consistency
- Updated README documentation with VS Code version details and feature enhancements

## [1.0.7] - 2026-01-08

### Changed

- Updated build scripts with separate extension and media compilation
- Bundled xterm.css locally instead of loading from external CDN
- Updated Content Security Policy for improved security
- Updated dependencies: @types/node, @xterm/addon-fit, @xterm/addon-web-links, @xterm/xterm, esbuild, eslint-config-prettier, globals, lint-staged

## [1.0.6] - 2026-01-08

### Added

- Notification pill for terminal input prompts
- Accent color support for terminal tabs

### Changed

- Improved flag addition in command input picker

## [1.0.5] - 2026-01-08

### Added

- Custom command button for creating new terminal instances
- Working directory selection when creating new terminals

### Removed

- Clear terminal command (removed from command palette)

## [1.0.4] - 2026-01-08

### Added

- Scroll management for terminal viewport
- Auto-scroll behavior with scroll position tracking

## [1.0.3] - 2026-01-07

### Changed

- Updated VS Code engine requirement to version 1.106.0
- Enhanced README with multi-tab support features and keyboard shortcuts

## [1.0.2] - 2026-01-07

### Added

- Multi-tab terminal functionality
- New xterm addons for improved terminal experience
- Support for multiple concurrent terminal instances

### Changed

- Improved tab close button styles
- Enhanced terminal instance activation logic
- Updated supported tools documentation with new AI CLI options

## [1.0.1] - 2026-01-06

### Added

- New extension icon/logo
- Screenshot in README for visual reference

### Changed

- Improved release workflow for multi-architecture support

## [1.0.0] - 2025-01-06

### Added

- Initial release
- Dedicated terminal panel in VS Code activity bar
- Support for Claude Code, Gemini CLI, Aider, OpenAI Codex, and any CLI tool
- Full xterm.js terminal emulation with 256-color support
- VS Code theme integration (automatically syncs with your theme)
- Dual execution modes:
  - Direct mode: Runs command directly for cleaner output
  - Shell mode: Spawns shell with full shell features (pipes, redirects, etc.)
- Auto-run on startup (configurable)
- Quick actions: Restart and Clear terminal
- Configurable settings:
  - Custom command and arguments
  - Custom shell path
  - Additional environment variables
  - Direct mode toggle
