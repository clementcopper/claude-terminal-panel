// node-pty types
export interface IPty {
  /** The child's process id — only ever used for the diagnostic log. */
  readonly pid: number;
  onData: (callback: (data: string) => void) => void;
  onExit: (callback: (exitCode: { exitCode: number; signal?: number }) => void) => void;
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  kill: () => void;
}

export interface INodePty {
  spawn: (
    file: string,
    args: string[],
    options: {
      name?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      env?: Record<string, string | undefined>;
    }
  ) => IPty;
}

/**
 * The CLI agent a tab runs. Claude Code is the default; the others are picked when a tab group
 * is opened. The panel's status line is Claude-specific.
 */
export type Engine = 'claude' | 'opencode' | 'codex';

/** What tells one CLI from another in the panel. A new engine is one entry here. */
export interface EngineSpec {
  /** Tab names and tooltips. */
  label: string;
  /** The entry in the new-tab menu, codicon included. */
  menuLabel: string;
  /** The accent line of the tab and its group. */
  accentColor: string;
  /**
   * Arguments that reopen earlier work from the tab's own directory, appended to the configured
   * ones. Absent where the CLI has no such start: OpenCode keeps its sessions under `/sessions`.
   */
  session?: {
    resume: string[];
    continue: string[];
    /** Cancelling the session list ends the process with code 1, so the panel reopens the tab. */
    cancelExitsWithError?: boolean;
  };
  /** Always passed, ahead of everything else. */
  baseArgs?: string[];
}

/**
 * Claude Code uses Anthropic's orange; OpenCode the accent purple of its terminal UI (the
 * opencode.ai logo itself is monochrome); Codex the green OpenAI used for ChatGPT.
 */
export const ENGINES: Record<Engine, EngineSpec> = {
  claude: {
    label: 'Claude',
    menuLabel: '$(comment-discussion) Claude Code',
    accentColor: '#d97757',
    session: { resume: ['--resume'], continue: ['--continue'], cancelExitsWithError: true }
  },
  opencode: {
    label: 'OpenCode',
    menuLabel: '$(terminal-bash) OpenCode',
    accentColor: '#9d7cd8'
  },
  codex: {
    label: 'Codex',
    menuLabel: '$(code) Codex',
    accentColor: '#10a37f',
    // Without it the first Codex starts a shared background server plus updater that outlive the
    // tab (measured, 0.177.4): a closed tab could work on, and the tab's environment would be
    // that of whichever tab came first.
    baseArgs: ['--no-daemon'],
    // Subcommands, not flags; `--last` stays within the working directory unless `--all` is given.
    // Cancelling the list needs no recovery: Esc opens a new session, Ctrl+C exits with 0.
    session: { resume: ['resume'], continue: ['resume', '--last'] }
  }
};

/** For values off disk. `hasOwn`, or a stored "constructor" would pass as an engine. */
export function isEngine(value: unknown): value is Engine {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ENGINES, value);
}

// Configuration
export interface TerminalConfig {
  command: string;
  /** Command for an OpenCode tab; what `+` → OpenCode spawns. */
  opencodeCommand: string;
  /** Command for a Codex tab; what `+` → Codex spawns. */
  codexCommand: string;
  args: string[];
  autoRun: boolean;
  shell: string;
  env: Record<string, string>;
  directMode: boolean;
  /** Fixed working directory. Empty means: use the workspace folder. */
  cwd: string;
  /** Render the statusLine script's data at the bottom of the panel. */
  statusLine: boolean;
  /**
   * `bundled` injects the shipped producer per session through `claude --settings`;
   * `own` expects the user's own statusLine command to write the snapshot.
   */
  statusLineProvider: 'bundled' | 'own';
  /** Target number of compactions shown next to the counter; 0 hides the budget. */
  statusLineCompactBudget: number;
  /** Show the open file, and any selected lines, at the top of the status line. */
  editorContext: boolean;
  /** Percentage of the context window at which the status line warns that a `/clear` is due. */
  contextThreshold: number;
}

/**
 * What the statusLine script writes per tab. Its own flat schema, not Claude Code's stdin
 * payload — the script keeps the arithmetic (real percentage, compact counting), so a schema
 * change on Claude's side lands in one place.
 */
export interface StatusLineSnapshot {
  model: string;
  /** Effort level plus fast mode, e.g. `high · fast` — empty when Claude reports neither. */
  effort?: string;
  /** Working directory with `~` already collapsed by the script. */
  cwd?: string;
  usedTokens: number;
  totalTokens: number;
  usedPercent: number;
  sessionPercent?: number;
  /** Unix seconds. Survives being remembered; the minutes below are derived and go stale. */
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
  /** Names the week ring when the window is not a week, e.g. `Month` on Codex's Free plan. */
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
  /** Unix seconds, so the webview can grey out a stale line. */
  updatedAt: number;
}

/**
 * What the editor is looking at. Belongs to the window, not to a tab — there is one active
 * editor, however many terminals are open.
 */
export interface EditorContext {
  /** Shown in the status line; the path is too wide for a sidebar. */
  fileName: string;
  /** Workspace-relative where possible, absolute otherwise. This is what a reference carries. */
  relativePath: string;
  /** 1-based, and only present when something is actually selected. */
  startLine?: number;
  endLine?: number;
}

// Terminal instance for multi-tab support
export interface TerminalInstance {
  id: string;
  name: string;
  isActive: boolean;
  workspaceFolderIndex?: number;
  isWaitingForInput?: boolean;
  cwd?: string;
  /** Which CLI agent this tab runs; drives restart/resume/continue. */
  engine: Engine;
  /** The group this tab belongs to. Groups own the working directory; tabs inherit it. */
  groupId: string;
}

/**
 * The outer tab level: a group of terminals sharing one working directory.
 *
 * Terminal ids stay globally unique across groups on purpose — they key `PtyManager.ptys`, the
 * status line's `<terminalId>.json`, `MY_TAB_ID` in the PTY env, the inter-agent presence file
 * and the webview's `#terminal-<id>`. Grouping sits on top of all that and none of those
 * contracts had to learn about it.
 */
export interface TerminalGroup {
  id: string;
  name: string;
  /** Every terminal opened in this group starts here. Session history lives per directory. */
  cwd: string;
  workspaceFolderIndex?: number;
  /**
   * The CLI the group was opened for. It fixes the group's name and accent bar; the inner `+`
   * can still open a tab of the other engine inside it, which does not rename the group.
   */
  engine: Engine;
  /** Tab order within the group. */
  terminalIds: string[];
  /** Which tab to return to when the group is activated again. */
  activeTerminalId?: string;
}

/**
 * The tab layout as it is written to `workspaceState`, so a window reload comes back to the same
 * groups. Only the shape survives — the processes die with the extension host, so there is no
 * scrollback and no session to restore, and every terminal comes back cold.
 *
 * Deliberately index-based and free of ids: ids are minted per run and mean nothing across one.
 */
export interface PersistedGroup {
  name: string;
  cwd: string;
  engine: Engine;
  workspaceFolderIndex?: number;
  /** How many terminals the group had. Each comes back as one cold tab. */
  terminalCount: number;
  /** Which of them was on screen, as an index into that count. */
  activeTerminalIndex: number;
}

export interface PersistedLayout {
  /** Bumped when the shape changes; an unknown version is discarded rather than guessed at. */
  version: 1;
  groups: PersistedGroup[];
  activeGroupIndex: number;
}

// Group information for the UI's outer tab bar
export interface GroupInfo {
  id: string;
  name: string;
  isActive: boolean;
  cwd: string;
  terminalCount: number;
  /** Any terminal in the group waiting for input — the group tab shows a pill for it. */
  hasWaitingTerminal: boolean;
  engine: Engine;
  accentColor?: string;
}

// Tab information for UI
export interface TabInfo {
  id: string;
  name: string;
  isActive: boolean;
  accentColor?: string;
  isWaitingForInput?: boolean;
  /** Working directory of the terminal — shown as the tab tooltip. */
  cwd?: string;
  /** Which CLI agent this tab runs. */
  engine: Engine;
}

/** One dropped file: its name and its bytes as base64. */
export interface DroppedFile {
  name: string;
  data: string;
}

// Webview message types (from webview to extension)
export type WebviewMessage =
  | { type: 'ready'; cols: number; rows: number }
  | { type: 'input'; id: string; data: string }
  | { type: 'resize'; id: string; cols: number; rows: number }
  /**
   * The webview has opened, measured and fitted the tab's terminal. The PTY is started from
   * this, not from an estimate: before the element has a box, xterm sits at its default 80x24
   * and the process would paint its first frame for a window that does not exist.
   */
  | { type: 'terminalReady'; id: string; cols: number; rows: number }
  | { type: 'newTab' }
  | { type: 'closeTab'; id: string }
  | { type: 'switchTab'; id: string }
  /** The `+` in the group bar: a new group, with its own working directory. */
  | { type: 'newGroup' }
  | { type: 'closeGroup'; id: string }
  | { type: 'switchGroup'; id: string }
  /** Inline rename from the group tab. An empty or unchanged name is dropped by the host. */
  | { type: 'renameGroup'; id: string; name: string }
  | { type: 'openFile'; id: string; path: string; line?: number; column?: number }
  // A web link in the terminal output. Opened by the host so VS Code's own trusted-domains
  // prompt applies — the output is model-generated, so no link opens straight from the webview.
  | { type: 'openExternal'; uri: string }
  // No tab id: the reference goes to whichever tab is active when it is asked for
  | { type: 'insertEditorReference' }
  /**
   * A closed set of actions rather than a general "write this to the PTY": the webview renders
   * model-generated output, and a channel from there into the terminal has to stay a command,
   * not a keyboard.
   */
  | { type: 'stopTurn'; id: string }
  /**
   * Cmd+V / Ctrl+V in the terminal. The webview sends no clipboard content — the host reads the
   * pasteboard (`clipboardPaste.ts`) and answers with `pasteText`, or writes Ctrl+V into the PTY
   * when the pasteboard holds pixels and no text.
   */
  | { type: 'pasteRequest'; id: string }
  /**
   * Files dropped on the terminal. The webview can read their bytes but never learns their paths,
   * so the host writes them to a temp directory and pastes those paths.
   */
  | { type: 'dropFiles'; id: string; files: DroppedFile[] }
  // The slider on the context bar; the value is written back to the workspace settings
  | { type: 'promptContextThreshold' }
  /**
   * The webview just re-applied its xterm theme after a VS Code colour-theme change. This is the
   * point in time (after the new background is live in xterm) at which OpenCode tabs can safely be
   * poked to re-resolve their theme — poking earlier races the 50 ms sample delay in the webview.
   */
  | { type: 'themeApplied' }
  /** The × on a finished progress chip: the watcher deletes that list's file. */
  | { type: 'dismissProgress'; id: string; listId: string }
  /** The × on a finished process-monitor chip. */
  | { type: 'dismissShell'; id: string; key: string };

// Extension message types (from extension to webview)
export type ExtensionMessage =
  | { type: 'output'; id: string; data: string }
  | { type: 'clear'; id: string }
  /** Only the active group's tabs — the inner bar never shows another group's terminals. */
  | { type: 'tabsUpdate'; tabs: TabInfo[] }
  | { type: 'groupsUpdate'; groups: GroupInfo[] }
  /**
   * `awaitingStart` distinguishes a brand new tab from one being restored after the webview was
   * rebuilt: only the new one has a process that has yet to print anything, and only there is a
   * "starting…" indicator the truth. A restored tab hangs on a process that may simply be idle.
   */
  | {
      type: 'createTab';
      id: string;
      name: string;
      awaitingStart: boolean;
    }
  // `focus: false` for switches the user did not ask for (a webview rebuild), so the caret is
  // not pulled out of the editor.
  | { type: 'switchTab'; id: string; focus?: boolean }
  /**
   * Wake a restored tab that has never run: re-measure it and report `terminalReady` again, which
   * is what starts its process. The webview reports ready only once per tab, so without this a
   * cold tab could never ask for its own process.
   */
  | { type: 'startTerminal'; id: string }
  | { type: 'removeTab'; id: string }
  | { type: 'setNotification'; id: string; show: boolean }
  | { type: 'statusLine'; id: string; data: StatusLineSnapshot | null }
  | { type: 'editorContext'; data: EditorContext | null }
  | { type: 'focusTerminal' }
  /** Text for xterm's `paste()`, which adds the bracketed-paste markers when the CLI wants them. */
  | { type: 'pasteText'; id: string; text: string }
  // The threshold lives in the settings; the webview only draws and drags it
  | { type: 'contextThreshold'; value: number }
  /** Every progress list of one tab, oldest first; an empty array clears them. */
  | { type: 'progress'; id: string; lists: ProgressList[] }
  /** Every Bash call of one tab the process monitor shows; an empty array clears them. */
  | { type: 'shells'; id: string; shells: ShellRun[] };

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
