---
paths:
  - 'src/**'
---

# Extension host (PTY, spawn, prompt, inter-agent)

Distilled from `LEARNINGS.md` § Claude Code, § Prompt input, § Inter-agent channel, § Terminal-Start im Panel (host side), § OpenCode-Startzeit and § OpenCode theme. Stories and measurements are there.

## Files and offsets

- **An offset into a file is bytes; `string.length` is UTF-16.** The inbox reader mixed the two and re-delivered old lines after every non-ASCII character. Track `Buffer` lengths, read from the offset with `fs.readSync`, advance only past the last `\n`.

## Spawning

- **Resolve commands to absolute paths before `spawn` (`PtyManager.resolveCommand`).** The extension host inherits Finder's PATH, not the login shell's; node-pty reports a missing binary as `[Process exited with code 1]` with no text. Search host PATH plus `~/.local/bin`, `~/.opencode/bin`, `~/bin`.
- **One PTY owner: `PtyManager`.** A second spawn path silently loses `--settings` with the bundled status line producer, `CLAUDE_PANEL_TAB_ID`/`_STATUS_DIR`, `config.env`, `delete env.CI` and `directMode`; nothing throws. Do not share ownership.
- **A cold or restored tab starts only after its window is measured (`terminalReady`).** The estimated size was seven rows off; a restored tab has already spent its one `terminalReady`, so waking goes `startTerminal` → `readySent = false` → refit → report. Restart/resume/continue (`respawnTerminal`) spawn directly with `lastCols/lastRows` on purpose — the tab is already measured, and the exit-recovery path reuses that route.
- **Check whether a tab should be running before forwarding its `terminalReady`.** Cold tabs otherwise log `resize of unknown terminal` on every reload, and a warning that fires every start is no warning.
- **Never `killAll()` in the webview's `onDidDispose`.** The webview is rebuilt when the panel moves to the other sidebar; processes keep running, `handleReady` restores the tabs, the old webview reference is dropped.
- **Identity, not a time window.** Exit and data handlers compare the PTY instance with the one registered for the tab id; a 100 ms suppression flag let `[Process exited with code 129]` and stale bytes land in the fresh session.
- **A PTY without a locale breaks every copy.** VS Code from the Dock has none, the PTY ran in `C`, and Claude Code's `pbcopy` read UTF-8 as Mac Roman (`Für` → `F√ºr`); `buildEnvironment` sets `LANG=en_US.UTF-8` unless `LC_ALL`/`LC_CTYPE`/`LANG` is set.
- **`claudeTerminal.env` already exists for PTY environment variables.** `buildEnvironment` merges it, `ConfigManager` drops its cache on change, effective at next spawn; check before proposing a new setting.
- **Claude Code's selection dialogs exit with code 1.** `claude --resume` + Escape and `claude --continue` without a session both end the process; a tab restarted for `--resume` must catch that, the previous session is already dead.
- **Session history is per working directory** (`~/.claude/projects/<path>/`). A wrong cwd shows an empty `/resume` list with nothing broken; hence the cwd tooltip and `claudeTerminal.cwd`.

## Prompt and paste

- **An at-mention pulls the whole file; a line range in it is prose.** `@src/foo.ts (lines 264-268)` sends 7422 bytes for 120 bytes of selection; to send the selection, put the text in the prompt.
- **A file copied in Finder is an icon on the pasteboard; Claude Code's Ctrl+V takes `PNGf` before `furl`.** Paste the absolute path as text instead, Claude Code reads it from disk (`clipboardPaste.ts`). `osascript` costs 0.4–0.8 s per call, so ask for the file URL only when the text looks like a file name.
- **A quoted snippet needs a fence longer than any backtick run inside it** (longest run + 1, minimum three), or a template literal closes the block early.

## Inter-agent channel

- **A lookup that must never miss gets a loud `console.warn` in the miss branch.** `this.ptys.get(id)?.write(data)` dropped every keystroke for three commits without a log line.
- **Broadcast fan-out needs its own msgId per recipient, and only the sender's window fans out.** Copies return through the same reader; with the original's msgId the dedup map eats them, and every window watches the same tmp directory.
- **An append-only JSONL watcher starts at the current file size.** Otherwise the whole history is "new" at window start and gets pasted into fresh tabs.

## Rate limits

- **Per-model weekly limits exist only in `/api/oauth/usage` (`limits[].kind === 'weekly_scoped'`).** The status line payload and the rate-limit headers carry the account-wide week only. Swap the model's week in at emit time (`withModelWeek`), never into `limits.json`.

## Agents and themes

- **Claude's own colours ignore the terminal theme.** Diff blocks arrive as absolute truecolor from Claude's `theme` setting; the extension supplies only background, foreground and 16 ANSI slots, and there is no `COLORFGBG`. Remedy is `/theme`, not the extension.
- **The OpenCode theme poke rides on the webview's `themeApplied`, not on `onDidChangeActiveColorTheme`.** VS Code's event fires before the webview repaints xterm's background; host writes `\x1b[?997;1n` into each OpenCode tab only after `themeApplied` and only when the appearance bucket changed.
- **Codex runs with `--no-daemon` (`ENGINES.codex.baseArgs`).** Otherwise its first start leaves a shared server plus updater that outlive the tab, and hooks see another tab's environment. Cancelling its session list exits with 0, so `exitRecovery` is armed for Claude only.
- **A line typed into a tab by the host goes through `submitLine`: text, 200 ms, then `\r`.** Codex takes both in one write for a paste and does not submit.
- **Codex's row comes from its session file (`src/codexStatus.ts`), never through `StatusLineWatcher`.** That one shares limits across tabs and would put OpenAI's numbers into Claude's rings. `/clear` keeps the old thread's lock open; take the thread with the latest sign of life.
- **A warm `opencode serve` is not worth it.** 5.1–5.4 s to first visible output, `attach` saves 1.3 s and buys a background process plus an unsecured local endpoint; where the time goes is in `~/.local/share/opencode/log/opencode.log` (`run=` id, `init count`).
