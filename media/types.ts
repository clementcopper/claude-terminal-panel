import type { Terminal as XTermTerminal, ITheme } from '@xterm/xterm';
import type { FitAddon as XTermFitAddon } from '@xterm/addon-fit';

// VS Code API types for webview
export interface VSCodeAPI {
  postMessage(message: WebviewOutgoingMessage): void;
}

// Global declarations for VSCode webview API
declare global {
  function acquireVsCodeApi(): VSCodeAPI;
}

/** Mirrors `Engine` in src/types.ts. */
export type Engine = 'claude' | 'opencode' | 'codex';

// Tab information
export interface TabInfo {
  id: string;
  name: string;
  isActive: boolean;
  accentColor?: string;
  isWaitingForInput?: boolean;
  cwd?: string;
  engine: Engine;
}

/**
 * Status line data for one tab, produced by the statusLine script.
 * Declared separately from `src/types.ts` on purpose — the two bundles share no module.
 */
export interface StatusLineSnapshot {
  model: string;
  effort?: string;
  cwd?: string;
  usedTokens: number;
  totalTokens: number;
  usedPercent: number;
  sessionPercent?: number;
  sessionResetsAt?: number;
  sessionResetsInMin?: number;
  weekPercent?: number;
  weekResetsAt?: string;
  /**
   * Set when the week ring shows a model's own weekly window instead of the account-wide one —
   * the server's label, e.g. `Fable`. Absent for every model without its own window.
   */
  weekScope?: string;
  /** The account-wide weekly percentage `weekPercent` replaced; only set with `weekScope`. */
  weekAllPercent?: number;
  /** Names the week ring when the window is not a week. */
  weekLabel?: string;
  compacted?: number;
  compactBudget?: number;
  compactAuto?: number;
  /**
   * Live fields, written by the `panel-bridge` mod inside the Claude process and merged over the
   * producer's snapshot by the watcher. All optional: an older Claude Code, another CLI or a tab
   * whose session has not written yet carries none of them, and the row falls back to the
   * producer's values.
   */
  /** `busy` while a turn runs, `asking` while a permission dialog or question waits, else `idle`. */
  state?: 'idle' | 'busy' | 'asking';
  /** Unix milliseconds the state last changed — compared with the last user input to decide the pill. */
  stateAt?: number;
  /** The main-thread tool running right now, with a few words from its arguments. */
  /** `startedAt`: Unix milliseconds the call began; the row counts its run time from it. */
  tool?: { name: string; summary: string; startedAt?: number };
  /** Subagents running at the moment. */
  agents?: number;
  /**
   * Session cost as `/cost` totals it — API list prices, so on a subscription it is what the
   * tokens would have cost, not a bill. Carried, not drawn (Daniel's call, 2026-10-06).
   */
  costUsd?: number;
  /** The person's last prompt, one line, from the mod; drawn in the bar above the terminal. */
  prompt?: string;
  /** Unix milliseconds `prompt` was sent. */
  promptAt?: number;
  /** One line by Haiku on Claude's answer that `prompt` replies to; drawn above it. */
  before?: string;
  /** The tab's `/color` name (`pink`); tints the prompt bar. */
  color?: string;
  /** Which model request of the turn the token figures came from (0-based). */
  stepIndex?: number;
  /** The model id the last request named (`claude-fable-5-1`); `model` keeps the display name. */
  modelId?: string;
  /** Unix milliseconds of the live write the token figures came from; absent when they are the producer's. */
  liveAt?: number;
  /** Unix seconds, as the producer writes it — multiply by 1000 before comparing with Date.now(). */
  updatedAt: number;
}

/**
 * The file the editor is showing, and the lines selected in it. Same separate declaration as
 * `StatusLineSnapshot` above, for the same reason.
 */
export interface EditorContext {
  fileName: string;
  relativePath: string;
  startLine?: number;
  endLine?: number;
}

/**
 * One outer tab: a group of terminals sharing a working directory. Separate declaration from
 * `src/types.ts` for the same reason as everything else here — the two bundles share no module.
 */
export interface GroupInfo {
  id: string;
  name: string;
  isActive: boolean;
  cwd: string;
  terminalCount: number;
  hasWaitingTerminal: boolean;
  engine: Engine;
  accentColor?: string;
}

// Message types from extension to webview
export type WebviewIncomingMessage =
  | { type: 'output'; id: string; data: string }
  | { type: 'clear'; id: string }
  | { type: 'tabsUpdate'; tabs: TabInfo[] }
  | { type: 'groupsUpdate'; groups: GroupInfo[] }
  | {
      type: 'createTab';
      id: string;
      name: string;
      awaitingStart: boolean;
    }
  | { type: 'switchTab'; id: string; focus?: boolean }
  | { type: 'startTerminal'; id: string }
  | { type: 'removeTab'; id: string }
  | { type: 'setNotification'; id: string; show: boolean }
  | { type: 'statusLine'; id: string; data: StatusLineSnapshot | null }
  | { type: 'editorContext'; data: EditorContext | null }
  | { type: 'focusTerminal' }
  | { type: 'pasteText'; id: string; text: string }
  | { type: 'contextThreshold'; value: number }
  | { type: 'progress'; id: string; lists: ProgressList[] }
  /** Every Bash call of one tab the process monitor shows; an empty array clears them. */
  | { type: 'shells'; id: string; shells: ShellRun[] };

/** One dropped file: its name and its bytes as base64. Mirror of `DroppedFile` in `src/types.ts`. */
export interface DroppedFile {
  name: string;
  data: string;
}

// Message types from webview to extension
export type WebviewOutgoingMessage =
  | { type: 'ready'; cols: number; rows: number }
  | { type: 'input'; id: string; data: string }
  | { type: 'resize'; id: string; cols: number; rows: number }
  | { type: 'terminalReady'; id: string; cols: number; rows: number }
  | { type: 'newTab' }
  | { type: 'closeTab'; id: string }
  | { type: 'switchTab'; id: string }
  | { type: 'newGroup' }
  | { type: 'closeGroup'; id: string }
  | { type: 'switchGroup'; id: string }
  | { type: 'renameGroup'; id: string; name: string }
  | { type: 'openFile'; id: string; path: string; line?: number; column?: number }
  | { type: 'openExternal'; uri: string }
  | { type: 'insertEditorReference' }
  | { type: 'stopTurn'; id: string }
  | { type: 'pasteRequest'; id: string }
  | { type: 'dropFiles'; id: string; files: DroppedFile[] }
  | { type: 'promptContextThreshold' }
  | { type: 'themeApplied' }
  | { type: 'dismissProgress'; id: string; listId: string }
  /** The × on a finished process-monitor chip. */
  | { type: 'dismissShell'; id: string; key: string };

// Terminal entry in the map
export interface TerminalEntry {
  terminal: XTermTerminal;
  fitAddon: XTermFitAddon;
  element: HTMLDivElement;
  /** Set once `terminalReady` has been sent for this tab; the host starts the process on it. */
  readySent?: boolean;
  /** Kept for the startup indicator a restored tab shows when it is finally woken. */
  name?: string;
  /** The "starting…" indicator and its two timers, all cleared on the first byte of output. */
  startupIndicator?: HTMLElement;
  startupShowTimer?: number;
  startupTickTimer?: number;
  /** Pending report, restarted by every fit until the size stops moving. */
  readyTimer?: number;
  /** Pending `resize` to the host, restarted by every fit; one SIGWINCH per gesture, not per frame. */
  resizeTimer?: number;
  /** The size last reported to the host, so a settled size equal to it is not sent again. */
  reportedSize?: { cols: number; rows: number };
  /** Whether the viewport sat at the bottom when the current resize gesture began. */
  atBottomBeforeResize?: boolean;
}

// xterm.js theme type (re-export for convenience)
export type XTermTheme = ITheme;

/**
 * A progress list a program in a tab wrote under `progress/<tab id>/` — the contract is
 * `README.local.md` § Progress lists. Declared twice like every message shape here (`src/types.ts`,
 * `media/types.ts`). `cancelled` is never written by a program: the watcher reports a `running`
 * list whose process is gone that way.
 */
export interface ProgressItem {
  id: string;
  label: string;
  state: 'pending' | 'running' | 'ok' | 'failed' | 'blocked' | 'info';
  seconds?: number;
  startedAt?: number;
  note?: string;
  log?: string;
}

export interface ProgressList {
  id: string;
  title: string;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  startedAt: number;
  updatedAt: number;
  expectedSeconds?: number;
  paused?: { reason: string; since: number };
  detail?: string;
  items: ProgressItem[];
}

/**
 * One Bash call of Claude's for the process monitor (`shellWatcher.ts`): the tail of its output,
 * colour codes intact, every other escape removed. Declared twice like every message shape here.
 */
export interface ShellRun {
  key: string;
  command: string;
  description?: string;
  startedAt: number;
  background: boolean;
  /** `done` also covers a background call whose file went before it said how it ended. */
  state: 'running' | 'done' | 'failed';
  exitCode?: number;
  endedAt?: number;
  /** When the output last grew (the file's mtime); `startedAt` before any output. */
  lastOutputAt: number;
  lines: string[];
  /** False once a call ran for a while and its output file was never found. */
  readable: boolean;
}
