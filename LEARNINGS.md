# Learnings, improvements & dead ends — claude-terminal-panel (local fork)

Non-obvious findings and dead ends. Only add what saves future work.

## Packaging

- **`vsce` applies negations in `.vscodeignore` after every ignore pattern**, not in line order. A
  blanket `!node_modules/node-pty/**` therefore pulls the whole module back in, whatever
  exclusions follow it. The working shape is: ignore everything, then negate exactly the paths
  that ship. Result here: 15.64 MB → 608 KB.
- **`vsce` 3.9.2 collects zero files under Node 25** and then reports
  `Extension entrypoint(s) missing`, although the bundle exists — the message points at the wrong
  cause. Node 20 works. `vsce ls` printing nothing is how to recognise it.
- **`vsce` does NOT read `.gitignore` while `.vscodeignore` exists.** Measured with vsce 3.9.2:
  with `dist/` added to `.gitignore`, `vsce ls` still listed `dist/extension.js`. An earlier note
  here claimed the opposite — it was wrong. Consequence: anything that must stay out of the
  `.vsix` needs a line in `.vscodeignore`; a `.gitignore` entry is not enough (a screenshot
  dropped into the project folder shipped that way). Conversely `.gitignore` would only take over
  if `.vscodeignore` were deleted — and then the build output would fall out of the package.
- **`vsce` matches ignore patterns case-sensitively, git does not.** `core.ignorecase` is `true` on
  this filesystem, so `.gitignore`'s `Screenshot*.png` swallows `screenshot_2.png` — while
  `.vscodeignore`'s identical line does not, and the file shipped: 1.9 MB in a 3 MB package. The
  two files look the same and behave differently; a name that git hides is not thereby out of the
  `.vsix`. Check the payload by size, not by assuming.
- **`.git/info/exclude` settles the conflict between `git status` and `vsce`.** Build output
  cannot go into `.gitignore` by convention here, but sits in the working tree as untracked noise.
  An entry in `.git/info/exclude` hides it locally only; `vsce` does not read that file. Checked:
  `vsce ls` still lists `dist/extension.js`, `media/main.js` and `media/xterm.css` afterwards.
- **`vsce`'s ignore patterns do not cross directory boundaries.** `.vscodeignore` carried `*.ts`
  and `tsconfig.json` since the fork began, and both matched only at the top level — so
  `media/main.ts` (40 KB), `media/types.ts` and `media/tsconfig.json` shipped in every `.vsix`
  built here, 43 KB of source handed to every user. `src/**` was excluded only because it is
  written with an explicit `**`. The fix is a path-anchored rule per directory (`media/**/*.ts`).
  Verified on main before the fix: `vsce ls | grep '\.ts$'` listed all three.
  `scripts/verify-package-payload.js` now asserts the archive carries no `.ts` at all — it
  guarded the prebuilds and the `.pdb` symbols, but nothing stopped source from leaving. Found
  by Julian Krenz in PR #1.
- **`vsce` packages `README.md` regardless of `.vscodeignore`.** `*.md` is ignored and the readme
  still ships (`extension/readme.md`) — the Marketplace page needs it. A comment in
  `.vscodeignore` justified excluding the readme's screenshots with "the readme that shows them is
  not even there"; the premise was wrong, though the exclusion itself is still worth keeping.
  Also from PR #1.
- **`Sessions/` fährt im `.vsix` mit.** `vsce ls` (2026-09-03) listet `Sessions/HANDOFF.md` und die
  Tagesdateien — `.vscodeignore` kennt `.claude/**`, aber kein `Sessions/**`. Das Paket ist deshalb
  ein paar KB Handoff-Text schwerer und trägt interne Notizen. Beim nächsten Packen eine Zeile
  `Sessions/**` ergänzen und mit `vsce ls | grep Sessions` gegenprüfen.

## Native module

- **`node-pty` 1.1.0 is N-API** (`napi_register_module_v1`), so it is ABI-independent. No rebuild
  when VS Code updates, and `@electron/rebuild` plus `node-abi` are superfluous. Evidence: the
  same `pty.node` loads under Node ABI 115, 141 and 146.
- **A directly started Electron (`ELECTRON_RUN_AS_NODE=1`) cannot load foreign `.node` files**:
  "mapping process and mapped file (non-platform) have different Team IDs". Library Validation
  bites there but not in the real extension host, so that route is **not** usable for ABI tests —
  load the same file under several nvm Node versions instead. Plain JavaScript is unaffected,
  which is why the bundled status line producer runs fine that way.
- **The loader only looks in `build/Release`, `build/Debug` and `prebuilds/<platform>-<arch>`**
  (`node_modules/node-pty/lib/utils.js`) and expects `spawn-helper` **in the same directory** as
  the loaded `pty.node`. `@electron/rebuild` puts its result under
  `bin/<platform>-<arch>-<abi>/node-pty.node` instead — which is never loaded.
- **`spawn-helper` arrives without its executable bit and nothing puts it back.** `npm ci` leaves
  it at 644, `node-pty`'s own `scripts/post-install.js` only cleans `build/Release` and never
  chmods, and `vsce` stores the mode verbatim. The symptom is not a load error — `pty.node` loads
  fine and `pty.fork` dies with `Error: posix_spawnp failed`, which names neither the file nor the
  permission. Fixed at packaging time by `scripts/verify-package-payload.js`.
- **This machine is Intel** (i7-7700HQ), and VS Code 1.132.0 is the x86_64 build in
  `/Applications`. The documented `--target darwin-arm64` was therefore wrong from the start and
  produced `Cannot find module './prebuilds/darwin-x64//pty.node'`. A platform tag buys nothing
  once `@electron/rebuild` is gone: all four prebuilds are in the tarball after any `npm ci`,
  whatever the host architecture, so shipping them all is both simpler and portable.
- **`.pdb` files are ~95 % of the Windows prebuilds** — 58 MB raw for `win32-x64` plus
  `win32-arm64`, 5.1 MB without them. They are debug symbols and nothing loads them. They cannot
  be removed with a trailing ignore rule either, because negations win regardless of order, so the
  Windows files are negated one by one.
- **`vsce` 3.9.2 runs fine under Node 22.14.0** — 73 files collected. The Node 25 failure is not a
  "anything but 20" problem. That Node 22 is no longer installed here, though: as of 2026-08-11
  nvm carries `v20.19.0` and the default is `v25.8.1`, so a build has to put v20 on the `PATH`
  first. Check `ls ~/.nvm/versions/node` instead of trusting a version named in the docs.

## Claude Code

- **The extension host inherits Finder's PATH, not the login shell's.** On macOS a window launched
  from Finder/Dock is missing the user-local dirs where CLI agents live (`~/.local/bin`,
  `~/.opencode/bin`). `claude` was in `~/.local/bin` and worked, `opencode` in `~/.opencode/bin`
  failed — the asymmetry looked like an opencode bug but was a PATH gap.
- **node-pty reports a binary that is not on PATH as `[Process exited with code 1]`, silently** —
  no error text, no throw. Reproduced: spawning `opencode` with a stripped `env.PATH` exits 1 with
  empty output. The `/bin/sh`-style fallback masks "command not found" as a plain exit. Fix in
  `PtyManager.resolveCommand`: resolve the command to an absolute path across the host PATH plus
  `~/.local/bin`, `~/.opencode/bin` and `~/bin` before `spawn`, so a bare name works regardless
  of how the host was launched. This applies to every custom-command agent, not just opencode.
- **Claude Code stores session history per working directory** under `~/.claude/projects/<path>/`.
  A panel that starts in the wrong folder shows an empty `/resume` list with nothing actually
  broken. Hence the cwd in the tab tooltip and the `claudeTerminal.cwd` setting.
- **Claude's own colours do not follow the terminal theme.** Diff blocks and highlights arrive as
  absolute truecolor sequences matching Claude's `theme` setting — without an entry in
  `~/.claude/settings.json` that is the dark default. On a light VS Code theme the result is
  unreadable, and the extension cannot fix it: it only supplies background, foreground and the 16
  ANSI slots. The remedy is Claude's own theme (`/theme`); an ANSI-based variant would reuse the
  values the extension provides. There is no `COLORFGBG` in the PTY either, so Claude gets no hint
  about light or dark.
- **The statusLine command runs on session state changes, not on renders.** Measured with a
  throwaway node-pty probe that spawned `claude` with the panel's own `--settings` injection and
  watched the snapshot file: a PTY resize repaints the whole TUI — 2825 to 2908 bytes including a
  `\x1b[2J` — and still produces no run. Same for terminal focus events, Escape, Ctrl+O, opening
  and closing the slash menu, and typing a character. The one trigger found was `shift+tab`, the
  permission-mode cycle, twice at 407 and 447 ms. Two controls with no nudge at all wrote nothing,
  so those zeros are real and not a broken probe.
- **That rules out a refresh button that costs no tokens.** Cycling the permission mode to force an
  update would pass through accept-edits on the way, and a third press in the same run was not
  consumed at all, so "once around and back" cannot be relied on to end where it started. The CLI
  has no way in either: `claude --help` lists `agents`, `auth`, `doctor`, `mcp`, `plugin`,
  `project`, `setup-token`, `update` — nothing that reports usage or rate limits.
- **What actually goes stale is only the rate limits.** Token counts cannot change without a turn,
  and a turn makes Claude render anyway. The limits change through other sessions and through time,
  which is why the countdown is recomputed in the webview from the absolute `sessionResetsAt`
  rather than fetched.

- **Without a locale, every copy from a panel tab breaks its umlauts.** Daniel (11.11.2026) copied
  a message from one session into another and got `F√ºr … ¬ß … ‚Äû…‚Äú`. That is UTF-8 read as Mac
  Roman, character for character (`'Für'.encode('utf-8').decode('mac_roman')`). Claude Code 2.1.322
  copies through `pbcopy` (found in the binary next to OSC 52), and `pbcopy` reads its input in
  the locale's encoding. None of the four running panel tabs had `LANG`, `LC_ALL` or `LC_CTYPE`
  (`ps eww`): VS Code started from the Dock has no locale, and the PTY inherits the extension
  host's environment. Reproduced: `env -i pbcopy` gives `F√ºr ¬ß`, with `LANG=en_US.UTF-8` it gives
  `Für §`. Fix: `buildEnvironment` sets `LANG=en_US.UTF-8` when no locale is set, as VS Code's own
  terminal does (`terminal.integrated.detectLocale`). Probe through `PtyManager` with real
  `locale`: the old code gives `C`, the new one `en_US.UTF-8`, and a parent `de_DE.UTF-8` stays.

## Prompt input

- **An at-mention pulls the whole file, a line range in it is only prose.**
  `@src/foo.ts (lines 264-268)` puts all of `foo.ts` into the context — measured: 7422 bytes
  arrive for 120 bytes of selection. If the point is to send _the selection_, the selection has to
  be in the text.
- **A `\n` written into the PTY submits the prompt.** Multi-line text therefore has to go in
  wrapped in the bracketed paste markers `\x1b[200~` … `\x1b[201~`, which is what a real paste
  sends; Claude Code turns the mode on (`CSI ?2004h`). Without them a five-line snippet fires five
  half-written prompts.
- **A file copied in Finder is an icon on the pasteboard, and Claude Code's Ctrl+V takes the
  icon.** (15.09.2026) Daniel pasted screenshots copied as files in Finder and Claude received the
  generic 1024×1024 PNG document icon, twice byte-identical. `osascript -e 'clipboard info'` showed
  `«class furl»`, `«class icns»` and `«class PNGf»` side by side; `the clipboard as «class PNGf»`
  was the icon, `pbpaste` the bare name. Claude Code 2.1.272 reads `PNGf` on Ctrl+V (after
  `Bun.Image.fromClipboard()`), but a pasted _path_ with an image extension it reads from disk —
  a node-pty probe that pasted the bare name got the real 390×172 screenshot back. Hence the host
  reads the pasteboard and pastes the absolute path (`src/clipboardPaste.ts`). Every `osascript`
  call costs 0.4–0.8 s here (baseline 0.06 s), so the file URL is looked up only when the text
  looks like a file name.
- **VS Code pastes into a focused webview on its own, past `preventDefault` on the keydown.**
  (15.09.2026) The first build routed Cmd+V through the host and still delivered two images per
  press: the real screenshot from `pasteRequest` and the icon from an empty `paste` event Claude
  Code answers with a clipboard-image read. The old build's headless probe had shown that empty
  paste all along (`input` with `data: ''`) — it was VS Code's paste command, not Chromium's.
  Capture `paste` on the terminal too, fold requests within 300 ms per tab.
- **A drop reaches a webview only with Shift held.** (15.09.2026) Daniel dragged a file from
  Finder onto the panel and nothing happened. `workbench.desktop.main.js` (VS Code 1.136.1): a
  class registered on the workbench calls `windowDidDragStart()` on `dragstart`, `drag` and
  `dragover`, which sets `pointer-events: none` on the webview iframe, and `windowDidDragEnd()`
  when `shiftKey` is down. Not the extension's to fix; the README says "hold Shift".
- **A quoted snippet needs a fence longer than anything inside it.** Selected code containing a
  markdown fence or a template literal would otherwise close the block early. Longest run of
  backticks plus one, minimum three. (Written out rather than shown: prettier reformats an inline
  triple backtick in this file into a real fence.)

## Webview

- **`hidden` loses against an author `display`.** (12.11.2026) The folded progress chip set
  `hidden` on its strip and foot, both `display: flex` in `styles.css`; the UA's `[hidden]` rule
  is weaker, so the chip stayed 58 px instead of 27 px. The probe's visibility check read the
  attribute and was green; the height check next to it caught it. Fixed with a `.collapsed`
  rule that sets `display: none`.

- **`xterm.css` paints the viewport `#000`** (`.xterm .xterm-viewport`, line 93 — a workaround for
  opaque macOS scrollbars). xterm colours the cells from its theme but not that surface, and
  `FitAddon` works in whole rows, so the leftover strip below the last row showed as a black band
  once the wrapper lost its padding. The override belongs in `styles.css`: `media/xterm.css` is
  copied fresh from `node_modules` on every `npm run compile`.
- **`opacity` on an element dims its children too.** A progress track with `opacity: 0.25` and a
  fill in the same colour therefore looks completely empty — the fill inherits the 25 %. Track and
  fill need their own colours instead of one colour plus opacity.
- **`direction: rtl` for a left-side ellipsis reverses plain ASCII paths**:
  `~/claude-terminal-panel` came out as `claude-terminal-panel/~`, because `/` and `~` are
  bidirectionally neutral. Shortening in code is more reliable than the CSS trick.
- **xterm themes are a snapshot, not a CSS binding.** `theme` takes finished colour values, so a
  terminal only follows a VS Code theme change if the values are handed over again. A
  `MutationObserver` on `class`/`style` of `<html>` and `<body>` is enough — VS Code rewrites the
  `--vscode-*` variables while the theme picker is merely browsed, which is why debouncing is
  needed.
- **`FitAddon` measures the parent's content box, not `clientHeight`.** addon-fit 0.11.0 reads
  `getComputedStyle(terminal.element.parentElement).getPropertyValue('height')`, whose resolved
  value excludes padding even under `box-sizing: border-box`, and subtracts only the padding of
  `terminal.element` itself. Padding on `.terminal-wrapper` therefore shrinks the terminal rather
  than clipping it — a report claiming the opposite (padding double-counted, last row cut in half)
  did not survive reading the addon source. Insets on the absolutely positioned wrapper keep the
  same air with one less thing to reason about.
- **Vertical centring needs `.xterm { height: auto }`.** Rows are whole, the wrapper's height is
  not, so `Math.floor` leaves up to one row of slack. At `height: 100%` the element fills the
  wrapper, the slack collects under the last line, and `justify-content: center` has nothing to
  centre. With `auto` the element shrinks to the rows actually laid out. `FitAddon` measures the
  wrapper, so this does not feed back into the row count. All of xterm's other children
  (`.xterm-viewport`, `.xterm-helpers`, the decoration containers) are absolutely positioned and
  contribute no height.
- **The panel's layout can be measured without VS Code.** Copy `xterm.js`, `xterm.css` and
  `addon-fit.js` out of `node_modules` into a page that repeats the wrapper rules, then drive it
  with Playwright (`/usr/local/bin/playwright` is the Python one; Chromium is already in
  `~/Library/Caches/ms-playwright`). Sweeping the viewport height one pixel at a time settled in
  minutes what a reload-and-look loop had not: the gaps above and below match to 0.00 px at every
  height, so what was left was optical, not geometric.
- **Measured symmetry is not perceived symmetry.** With both gaps provably equal the last line
  still read as sitting too low; the fix was 4 px more at the top inset and 5 px of margin below
  the container, both set by eye. Write into the comment that the numbers are deliberately uneven,
  or the next reader restores the matching values and undoes it.
- **VS Code rahmt die Sekundärleiste selbst.** `.monaco-workbench.floating-panels .part.auxiliarybar`
  trägt `border: 1px solid var(--vscode-surface-border …)` und `border-radius:
var(--vscode-cornerRadius-large)`; die Webview-Fläche (`.webview-overlay-content`) wird mit
  denselben 8px beschnitten. Eine Haarlinie links/rechts/oben an `#group-bar` lag direkt daneben und
  las sich als Doppellinie, ein eigener Radius oben rechts verdoppelte die Ecke. Am 2026-09-02 blieb
  nur die Linie unten; Ecken und Seiten gehören dem Workbench. Der Schalter dafür wäre
  `workbench.experimental.floatingPanels`, aber der gilt workbench-weit.
- **Der `+` der Gruppenleiste klebt nur bei Überlauf am rechten Rand.** `position: sticky; right: 0`
  pinnt erst, wenn der Inhalt breiter als die Leiste ist; bei zwei kurzen Namen steht er mitten in
  der Leiste (gemessen bei 520px: `add.x = 248`, Leiste 520). Ein Rand-Detail für den Button muss
  deshalb auch auf der Leiste selbst sitzen — oder gar nicht.
- **Zwei zusammenstoßende Haarlinien sind eine 2px-Linie.** `.group-tab { border-right }` plus
  `.group-add { border-left }` an derselben Stelle: im 2x-Render 4 Gerätepixel breit, jede andere
  Trennlinie 2. Daniel sah „eine eigene Linie" am Button. Pixelscan entlang einer Zeile
  (`getpixel` je x, Übergänge > 8 melden) findet das in Sekunden.

- **Jeder Layout-Frame war ein SIGWINCH, und Claude druckt pro SIGWINCH seine ganze UI neu — auf
  dem Hauptschirm.** Claude Code 2.1.291 schaltet keinen Alternate Screen mehr ein (0× `?1049h` in
  2343 Start-Bytes, roh per node-pty mitgeschnitten; die Regel von 2.1.251 ist damit überholt),
  und eine Antwort auf SIGWINCH misst ~2 KB: 1× Cursor hoch, 40× Zeile löschen, 12 Newlines — zwölf
  neue Scrollback-Zeilen pro Resize, bei 45 Resizes im Drag 540. Daniel sah richtig „es scrollt
  automatisch nach unten“: `fitTerminal` schnappte zusätzlich pro Frame per `scrollToBottom`,
  jetzt einmal am Settle, wenn der Viewport vor der Geste unten war. Daniel: „das Terminal scrollt wie wild“ nach Maximize der Secondary Side Bar, beim
  Öffnen eines anderen Panels und beim Schmalerziehen. Im Output-Channel „Claude Terminal“
  (seit `0317d57` loggt `handleResize` jede echte Größenänderung mit Millisekunden; die Datei liegt
  unter `~/Library/Application Support/Code/logs/<session>/window<N>/exthost/output_logging_*/1-Claude Terminal.log`)
  stand es: ein Drag 45 `resize`-Zeilen in 7 s (85→39→71 Spalten, einzeln), Maximize mit Panel
  `308x68 → 151x29 → 71x10 → 150x29` in 107 ms. Kein A/B-Wechsel, also Sturm, keine Oszillation.
  Headless per CDP nachgestellt (`scripts/probes/resize-settle.js`, chrome-headless-shell aus dem
  Playwright-Cache, `Emulation.setDeviceMetricsOverride` plus `Page.captureScreenshot` als
  Frame-Zwang): 12 Breiten → 12 Posts, eine 8-px-Box → `172x1`. FitAddon macht aus einer
  gelayouteten 0-px-Box `max(2,…)×max(1,…)`, kein No-op. Fix: `fitTerminal` fittet xterm sofort,
  meldet `resize` aber erst 150 ms nach der letzten Änderung (länger als die 107-ms-Sequenz) und
  nur, wenn sich die Größe gegenüber der letzten Meldung geändert hat; der Host dedupliziert
  zusätzlich pro Tab (`ptySizes`, gesetzt bei jedem Spawn). Danach 1 Post pro Drag, 1 pro
  Maximize-Sequenz, kein Splitter. Das bisherige `READY_SETTLE_MS = 80` galt nur für den ersten
  Report.

- **xterm hält beim Reflow einen Zeilenindex fest, nicht den Inhalt — außer der Viewport steht exakt
  unten.** Daniels Wunsch nach dem Settle-Fix: „unteres Ende sticky, Inhalt wächst nach oben“.
  Headless gemessen (CDP, 121 umbrechende Zeilen, 8 Breitenschritte): unten bleibt `PROMPT >`
  unten (`_reflowSmaller`/`_reflowLargerAdjustViewport` ziehen `ydisp` nur bei `ydisp === ybase`
  mit); 20 Zeilen hochgescrollt landete der Viewport nach **einem** Breiterwerden auf dem Prompt,
  beim Schmalerwerden rutschte der Text nach unten weg. Fix in `fitTerminal`: Marker auf die
  **erste** Zeile der logischen Zeile am unteren Rand (ein Marker auf einer Fortsetzungszeile wird
  von `BufferReflow.ts:127` per `onDelete` entsorgt, wenn das breitere Layout die Zeile streicht),
  nach dem Fit deren letzte Zeile wieder nach unten. Zweite Falle: `scrollToLine` direkt nach dem
  Fit landete auf der Basis (Ziel 206, Ergebnis 213), weil xterm 6 über VS Codes Scroll-Element
  scrollt und das bis zum nächsten Refresh noch Position und Höhe von **vor** dem Fit hat;
  `scrollLines(ziel − viewportVorher)` trifft, und sobald `ydisp` sich einmal bewegt hat, zieht
  `_sync` die Geometrie nach, ein zweiter `scrollToLine` sitzt exakt. Dritte Falle beim Messen:
  Testzeilen von 143 Zeichen brechen bei 65–131 Spalten fast überall auf 2 Zeilen, erst 520 ↔ 580 px
  (3 ↔ 2 Zeilen) zeigt den Effekt — Reflow-Tests brauchen Breiten an einer Umbruchgrenze.
  `scripts/probes/reflow-anchor.js` hält beide Positionen über 16 Schritte; rot davor.
- **Claude Code bricht ein überlanges Wort selbst um, xterm weiß nichts davon.** Daniel (07.11.2026):
  Scratchpad-Bildlinks gingen nur im Vollbild-Panel. Rohmitschnitt per node-pty bei 50 Spalten: ein
  110-Zeichen-Pfad kam als `⏺ ` + 48, dann zweimal 2 Leerzeichen Einzug + Rest, jede Zeile per
  Cursorbewegung geschrieben, also `isWrapped = false`; die Prompt-Wiederholung endet eine Spalte
  früher. `FileLinkProvider` las je eine Pufferzeile, die zweite Hälfte öffnete sogar einen falschen
  Halbpfad. Jetzt fügt er Zeilen zusammen — weich über `isWrapped`, hart wenn die Zeile bis
  `cols − 1` reicht und ihr letztes Wort in den ersten 8 Spalten beginnt. Ohne die Startspalten-Sperre
  wurde aus `src/foo.ts` am Zeilenende plus „and“ darunter `src/foo.tsand`; die Probe
  `scripts/probes/file-link-wrap.js` zeigt das rot.
- **The prompt bar is rebuilt from scratch on every update, so a scroll box inside it loses its
  position** (13.11.2026, process monitor). Daniel wanted the whole output of a call scrollable in
  the chip's 8-row box; with `shells` arriving every 500 ms the box would jump back each time.
  `saveOutputScroll`/`restoreOutputScroll` (`media/shellChip.ts`) key each box by `data-out-key`:
  at the end (1 px slack) it follows the newest line, scrolled up it stays. `shell-chip.js` holds
  it; a mutation that always scrolls to the end turns it red (112 instead of 0).

## OpenCode theme in the panel

- **OpenCode derives its terminal theme mode from one colour only: `defaultBackground`.** Its
  `system` theme and its static themes all decide dark/light via `terminalMode()`, which buckets the
  OSC-11 background by luminance (Rec.601). So to make an OpenCode tab in the panel follow the
  system appearance, the lever is the background our xterm reports on an OSC-11 query — not the
  theme file. xterm answers such a query from `themeService.colors.background`
  (`CoreBrowserTerminal.ts`), which is exactly the `theme.background` the webview sets.
- **A static OpenCode theme does not live-switch on its own — it needs a poke after the new
  background is live.** `packages/tui/src/context/theme.tsx` watches the input
  `\x1b[?997;1n`/`\x1b[?997;2n` (`handleThemeNotification`), which triggers a palette re-query that
  flips `store.mode`; the static theme's variant only re-resolves once `store.mode` changes. The
  `system` theme in the PTY was no better — it re-derives the same way and flipped just as
  unreliably.
- **The poke must ride on the webview's own `themeApplied`, not on VS Code's theme event.** Kicking
  from `onDidChangeActiveColorTheme` fires before the webview's 50 ms `MutationObserver` sample has
  repainted xterm's new background, so OpenCode re-queries against the still-stale colour and flips
  the wrong way (observed: stuck dark while the system was light). Serialising — webview sends
  `themeApplied` after `applyTheme()`, host then writes `\x1b[?997;1n` into each OpenCode tab, only
  when the appearance bucket actually changed — made the flip reliable in both directions.

## Inter-agent channel

- **Ein zweiter PTY-Besitzer umgeht still die ganze env-Aufbereitung.** Die Sidecar-Schicht
  (`a476aeb`…`4091f67`) spawnte PTYs selbst statt über `PtyManager`. Damit fehlten in jedem Tab
  `--settings` mit dem gebündelten Statusline-Producer (Claude Code zeichnete daraufhin die
  Statuszeile _im Terminal_, doppelt zur Panel-Leiste), `CLAUDE_PANEL_TAB_ID`/`_STATUS_DIR` (die
  Panel-Statusbar blieb leer), `config.env`, `delete env.CI` und `directMode`. Nichts davon hat
  einen Fehler geworfen. Wer einen zweiten Spawn-Pfad einzieht, erbt die Pflicht, jede Zeile von
  `prepareSpawnOptions` nachzubauen — billiger ist, den Besitz nicht zu teilen.
- **`?.` auf einer Map-Lookup verschluckt Routing-Fehler.** `this.ptys.get(id)?.write(data)` ließ
  drei Commits lang jeden Tastendruck ins Leere laufen, ohne eine Zeile im Log. Bei einem Lookup,
  der nie fehlschlagen _darf_, gehört ein lautes `console.warn` in den Miss-Zweig.
- **Ein Broadcast-Fan-out braucht eine eigene msgId pro Empfänger.** Die Kopien kommen durch
  denselben Leser zurück; mit der msgId des Originals frisst sie die Dedup-Map als Duplikat der
  Zeile, die sie erzeugt hat. Und nur das Fenster des Senders darf auffächern — alle Fenster
  beobachten dasselbe tmp-Verzeichnis.
- **Ein append-only-JSONL-Watcher muss beim Start auf die Dateigröße springen.** Sonst ist beim
  Fensterstart der gesamte Verlauf „neu" und wird in frische Tabs gepastet.
- **`Session 0%` bei `Week 100%` ist keine kaputte Übertragung, sondern der Credit-Betrieb.**
  Ist das Wochenlimit erschöpft und laufen die Turns über Usage Credits, meldet Claude Code
  `rate_limits.five_hour.used_percentage` als 0 — das Fünf-Stunden-Bucket zählt dann nicht mehr
  mit. `panel-statusline.js` reicht die Zahl unverändert weiter, `parseSnapshot` macht aus `null`
  sauber `undefined`, und `Math.round(undefined)` wäre `NaN%`. Eine 0 kann im Panel also gar nicht
  entstehen: sie kam so an. Vor der Fehlersuche `status/<tab>.json` ansehen — Alter der Datei und
  `usedTokens` beantworten die Streaming-Frage in einem Blick.

- **Byte-Offsets und String-Längen sind zwei Maße.** Der Inbox-Reader merkte sich die Position
  aus `statSync().size` (Bytes) und verglich sie mit `content.length` (UTF-16-Einheiten). Jeder
  Umlaut, jeder Gedankenstrich in einer Nachricht machte die Datei „kürzer als gemerkt“, die Marke
  sprang zurück und alte Zeilen kamen beim nächsten Fensterstart noch einmal — genau das Backlog,
  das das Seeding verhindern sollte. Seit 2026-09-05 sind Positionen Bytes, gelesen wird ab Offset
  mit `fs.readSync`, und nur bis zum letzten `\n`: eine halb geschriebene Zeile wird weder geparst
  noch übersprungen. Regel: wo ein Offset in eine Datei zeigt, darf nur `Buffer` rechnen.

## Terminal-Start im Panel

- **xterm in einem `display:none`-Element zu öffnen liefert eine 0 × 0-Messung.** Der Wrapper hat
  dann keine Box, xterm bleibt auf seinem Default 80 × 24, und alles, was vor dem ersten `fit()`
  hereinkommt, landet im falsch dimensionierten Puffer und wird danach reflowt — sichtbar als
  umgebrochene Rahmen und Fragmente. `visibility: hidden` auf einem absolut positionierten Wrapper
  hat Layout und malt trotzdem nichts; genau das macht `measureInitialDimensions` seit jeher.
- **Eine PTY darf erst starten, wenn ihr Fenster gemessen ist.** Die geschätzte Startgröße aus
  `measureInitialDimensions` lag messbar daneben, weil Statuszeile und Editor-Zeile darin fehlen:
  bei 520 × 400 px meldete sie 65 × 25, das Terminal hielt am Ende 62 × 18 — sieben Zeilen zu viel.
  Der Host wartet jetzt auf `terminalReady` aus dem Webview.
- **AppKit rastert SF Symbols beim Zeichnen — es gibt keinen Vektorweg.** `NSImage.draw` in einen
  PDF-Kontext liefert `/Im1 Do`, ein Bild, keine Pfade. Der Umweg über die Glyphe scheitert auch:
  `SFSymbolsFallback.otf` nennt seine Glyphen `uniXXXXXX`, und die Zuordnung Name → Codepoint steht
  in keiner der Plists des Programms, sondern wird von CoreText zur Laufzeit aufgelöst. Wer SF
  Symbols in einer Nicht-Apple-Oberfläche braucht, rendert PNG in 3x — oder zeichnet selbst.
- **Die Verfügbarkeit eines SF Symbols richtet sich nach dem Betriebssystem, nicht nach der App.**
  SF Symbols 6.0 listet Zeichen, die macOS 13 nicht kennt; `NSImage(systemSymbolName:)` gibt dann
  `nil`. Jeden neuen Namen einmal durch das Render-Skript schicken, bevor er verdrahtet wird —
  `SYMBOL NOT FOUND` ist die einzige Rückmeldung, die man bekommt.
- **VS Code färbt die Debug-Codicons global ein, und der Klassenname steht nirgends im Bundle.**
  Ein Theming-Participant baut den Selektor zur Laufzeit über `ThemeIcon.asCSSSelector(icon)`,
  weshalb `grep codicon-debug-continue` im ausgelieferten JS null Treffer liefert, obwohl die Regel
  wirkt — auch in einer fremden View-Titelleiste. Ich hatte daraus zuerst geschlossen, es gebe
  keine Einfärbung; Daniel sah blau und grün. Bei VS-Code-Chrom nie aus einem fehlenden Literal auf
  fehlendes Verhalten schließen.
- **`icon` in `contributes.commands` nimmt ein Hell/Dunkel-Paar, `viewsContainers.icon` nicht.**
  Für den Container braucht es deshalb einen Ton, der auf beiden Gründen trägt: `#797979` misst
  4,10:1 auf `#F8F8F8` und 4,08:1 auf `#181818`. Ein einzelnes `#3B3B3B` fiele auf Dunkel auf
  1,59:1.
- **Eine CSS-Maske ist ein Bildabruf.** `mask-image: url(...)` im Webview scheitert stumm an
  `default-src 'none'`, weil die CSP kein `img-src` hatte — kein Fehler, nur ein Knopf, der ein
  volles Rechteck in `currentColor` malt. Genau daran erkennt man es auch: Deckung ~25 % der
  Knopffläche statt ~4 %.
- **Ein Tab, der nie gestartet wurde, hat seine eine Meldung schon verbraucht.** Das Webview
  schickt `terminalReady` genau einmal pro Tab (`readySent`), und ein wiederhergestellter Tab
  schickt sie beim Anlegen — also lange bevor jemand einen Prozess will. Ohne einen Weg, die
  Meldung zurückzusetzen, könnte so ein Tab nie um seinen eigenen Prozess bitten. Lösung:
  `startTerminal` vom Host, `readySent = false`, neu fitten, neu melden. Wer stattdessen direkt
  mit `lastCols/lastRows` spawnt, umgeht genau die Messung, für die die ganze Kette existiert.
- **Eine Warnung, die bei jedem Start feuert, ist keine Warnung mehr.** Kalte Tabs meldeten
  `terminalReady`, der Host reichte es an `ptyManager.resize` weiter, und das loggte
  `resize of unknown terminal` — einmal pro wiederhergestelltem Tab, bei jedem Reload. Dieselbe
  Zeile will man sehen, wenn wirklich etwas kaputt ist. Vor dem Weiterreichen prüfen, ob der Tab
  überhaupt laufen soll.
- **Eine Box nachbauen ist schlechter, als die echte zu messen.** `measureInitialDimensions` hat
  die Terminalbreite aus `calc(100% - 36px)` rekonstruiert — die Tab-Leiste als Zahl im JS, obwohl
  sie im CSS steht — und die Insets des Wrappers (10px oben, 6px unten) gar nicht gekannt. Im
  Headless-Render bei 320 × 600 meldete das 37 Zeilen, der echte Wrapper fasst 34. Jetzt hängt ein
  `visibility:hidden`-`.terminal-wrapper` im echten `#terminals-container`, FitAddon misst genau
  die Box, die ein echter Tab bekommt, und die Schätzung ist identisch mit `terminalReady`. Jede
  neue Leiste im Layout ist damit automatisch drin, statt eine weitere Konstante zu brauchen.
- **Der CDP-Harness kann das echte `main.js` fahren, nicht nur Markup.** Seite mit dem gleichen
  Body-Skelett, `window.acquireVsCodeApi` vorher als Stub setzen (sammelt `postMessage` in einem
  Array), dann `media/main.js` laden und Nachrichten mit
  `dispatchEvent(new MessageEvent('message', {data}))` einspielen. Damit misst man den echten
  Render-Pfad inklusive `ready`/`terminalReady`, nicht eine nachgebaute Meinung davon.
- **Die Größe muss sich erst beruhigen, bevor man sie meldet.** Zwei RAFs reichen nicht: die
  Statuszeile kommt in den Nachrichten direkt hinter `createTab` und ändert die Höhe danach. Ein
  Timer, den jeder Fit neu startet (80 ms), meldet den Wert, den das Terminal behält — im Harness
  über drei Panelgrößen identisch mit dem letzten Fit.
- **`killAll()` an `onDidDispose` des Webviews nimmt die Sitzungen mit.** Das Webview wird auch
  neu gebaut, wenn man das Panel in die andere Seitenleiste zieht. Die Prozesse laufen jetzt
  weiter, `handleReady` stellt die Tabs wieder her, und die Referenz auf das alte Webview wird
  fallen gelassen, damit kein `postMessage` mehr dorthin geht.
- **Ein Zeitfenster ist kein Ersatz für Identität.** Der Respawn unterdrückte die Exit-Meldung der
  alten PTY über ein Flag mit 100-ms-Timer. Kam das Ereignis später, stand `[Process exited with
code 129]` (128 + SIGHUP, der Kill selbst) in der frisch gestarteten Sitzung — und Restbytes der
  alten PTY gleich hinterher. `PtyManager` vergleicht jetzt in beiden Handlern die PTY-Instanz mit
  der, die für die Tab-ID eingetragen ist; alles andere ist ein bereits abgeräumter Prozess.
- **Ein größerer Rahmen macht das Icon kleiner, nicht das Glyph größer.** VS Code skaliert die ganze
  PNG in 16px; wer `clock.arrow.circlepath` bei 44pt (51px Tinte) in einen 56px-Rahmen setzt, bekommt
  dieselbe Glyphe kleiner als bei 40pt in 48px. Beschnitt vermeidet man mit einem Deckel **pro
  Symbol**: größte Punktgröße, deren Tinte noch 1px Rand lässt (resume 40, continue/restart 42, Rest
  44 in 48px, 2026-09-01). Vergleich mit den Codicons **bei 16px**: Tintenkasten und Farbmasse
  (Summe Alpha) gegen `codicon.ttf` aus `out/media/` gerendert; `medium 36` lag drei Pixel Kante
  unter `add`/`close`. Die Glyphengröße im 48px-Quell-PNG sagt darüber nichts.

- **xterm nimmt Tab als Eingabe.** Tabs und Gruppen-Tabs sind seit 2026-09-05 per Tastatur
  erreichbar (`role="tab"`, `tabindex`, Enter/Space, Fokusring innen), aber aus dem Terminal führt
  Tab nicht heraus — xterm schreibt das Zeichen in die PTY. Gemessen im Headless-Probe: Fokus auf
  `.xterm-helper-textarea`, Tab gedrückt, Fokus bleibt. Die Leisten sind erreichbar, sobald der
  Fokus einmal außerhalb liegt; aus dem Terminal bleiben die Befehle (Cmd+Opt+Pfeile, Cmd+W). Für
  `:focus-visible` im Probe: programmatisch fokussieren, dann eine leere Taste (`Shift`) drücken —
  das setzt die Tastatur-Modalität, ohne den Fokus zu bewegen.
- **Die innere Tab-Leiste hatte denselben Opacity-Fehler wie die Gruppenleiste vorher.**
  `.tab[data-accent]:not(.active) { opacity: 0.4 }` dimmte den Warte-Pill mit — gemessen 1,74:1
  gegen #1f1f1f, nach dem Umbau auf `--tab-accent` plus Dimmen von Nummer und Kante einzeln
  4,61:1. Die Regel stand in CLAUDE.md und im Kommentar über `.group-tab::after`; die Leiste
  daneben hatte sie nie bekommen. Wo eine Regel für ein Element gilt, das Geschwister hat, die
  Geschwister mitprüfen.

## Codex in the panel

- **Codex starts a shared background server on its own, and it outlives the tab** (15.12.2026, 0.177.4). One `codex`
  in a PTY left `codex app-server --listen unix:// --managed-daemon` and a `daemon pid-update-loop` running after the
  TUI had exited, each with parent 1. In the panel a closed tab could work on, and hooks would see the environment of
  whichever tab started the server, not `MY_TAB_ID` of their own. `--no-daemon` gives one process per tab; measured for
  `resume` and `resume --last`: nothing left over. It sits in `ENGINES.codex.baseArgs`. `codex app-server daemon stop`
  ends the server but not the updater.
- **Cancelling Codex's session list is not an error.** Esc opens a new session, Ctrl+C exits with 0, so the recovery
  plan Claude's picker needs (exit 1) is armed for Claude only.
- **Codex's session file carries everything the status row needs.** `~/.codex/sessions/<y>/<m>/<d>/rollout-…-<thread>.jsonl`
  gets a `token_count` per model request: `last_token_usage.total_tokens` is the context, `total_token_usage` the whole
  session's sum, and `rate_limits` names its windows only by `window_minutes` (Free: one of 43200). Which thread a tab
  shows comes from `lsof -p <pid>`: the process holds `thread-writer-locks/<thread>.lock` from the first second, the
  rollout only after the first prompt. `/clear` opens a second lock and keeps the first, so „the open thread" is the
  one with the latest sign of life, not the only one; my first version waited for the file and showed the old context
  until the next prompt.
- **Text and `\r` in one write do not submit in Codex.** It takes the burst for a paste and leaves `/clear` standing in
  the input; the next prompt's Enter then sent both. Two writes 200 ms apart work (`submitLine`). Claude takes either.
- **`codex sandbox -P <profile> -C <dir> -- <cmd>` tests a permission profile without a login or tokens.** A folder
  denied in the profile opens again when it is the working directory, because the workspace root is the more specific
  entry; a deny at the same path or a `**/*.ext` glob holds there too.

## OpenCode-Startzeit

- **OpenCodes Wartezeit steckt im Server, nicht im TUI — aber ein warmer Server holt sie kaum
  zurück.** Gemessen mit node-pty (62 × 18, erstes Byte / erste 1 kB Ausgabe): `opencode` pur
  braucht 1,9 s bis zum ersten Byte und **5,1–5,4 s bis zur ersten sichtbaren Ausgabe**; die ersten
  ~280 Bytes sind nur Escape-Sequenzen, der Bildschirm bleibt leer. `opencode attach <url> --dir …`
  gegen ein laufendes `opencode serve` kommt auf 4,0–4,2 s — **1,3 s Gewinn**, nicht mehr, weil der
  Rest Bun-Start plus TUI-Init ist. Dafür einen dauerhaften Hintergrundprozess samt Lebenszyklus
  und einen unauthentifizierten lokalen Agent-Endpunkt (`serve` warnt selbst:
  „OPENCODE_SERVER_PASSWORD is not set; server is unsecured") einzuhandeln, lohnt nicht. Ein
  laufender Server beschleunigt `opencode` pur übrigens **nicht** — ohne `attach` startet das TUI
  seinen eigenen.
- **Wo die Zeit hingeht, steht in OpenCodes eigenem Log** (`~/.local/share/opencode/log/opencode.log`):
  pro Lauf eine `run=`-ID, darin `creating instance`, `init count=41`, `watcher backend`,
  `booting location services`. Erst dort nachsehen, bevor man dem Panel die Schuld gibt.
- **Fünf Sekunden einfarbige Fläche sind kein Ladezustand.** Der Startanzeiger ist reines DOM im
  Terminal-Wrapper — kein Byte in die PTY, damit er den Alternate-Screen-Aufbau eines TUI nicht
  stören kann — und erscheint erst nach 250 ms, damit ein schneller Start nicht aufblitzt.

## Prüfwerkzeuge für dieses Repo

- **Das Webview lässt sich headless fahren, ohne VS Code.** Eine HTML-Seite mit den drei IDs
  (`terminals-container`, `status-line`, `tab-bar`), `media/main.js`, `styles.css`, `xterm.css`
  daneben, und ein Stub davor:
  `window.acquireVsCodeApi = () => ({ postMessage(m){ window.__posted.push(m); }, getState(){}, setState(){} })`.
  Der Stub muss **vor** `main.js` im Dokument stehen — ein `add_init_script` aus Playwright wird
  vom Inline-Skript der Seite überschrieben. Nachrichten kommen per
  `window.dispatchEvent(new MessageEvent('message', {data: …}))` hinein, alles Ausgehende steht in
  `window.__posted`. Damit sind Fit-Größen, Statuszeile, Startanzeiger und Tooltips messbar statt
  behauptbar. Playwright liegt hier **nur als Python-Paket** unter
  `/usr/local/opt/python@3.9/bin/python3.9` (`which playwright` zeigt ein Python-Skript, `npx playwright`
  findet kein Node-Modul), Browser in `~/Library/Caches/ms-playwright`.
- **Extension-Module lassen sich außerhalb des Hosts testen, wenn man `vscode` wegbündelt.**
  `npx esbuild src/x.ts --bundle --platform=node --format=cjs --alias:vscode=<stub.js> --external:node-pty`
  — der Stub braucht nur `Uri.joinPath`, `workspace.workspaceFolders/getConfiguration`,
  `window.showWarningMessage/createOutputChannel`. So wurden `rememberLimits`, `broadcastLimits`
  und die PTY-Identitätsprüfung mit gefälschten PTYs geprüft, jeweils **auch gegen `git show HEAD:`**
  gebündelt — eine Probe, die auf dem alten Stand nicht rot wird, prüft nichts.
- **`node-pty` läuft in normalem Node** (N-API), man braucht für Startzeitmessungen keinen
  Extension-Host: `require('<repo>/node_modules/node-pty')`, `spawn`, Zeitstempel auf erstes Byte
  und auf kumulierte Bytes. Zeit bis zum ersten Byte ist bei TUIs irreführend — die ersten
  Hunderte Bytes sind Escape-Sequenzen; die Schwelle „erste 1 kB" trifft den sichtbaren Aufbau.
- **Die echte View im Headless-Chrome fahren statt DOM nachzubauen.** `media/main.js` läuft
  außerhalb von VS Code, wenn man vor dem Bundle `window.acquireVsCodeApi` stubt und die drei
  Elemente `#terminal-column` / `#terminals-container` / `#status-line` bereitstellt; getrieben
  wird sie dann über `window.postMessage({type:'createTab'…})`, also über die echten
  Handler. Gemessen mit `chrome-headless-shell --dump-dom` (in
  `~/Library/Caches/ms-playwright/chromium_headless_shell-*/`), Ergebnisse als JSON in ein
  `<pre>` geschrieben und herausgegrept.
- **Claude Codes Auswahl-Dialoge enden mit Exit-Code 1, nicht mit einer Rückkehr.** Im PTY
  gemessen: `claude --resume` plus `\x1b` beendet den Prozess mit `{"exitCode":1,"signal":0}`, und
  `claude --continue` in einem Verzeichnis ohne Sitzung ebenfalls mit 1 („No conversation found to
  continue"). Wer einen Tab für `--resume` neu startet, muss den Abbruch also selbst auffangen —
  die vorherige Sitzung ist zu dem Zeitpunkt schon tot.
- **Der Provider lässt sich ohne VS Code fahren.** `npx esbuild src/ClaudeTerminalViewProvider.ts
--bundle --platform=node --format=cjs --alias:vscode=<stub> --alias:node-pty=<stub>` reicht, um
  Spawn-Ketten deterministisch zu prüfen. Zwei Fallen: der `vscode`-Stub braucht auch
  `window.tabGroups.activeTabGroup.activeTab`, weil `EditorContextTracker` schon im Konstruktor
  liest; und der `node-pty`-Stub wird **mitgebündelt**, die Sonde bekommt also eine zweite Kopie —
  Aufzeichnungen gehören auf `globalThis`, sonst sieht sie null Spawns und man sucht den Fehler im
  Produktionscode.

- **`--dump-dom` stellt keine `ResizeObserver`-Rückrufe zu.** In `chrome-headless-shell` mit
  `--virtual-time-budget` feuerte ein Observer genau einmal — beim Beobachtungsstart — und danach
  bei keiner der Größenänderungen mehr; eine erste Messreihe meldete deshalb „Klasse bleibt
  gesetzt" und sah wie ein Fehler in der View aus, obwohl der Fehler in der Sonde saß. Zustellung
  hängt am Rendering-Lebenszyklus, den `--dump-dom` nicht durchläuft. Über CDP dagegen zuverlässig:
  Größe mit `Emulation.setDeviceMetricsOverride` setzen, mit `Page.captureScreenshot` einen Frame
  erzwingen, dann `Runtime.evaluate` lesen. Jeder Pfad, der an `ResizeObserver`,
  `IntersectionObserver` oder `requestAnimationFrame` hängt, braucht diesen Weg — `rAF` läuft im
  `--dump-dom`-Lauf ebenfalls nicht, eine `await`-Kette darauf hängt still.

- **Die Sonde selbst zuerst nachmessen.** Ein `style.width` auf `#terminal-column` hatte keine
  Wirkung: das Element ist Flex-Item mit `flex: 1`, also `flex-basis: 0`, und das schlägt die
  Breite. Fünf Messreihen sahen dadurch identisch aus, ohne dass etwas gemeldet wurde. Erst
  `style.flex = '0 0 auto'` machte die Breite wirksam — vor jeder Messreihe die gesetzte Größe
  zurücklesen.

- **Ein Audit-Agent liefert Hypothesen, keine Befunde.** Drei Lesedurchgänge (Host, Webview,
  Packaging) brachten am 2026-09-05 rund 70 Punkte; jeder wurde an der Quellzeile nachgelesen. Einer
  war falsch (`retainContextWhenHidden` „fehlt“ — steht in `extension.ts:19`), einer beschrieb die
  Absicht als Fehler (README-Clone-URL zeigt auf unseren Fork). Die Trefferquote war hoch, aber
  ohne die Nachlese wäre eine Änderung gegen ein Nicht-Problem gelandet. Vorgehen: pro Behauptung
  `sed -n` auf die genannten Zeilen, erst dann in den Plan.
- **Fremde PRs erst simulieren, dann entscheiden.** `git merge-tree --write-tree --name-only main
<pr>` zeigt die Konfliktdateien ohne den Index anzufassen; `git show <commit> -- . ':!lockfile' |
git apply --check` sagt pro Commit, ob er noch auf `main` passt (git 2.39 kennt `--merge-base`
  in `merge-tree` noch nicht). So fielen von zehn Commits vier als hinfällig auf, bevor eine Zeile
  portiert war.

- **Die Probes von 2026-09-05 sind eingecheckt.** `scripts/probes/presence-prune.js`,
  `statusline-cache.js` (Node) und `tab-bar.py` (Playwright) — jede war auf dem Build vor ihrem
  Fix rot (Presence: `dead,fresh,mine` statt `fresh,mine`; Prune per Konstante abgeschaltet macht
  sie wieder rot). Sie laufen in Sekunden, brauchen kein Framework und keinen Extension-Host, und
  ersetzen den Nachbau im Scratchpad, der bisher nach jeder Session weg war. Kein Ersatz für den
  Reload — sie messen den Host-Code und die Tab-Leiste, nicht VS Code.
- **Ein Probe, der bei fehlendem Werkzeug mit Exit 0 überspringt, ist ein grüner Lauf ohne Messung**
  (2026-10-10). `resize-settle.js` und `reflow-anchor.js` hatten den Pfad
  `chromium_headless_shell-1228/…-mac-arm64` fest drin; diese Maschine ist x86_64 mit
  `-1223/…-mac-x64`. `npm run probe` meldete `status=0`, die zwei Probes der Fixes vom 06.10.
  liefen nie. Jetzt sucht `findHeadlessChrome()` in `lib.js` jede Build-Nummer für die eigene
  Architektur. Danach fiel der zweite Maschinenbezug: `'172x21'` als erwartete Endgröße, hier
  misst Menlo `168x21` — die Referenz misst der Probe jetzt selbst an einer frischen Seite.
  Gegen `e630831^` rot (12 und 4 Posts, Sliver; Anker fällt auf den Prompt), auf `main` grün.
- **In a headless CDP page a `setInterval` runs only while frames are requested.** (04.12.2026, silence note
  in the process monitor) The probe read `no output for 1:15`, waited 2.1 s with a bare `sleep` and read `1:16`,
  three runs in a row: the one-second tick in `main.ts` had fired once instead of twice. In the panel it counted
  right. With `Page.captureScreenshot` every 300 ms through the wait it rose by 2; checks to the exact second also
  missed by the second each probe step takes, so a clock is checked by its rise.

## Statuszeile

- **An icon aligns with the text right beside it, not with the title.** (12.11.2026) The × in the
  progress chip sat 1.5 px low as a typed character (it hangs on the baseline). Drawn as an SVG
  cross it sat exactly on the title's middle (0.25 px off), and Daniel still found it "too low":
  beside it stands the time "29:12", whose digit middle is 0.75 px higher. Four heights side by
  side, he took 1 px up (0.25 px above the digits). Measured on the painted pixels, ink band per
  column (`ink.py` in that day's scratchpad).

- **Fables Wochenlimit steht nicht in der Statuszeilen-Payload.** (18.09.2026) Daniel nutzt seit
  einer Woche Fable auf Max; der Week-Ring zeigte 54 %, während `/api/oauth/usage` für Fable
  **100 %** meldete (`weekly_scoped`, `severity: critical`) und für alle Modelle 55 %. Claude
  Code 2.1.277 füllt `rate_limits` der Payload nur aus den Headern
  `anthropic-ratelimit-unified-5h-*`/`-7d-*`, und kein Header nennt ein Modell. Der Endpoint
  antwortet mit dem Token aus dem Schlüsselbund und `anthropic-beta: oauth-2025-04-20` in
  0,45 s. Der Tausch darf nur beim Ausliefern passieren: `limits.json` ist kontoweit, und ein
  Fable-Tab hätte dort 100 % für jeden Opus-Tab hinterlegt.

- **Der Statusordner in `$TMPDIR` ist maschinenweit, nicht fensterweit.** Alle VS-Code-Fenster
  desselben Nutzers teilten `claude-terminal-panel/status`; der Startaufräumer löschte dort jede
  Datei und der Aufräumer beim Schließen lief über alles, was der Watcher _gesehen_ hatte — beides
  traf lebende Tabs anderer Fenster. Der betroffene Watcher las `ENOENT` und meldete `null`, die
  Zeile fiel auf die Editor-Zeile zusammen. Reproduziert mit zwei `StatusLineWatcher` in zwei
  Prozessen und `TMPDIR` auf ein Scratch-Verzeichnis; seitdem `status/<window token>/`.
- **Eine fehlende Datei ist kein Beweis für einen toten Tab.** Nur `removeTerminal` weiß das.
  Jede andere Löschursache darf den letzten Snapshot nicht wegwerfen.
- **Ein Ordner, der aufgeräumt werden kann, braucht einen Herzschlag.** Ein Fenster mit ruhenden
  Tabs schreibt tagelang nichts; ohne regelmäßigen `utimes` auf den eigenen Ordner hält der
  nächste Start ihn für verwaist. Und ein gelöschter Ordner nimmt den `fs.watch` mit — der hängt
  am Inode, nicht am Pfad, und meldet dabei nichts.
- **Runde Kappen fressen die Lücke — die Lücke muss sie einrechnen, nicht die Kappenform weichen.**
  `stroke-linecap: round` verlängert jedes Ende um `(Strichbreite/2)/r`, bei r 16,38 und Strich
  3,24 also 5,7°; zwei Enden fressen 11,3°. Die 14°-Lücken des Compaction-Rings blieben mit 2,7°
  (0,8 px) übrig, der Ring las sich als durchgehende Bahn. Erst auf `butt` umgestellt — das bricht
  aber die Formsprache genau da, wo vier Ringe nebeneinander verglichen werden. Richtig ist, die
  Lücke auf 21° zu ziehen (Segment 86°, Starts 120/227/334): sichtbar bleiben 9,7°, und alle vier
  Ringe behalten runde Enden. Faustregel: geplante Lücke plus `2 · (Strichbreite/2)/r` in Grad.
- **Ein Ring-Füllstand braucht keine Trigonometrie.** Ein `<circle r=16.38>` mit
  `stroke-dasharray: 2πr`, `transform: rotate(120 18 18)` und
  `stroke-dashoffset = 2πr − f · (2πr · 300/360)` trägt jeden Stand des 300°-Bogens. Gerechnete
  Pfaddaten aus Figma sind dafür nicht nötig und driften an den Enden.
- **`min-width: 0` auf dem Ring-Container war das Gegenteil von Umbruch.** Mit `flex: 1;
min-width: 0` wurde die Ringreihe auf den Rest der Zeile zusammengedrückt und jeder Ring landete
  auf einer eigenen Zeile — 260px Panelbreite ergaben 235px Statuszeile. Mit einem Boden bricht der
  Block als Ganzes auf eine eigene Zeile um: 190px.
- **`min-width` schlägt `max-width`, und `overflow: hidden` verbirgt die Folge.** Ein glattes
  `min-width: 220px` ließ den Ringblock unter 236px Panelbreite 16–56px über die rechte Kante
  stehen; die Zeile hat `overflow: hidden`, also verschwand der Comp-Ring lautlos und
  `scrollWidth - clientWidth` meldete weiter 0. `min-width: min(220px, 100%)` gibt den Boden nur,
  solange Platz dafür ist. So etwas sieht man nur, wenn man die rechte Kante des Kindes gegen die
  Innenkante des Elternteils rechnet — nicht über den Scroll-Overflow.
- **Der Umbruchpunkt liegt nicht dort, wo `min-width` rechnet.** Flex bricht anhand der
  _hypothetischen_ Größe (`flex-basis: auto` = Inhaltsbreite), erst danach wird geschrumpft. Der
  Ringblock ist rund 310px breit im Inhalt, rutscht also schon bei ~440px unter den Kopf, obwohl
  Kopf + 220px + Abstände erst bei 336px nicht mehr passen. Gemessene Stufen: ≥440px eine Zeile
  (103px), 320–430px Ringe auf eigener Zeile (147px), 236–315px drei plus eins (191px), darunter
  zwei plus zwei (191px).
- **VS-Code-Tokens sind keine Kontrastgarantie — sie müssen gegen das echte Theme gerechnet
  werden.** `--vscode-disabledForeground` ist in Dark Modern `#CCCCCC` mit 50 % Alpha und
  komponiert auf dem Grund der Zeile (`tab.inactiveBackground` = `#181818`) zu **3,69:1**. In
  Light Modern liefert dasselbe Token `#616161` und 5,83:1 — der Fehler steckt also im dunklen
  Theme, obwohl die Beschwerde aus dem hellen kam. Gemessene Werte, beide Modern-Themes, Grund
  `#F8F8F8` / `#181818`:

  | Token                    | hell                 | dunkel                 |
  | ------------------------ | -------------------- | ---------------------- |
  | `foreground`             | `#3B3B3B` 10,55:1    | `#CCCCCC` 11,06:1      |
  | `descriptionForeground`  | `#3B3B3B` 10,55:1    | `#9D9D9D` 6,55:1       |
  | `disabledForeground`     | `#616161` 5,83:1     | `#CCCCCC80` **3,69:1** |
  | `editorError.foreground` | `#E51400` **4,46:1** | `#F14C4C` 4,97:1       |
  | `#fdbd00` (literal)      | **1,59:1**           | 10,53:1                |

  Die Werte kommen aus `<VS Code.app>/Contents/Resources/app/extensions/theme-defaults/themes/`
  (`light_modern.json`, `dark_modern.json`, jeweils der `include`-Kette folgen) plus den Vorgaben
  aus der Workbench-Farbregistry für Tokens, die kein Theme setzt. Achtstellige Hex-Werte tragen
  Alpha und müssen **vor** der Messung über den Grund komponiert werden.

- **Modusabhängige Farben gehören an `body.vscode-light`.** VS Code stempelt den Modus auf den
  Body des Webviews; die Klassen heißen `vscode-light`, `vscode-dark`, `vscode-high-contrast` und
  `vscode-high-contrast-light` (nachgesehen in `out/vs/workbench/contrib/webview` im App-Bundle).
  Ein Ton, der auf `#181818` trägt, trägt nicht auf `#F8F8F8`: `#fdbd00` fällt dort von 10,53:1
  auf 1,59:1.
- **Die Sonde misst die Fallbacks, nicht das Theme.** Ohne VS Code lösen `var(--vscode-…)` auf die
  CSS-Fallbacks auf, und die Kontrastzahlen stimmen dann für nichts. Die echten Token-Werte aus
  den Theme-JSONs ziehen, per `documentElement.style.setProperty` in die Sonde injizieren, die
  Modusklasse auf `body` setzen — und den Kontrast aus `getComputedStyle` gegen den gerenderten
  Hintergrund rechnen statt aus dem Quelltext abzulesen.
- **Bei manchen Farben schlägt der Farbton den Kontrast — und das ist kein Verstoß, sondern eine
  Abwägung.** Warngelb liegt bei 45°, Warnorange bei 39°; jeder Ton dieser Farbtöne, der auf
  hellem Grund 4,5:1 erreicht, ist keins von beidem mehr: `#8A6200` misst 5,17:1 und liest sich
  als Braun. Gemessene Reihe auf `#F8F8F8`: `#fdbd00` 1,59:1 · `#FDA400` 1,89:1 · `#E8A600`
  2,00:1 · `#C89000` 2,66:1 · `#B08000` 3,33:1 · `#8A6200` 5,17:1. Eine Warnfarbe, die nicht als Warnfarbe erkennbar ist, warnt vor nichts. Der
  gesättigte 3,24px-Bogen bleibt sichtbar, die kleine Zahl im selben Ton nicht — falls beides
  gebraucht wird, färbt man den Bogen und lässt die Zahl auf der Textfarbe.
- **Hierarchie aus zwei Grautönen überlebt den Moduswechsel nicht.** Der Abstand zwischen zwei
  Grautönen ist auf `#F8F8F8` ein anderer als auf `#181818` — in Light Modern fallen
  `foreground` und `descriptionForeground` sogar auf denselben Wert (`#3B3B3B`) zusammen, die
  Hierarchie verschwindet also ganz. Eine Farbe für beide Zeilen, Unterschied über das
  Schriftgewicht: das trägt in beiden Modi gleich.
- **Figma-Mocks tragen schematische Abstände.** Die fünf Panelbreiten-Frames (`915:6228`) setzen
  überall `itemSpacing: 8`, der Build hat 12px zwischen den Ringen und 24px nach dem Kopf — und die
  Umbruchbereiche, die in den Frames notiert sind („gilt 253–438 px"), stammen aus der Messung
  des Builds mit 12/24. Nur die Ausrichtung (`CENTER` ab 500px, `MIN` darunter) war die Vorgabe.
  Vor dem Übernehmen eines Frame-Werts prüfen, ob die übrigen Zahlen im Frame zum Build passen.
- **figma-cli liest aus diesem Projekt.** Daniel startet den Daemon (`! node
~/figma-cli/src/index.js connect`), danach `get <id>`, `node tree <id> -d 5` und `eval` mit
  `figma.getNodeById` für `itemSpacing`/`primaryAxisAlignItems` — alles lesend. Framelink ist hier
  nicht registriert (`~/.claude.json`: nur Business und designdone.de).

- **Der Produzent las bei jedem Render das ganze Transkript.** `countCompactions` machte
  `readFileSync` plus `split('\n')` über die JSONL-Datei, und Claude Code ruft die Statuszeile bei
  jedem Neuzeichnen auf. Gemessen 2026-09-05 gegen das größte Transkript hier (16,8 MB): 440 bis
  1040 ms pro Render, synchron, bevor die Zeile geschrieben war; 29 Transkripte über 1 MB auf der
  Maschine. Jetzt liegt pro Transkript `{offset, total, auto}` unter
  `<tmpdir>/claude-terminal-panel/compactions/<sha1(pfad)>.json`, gelesen wird nur der Zuwachs ab
  Offset bis zum letzten `\n`, eine geschrumpfte Datei setzt auf null. Warm 110 ms, davon fast
  alles Node-Start. Der Cache liegt absichtlich neben den Status-Verzeichnissen, nicht darin: der
  Watcher liest dort jede `.json` als Snapshot.

## Live-Brücke: ein Claude-Code-Mod als zweiter Produzent (2026-10-06)

- **Die Statuszeile hinkte, weil Claude Code das statusLine-Kommando nur am Turn-Ende aufruft.**
  Innerhalb eines Turns wächst der Kontext mit jedem Model-Request (jede Tool-Runde), und nichts
  meldete das. Claude Code 2.1.291 hat Function-Hook-Plugins („Mods“): `turn.step` liefert pro
  Request die `usage` (input + cache_read + cache_creation = `total_input_tokens` der Statuszeile),
  `session.measure` Rate-Limits und Kosten, `session.compact` den Trigger, `tool.call` jedes Tool,
  `classic.PermissionRequest` den Dialog. Der Mod `resources/mods/panel-bridge/` schreibt daraus
  `<tab>.live.json` neben die Producer-Datei; der Watcher merged (`mergeLive`). Gemessen end-to-end
  in einer PTY (`scratchpad/e2e/run.js`, Claude 2.1.291): idle → busy → `Bash · List files in
current directory` → 59 790 / 59 933 / 60 038 Tokens für Step 0/1/2 → Kosten 0,72 $ → idle.
- **`claude plugin validate` verweigert jedes Speichern oder Weiterreichen von `$`.** Fehlertext:
  `$ itself is assigned (bound, passed, spread, returned or read); $ is always spelled $.noun.event(...)
at the call site`. Ein Modul-weites `S.$ = $` für einen Schreib-Timer fällt durch, ebenso ein
  Helfer `schedule($)`. Was geht: Lambdas, die `$.clock.after(...)` und `$.fs.write(...)` im Hook
  selbst buchstabieren, an den Helfer übergeben (`bump(fn => $.clock.after(100, fn), () => $.fs.write(p, t))`).
- **Die Typen schreibt die Engine beim ersten Laden in den Mod-Ordner — auch headless.**
  `claude --plugin-dir <mod> -p ok` legt `.claude-plugin/types/{claude-code,claude-code-tools,claude-code-mcp}/index.d.ts`
  plus eine `tsconfig.json` an, deren `include` auf `../../hooks` zeigt. Eine Mod-eigene
  `tsconfig.json` mit `extends` darauf genügt für `tsc -p <mod>`; ein einzelnes `claude-code.d.ts`
  reicht nicht, weil `BuiltinToolCallInput` (für `e.command`) in der Tools-Datei liegt. Darum ist
  `typecheck:mod` ein eigenes Skript und nicht Teil von `vscode:prepublish`: ein frischer Clone
  hat die Typen nicht. Der Ordner ist git-ignoriert und in `.vscodeignore`, und
  `verify-package-payload.js` lehnt ihn im `.vsix` ab.
- **Ein Mod-Test braucht Böden für alles, was die Engine sonst beantwortet:** `fs.write`,
  `env.set`, `session.usage` (als `{ value }`), `session.start/end`, `turn.start/complete`,
  `session.measure`, `classic.PermissionRequest` (`{}`) und `turn.step` als `async function*`,
  das nur ein Result zurückgibt (`answer`, nicht `text`; ESLint will dafür
  `// eslint-disable-next-line require-yield`). Zweimal `on('env.set')` registrieren lässt das
  Modul nicht laden (`registered twice`). Das Test-`$` hat keinen `plugin`-Noun, `$.plugin.root`
  ist dort `undefined`. `SessionResume` ist `{ id }`, nicht `{ kind }`.
- **Ein echter `claude` in einer Probe-PTY bleibt im Workspace-Trust-Dialog hängen**, wenn das
  cwd ein neues Verzeichnis ist (Scratchpad). `\x1b[B` + `\r` nach ~7 s wählt „Yes, I trust this
  folder“; danach läuft der Prompt. `CLAUDECODE` und `CLAUDE_CODE_ENTRYPOINT` vorher aus der Env
  löschen, sonst hält sich der Kind-Claude für verschachtelt.
- **Ein verschachtelter `claude -p` aus einem Bash-Tool erbt die PTY-Env mitsamt `CLAUDE_PANEL_TAB_ID`**
  und hätte den Mod auch geladen und die Tab-Datei überschrieben. Der Mod nimmt sich bei
  `session.start` per `$.env.set` selbst aus `CLAUDE_CODE_PLUGIN_DIRS` („for this process and
  everything it starts after“); `! echo $CLAUDE_CODE_PLUGIN_DIRS` im Tab ergibt dann leer, der
  Prozess selbst hat die Variable noch (`ps -Eo command=`).
- **Env-Variable statt `--plugin-dir`:** ein älteres Claude Code ignoriert eine unbekannte
  Variable, stirbt aber an einem unbekannten Flag. Der Mod hängt nicht am Producer, also für
  Provider `bundled` und `own` gleich.
- **`merged` darf nicht ins `last/<hash>.json`:** ein frischer Tab hätte sonst mit `state: 'busy'`
  und einem Tool-Text gestartet. `rememberForCwd(stripLive(merged))`. Die Produzentendatei trägt
  den Anzeigenamen (`Fable 5.1`), `turn.step` nur die ID (`claude-fable-5-1`); `withModelWeek`
  matcht auf den Namen, darum `modelId` als eigenes Feld und `model` nie aus dem Mod.
- **`/usr/local/opt/python@3.9/bin/python3.9` gibt es nicht mehr** (geprüft 2026-10-06), kein
  `python3` auf der Maschine hat `playwright`; `npm run probe:ui` ist damit tot. Chromium liegt
  aber als `~/Library/Caches/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell-mac-arm64/chrome-headless-shell`
  und macht `--headless --screenshot=… --window-size=… file://…` ohne Python.

- **`/color` lässt sich aus dem Mod setzen.** Daniel (07.11.2026): jede Session automatisch eine
  zufällige Farbe, ohne Dubletten unter den offenen Tabs. `/color` gibt es in 2.1.319 („Set the prompt
  bar color for this session“), Werte `red blue green yellow purple orange pink cyan` (Schlüssel von
  `hF` im Binary). Der Host wählt pro Tab (`sessionColorFor`, bleibt über Restart/Resume, frei beim
  Schließen), der Mod ruft in `session.start` `$.command.run({ command: 'color', args })` ohne
  `await`. E2E per node-pty: Prompt-Rahmen `38;2;136;136;136` → `38;2;196;102;134`, Kontrolle ohne
  Variable bleibt grau, Start gleich schnell; im Transkript stehen `❯ /color pink` und
  `⎿ Session color set to: pink`.

- **Bash-Laufzeit zeigt Claude selbst, nur scrollt sie weg.** Daniel (07.11.2026): bei laufendem
  Bash sieht er nicht, wie lange es läuft. Rohmitschnitt 70 Spalten, 30-s-Befehl: Claude schreibt
  `(12s · 5 lines)` und `(ctrl+b to run in background)` unter den Aufruf, im Sekundentakt; die
  Ausgabe selbst bleibt eingeklappt, und der Mod bekommt kein Event mit Bash-Ausgabe (nur
  `ToolProgress` `background_hint`). Gebaut: Spinner + Laufzeit vorn in der cwd-Zeile, Prompt-Leiste
  aus `turn.start.text`. Daniel wählte aus drei gerenderten Varianten die getönte Fläche, Spinner
  und Zeit links.
- **Ein Slash-Befehl aus dem Mod legt ein Transkript an, und `--continue` nimmt das neueste.**
  Daniel (08.11.2026): „Continue Last Session“ öffnete nur noch eine leere Session mit gesetzter
  Farbe. Das `/color` in `session.start` schrieb für jeden Tab ohne Prompt ein `.jsonl` (nur
  `agent-color`, `system`, Hook-Anhänge); `claude --continue` nahm diese leere Session. Erste
  Reproduktion schrieb gar nichts: der Test-Claude erbte `CLAUDE_CODE_CHILD_SESSION` aus der
  laufenden Session („Transcript saving is off“) — Session-Variablen aus der Probe-Env löschen.
  Dann: ohne Farbe 0 Transkripte, mit Farbe 1, `--continue` öffnete die leere statt der echten.
  Fix: `/color` erst beim ersten echten Prompt; danach frischer Tab 0 Transkripte, `--continue`
  zeigt die echte Session. Claudes eigener Rahmen färbt sich jetzt erst nach der ersten Antwort.
  Zweite Quelle, beim Aufräumen gefunden: eine Neuinstallation lädt den Mod in offenen Tabs neu, und
  Claude schreibt „panel-bridge: plugin.json changed — reloaded“ als `system`-Zeile ins Transkript —
  ein Tab ohne Prompt bekommt so auch eine leere Session (designdone-de `db22c1a7`). Nur beim
  Entwickeln; nach einer Installation `--continue` in solchen Verzeichnissen prüfen.
- **Das nackte `/color` antwortet ohne Text.** Daniel tippte `/color green`, die Leiste blieb in
  der Panel-Farbe. Ein `command.run`-Hook sieht `args`; mit Argument kommt der Text zurück, beim
  nackten `/color` (2.1.319: Zufallsfarbe, keine Auswahlliste) nur `{"ref":1}` — geloggt, bevor
  eine zweite Hypothese kam. Der Hook würfelt deshalb selbst und reicht `next({ ...e, args })`
  weiter. E2E: pink → `/color green` → green → `/color` → cyan, Claude und Leiste gleich.
- **Eine Haiku-Zeile pro Turn kostet 1,5–2,7 s und ein paar hundert Tokens.** Daniel (07.11.2026):
  über dem Prompt eine Zeile zu Claudes letzter Antwort, „damit ich schnell sehen kann, worum es
  geht und woran gearbeitet wird“. `$.model.complete({ model: 'haiku', effort: 'low' })` im
  `turn.complete`, nicht awaited. Gemessen mit einem Wegwerf-Mod an drei echten Antworten: erst
  „Der Assistent hat … berechnet“ (216–302 Output-Tokens, Denkzeit), mit Systemprompt „Thema und
  Stand, ≤ 12 Wörter“ und `effort: 'low'` dann „pairs()-Funktion: Rest verwerfen oder auffüllen?“
  bei 28–372 Output-Tokens. E2E: zweiter Prompt trägt `before` = Haikus Zeile zur ersten Antwort.
- **Ein neues Claude schreibt die Mod-Typen neu, und der Mod-Test bricht am Stub.** Der E2E-Lauf
  mit 2.1.319 regenerierte `.claude-plugin/types/`; `env.set` liefert jetzt `{}` (`EnvSetResult`)
  statt `undefined`, `typecheck:mod` fiel auf `register.test.ts:20`. Und `npm run test:mod` lief
  beim `/color`-Commit nicht mit — der Test erwartete noch einen `env.set` weniger. Nach jeder
  Mod-Änderung `typecheck:mod` **und** `test:mod`.
- **`/` und `!` kommen in `turn.start` als Markup an.** Daniel (09.11.2026): was zeigt die
  Prompt-Leiste bei Prompts mit „/“ oder „!“? Gemessen mit 2.1.319, echtes `claude` in node-pty
  plus Log-Mod: `/context` und `/color blue` lösen nur `command.run` aus, weder `prompt.submit` noch
  `turn.start`. Ein Skill (`/probe-skill`) löst `prompt.submit` mit `text: "/probe-skill"` und
  `command` aus, `turn.start.text` ist `<command-message>…</command-message>`. `!echo hi` löst kein
  `prompt.submit` aus, nur `session.append` (`door: 'command'`, `<bash-input>echo hi</bash-input>`).
  Danach startet die Engine **einen eigenen Turn** auf `<bash-stdout>hi…`, und Claude antwortet.
  Der `<`-Filter ließ deshalb alle drei Fälle beim alten Prompt. Daniel wählte: Skills und `!` so
  zeigen, wie er sie getippt hat, lokale Befehle nicht. Gebaut: `S.typed` aus `prompt.submit`
  (`composer`/`bridge`) und aus `<bash-input>`, `turn.start` nimmt das. Zweiter E2E-Lauf:
  `/probe-skill` und `!echo hi` stehen in `prompt`, nach `/context` steht dort weiter der vorige.

- **Every Bash call writes its output live to `tasks/<id>.output`, foreground calls too**
  (13.11.2026, Claude Code 2.1.323, process monitor). Folder
  `/private/tmp/claude-501/<cwd with ->/<session id>/tasks/`; stdout and stderr interleaved, a
  background call ends with `[exited with code N]`, a foreground call's file is deleted when it
  returns. The mod API names only `backgroundTaskId`, no path, and nothing for foreground calls;
  `shellWatcher.ts` finds the folder by session id and matches foreground files by birth time. End to
  end with a real `claude -p` and the mod: both outputs arrived every second, `exit 3` became `failed`.
- **A measuring command that reads the `tasks/` folder reads its own output.** `cat` over
  `*.output` from a Bash call wrote the file it read back into itself; 5 GB within seconds, Claude
  Code killed it with "output file exceeded 5GB". Exclude the own file (`ls` instead of `cat`, or
  read another file by name); `kb/triggers.json` `tasks-output-self-read` now warns before such a call.
- **After `/clear` the `tasks/` folder stays under the id the process started with** (13.11.2026,
  2.1.323, reported by a peer session in designdone-termin). Three background chips spun for hours:
  the mod stamped each call with `$.session.id()` = the id after the clear (`d1a55bd6…`, folder born
  11:33:16, the moment of the clear), Claude Code wrote the files under `17e13fe6…/tasks/` (born
  10:40:50), and the watcher looked only under the stamped id. Reproduced with a real `claude`
  (haiku) in a PTY: background call, `/clear`, foreground + background call — the mod reported
  `4a459255…`, both files landed under the startup id `c886d390…`, the new id's folder had no
  `tasks/`. Not measured: whether a process that ran no Bash call before the clear also keeps the
  startup id. Fix: the mod records every id `session.id` gave in the process (`sessionIds`, kept
  across a clear) and the watcher searches all of them; a background call from an older mod is found
  by its task id in any session folder (random ids, unique).
- **A call stopped with TaskStop ends with `[killed]`, not `[exited with code N]`** (same report,
  reproduced: `\n[killed]\n`). The watcher's end mark knew only the exit code, so the chip spun with
  `[killed]` as its last line. It now ends as failed without a code (✕, no `exit N`).
- **The mod's hooks are formatted with their own prettier flags; a bare `prettier --write` reformats
  them whole** (13.11.2026). `format`/`format:check` run `--no-semi --single-quote --print-width 100`
  over `resources/mods/**/hooks/*.ts`; a plain `npx prettier --write` on `register.ts` and its test
  turned a 50-line change into 1100 changed lines with semicolons. Use `npm run format`, or pass the
  three flags; `kb/triggers.json` `mod-prettier-flags` warns before the bare call.
- **`d57f379` shipped a red `typecheck:mod`**: the test's `Shell` type lacked `startedAt`, which an
  assertion read (`TS2339`). `test:mod` was green all along; only `typecheck:mod` sees the types.
  Found when the next mod change ran both.

## Schriften und Scrollbar im Panel

- **„SF Pro Compact" gibt es nicht.** Apples Familien heißen `SF Pro` und `SF Compact` — Geschwister,
  keine Verschachtelung —, je mit `Display`, `Text` und `Rounded` als optische Größen. Installiert
  sind sie hier über `~/Library/Fonts` und `/Library/Fonts`; `SF Mono` liegt im Bundle von
  Terminal.app (`/System/Applications/Utilities/Terminal.app/Contents/Resources/Fonts/`) und ist
  von dort systemweit registriert. Prüfen mit
  `system_profiler SPFontsDataType | grep -E "^ +Family: "`.
- **Dass ein Font im Stack steht, heißt nicht, dass er auflöst.** Im Renderer beweist es
  `document.fonts.check('12px "SF Compact Display"')` plus eine Breitenmessung über
  `canvas.measureText` gegen den Fallback: gleiche Breite = stillschweigend zurückgefallen.
  Gemessen für „Session 100% · Sun 1:00 AM" bei 12px: SF Compact Display 140,16px · SF Compact
  Text 151,3px · sans-serif 156,76px · SF Mono 192,87px · Menlo 187,84px.
- **Ein `var()` ohne eigenen Fallback reißt die ganze Deklaration mit.** `font-family: 'SF Mono',
var(--vscode-editor-font-family), Menlo` ist ungültig, sobald das Token fehlt — nicht etwa „dann
  eben Menlo", sondern gar keine Schriftfamilie. In jedem Stack gehört der Fallback in das `var()`
  selbst.
- **xterm 6 hat die nativ scrollende Viewport aufgegeben.** Statt `overflow-y: scroll` auf
  `.xterm-viewport` läuft jetzt VS Codes Scrollbar-Widget (`.xterm-scrollable-element > .scrollbar`).
  Alle `::-webkit-scrollbar`-Regeln auf der Viewport treffen damit ins Leere, ohne dass irgendetwas
  meldet. Die Sichtbarkeit steht im Bundle fest auf `ScrollbarVisibility.Auto` und ist über die
  öffentliche API nicht einstellbar; gemessen kippt die Klasse rund eine Sekunde nach dem letzten
  Scrollen von `visible scrollbar vertical` auf `invisible scrollbar vertical fade`.
- **Eine dauerhaft eingeblendete Scrollbar braucht eine Bedingung.** Ohne Scrollback zeichnet das
  Widget den Slider über die volle Trackhöhe — dauerhaft sichtbar gemacht wäre das ein grauer
  Streifen an jedem ruhenden Terminal. `buffer.active.baseY > 0` ist die Bedingung; sie als Klasse
  auf den Wrapper legen und die CSS-Regel daran hängen.
- **Ein Wrapper ist ein Flex-Element — und bricht als Ganzes um.** Die vier Ringe lagen in einem
  eigenen Container; unter ~440px rutschte der komplett in die zweite Zeile und ließ den
  Stop-Button allein in der ersten stehen. Als direkte Geschwister der Zeile brechen sie einzeln
  um, und weil ein Flex-Element nicht rückwärts umbrechen kann, hält das erste Kind in jeder
  Breite den Anfang der ersten Zeile. Wer „X bleibt vorn, der Rest fließt" will, darf zwischen X
  und den Rest keinen Container setzen.
- **„Sehe ich nicht" heißt nicht immer „ist nicht da".** Die Terminal-Scrollbar wurde die ganze
  Zeit gerendert — 6px breit, 20px hoch, Slider bei 1,67:1 gegen den Terminalgrund. Erst der
  Screenshot mit den echten Theme-Werten zeigte, dass sie existiert und trotzdem übersehen wird.
  Vor der nächsten Runde Ursachensuche also erst rendern und hinsehen, sonst repariert man etwas,
  das funktioniert.
- **Vor jeder Diagnose prüfen, ob der Nutzer überhaupt den neuen Build sieht.** Startzeit des
  Extension-Hosts gegen die mtime von `~/.vscode/extensions/<id>/media/main.js` halten; die PID
  steckt im Fenster-Token des Statusordners (`parseInt(token.split('-')[0], 36)`). Hier lief der
  Host seit 13:07:56, das Bundle war 13:05:03 installiert — der Fix war also live, und die Suche
  musste woanders weitergehen.
- **`node-pty` beantwortet Terminalfragen ohne VS Code.** Ob eine CLI den Alternate Screen nutzt —
  und damit ob `buffer.active.baseY` je über 0 geht — beweist ein Sechs-Sekunden-Spawn mit
  `grep` auf `\e[?1049h` / `?1047h` / `?47h` in den Rohbytes. **Korrektur vom 30.08.2026: Claude
  Code 2.1.251 nutzt ihn, gleich in den ersten Bytes** (`\e[?1049h \e[2J \e[H`, dazu Maus-Tracking
  `?1000h ?1002h ?1003h ?1006h`). Die frühere Zeile hier behauptete das Gegenteil und hat eine
  ganze Runde Ursachensuche im CSS verbrannt. Die Version mitmessen, nicht die Notiz glauben.
- **Kein Alternate Screen, keine Terminal-Scrollbar — das ist kein Bug.** Der Alt-Buffer hat kein
  Scrollback, `buffer.active.baseY` bleibt 0, Scrollhöhe gleich Sichthöhe, xterms Widget meldet
  `isNeeded() === false`. Erzwingt man den Balken trotzdem, füllt der Slider den ganzen Track
  (gemessen 479px bei 479px). Was der Nutzer scrollt, scrollt Claude selbst; das Terminal sieht
  davon nichts. `CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1` schaltet zurück in den Normal Buffer —
  gemessen dann `baseY 12`, Slider 338px, `opacity 1` —, kostet aber Claudes Maus komplett.
  Daniel hat sich am 30.08.2026 gegen den Wechsel entschieden: Balken verzichtbar.
- **Für PTY-Umgebungsvariablen gibt es `claudeTerminal.env` schon.** `buildEnvironment`
  (`src/ptyManager.ts`) mischt es in die Umgebung, `ConfigManager` verwirft den Cache bei jeder
  Settings-Änderung, und es wirkt beim nächsten Spawn — kein neues Setting, kein Build, kein
  Fenster-Reload. Vor jedem „dafür bräuchte es ein Setting" erst hier nachsehen.
- **FitAddon hält rechts 14px frei, bevor es Spalten rechnet.** `overviewRuler?.width || 14` in
  `addon-fit.js`, plus bis zu einer Zelle aus `Math.floor`. Das sammelt sich vollständig rechts:
  gemessen 10px links gegen 28px rechts. `.xterm-scrollable-element` als Flex-Container mit
  `justify-content: center` teilt den Überhang — die Scrollbars sind absolut positioniert und
  damit keine Flex-Elemente, es wandert nur `.xterm-screen`. Padding auf `.xterm` hilft nicht:
  `.xterm-viewport` ist absolut mit `inset: 0` gegen die Padding-Box, und FitAddon zieht das
  Padding zusätzlich von der Spaltenzahl ab.
- **`overviewRuler` setzen schaltet den Overview-Ruler scharf.** `{ width: 1 }` verkleinert zwar
  die Rinne, zeichnet aber den Ruler — gemessen, nicht vermutet. Kein Weg, die Rinne billig
  loszuwerden.
- **Der xterm-6-DOM steht anders da, als die Kommentare behaupteten.** `new Viewport(this.element,
this.screenElement)` — das Scrollable-Element hängt direkt unter `.xterm`, nicht unter
  `.xterm-viewport`; letztere ist übrig geblieben und scrollt nichts mehr. Reihenfolge:
  `.xterm > .xterm-viewport` (vestigial) und `.xterm > .xterm-scrollable-element  mac >
(.xterm-screen, .scrollbar.horizontal, .scrollbar.vertical > .slider)`.
- **Ein Ersetzungsskript, das mitten in einer Kette scheitert, schreibt gar nichts.** Drei
  `assert`/`replace`-Paare in einem Python-Heredoc, das erst am Ende `write()` aufruft: schlägt
  das dritte fehl, sind auch die ersten beiden verloren, und die Ausgabe zeigt nur den einen
  Traceback. Zweimal in dieser Sitzung passiert, jedes Mal weil `prettier` die Zielzeilen vorher
  umgebrochen hatte. Vor dem Muster den Zieltext frisch auslesen (`repr()` auf die Zeilen), nicht
  aus dem Gedächtnis zitieren.
- **Einen Fokusring zu entfernen heißt `outline: none` zu schreiben, nicht die Regel zu löschen.**
  Chromium malt auf einem fokussierten `<button>` seinen eigenen Ring; nimmt man nur die eigene
  `:focus-visible`-Regel weg, kommt er lauter zurück als der entfernte. Gegenprobe: Element per
  `focus()` fokussieren und `getComputedStyle(el).outlineStyle` zurücklesen — `none` erst dann
  glauben. `focus()` allein löst in Chromium kein `:focus-visible` aus, deshalb zusätzlich `:focus`
  mitnehmen und die Regeln im Stylesheet zählen.
