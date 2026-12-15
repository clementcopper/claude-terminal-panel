import { Terminal, type ILinkProvider, type ILink, type ITerminalOptions } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import type {
  Engine,
  VSCodeAPI,
  WebviewIncomingMessage,
  WebviewOutgoingMessage,
  TabInfo,
  GroupInfo,
  TerminalEntry,
  XTermTheme,
  StatusLineSnapshot,
  EditorContext,
  DroppedFile,
  ProgressList,
  ShellRun
} from './types';
import { buildProgressChip, progressTicks, tickProgressChip } from './progressChip';
import {
  buildShellChip,
  linkedShell,
  restoreOutputScroll,
  saveOutputScroll,
  tickShellChip,
  tickSilence
} from './shellChip';

/** Mirrors the labels in `ENGINES` (src/types.ts); the two bundles share no module. */
const ENGINE_LABELS: Record<Engine, string> = {
  claude: 'Claude',
  opencode: 'OpenCode',
  codex: 'Codex'
};

// File path link provider for terminal
class FileLinkProvider implements ILinkProvider {
  // Regex to match file paths with optional :line:column
  // Matches: /path/file.ts, ./file.ts, src/file.ts:10:5, ~/file.ts
  // Also matches extensionless files: Makefile, Dockerfile, src/Makefile
  private static readonly FILE_PATH_REGEX =
    /(?:^|[\s"'`([{])([.~]?\/[\w./-]+(?:\.[a-zA-Z0-9]+)?|[\w.-]+\/[\w./-]+(?:\.[a-zA-Z0-9]+)?)(?::(\d+))?(?::(\d+))?/g;

  // Common extensionless files that should be recognized
  private static readonly EXTENSIONLESS_FILES = new Set([
    'Makefile',
    'Dockerfile',
    'Containerfile',
    'Vagrantfile',
    'Procfile',
    'Gemfile',
    'Rakefile',
    'Brewfile',
    'Justfile',
    'Taskfile',
    'Earthfile',
    'CMakeLists',
    'GNUmakefile',
    'BSDmakefile'
  ]);

  constructor(
    private readonly terminal: Terminal,
    private readonly terminalId: string,
    private readonly postMessage: (msg: WebviewOutgoingMessage) => void
  ) {}

  /** How many rows one logical line may span; a screen full of characters stays bounded. */
  private static readonly MAX_JOINED_ROWS = 6;

  /**
   * A hard-wrapped word starts within this many columns of the row's start: after Claude's
   * two-space indent, `⏺ ` or `⎿  `. Prose that merely ends at the last column starts its last
   * word further right, so it is never joined to the next row.
   */
  private static readonly HARD_WRAP_START_COLUMN = 8;

  private static readonly PATH_CHAR = /[\w./~-]/;

  /** The row's text with the 1-based column of every UTF-16 unit; wide-char placeholders skipped. */
  private readRow(row: number): { text: string; columns: number[] } | undefined {
    const line = this.terminal.buffer.active.getLine(row);
    if (!line) {
      return undefined;
    }
    const cell = this.terminal.buffer.active.getNullCell();
    let text = '';
    const columns: number[] = [];
    for (let x = 0; x < line.length; x++) {
      line.getCell(x, cell);
      if (cell.getWidth() === 0) {
        continue;
      }
      const chars = cell.getChars() || ' ';
      for (let i = 0; i < chars.length; i++) {
        text += chars[i];
        columns.push(x + 1);
      }
    }
    return { text, columns };
  }

  /**
   * Whether `row` continues on `row + 1`. Soft: xterm wrapped it (`isWrapped`, shell output).
   * Hard: Claude Code breaks a word longer than the panel itself — it fills the row to the last
   * column and goes on after an indent, with cursor moves, so `isWrapped` stays false (measured
   * 2026-11-07 on a raw capture at 50 columns). The prompt echo stops one column short.
   */
  private continuation(row: number): 'soft' | 'hard' | undefined {
    const buffer = this.terminal.buffer.active;
    const next = buffer.getLine(row + 1);
    if (!next) {
      return undefined;
    }
    if (next.isWrapped) {
      return 'soft';
    }
    const line = buffer.getLine(row);
    if (!line) {
      return undefined;
    }
    const text = line.translateToString(true);
    const nextText = next.translateToString(true);
    const lastWordStart = text.search(/\S+$/);
    const continues =
      text.length >= this.terminal.cols - 1 &&
      FileLinkProvider.PATH_CHAR.test(text[text.length - 1] ?? '') &&
      lastWordStart >= 0 &&
      lastWordStart < FileLinkProvider.HARD_WRAP_START_COLUMN &&
      /^\s+/.test(nextText) &&
      FileLinkProvider.PATH_CHAR.test(nextText.trimStart()[0] ?? '');
    return continues ? 'hard' : undefined;
  }

  provideLinks(bufferLineNumber: number, callback: (links: ILink[] | undefined) => void): void {
    const row = bufferLineNumber - 1;
    if (!this.terminal.buffer.active.getLine(row)) {
      callback(undefined);
      return;
    }

    // The logical line around this row: walk back and forth while one row continues on the next.
    const max = FileLinkProvider.MAX_JOINED_ROWS;
    let first = row;
    while (row - first < max - 1 && first > 0 && this.continuation(first - 1)) {
      first--;
    }
    let last = row;
    while (last - first < max - 1 && this.continuation(last)) {
      last++;
    }

    // Joined text plus the buffer position (1-based x, y) of every character in it.
    let lineText = '';
    const positions: { x: number; y: number }[] = [];
    for (let r = first; r <= last; r++) {
      const read = this.readRow(r);
      if (!read) {
        break;
      }
      let { text, columns } = read;
      if (r > first && this.continuation(r - 1) === 'hard') {
        const indent = text.length - text.trimStart().length;
        text = text.slice(indent);
        columns = columns.slice(indent);
      }
      if (r < last && this.continuation(r) === 'hard') {
        text = text.trimEnd();
      }
      for (let i = 0; i < text.length; i++) {
        lineText += text[i];
        positions.push({ x: columns[i], y: r + 1 });
      }
    }

    const links: ILink[] = [];

    // Reset regex state
    FileLinkProvider.FILE_PATH_REGEX.lastIndex = 0;

    let match: RegExpExecArray | null;
    while ((match = FileLinkProvider.FILE_PATH_REGEX.exec(lineText)) !== null) {
      const fullMatch = match[0];
      const path = match[1];
      const lineNum = match[2] ? parseInt(match[2], 10) : undefined;
      const column = match[3] ? parseInt(match[3], 10) : undefined;

      // Skip paths without extensions unless they're known extensionless files
      const hasExtension = /\.[a-zA-Z0-9]+$/.test(path);
      if (!hasExtension) {
        const filename = path.split('/').pop() ?? '';
        if (!FileLinkProvider.EXTENSIONLESS_FILES.has(filename)) {
          continue;
        }
      }

      // Calculate the start position (skip leading whitespace/quotes captured)
      const pathStart = match.index + fullMatch.indexOf(path);
      const pathEnd =
        pathStart +
        path.length +
        (match[2] ? `:${match[2]}`.length : 0) +
        (match[3] ? `:${match[3]}`.length : 0);

      // `pathEnd` is exclusive; the range's end is the last character, inclusive.
      const start = positions[pathStart];
      const end = positions[pathEnd - 1];
      // xterm asks row by row; report a link only to the rows it covers.
      if (start.y > bufferLineNumber || end.y < bufferLineNumber) {
        continue;
      }

      links.push({
        range: { start, end },
        text: path,
        activate: () => {
          this.postMessage({
            type: 'openFile',
            id: this.terminalId,
            path,
            line: lineNum,
            column
          });
        }
      });
    }

    callback(links.length > 0 ? links : undefined);
  }
}

// State management class replacing closure variables
class TerminalState {
  private readonly terminals = new Map<string, TerminalEntry>();
  private activeTerminalId: string | null = null;

  get(id: string): TerminalEntry | undefined {
    return this.terminals.get(id);
  }

  set(id: string, entry: TerminalEntry): void {
    this.terminals.set(id, entry);
  }

  delete(id: string): boolean {
    return this.terminals.delete(id);
  }

  forEach(callback: (entry: TerminalEntry, id: string) => void): void {
    this.terminals.forEach(callback);
  }

  getActiveId(): string | null {
    return this.activeTerminalId;
  }

  setActiveId(id: string | null): void {
    this.activeTerminalId = id;
  }
}

// Theme and font builder with caching
class ThemeBuilder {
  private cachedTheme: XTermTheme | null = null;
  private cachedFontFamily: string | null = null;

  private static readonly DEFAULT_FONT_FAMILY = 'Menlo, Monaco, "Courier New", monospace';

  private getCssVar(name: string, fallback: string): string {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return value || fallback;
  }

  getFontFamily(): string {
    if (this.cachedFontFamily) {
      return this.cachedFontFamily;
    }

    // One stack for the terminal, declared in `styles.css` next to the UI one. It already starts
    // with SF Mono and ends in VS Code's own editor font, so reading the variable keeps the two
    // halves of the panel from drifting apart.
    const monoFont = this.getCssVar('--panel-mono-font', '');
    this.cachedFontFamily = monoFont || ThemeBuilder.DEFAULT_FONT_FAMILY;

    return this.cachedFontFamily;
  }

  getTheme(): XTermTheme {
    if (this.cachedTheme) {
      return this.cachedTheme;
    }

    this.cachedTheme = {
      background: this.getCssVar(
        '--vscode-terminal-background',
        this.getCssVar('--vscode-editor-background', '#1e1e1e')
      ),
      foreground: this.getCssVar(
        '--vscode-terminal-foreground',
        this.getCssVar('--vscode-editor-foreground', '#d4d4d4')
      ),
      cursor: this.getCssVar('--vscode-terminalCursor-foreground', '#d4d4d4'),
      cursorAccent: this.getCssVar('--vscode-terminalCursor-background', '#1e1e1e'),
      selectionBackground: this.getCssVar('--vscode-terminal-selectionBackground', '#264f78'),
      // Without these three xterm draws its slider from the foreground at 20% opacity, which is
      // its own grey rather than the one every other scrollbar in the window uses.
      scrollbarSliderBackground: this.getCssVar(
        '--vscode-scrollbarSlider-background',
        'rgba(121, 121, 121, 0.4)'
      ),
      scrollbarSliderHoverBackground: this.getCssVar(
        '--vscode-scrollbarSlider-hoverBackground',
        'rgba(100, 100, 100, 0.7)'
      ),
      scrollbarSliderActiveBackground: this.getCssVar(
        '--vscode-scrollbarSlider-activeBackground',
        'rgba(191, 191, 191, 0.4)'
      ),
      black: this.getCssVar('--vscode-terminal-ansiBlack', '#000000'),
      red: this.getCssVar('--vscode-terminal-ansiRed', '#cd3131'),
      green: this.getCssVar('--vscode-terminal-ansiGreen', '#0dbc79'),
      yellow: this.getCssVar('--vscode-terminal-ansiYellow', '#e5e510'),
      blue: this.getCssVar('--vscode-terminal-ansiBlue', '#2472c8'),
      magenta: this.getCssVar('--vscode-terminal-ansiMagenta', '#bc3fbc'),
      cyan: this.getCssVar('--vscode-terminal-ansiCyan', '#11a8cd'),
      white: this.getCssVar('--vscode-terminal-ansiWhite', '#e5e5e5'),
      brightBlack: this.getCssVar('--vscode-terminal-ansiBrightBlack', '#666666'),
      brightRed: this.getCssVar('--vscode-terminal-ansiBrightRed', '#f14c4c'),
      brightGreen: this.getCssVar('--vscode-terminal-ansiBrightGreen', '#23d18b'),
      brightYellow: this.getCssVar('--vscode-terminal-ansiBrightYellow', '#f5f543'),
      brightBlue: this.getCssVar('--vscode-terminal-ansiBrightBlue', '#3b8eea'),
      brightMagenta: this.getCssVar('--vscode-terminal-ansiBrightMagenta', '#d670d6'),
      brightCyan: this.getCssVar('--vscode-terminal-ansiBrightCyan', '#29b8db'),
      brightWhite: this.getCssVar('--vscode-terminal-ansiBrightWhite', '#ffffff')
    };

    return this.cachedTheme;
  }

  invalidateCache(): void {
    this.cachedTheme = null;
    this.cachedFontFamily = null;
  }
}

// Scroll management for terminal viewport
class ScrollManager {
  static isAtBottom(terminal: InstanceType<typeof Terminal>): boolean {
    const buffer = terminal.buffer.active;
    return buffer.viewportY >= buffer.baseY - 1;
  }

  static setupScrollTracking(entry: TerminalEntry): void {
    entry.terminal.onScroll(() => {
      this.markScrollback(entry);
    });

    // xterm hard-codes its vertical scrollbar to VS Code's "auto" visibility, which fades the bar
    // out about a second after the last scroll — so a terminal at rest never shows one. CSS pins
    // it back on, but only under this class: with nothing to scroll the widget still draws a
    // slider, and it fills the whole track, which would leave a permanent grey strip down the
    // edge of every idle terminal.
    entry.terminal.onRender(() => {
      this.markScrollback(entry);
    });
    this.markScrollback(entry);
  }

  /** `baseY` is how many rows have scrolled off the top — zero means there is nothing above. */
  private static markScrollback(entry: TerminalEntry): void {
    entry.element.classList.toggle('has-scrollback', entry.terminal.buffer.active.baseY > 0);
  }
}

// Handler registry pattern for message handling
type MessageHandler<T extends WebviewIncomingMessage> = (message: T, ctx: WebviewContext) => void;

/**
 * Keyed off the message union rather than listed by hand, so a new incoming message that has no
 * handler here fails the build instead of being dropped in silence — the same guarantee the
 * extension side gets from `src/messageHandlers.ts`.
 */
type MessageHandlers = {
  [K in WebviewIncomingMessage['type']]: MessageHandler<
    Extract<WebviewIncomingMessage, { type: K }>
  >;
};

const messageHandlers: MessageHandlers = {
  output: (message, ctx) => {
    const t = ctx.state.get(message.id);
    if (!t) {
      // Loud on purpose: an output for a tab this webview does not have is a routing mistake,
      // and a terminal that silently prints nothing is the worst way to find out.
      console.warn(`[webview] output for unknown terminal ${message.id}`);
      return;
    }
    // The process has spoken — including when what it says is that it exited. Either way the
    // waiting is over and the indicator must not sit on top of the answer.
    ctx.clearStartupIndicator(t);
    const wasAtBottom = ScrollManager.isAtBottom(t.terminal);
    t.terminal.write(message.data);
    if (wasAtBottom) {
      requestAnimationFrame(() => t.terminal.scrollToBottom());
    }
  },
  clear: (message, ctx) => {
    const t = ctx.state.get(message.id);
    if (!t) {
      console.warn(`[webview] clear for unknown terminal ${message.id}`);
      return;
    }
    t.terminal.clear();
  },
  tabsUpdate: (message, ctx) => {
    ctx.renderTabBar(message.tabs);
  },
  groupsUpdate: (message, ctx) => {
    ctx.renderGroupBar(message.groups);
  },
  createTab: (message, ctx) => {
    ctx.createTerminalElement(message.id, message.name, message.awaitingStart);
  },
  startTerminal: (message, ctx) => {
    ctx.startRestoredTerminal(message.id);
  },
  switchTab: (message, ctx) => {
    ctx.switchToTerminal(message.id, message.focus ?? true);
  },
  removeTab: (message, ctx) => {
    ctx.removeTerminal(message.id);
  },
  setNotification: (message, ctx) => {
    ctx.setTabNotification(message.id, message.show);
  },
  statusLine: (message, ctx) => {
    ctx.setStatusLine(message.id, message.data);
  },
  editorContext: (message, ctx) => {
    ctx.setEditorContext(message.data);
  },
  focusTerminal: (_message, ctx) => {
    ctx.focusActiveTerminal();
  },
  pasteText: (message, ctx) => {
    ctx.pasteIntoTerminal(message.id, message.text);
  },
  contextThreshold: (message, ctx) => {
    ctx.setContextThreshold(message.value);
  },
  progress: (message, ctx) => {
    ctx.setProgress(message.id, message.lists);
  },
  shells: (message, ctx) => {
    ctx.setShells(message.id, message.shells);
  }
};

/**
 * Tooltips in the shape VS Code uses for its own toolbars.
 *
 * The `title` attribute would be simpler, but it is the browser's tooltip: about a second of
 * delay and the operating system's styling, next to the view title bar's themed hover that
 * appears right away. Anything carrying `data-tooltip` gets this one instead.
 */
class TooltipManager {
  /** Matches the feel of the title bar hover rather than the browser's own delay. */
  private static readonly SHOW_DELAY_MS = 300;
  private static readonly GAP_PX = 6;

  private readonly element: HTMLDivElement;
  private timer: number | null = null;
  private target: HTMLElement | null = null;
  constructor() {
    this.element = document.createElement('div');
    this.element.className = 'panel-tooltip';
    this.element.hidden = true;
    document.body.appendChild(this.element);

    // Delegated, because tabs are rebuilt on every update — per-element listeners would have to
    // be reattached each time.
    document.addEventListener('mouseover', (event) => {
      const found = this.findTarget(event.target);
      if (found !== this.target) {
        this.schedule(found);
      }
    });
    document.addEventListener('mouseleave', () => {
      this.hide();
    });
    document.addEventListener('mousedown', () => {
      this.hide();
    });
    window.addEventListener('blur', () => {
      this.hide();
    });
    // Element scroll events do not bubble to window; the two bars are the only scrollers.
    document.addEventListener(
      'scroll',
      () => {
        this.hide();
      },
      true
    );
  }

  /**
   * Called by whoever rebuilds a bar: the hovered element is replaced under the pointer, and a
   * tooltip pinned to a detached node would otherwise stay until the next hover elsewhere.
   */
  releaseDetached(): void {
    if (this.target && !this.target.isConnected) {
      this.hide();
    }
  }

  private findTarget(node: EventTarget | null): HTMLElement | null {
    if (!(node instanceof Element)) return null;
    const match = node.closest('[data-tooltip]');
    return match instanceof HTMLElement && match.dataset.tooltip ? match : null;
  }

  private schedule(target: HTMLElement | null): void {
    this.clearTimer();
    this.target = target;

    if (!target) {
      this.element.hidden = true;
      return;
    }

    this.timer = setTimeout(() => {
      this.timer = null;
      this.show(target);
    }, TooltipManager.SHOW_DELAY_MS) as unknown as number;
  }

  private show(target: HTMLElement): void {
    const text = target.dataset.tooltip;
    if (!text || !target.isConnected) return;

    this.element.textContent = text;
    this.element.hidden = false;

    // Measure after the text is in, then place it. The tab bar sits on the right edge, so the
    // default side is to the left of the element; above is the fallback for wide targets.
    const targetRect = target.getBoundingClientRect();
    const tip = this.element.getBoundingClientRect();
    const gap = TooltipManager.GAP_PX;

    let left: number;
    let top: number;

    {
      left = targetRect.left - tip.width - gap;
      top = targetRect.top + targetRect.height / 2 - tip.height / 2;

      if (left < gap) {
        left = Math.min(targetRect.left, window.innerWidth - tip.width - gap);
        top = targetRect.top - tip.height - gap;
        if (top < gap) {
          top = targetRect.bottom + gap;
        }
      }
    }

    left = Math.min(left, window.innerWidth - tip.width - gap);

    this.element.style.left = `${String(Math.max(gap, left))}px`;
    this.element.style.top = `${String(Math.max(gap, Math.min(top, window.innerHeight - tip.height - gap)))}px`;
  }

  private hide(): void {
    this.clearTimer();
    this.target = null;
    this.element.hidden = true;
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

/**
 * The status line at the bottom edge. Data comes from the statusLine script through the
 * extension host — the terminal stream itself carries no session state.
 */
class StatusLineView {
  /** Every ring reads the same: first third of the fill blue, second orange, last red. Measured
      on the fill, not on the raw percentage — the context ring fills against the threshold, so
      these are fractions of that budget rather than of a full window. */
  private static readonly RING_WARN_FRACTION = 0.6;
  private static readonly RING_DANGER_FRACTION = 0.8;
  /** The compaction ring counts rather than fills: the second segment warns, the third is red,
      whatever the budget behind it. A count of compactions is small enough to read as a count. */
  private static readonly COMP_WARN_SEGMENTS = 2;
  private static readonly COMP_DANGER_SEGMENTS = 3;
  /** The slider cannot be dragged to the very ends — a threshold of 0 or 100 says nothing. */
  private static readonly MIN_THRESHOLD_PCT = 5;
  private static readonly MAX_THRESHOLD_PCT = 95;
  /** Nothing written for this long means Claude has not re-rendered since. */
  private static readonly STALE_AFTER_MS = 60_000;
  /** Redraw cadence for the reset countdown while no snapshot arrives. */
  private static readonly TICK_MS = 30_000;
  /** How often the run time in the directory row moves while a turn runs. */
  private static readonly BUSY_TICK_MS = 1_000;
  /** Below this a run time reads like a stopwatch nobody asked for; the start indicator agrees. */
  private static readonly ELAPSED_MIN_S = 2;
  /**
   * The colours `/color` draws the prompt bar in, as Claude Code's dark and light themes define
   * them (2.1.319, read from the binary); pink measured 196,102,134 in a raw capture. The bar above
   * the terminal takes the tab's, so it matches the frame of Claude's own input.
   */
  private static readonly SESSION_COLORS: Record<string, string> = {
    red: 'rgb(220, 38, 38)',
    blue: 'rgb(106, 155, 204)',
    green: 'rgb(22, 163, 74)',
    yellow: 'rgb(202, 138, 4)',
    purple: 'rgb(130, 125, 189)',
    orange: 'rgb(217, 119, 87)',
    pink: 'rgb(196, 102, 134)',
    cyan: 'rgb(8, 145, 178)'
  };
  /** At this point the bucket is gone, not merely close — see `onCredits`. */
  private static readonly LIMIT_SPENT_PCT = 100;

  private static readonly SVG_NS = 'http://www.w3.org/2000/svg';
  /**
   * Ring geometry, from the design frame. 16.38 + half of 3.24 is exactly 18, so the stroke
   * fills the 36px box to its edge and nothing is clipped. The arc spans 300° from 120°,
   * clockwise, which leaves the 60° gap centred at the bottom.
   */
  private static readonly RING_R = 16.38;
  private static readonly RING_STROKE = 3.24;
  private static readonly RING_START_DEG = 120;
  private static readonly RING_SPAN_DEG = 300;
  private static readonly RING_C = 2 * Math.PI * StatusLineView.RING_R;
  /**
   * Gap between the compaction ring's segments; the segments share what is left of the span.
   *
   * 21°, not the 14° the geometry would suggest: the round caps every arc here uses grow the
   * stroke by half its width at each end, which is 5.7° at this radius. Two of those swallow
   * 11.3°, so a 14° gap rendered as 2.7° — 0.8px — and the three segments read as one unbroken
   * track. 21° leaves 9.7°, and the caps stay round like the other three rings.
   */
  private static readonly COMP_GAP_DEG = 21;
  /** Past this the segments are thinner than their own round caps and read as noise. */
  private static readonly COMP_MAX_SEGMENTS = 5;
  private static readonly COMP_DEFAULT_BUDGET = 3;

  /** Below this panel width the row stays left-aligned even when it happens to fit on one line. */
  private static readonly CENTER_MIN_PANEL_PX = 400;

  private readonly snapshots = new Map<string, StatusLineSnapshot>();
  private activeId: string | null = null;
  /** Belongs to the window, not to a tab: one editor, however many terminals. */
  private editorContext: EditorContext | null = null;
  /**
   * Keeps the countdown honest while nothing else happens. `sessionResetsAt` is an absolute point,
   * so the remaining time can be recomputed without Claude — which matters most exactly when the
   * limit is spent: no prompt goes through, Claude never renders, and a frozen "84 min" would be
   * the one number the row exists for.
   */
  private tickTimer: number | undefined;
  /** Moves the run time once a second while the active tab is busy; see `scheduleBusyTick`. */
  private busyTimer: number | undefined;
  /** Progress lists per tab, drawn as chips under the prompt chip; see `progressChip.ts`. */
  private readonly progress = new Map<string, ProgressList[]>();
  /** Chips opened by a click, as `<tab id>/<list id>`; every chip starts folded. */
  private readonly expandedLists = new Set<string>();
  /** Moves the chips' times once a second while a list of the active tab runs. */
  private progressTimer: number | undefined;
  /** Claude's Bash calls per tab, the process monitor; see `shellChip.ts`. */
  private readonly shells = new Map<string, ShellRun[]>();
  /** Call chips opened by a click, as `<tab id>/<key>`; every chip starts folded. */
  private readonly expandedShells = new Set<string>();
  /**
   * The last output each progress list was fed, as `<tab id>/<list id>`: a foreground call leaves
   * the monitor when it ends, and the open list chip should still show how it finished.
   */
  private readonly listOutput = new Map<
    string,
    {
      lines: string[];
      running: boolean;
      readable: boolean;
      command?: string;
      lastOutputAt?: number;
    }
  >();

  /** Mirrors the setting; the extension host owns the value, this is the drawn copy. */
  private threshold = 60;

  constructor(
    private readonly element: HTMLElement,
    /** The bar above the terminal with the person's last prompt; its height counts too. */
    private readonly promptElement: HTMLElement,
    private readonly onHeightChange: () => void,
    private readonly onEditorReferenceClick: () => void,
    private readonly onStopTurn: () => void,
    private readonly onThresholdPrompt: () => void,
    private readonly onDismissProgress: (listId: string) => void,
    private readonly onDismissShell: (key: string) => void
  ) {
    // Centring is a measurement, not a breakpoint, so it has to be taken again whenever the panel
    // changes width — a resize on its own never rebuilds the row. Toggling `justify-content`
    // changes neither the wrap nor the height, so this cannot feed itself.
    new ResizeObserver(() => this.updateCentering()).observe(element);
  }

  setThreshold(value: number): void {
    const clamped = StatusLineView.clampThreshold(value);
    if (clamped === this.threshold) return;
    this.threshold = clamped;
    this.render();
  }

  set(id: string, snapshot: StatusLineSnapshot | null): void {
    if (snapshot) {
      this.snapshots.set(id, snapshot);
    } else {
      this.snapshots.delete(id);
    }
    if (id === this.activeId) {
      this.render();
    }
  }

  setActive(id: string | null): void {
    this.activeId = id;
    this.render();
  }

  setEditorContext(context: EditorContext | null): void {
    this.editorContext = context;
    this.render();
  }

  setProgress(id: string, lists: ProgressList[]): void {
    if (lists.length > 0) {
      this.progress.set(id, lists);
    } else {
      this.progress.delete(id);
    }
    // A list that is gone takes its open state with it; a new one with the same id starts folded
    for (const key of [...this.expandedLists, ...this.listOutput.keys()]) {
      const [tab, listId] = key.split('/');
      if (tab === id && !lists.some((list) => list.id === listId)) {
        this.expandedLists.delete(key);
        this.listOutput.delete(key);
      }
    }
    if (id === this.activeId) {
      this.render();
    }
  }

  setShells(id: string, shells: ShellRun[]): void {
    if (shells.length > 0) {
      this.shells.set(id, shells);
    } else {
      this.shells.delete(id);
    }
    for (const key of this.expandedShells) {
      const [tab, shellKey] = key.split('/');
      if (tab === id && !shells.some((run) => run.key === shellKey))
        this.expandedShells.delete(key);
    }
    if (id === this.activeId) {
      this.render();
    }
  }

  remove(id: string): void {
    this.snapshots.delete(id);
    this.progress.delete(id);
    this.shells.delete(id);
    for (const key of [...this.expandedShells, ...this.listOutput.keys()]) {
      if (key.startsWith(`${id}/`)) {
        this.expandedShells.delete(key);
        this.listOutput.delete(key);
      }
    }
    for (const key of this.expandedLists) {
      if (key.startsWith(`${id}/`)) this.expandedLists.delete(key);
    }
    if (id === this.activeId) {
      this.activeId = null;
      this.render();
    }
  }

  /**
   * Rebuilds the whole element, then refits xterm if that changed the height.
   *
   * Measured rather than inferred from `hidden`: a row can come and go while the element stays
   * visible — the editor row appears the moment a file is opened, the rings wrap onto a second
   * line when the panel narrows — and each of those moves the terminal's bottom edge just as
   * much as showing the status line does. Without the refit xterm keeps its old row count.
   */
  private render(): void {
    const previousHeight = this.drawnHeight();
    this.draw();
    const currentHeight = this.drawnHeight();

    if (currentHeight !== previousHeight) {
      this.onHeightChange();
    }
  }

  /** Both elements around the terminal: either one moving changes its height. */
  private drawnHeight(): number {
    return (
      (this.element.hidden ? 0 : this.element.offsetHeight) +
      (this.promptElement.hidden ? 0 : this.promptElement.offsetHeight)
    );
  }

  /**
   * The person's last prompt above the terminal, one line, cut by CSS; the tooltip has it whole.
   * Hidden while the tab has none — a fresh session, a `/clear`, or a window reload, since the mod
   * keeps it per process.
   */
  private drawPromptBar(snapshot: StatusLineSnapshot | undefined): void {
    const bar = this.promptElement;
    const prompt = snapshot?.prompt;
    const lists = this.activeId ? (this.progress.get(this.activeId) ?? []) : [];
    const shells = this.activeId ? (this.shells.get(this.activeId) ?? []) : [];
    // Every update rebuilds the bar; an output box the person scrolled up must not jump back
    const scrolled = saveOutputScroll(bar);
    bar.textContent = '';
    delete bar.dataset.tooltip;
    // The bar carries the prompt chip and the progress and call chips under it; any keeps it open
    if (!prompt && lists.length === 0 && shells.length === 0) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    if (prompt) {
      const before = snapshot.before;
      const tint = snapshot.color ? StatusLineView.SESSION_COLORS[snapshot.color] : undefined;
      if (tint) {
        bar.style.setProperty('--prompt-tint', tint);
      } else {
        bar.style.removeProperty('--prompt-tint');
      }
      const chip = document.createElement('div');
      chip.className = 'prompt-chip';
      // On the chip, not the bar: the progress chips below carry tooltips of their own
      chip.dataset.tooltip = before ? `✻ ${before}\n❯ ${prompt}` : prompt;
      // What Claude's answer before the prompt was about, then the prompt: the last exchange
      if (before) {
        chip.appendChild(StatusLineView.promptLine('before', '✻', before));
      }
      chip.appendChild(StatusLineView.promptLine('said', '❯', prompt));
      bar.appendChild(chip);
    }
    const tab = this.activeId ?? '';
    // A call that writes a progress list shows its output inside that list's chip, not on its own
    const feeding = new Set<string>();
    for (const list of lists) {
      const run = linkedShell(shells, list.startedAt);
      const key = `${tab}/${list.id}`;
      if (run) {
        feeding.add(run.key);
        this.listOutput.set(key, {
          lines: run.lines,
          running: run.state === 'running' && list.state === 'running',
          readable: run.readable,
          command: run.command,
          lastOutputAt: run.lastOutputAt
        });
      }
      const output = this.listOutput.get(key);
      bar.appendChild(
        buildProgressChip(
          list,
          (listId) => this.dismissProgress(listId),
          this.expandedLists.has(key),
          (listId) => this.toggleProgress(listId),
          output && list.state !== 'running' ? { ...output, running: false } : output,
          `list:${key}`
        )
      );
    }
    for (const run of shells) {
      if (feeding.has(run.key)) continue;
      bar.appendChild(
        buildShellChip(
          run,
          this.expandedShells.has(`${tab}/${run.key}`),
          (key) => this.toggleShell(key),
          (key) => this.dismissShell(key),
          `shell:${tab}/${run.key}`
        )
      );
    }
    restoreOutputScroll(bar, scrolled);
  }

  /** Opens or folds one call chip, like `toggleProgress`. */
  private toggleShell(key: string): void {
    if (!this.activeId) return;
    const id = `${this.activeId}/${key}`;
    if (!this.expandedShells.delete(id)) this.expandedShells.add(id);
    this.render();
    this.promptElement
      .querySelector<HTMLElement>(
        `.shell-chip[data-shell-key="${CSS.escape(key)}"] .progress-toggle`
      )
      ?.focus();
  }

  /** Drops a finished call chip at once; the host forgets it and confirms with the rest. */
  private dismissShell(key: string): void {
    if (!this.activeId) return;
    const shells = (this.shells.get(this.activeId) ?? []).filter((run) => run.key !== key);
    this.setShells(this.activeId, shells);
    this.onDismissShell(key);
  }

  /** Opens or folds one chip; `render()` measures the new height and refits the terminal. */
  private toggleProgress(listId: string): void {
    if (!this.activeId) return;
    const key = `${this.activeId}/${listId}`;
    if (!this.expandedLists.delete(key)) this.expandedLists.add(key);
    this.render();
    // The bar was rebuilt; keep the keyboard on the same chip's head
    this.promptElement
      .querySelector<HTMLElement>(`.progress-chip[data-list-id="${listId}"] .progress-toggle`)
      ?.focus();
  }

  /** Drops the chip at once; the host deletes the file and confirms with the remaining lists. */
  private dismissProgress(listId: string): void {
    if (!this.activeId) return;
    // The background call that wrote the list goes with it, or its own chip would take its place
    const list = (this.progress.get(this.activeId) ?? []).find((l) => l.id === listId);
    const run = list
      ? linkedShell(this.shells.get(this.activeId) ?? [], list.startedAt)
      : undefined;
    if (run && run.state !== 'running') this.dismissShell(run.key);
    this.listOutput.delete(`${this.activeId}/${listId}`);
    const lists = (this.progress.get(this.activeId) ?? []).filter((list) => list.id !== listId);
    this.setProgress(this.activeId, lists);
    this.onDismissProgress(listId);
  }

  /** One timer for every running chip of the active tab; it rewrites text, never the bar. */
  private scheduleProgressTick(): void {
    const lists = this.activeId ? (this.progress.get(this.activeId) ?? []) : [];
    const shells = this.activeId ? (this.shells.get(this.activeId) ?? []) : [];
    const wanted = lists.some(progressTicks) || shells.some((run) => run.state === 'running');
    if (wanted && this.progressTimer === undefined) {
      this.progressTimer = window.setInterval(() => {
        const current = this.activeId ? (this.progress.get(this.activeId) ?? []) : [];
        for (const list of current) {
          const chip = this.promptElement.querySelector<HTMLElement>(
            `.progress-chip[data-list-id="${list.id}"]`
          );
          if (chip) tickProgressChip(chip, list);
        }
        for (const run of this.activeId ? (this.shells.get(this.activeId) ?? []) : []) {
          const chip = this.promptElement.querySelector<HTMLElement>(
            `.shell-chip[data-shell-key="${CSS.escape(run.key)}"]`
          );
          if (chip) tickShellChip(chip, run);
        }
        // Every running output box, in a call's chip or in its list's, says how long it has been quiet
        const now = Date.now();
        for (const box of this.promptElement.querySelectorAll<HTMLElement>(
          '.shell-out[data-last-output]'
        )) {
          tickSilence(box, now);
        }
      }, StatusLineView.BUSY_TICK_MS);
    } else if (!wanted && this.progressTimer !== undefined) {
      window.clearInterval(this.progressTimer);
      this.progressTimer = undefined;
    }
  }

  /** One line of the prompt bar: a mark and text cut with an ellipsis. */
  private static promptLine(kind: 'before' | 'said', markText: string, value: string): HTMLElement {
    const line = document.createElement('div');
    line.className = `prompt-line ${kind}`;
    const mark = document.createElement('span');
    mark.className = 'prompt-mark';
    mark.textContent = markText;
    const text = document.createElement('span');
    text.className = 'prompt-text';
    text.textContent = value;
    line.append(mark, text);
    return line;
  }

  /**
   * `42 s`, `1:12`, `1:02:05` — run time since `since`, empty under two seconds. Seconds with a
   * unit like the start indicator; past a minute the colon form, which stays narrow.
   */
  private static formatElapsed(since: number): string {
    const total = Math.floor((Date.now() - since) / 1000);
    if (total < StatusLineView.ELAPSED_MIN_S) return '';
    if (total < 60) return `${String(total)} s`;
    const s = String(total % 60).padStart(2, '0');
    const m = Math.floor(total / 60) % 60;
    const h = Math.floor(total / 3600);
    return h > 0 ? `${String(h)}:${String(m).padStart(2, '0')}:${s}` : `${String(m)}:${s}`;
  }

  /** When the shown run time counts from: the running tool's start, else the turn's. */
  private static busySince(snapshot: StatusLineSnapshot): number | undefined {
    if (snapshot.state !== 'busy') return undefined;
    return snapshot.tool?.startedAt ?? snapshot.stateAt;
  }

  /**
   * One timer for the run time, only while the active tab is busy. It rewrites the one text node,
   * not the row: a full render measures heights and refits, once a second for nothing.
   */
  private scheduleBusyTick(snapshot: StatusLineSnapshot | undefined): void {
    const wanted = snapshot !== undefined && StatusLineView.busySince(snapshot) !== undefined;
    if (wanted && this.busyTimer === undefined) {
      this.busyTimer = window.setInterval(() => {
        const elapsed = this.element.querySelector<HTMLElement>('.status-elapsed');
        const since = Number(elapsed?.dataset.since);
        if (elapsed && Number.isFinite(since)) {
          elapsed.textContent = StatusLineView.formatElapsed(since);
        }
      }, StatusLineView.BUSY_TICK_MS);
    } else if (!wanted && this.busyTimer !== undefined) {
      window.clearInterval(this.busyTimer);
      this.busyTimer = undefined;
    }
  }

  private draw(): void {
    const snapshot = this.activeId ? this.snapshots.get(this.activeId) : undefined;
    this.scheduleTick(snapshot);
    this.scheduleBusyTick(snapshot);
    this.drawPromptBar(snapshot);
    this.scheduleProgressTick();

    // The editor row stands on its own: a tab Claude has not rendered yet still has a file open
    // next to it.
    if (!snapshot && !this.editorContext) {
      this.element.hidden = true;
      this.element.textContent = '';
      return;
    }

    this.element.textContent = '';

    // First, so it sits at the top edge — closest to the editor it describes
    if (this.editorContext) {
      this.element.appendChild(this.buildEditorRow(this.editorContext));
    }

    this.element.hidden = false;

    if (!snapshot) {
      this.element.classList.remove('stale');
      return;
    }

    this.element.appendChild(this.buildMainRow(snapshot));

    // Directory last: least urgent, and the only part that can get long. While a turn runs the
    // same row names the tool at work instead — the one line of the panel that changes with the
    // work, in the place that is otherwise static. Same row, same height: nothing refits.
    const activity = StatusLineView.activityText(snapshot);
    if (snapshot.cwd || activity || StatusLineView.busySince(snapshot) !== undefined) {
      const cwdRow = document.createElement('div');
      cwdRow.className = 'status-row cwd';
      // Something is at work: the spinner says so at a glance, the run time how long already —
      // the tool's while one runs, the turn's in between. Siblings of the text, so `fitCwd`
      // still measures the text's own box.
      const since = StatusLineView.busySince(snapshot);
      if (since !== undefined) {
        const spinner = document.createElement('span');
        spinner.className = 'terminal-startup-spinner status-spinner';
        const elapsed = document.createElement('span');
        elapsed.className = 'status-elapsed';
        elapsed.dataset.since = String(since);
        elapsed.textContent = StatusLineView.formatElapsed(since);
        cwdRow.append(spinner, elapsed);
      }
      const cwd = document.createElement('span');
      cwd.className = activity ? 'status-cwd busy' : 'status-cwd';
      if (activity) {
        // A command reads from its start, so the CSS ellipsis at the right end is the right cut
        cwd.textContent = activity;
      } else {
        // A path reads from its end: as many trailing segments as the row is wide, fitted in
        // `fitCwd` once the row has a width. Shortened in JS, not by CSS: a right-to-left trick
        // for a left-side ellipsis reorders a plain path ("~/foo" came out as "foo/~").
        cwd.dataset.path = snapshot.cwd ?? '';
      }
      cwd.dataset.tooltip = [activity, snapshot.cwd].filter((line) => line).join('\n');
      cwdRow.appendChild(cwd);
      this.element.appendChild(cwdRow);
      this.fitCwd();
    }

    // A long tool run is not a stale row: the mod reports it as busy and writes nothing new
    // until the tool returns. Nor is a background agent thinking while the main turn is over.
    const ageMs = Date.now() - snapshot.updatedAt * 1000;
    this.element.classList.toggle(
      'stale',
      ageMs > StatusLineView.STALE_AFTER_MS &&
        snapshot.state !== 'busy' &&
        (snapshot.agents ?? 0) === 0
    );

    this.updateCentering();
  }

  /**
   * Centres the main row once it fits on one line.
   *
   * The condition is measured rather than derived from a width: the row wraps at whatever width
   * its own contents need, and that moves with the UI font and with the length of the effort
   * badge. Reconstructing the threshold from the tab bar and the padding would be the same
   * mistake `measureInitialDimensions` once made.
   *
   * The panel width is the second half of the condition, because a snapshot carrying a single
   * ring fits on one line in a narrow panel too, and centring it there is not what the frame
   * shows. Only this row: the file and the directory keep the left edge.
   */
  /**
   * Fits the directory to the row: the whole path when it fits, else the most trailing segments
   * that do, behind `…/`. Measured against the span's own box, so the row uses the panel's full
   * width at every size; the resize observer that re-centres the main row calls it again.
   */
  private fitCwd(): void {
    const span = this.element.querySelector<HTMLElement>('.status-cwd[data-path]');
    if (!span) return;
    const path = span.dataset.path ?? '';
    const segments = path.split('/').filter((segment) => segment.length > 0);
    span.textContent = path;
    for (let keep = segments.length - 1; keep >= 1 && span.scrollWidth > span.clientWidth; keep--) {
      span.textContent = `…/${segments.slice(-keep).join('/')}`;
    }
  }

  private updateCentering(): void {
    this.fitCwd();
    const row = this.element.querySelector<HTMLElement>('.status-row.main');
    if (!row) return;

    const items = Array.from(row.children) as HTMLElement[];
    const oneLine =
      items.length > 0 && items.every((item) => item.offsetTop === items[0].offsetTop);
    const centered = oneLine && document.body.clientWidth > StatusLineView.CENTER_MIN_PANEL_PX;

    if (centered !== row.classList.contains('centered')) {
      row.classList.toggle('centered', centered);
    }
  }

  /**
   * The stop button, at the head of the main row.
   *
   * It sits in the flow rather than in a corner: it is the only control besides the context ring,
   * and the row it leads is the one that says how the turn is going. Fixed 36px disc so the row's
   * height is a constant — a control that grows with its content would move the terminal's bottom
   * edge.
   */
  private buildStopButton(): HTMLButtonElement {
    const button = document.createElement('button');
    button.className = 'status-stop';
    button.type = 'button';
    button.dataset.tooltip =
      'Stop the current turn (same as Escape). The work done so far is kept.';
    // The tooltip is a div elsewhere on the page, so the button still needs its own name
    button.setAttribute('aria-label', 'Stop the current turn');

    // createElementNS rather than innerHTML: SVG in an HTML string needs the namespace anyway,
    // and this keeps the webview free of markup assignment.
    const svg = document.createElementNS(StatusLineView.SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 11 11');
    svg.setAttribute('aria-hidden', 'true');
    const shape = document.createElementNS(StatusLineView.SVG_NS, 'rect');
    shape.setAttribute('width', '11');
    shape.setAttribute('height', '11');
    shape.setAttribute('rx', '2');
    shape.setAttribute('fill', 'currentColor');
    svg.appendChild(shape);
    button.appendChild(svg);

    button.addEventListener('click', () => {
      this.onStopTurn();
    });

    return button;
  }

  private static clampThreshold(value: number): number {
    if (!Number.isFinite(value)) return 60;
    return Math.min(
      StatusLineView.MAX_THRESHOLD_PCT,
      Math.max(StatusLineView.MIN_THRESHOLD_PCT, Math.round(value))
    );
  }

  /**
   * One 300° arc in a 36px box, drawn as a dashed `<circle>` rather than as computed path data.
   *
   * A circle carries any fill level through `stroke-dashoffset` alone, with no trigonometry and
   * no rounding drift at the ends. `rotate(120)` puts the dash start at the design's start point
   * (9.81, 32.19) and the dash runs clockwise from there, leaving the 60° gap centred at the
   * bottom. `fraction` is 0…1 of the arc, not of the circle.
   */
  private buildArc(
    fraction: number,
    className: string,
    startDeg = StatusLineView.RING_START_DEG,
    spanDeg = StatusLineView.RING_SPAN_DEG
  ): SVGCircleElement {
    const circle = document.createElementNS(StatusLineView.SVG_NS, 'circle');
    circle.setAttribute('class', className);
    circle.setAttribute('cx', '18');
    circle.setAttribute('cy', '18');
    circle.setAttribute('r', String(StatusLineView.RING_R));
    circle.setAttribute('fill', 'none');
    circle.setAttribute('stroke-width', String(StatusLineView.RING_STROKE));
    circle.setAttribute('stroke-linecap', 'round');
    circle.setAttribute('stroke-dasharray', String(StatusLineView.RING_C));
    circle.setAttribute('transform', `rotate(${String(startDeg)} 18 18)`);

    const span = (StatusLineView.RING_C * spanDeg) / 360;
    const clamped = Math.min(1, Math.max(0, fraction));
    circle.setAttribute('stroke-dashoffset', String(StatusLineView.RING_C - clamped * span));
    return circle;
  }

  /**
   * One level for the rings that fill, read off how full they are: nothing below 60%, warn from
   * there, danger from 80%. Ring and number take the same name, so the two halves of one control
   * can never disagree. The compaction ring counts instead — see `segmentLevel`.
   */
  private static ringLevel(fraction: number): string {
    if (fraction >= StatusLineView.RING_DANGER_FRACTION) return ' danger';
    if (fraction >= StatusLineView.RING_WARN_FRACTION) return ' warn';
    return '';
  }

  /**
   * The compaction ring's level, off the count rather than off a fraction: one compaction is
   * normal, two are worth noticing, three are the point. A fraction would move that line with
   * the budget, and the number being judged here is the count itself.
   */
  private static segmentLevel(filled: number): string {
    if (filled >= StatusLineView.COMP_DANGER_SEGMENTS) return ' danger';
    if (filled >= StatusLineView.COMP_WARN_SEGMENTS) return ' warn';
    return '';
  }

  /** The 36px disc: track, fill, and the number that sits in the hole. */
  private buildRing(fraction: number, value: string, level: string): HTMLSpanElement {
    const ring = document.createElement('span');
    ring.className = 'status-ring';

    const svg = document.createElementNS(StatusLineView.SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 36 36');
    svg.setAttribute('aria-hidden', 'true');
    svg.appendChild(this.buildArc(1, 'status-ring-track'));
    svg.appendChild(this.buildArc(fraction, `status-ring-fill${level}`));
    ring.appendChild(svg);

    const label = document.createElement('span');
    // Four characters ("100%") touch the arc at the design's 10px, so that one step goes smaller
    label.className = `status-ring-value${level}${value.length > 3 ? ' small' : ''}`;
    label.textContent = value;
    ring.appendChild(label);

    return ring;
  }

  /**
   * The compaction ring: one segment per budgeted compaction rather than one continuous arc, so
   * the count is readable without the number. The gap between segments is fixed and the segments
   * share what is left of the 300°.
   */
  private buildSegmentRing(filled: number, total: number, value: string): HTMLSpanElement {
    const count = Math.min(StatusLineView.COMP_MAX_SEGMENTS, Math.max(1, Math.round(total)));
    const gap = StatusLineView.COMP_GAP_DEG;
    const segment = (StatusLineView.RING_SPAN_DEG - (count - 1) * gap) / count;

    const level = StatusLineView.segmentLevel(filled);

    const ring = document.createElement('span');
    ring.className = 'status-ring';

    const svg = document.createElementNS(StatusLineView.SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 36 36');
    svg.setAttribute('aria-hidden', 'true');
    for (let index = 0; index < count; index += 1) {
      const start = StatusLineView.RING_START_DEG + index * (segment + gap);
      const isFilled = index < filled;
      svg.appendChild(
        this.buildArc(
          1,
          isFilled ? `status-ring-fill${level}` : 'status-ring-track',
          start,
          segment
        )
      );
    }
    ring.appendChild(svg);

    const label = document.createElement('span');
    label.className = `status-ring-value${level}${value.length > 3 ? ' small' : ''}`;
    label.textContent = value;
    ring.appendChild(label);

    return ring;
  }

  /** Ring plus its two-line label. `name` sits above the value the ring cannot show. */
  private buildRingGroup(
    key: string,
    ring: HTMLSpanElement,
    name: string,
    sub: string,
    tooltip?: string
  ): HTMLDivElement {
    const group = document.createElement('div');
    group.className = `status-ring-group ${key}`;
    if (tooltip !== undefined) {
      group.dataset.tooltip = tooltip;
    }
    group.appendChild(ring);

    const label = document.createElement('span');
    label.className = 'status-ring-label';

    const nameEl = document.createElement('span');
    nameEl.className = 'status-ring-name';
    nameEl.textContent = name;
    label.appendChild(nameEl);

    if (sub.length > 0) {
      const subEl = document.createElement('span');
      subEl.className = 'status-ring-sub';
      subEl.textContent = sub;
      label.appendChild(subEl);
    }

    group.appendChild(label);
    return group;
  }

  /**
   * The row that carries everything but the file and the directory: stop, model, and the four
   * rings. The rings wrap as a group when the panel is too narrow for them — the panel is
   * resizable and narrow by nature, and a ring that fell off the right edge would be worse than
   * a taller row.
   */
  /**
   * `Bash · npm run compile · 2 agents` while something is at work; else nothing. The tool only
   * while a turn runs; agents also after it — a background agent outlives the turn that spawned
   * it, and Claude waits for the person meanwhile.
   */
  private static activityText(snapshot: StatusLineSnapshot): string | undefined {
    const busy = snapshot.state === 'busy';
    const agents = snapshot.agents ?? 0;
    const parts = [
      busy ? snapshot.tool?.name : undefined,
      busy ? snapshot.tool?.summary : undefined,
      agents > 0 ? `${String(agents)} agent${agents === 1 ? '' : 's'}` : undefined
    ].filter((part): part is string => part !== undefined && part.length > 0);
    return parts.length > 0 ? parts.join(' · ') : undefined;
  }

  private buildMainRow(snapshot: StatusLineSnapshot): HTMLDivElement {
    const row = document.createElement('div');
    row.className = 'status-row main';

    const head = document.createElement('div');
    head.className = 'status-head';
    head.appendChild(this.buildStopButton());

    if (snapshot.model || snapshot.effort) {
      const text = document.createElement('div');
      text.className = 'status-head-text';
      if (snapshot.model) {
        const model = document.createElement('span');
        model.className = 'status-model';
        model.textContent = snapshot.model;
        text.appendChild(model);
      }
      if (snapshot.effort) {
        const effort = document.createElement('span');
        effort.className = 'status-effort';
        effort.textContent = snapshot.effort;
        text.appendChild(effort);
      }
      head.appendChild(text);
    }
    row.appendChild(head);

    // Straight into the row, not into a container of their own: a container is one flex item, so
    // the whole set of rings dropped to the next line together and left the stop button sitting
    // alone on the first one. As siblings they wrap one at a time, and the stop button keeps the
    // head of the first line whatever the width.
    for (const group of this.buildRingGroups(snapshot)) {
      row.appendChild(group);
    }

    return row;
  }

  private buildRingGroups(snapshot: StatusLineSnapshot): HTMLDivElement[] {
    const groups: HTMLDivElement[] = [];

    // A five-hour bucket at 100% is not "nearly full", it is spent, and the turns going through
    // are billed to usage credits — so the label says which bucket the ring is showing.
    const onCredits =
      snapshot.sessionPercent !== undefined &&
      snapshot.sessionPercent >= StatusLineView.LIMIT_SPENT_PCT;
    // The weekly bucket is a separate question with a separate answer; it used to share this
    // name, which made the two impossible to tell apart at the call site.
    const weekSpent =
      snapshot.weekPercent !== undefined && snapshot.weekPercent >= StatusLineView.LIMIT_SPENT_PCT;

    const ctx = this.buildContextGroup(snapshot);
    if (ctx) groups.push(ctx);

    const session = this.buildSessionGroup(snapshot, onCredits);
    if (session) groups.push(session);

    if (snapshot.weekPercent !== undefined) {
      const percent = Math.round(snapshot.weekPercent);
      const level = StatusLineView.ringLevel(snapshot.weekPercent / 100);
      // A model with its own weekly window (Fable) shows that one; the tooltip says whose it is.
      const bucket = snapshot.weekLabel
        ? `${snapshot.weekLabel}ly limit`
        : snapshot.weekScope
          ? `${snapshot.weekScope} weekly limit`
          : 'Weekly limit';
      const tooltip = [
        snapshot.weekResetsAt ? `${bucket} resets on ${snapshot.weekResetsAt}` : '',
        weekSpent ? `${bucket} spent — turns run on usage credits` : '',
        snapshot.weekScope && snapshot.weekAllPercent !== undefined
          ? `All models: ${String(Math.round(snapshot.weekAllPercent))}%`
          : ''
      ]
        .filter((line) => line.length > 0)
        .join('\n');
      groups.push(
        this.buildRingGroup(
          'week',
          this.buildRing(snapshot.weekPercent / 100, `${String(percent)}%`, level),
          // Always "Week": the model name sits in the same row, so the label need not repeat it.
          snapshot.weekLabel ?? 'Week',
          snapshot.weekResetsAt ?? '',
          tooltip.length > 0 ? tooltip : undefined
        )
      );
    }

    if (snapshot.compacted !== undefined) {
      const budget = snapshot.compactBudget ?? StatusLineView.COMP_DEFAULT_BUDGET;
      const auto = snapshot.compactAuto ?? 0;
      groups.push(
        this.buildRingGroup(
          'comp',
          this.buildSegmentRing(snapshot.compacted, budget, String(snapshot.compacted)),
          'Comp',
          `${String(auto)} auto`,
          `Compacted ${String(snapshot.compacted)} of ${String(budget)} · ${String(auto)} automatic`
        )
      );
    }

    return groups;
  }

  /**
   * The context ring fills against the threshold, not against a full window: the threshold is
   * the point the row exists to warn about, so a full ring and the red are the same event. The
   * number in the hole stays the absolute percentage — that is the value being judged.
   *
   * A tab Claude has not rendered yet carries no numbers, and shows no ring rather than an empty
   * one reading "0 / 0". The stop button beside it stays either way.
   */
  private buildContextGroup(snapshot: StatusLineSnapshot): HTMLDivElement | null {
    if (snapshot.totalTokens <= 0) {
      return null;
    }

    // Fractions of the fill, and the fill runs against the threshold — so with a threshold of 60
    // the ring turns orange at 36 points of the window and red at 48.
    const level = StatusLineView.ringLevel(snapshot.usedPercent / this.threshold);
    const percent = Math.round(snapshot.usedPercent);
    const budget = (snapshot.totalTokens * this.threshold) / 100;
    // The ring fills against the threshold, so the number counts against it too — otherwise the
    // two halves of the same control say different things. Not capped at 100: past the threshold
    // the ring can only stand full, and how far past is exactly what is worth knowing. The
    // absolute percentage and the token counts are in the tooltip.
    const ofThreshold = Math.round((snapshot.usedPercent / this.threshold) * 100);

    const ring = this.buildRing(
      snapshot.usedPercent / this.threshold,
      `${String(ofThreshold)}%`,
      level
    );

    const group = this.buildRingGroup(
      'ctx',
      ring,
      'Ctx',
      formatK(budget),
      [
        `${String(percent)}% of the window · ${formatK(snapshot.usedTokens)} / ${formatK(snapshot.totalTokens)}`,
        snapshot.liveAt !== undefined
          ? `Live · request ${String((snapshot.stepIndex ?? 0) + 1)} of this turn`
          : 'As of the last turn end',
        `Threshold ${String(this.threshold)}% — click to change`
      ].join('\n')
    );

    // The ring is the only threshold control left, so it has to be reachable by keyboard and
    // has to say what it is. A click carries no value; the host asks for one.
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'status-ring-button';
    button.setAttribute('aria-label', `Context threshold, ${String(this.threshold)}%`);
    button.addEventListener('click', () => {
      this.onThresholdPrompt();
    });
    group.replaceChild(button, ring);
    button.appendChild(ring);

    return group;
  }

  private buildSessionGroup(
    snapshot: StatusLineSnapshot,
    onCredits: boolean
  ): HTMLDivElement | null {
    if (snapshot.sessionPercent === undefined) {
      return null;
    }

    // Prefer the absolute point: a remembered "84 min" is wrong an hour later
    const resetsAt = snapshot.sessionResetsAt;
    const remainingMs = resetsAt !== undefined ? resetsAt * 1000 - Date.now() : undefined;
    const minutes =
      remainingMs !== undefined ? Math.round(remainingMs / 60000) : snapshot.sessionResetsInMin;

    // Past the reset point the percentage describes a window that no longer exists — the watcher
    // drops it for the same reason when it fills a fresh tab from memory. Measured against the
    // point itself, not against the rounded minutes: rounding calls anything under 30 seconds
    // zero, which would blank the label in its last half minute.
    const expired = remainingMs !== undefined && remainingMs <= 0;
    const percent = Math.round(snapshot.sessionPercent);
    // Credits beat the fill: past the bucket the ring can only stand full, and that is danger
    // whatever the arithmetic says.
    const level = onCredits ? ' danger' : StatusLineView.ringLevel(snapshot.sessionPercent / 100);

    const sub = expired
      ? 'Limit reset'
      : minutes !== undefined
        ? formatRemaining(minutes)
        : resetsAt !== undefined
          ? formatClock(resetsAt)
          : '';

    const tooltip = [
      onCredits ? 'Session limit spent — turns run on usage credits' : '',
      resetsAt !== undefined && !expired ? `Session limit resets at ${formatClock(resetsAt)}` : ''
    ]
      .filter((line) => line.length > 0)
      .join('\n');

    return this.buildRingGroup(
      'sess',
      this.buildRing(snapshot.sessionPercent / 100, `${String(percent)}%`, level),
      onCredits ? 'Credits' : 'Sess',
      sub,
      tooltip.length > 0 ? tooltip : undefined
    );
  }

  /**
   * Runs the redraw timer only while there is a countdown to move. Started for a reset point in
   * the future, stopped once it passes or the tab has no limits — an interval that redraws a row
   * whose numbers cannot change is pure churn, and every redraw measures the height.
   */
  private scheduleTick(snapshot: StatusLineSnapshot | undefined): void {
    const resetsAt = snapshot?.sessionResetsAt;
    const wanted = resetsAt !== undefined && resetsAt * 1000 > Date.now();

    if (wanted && this.tickTimer === undefined) {
      this.tickTimer = window.setInterval(() => {
        this.render();
      }, StatusLineView.TICK_MS);
    } else if (!wanted && this.tickTimer !== undefined) {
      window.clearInterval(this.tickTimer);
      this.tickTimer = undefined;
    }
  }

  /**
   * The open file, and the selected range when there is one. Clicking it hands the reference to
   * Claude's input — the row is the affordance, so it has to look like one.
   */
  private buildEditorRow(context: EditorContext): HTMLDivElement {
    const row = document.createElement('div');
    row.className = 'status-row editor';

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'status-editor';

    const lines =
      context.startLine !== undefined && context.endLine !== undefined
        ? context.startLine === context.endLine
          ? `:${String(context.startLine)}`
          : `:${String(context.startLine)}-${String(context.endLine)}`
        : '';
    button.textContent = `${context.fileName}${lines}`;
    button.dataset.tooltip = `${context.relativePath}${lines} — click to add to the prompt`;

    button.addEventListener('click', () => {
      this.onEditorReferenceClick();
    });

    row.appendChild(button);
    return row;
  }
}

/**
 * Keeps the tail of a path, which is the part that identifies the project.
 * `~/work/clients/acme/api` becomes `…/acme/api`; short paths stay whole.
 */
/**
 * `42 min` below the hour, `3 h 12` above. A raw minute count stops being readable past 60, and
 * the whole point of this row is that it can be read at a glance.
 */
function formatRemaining(minutes: number): string {
  // Rounding to zero is not the same as being over: the last half minute still counts.
  if (minutes < 1) {
    return '< 1 min';
  }
  if (minutes < 60) {
    return `${String(minutes)} min`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${String(hours)} h` : `${String(hours)} h ${String(rest).padStart(2, '0')}`;
}

/** `8:40 PM` — same shape the producer already uses for the weekly reset. */
function formatClock(epochSeconds: number): string {
  try {
    return new Date(epochSeconds * 1000).toLocaleTimeString('en-US', {
      hour: 'numeric',
      minute: '2-digit',
      hour12: true
    });
  } catch {
    return '';
  }
}

/**
 * Compact token counts the way the statusLine script does: integers from 100k up, one
 * decimal below that, comma as the decimal separator.
 */
function formatK(tokens: number): string {
  // A 1M context window would read as "1000k" otherwise
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    const rounded = millions.toFixed(1);
    return rounded.endsWith('.0') ? `${rounded.slice(0, -2)}M` : `${rounded.replace('.', ',')}M`;
  }

  const value = tokens / 1000;
  const fraction = value - Math.floor(value);
  if (value >= 100 || fraction < 0.05 || fraction > 0.95) {
    return `${String(Math.round(value))}k`;
  }
  return `${value.toFixed(1).replace('.', ',')}k`;
}

// Main webview context class
class WebviewContext {
  /** How long a fresh tab's size has to hold still before it is reported to the host. */
  private static readonly READY_SETTLE_MS = 80;
  /**
   * How long the size has to hold still before the PTY hears about it. Measured in the output
   * channel (2026-10-06): a sidebar drag produced 45 resize lines in 7 s, and maximizing the
   * secondary sidebar with another part open produced `308x68 → 151x29 → 71x10 → 150x29` within
   * 107 ms — four full redraws of Claude Code's UI, the "scrolls wildly" report.
   * Longer than that sequence, short enough that a drag's end still feels immediate.
   */
  private static readonly RESIZE_SETTLE_MS = 150;

  /** Grace period before a starting tab admits that it is starting. */
  private static readonly STARTUP_INDICATOR_DELAY_MS = 250;

  readonly state = new TerminalState();
  private readonly themeBuilder = new ThemeBuilder();
  private readonly vscode: VSCodeAPI;
  private readonly tabBar: HTMLElement;
  private readonly groupBar: HTMLElement;
  /** The group whose tab is currently being renamed inline, and the text typed so far. */
  private renamingGroupId: string | null = null;
  private renameDraft: string | null = null;
  /** Caret of the draft, so a restored field continues where the typing was, not selected whole. */
  private renameSelection: [number, number] | null = null;
  /** The active group's CLI, so the inner `+` can say which one it will open. */
  private activeGroupEngine: Engine = 'claude';
  private readonly terminalsContainer: HTMLElement;
  private static readonly IS_MAC = navigator.userAgent.includes('Mac');
  private readonly statusLine: StatusLineView;
  private readonly tooltips = new TooltipManager();
  private resizeObserver: ResizeObserver | null = null;
  private themeObserver: MutationObserver | null = null;
  private themeApplyTimer: number | null = null;

  constructor() {
    this.vscode = acquireVsCodeApi();

    const tabBar = document.getElementById('tab-bar');
    const groupBar = document.getElementById('group-bar');
    const terminalsContainer = document.getElementById('terminals-container');
    const statusLineElement = document.getElementById('status-line');

    if (!tabBar || !groupBar || !terminalsContainer || !statusLineElement) {
      throw new Error('Required DOM elements not found');
    }

    this.tabBar = tabBar;
    this.groupBar = groupBar;
    this.terminalsContainer = terminalsContainer;
    // Showing or hiding a row changes the terminal's height, so xterm has to refit.
    // In the generated HTML; created here for a page that predates it (the probes' harness pages)
    let promptBarElement = document.getElementById('prompt-bar');
    if (!promptBarElement) {
      promptBarElement = document.createElement('div');
      promptBarElement.id = 'prompt-bar';
      promptBarElement.hidden = true;
      terminalsContainer.before(promptBarElement);
    }
    this.statusLine = new StatusLineView(
      statusLineElement,
      promptBarElement,
      () => {
        this.refitActive();
      },
      () => {
        this.postMessage({ type: 'insertEditorReference' });
      },
      () => {
        const id = this.state.getActiveId();
        if (id) {
          this.postMessage({ type: 'stopTurn', id });
        }
      },
      () => {
        this.postMessage({ type: 'promptContextThreshold' });
      },
      (listId) => {
        const id = this.state.getActiveId();
        if (id) {
          this.postMessage({ type: 'dismissProgress', id, listId });
        }
      },
      (key) => {
        const id = this.state.getActiveId();
        if (id) {
          this.postMessage({ type: 'dismissShell', id, key });
        }
      }
    );
  }

  setProgress(id: string, lists: ProgressList[]): void {
    this.statusLine.setProgress(id, lists);
  }

  setShells(id: string, shells: ShellRun[]): void {
    this.statusLine.setShells(id, shells);
  }

  setContextThreshold(value: number): void {
    this.statusLine.setThreshold(value);
  }

  setStatusLine(id: string, snapshot: StatusLineSnapshot | null): void {
    this.statusLine.set(id, snapshot);
  }

  setEditorContext(context: EditorContext | null): void {
    this.statusLine.setEditorContext(context);
  }

  /**
   * Puts the caret in the terminal. Focusing the view only gets as far as the webview; xterm
   * listens on its own hidden textarea, and without this the keystrokes go nowhere — or worse,
   * stay in the editor the reference was taken from.
   *
   * Deferred by a frame: VS Code is still moving focus to the view when this arrives.
   */
  focusActiveTerminal(): void {
    const activeId = this.state.getActiveId();
    const active = activeId ? this.state.get(activeId) : undefined;
    if (!active) return;

    requestAnimationFrame(() => {
      active.terminal.focus();
    });
  }

  /**
   * The one option set for every terminal — the measuring one in `measureInitialDimensions` and
   * the real ones. The first size report is only as good as the match: any option that changes
   * the cell metrics (font, size, line height, letter spacing) added to one and not the other
   * would make the reported `ready` size wrong, silently.
   */
  private terminalOptions(): ITerminalOptions {
    return {
      cursorBlink: true,
      fontSize: 12,
      fontFamily: this.themeBuilder.getFontFamily(),
      lineHeight: 1.2,
      letterSpacing: 0,
      theme: this.themeBuilder.getTheme(),
      allowProposedApi: true
    };
  }

  private refitActive(): void {
    const activeId = this.state.getActiveId();
    if (!activeId) return;
    requestAnimationFrame(() => {
      this.fitTerminal(activeId, { report: false, focus: false });
    });
  }

  /**
   * Fits one terminal to its box and tells the host the new size. Resolves the entry by id at
   * call time — the callers defer through requestAnimationFrame, and a tab can close in between.
   *
   * xterm keeps its own viewport offset across a refit; only "was at the bottom" needs
   * restoring, because a fit that adds rows would otherwise leave the last line hidden.
   */
  private fitTerminal(id: string, options: { report: boolean; focus: boolean }): void {
    const entry = this.state.get(id);
    if (!entry) return;

    // Read once per gesture, before the first fit moves anything: a drag is many fits, and
    // whether the person was reading the bottom is decided by where they were when it began.
    if (entry.resizeTimer === undefined) {
      entry.atBottomBeforeResize = ScrollManager.isAtBottom(entry.terminal);
    }
    // xterm's reflow anchors the viewport to the bottom only while it sits exactly there;
    // scrolled up, it keeps a line *index*, so a narrower re-wrap inserts lines above and pushes
    // the content down, and a wider one removes lines above until the base catches up and the
    // viewport lands on the prompt (measured 2026-10-06, scrolled up 20 lines: one widening step
    // did it). A marker follows its line through the reflow, so the bottom visible line is
    // remembered here and put back at the bottom after the fit — the bottom edge stays, the
    // content grows upward. Daniel's ask; `reflow-anchor.js` holds it.
    const before = entry.terminal.buffer.active;
    const viewportBefore = before.viewportY;
    // The marker goes on the first row of the logical line at the bottom: a wider re-wrap deletes
    // the continuation rows it no longer needs and disposes any marker sitting on one
    // (`BufferReflow.ts` fires `onDelete` for them); the first row survives every reflow.
    let anchorRow = viewportBefore + entry.terminal.rows - 1;
    while (anchorRow > 0 && before.getLine(anchorRow)?.isWrapped) {
      anchorRow--;
    }
    const anchor = entry.terminal.registerMarker(anchorRow - (before.baseY + before.cursorY)) as
      | ReturnType<typeof entry.terminal.registerMarker>
      | undefined;
    entry.fitAddon.fit();
    const anchorTarget = (): number | undefined => {
      if (!anchor || anchor.isDisposed || anchor.line < 0) return undefined;
      // The same logical line's last row, as wrapped now, back at the bottom edge
      const after = entry.terminal.buffer.active;
      let lastRow = anchor.line;
      while (lastRow + 1 < after.length && after.getLine(lastRow + 1)?.isWrapped) {
        lastRow++;
      }
      return Math.max(0, lastRow - entry.terminal.rows + 1);
    };
    const target = anchorTarget();
    if (target !== undefined && target !== entry.terminal.buffer.active.viewportY) {
      // xterm 6 scrolls through VS Code's scrollable element, which after a reflow still sits at
      // the pre-fit position with the pre-fit height: a plain `scrollToLine` computes its delta
      // from the buffer's already-clamped viewport and lands wrong (measured: target 206, landed
      // 213). A delta from the pre-fit position hits; once the viewport has moved at all, xterm
      // syncs the element to the new buffer, and the second call lands exactly.
      entry.terminal.scrollLines(target - viewportBefore);
      if (entry.terminal.buffer.active.viewportY !== target) {
        entry.terminal.scrollToLine(target);
      }
    }
    if (target !== undefined && entry.terminal.buffer.active.viewportY !== target) {
      // Not reached in any measured sequence; a net for a geometry the two calls above cannot
      // move, settled a frame later once xterm has synced the element.
      requestAnimationFrame(() => {
        const late = anchorTarget();
        if (late !== undefined && late !== entry.terminal.buffer.active.viewportY) {
          entry.terminal.scrollToLine(late);
        }
        anchor?.dispose();
      });
    } else {
      anchor?.dispose();
    }
    if (options.report) {
      this.scheduleReadyReport(id, entry);
    }
    if (options.focus) {
      entry.terminal.focus();
    }
    this.scheduleResizeReport(id, entry);
  }

  /**
   * xterm is fitted at once — the webview has to look right in every frame — but the PTY learns
   * the size only once it has stopped moving, and only when it differs from what it was last
   * told. Every `pty.resize` is a SIGWINCH, and Claude Code redraws its whole UI on each (on the
   * main screen since at least 2.1.291, so each redraw is new scrollback too), so a drag or a
   * maximize animation must end in one, not in one per frame. The viewport is left to xterm's
   * reflow while the gesture runs and snapped to the bottom once, at the end, if that is where
   * the person was — a snap per frame read as "the terminal scrolls wildly".
   */
  private scheduleResizeReport(id: string, entry: TerminalEntry): void {
    if (entry.resizeTimer !== undefined) {
      window.clearTimeout(entry.resizeTimer);
    }
    entry.resizeTimer = window.setTimeout(() => {
      entry.resizeTimer = undefined;
      if (entry.atBottomBeforeResize) {
        entry.terminal.scrollToBottom();
      }
      const cols = entry.terminal.cols;
      const rows = entry.terminal.rows;
      if (entry.reportedSize?.cols === cols && entry.reportedSize.rows === rows) {
        return;
      }
      entry.reportedSize = { cols, rows };
      this.postMessage({ type: 'resize', id, cols, rows });
    }, WebviewContext.RESIZE_SETTLE_MS);
  }

  initialize(): void {
    this.setupResizeObserver();
    this.setupDropTarget();
    this.setupThemeObserver();
    this.setupMessageHandler();
    this.setupCleanup();
    this.signalReady();
  }

  /**
   * Keeps the terminals on the current VS Code theme. xterm takes finished colour values, not
   * CSS variables, so its theme is a snapshot and has to be handed over again on every change.
   * VS Code rewrites the `--vscode-*` variables while the theme picker is merely highlighted,
   * so this follows along live rather than only on confirmation.
   */
  private setupThemeObserver(): void {
    this.themeObserver = new MutationObserver(() => {
      // A single theme change writes the attributes several times
      if (this.themeApplyTimer !== null) {
        clearTimeout(this.themeApplyTimer);
      }
      this.themeApplyTimer = setTimeout(() => {
        this.themeApplyTimer = null;
        this.applyTheme();
      }, 50) as unknown as number;
    });

    this.themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style']
    });
    this.themeObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ['class', 'style']
    });
  }

  private applyTheme(): void {
    this.themeBuilder.invalidateCache();
    const theme = this.themeBuilder.getTheme();
    const fontFamily = this.themeBuilder.getFontFamily();

    this.state.forEach((entry) => {
      entry.terminal.options.theme = theme;
      entry.terminal.options.fontFamily = fontFamily;
    });

    // A different font family changes the cell size, so the column count can change with it
    this.refitActive();

    // The new background is now live in every xterm. Only from here on is it safe for the host to
    // poke OpenCode tabs (which re-query the palette for their theme mode); kicking earlier would
    // race this 50 ms sample delay and flip them against the still-stale background.
    this.postMessage({ type: 'themeApplied' });
  }

  private setupResizeObserver(): void {
    this.resizeObserver = new ResizeObserver(() => {
      const activeId = this.state.getActiveId();
      if (activeId) {
        this.fitTerminal(activeId, { report: true, focus: false });
      }
    });
    this.resizeObserver.observe(this.terminalsContainer);
  }

  /**
   * Files dropped on the terminal area go to the host as bytes (`dropFiles`); it writes them to a
   * temp directory and pastes the paths. The webview never learns a dropped file's path — that
   * left Electron's `File` with version 32 — and VS Code opens an OS drop in an editor unless
   * something inside the iframe claims it, which is what `preventDefault` on `dragover` does.
   * A drop that carries only text (a path dragged from a shell, a URL) is pasted as it is.
   */
  private setupDropTarget(): void {
    this.terminalsContainer.addEventListener('dragover', (event) => {
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'copy';
      }
    });
    this.terminalsContainer.addEventListener('drop', (event) => {
      event.preventDefault();
      const transfer = event.dataTransfer;
      const activeId = this.state.getActiveId();
      if (!transfer || !activeId) return;
      // Kept: the one line that shows what VS Code lets through to the iframe (webview dev tools).
      console.info(
        `[webview] drop: types=${transfer.types.join(',')} files=${String(transfer.files.length)}`
      );
      const files = Array.from(transfer.files);
      if (files.length === 0) {
        const text = transfer.getData('text/uri-list') || transfer.getData('text/plain');
        if (text) {
          this.pasteIntoTerminal(activeId, text.trim());
        }
        return;
      }
      void Promise.all(
        files.map(async (file): Promise<DroppedFile> => {
          const bytes = new Uint8Array(await file.arrayBuffer());
          return { name: file.name, data: WebviewContext.toBase64(bytes) };
        })
      ).then((dropped) => {
        this.postMessage({ type: 'dropFiles', id: activeId, files: dropped });
      });
    });
  }

  /** One `pasteRequest` per gesture: a keydown and the paste event it still triggers are one. */
  private readonly lastPasteRequest = new Map<string, number>();
  private static readonly PASTE_DEDUPE_MS = 300;

  private requestPaste(id: string): void {
    const now = Date.now();
    const last = this.lastPasteRequest.get(id) ?? 0;
    if (now - last < WebviewContext.PASTE_DEDUPE_MS) return;
    this.lastPasteRequest.set(id, now);
    this.postMessage({ type: 'pasteRequest', id });
  }

  /** `btoa` wants a binary string; built in slices so a large file does not blow the call stack. */
  private static toBase64(bytes: Uint8Array): string {
    let binary = '';
    const SLICE = 0x8000;
    for (let i = 0; i < bytes.length; i += SLICE) {
      binary += String.fromCharCode(...bytes.subarray(i, i + SLICE));
    }
    return btoa(binary);
  }

  /**
   * The host's answer to `pasteRequest` (and to `dropFiles`). Through xterm's own `paste()`, so
   * the bracketed-paste markers are added exactly when the CLI has asked for them, and the bytes
   * take the same `onData` → `input` route as typing.
   */
  pasteIntoTerminal(id: string, text: string): void {
    const entry = this.state.get(id);
    if (!entry) {
      console.warn(`[webview] pasteText for unknown terminal ${id}`);
      return;
    }
    entry.terminal.paste(text);
    entry.terminal.focus();
  }

  private setupMessageHandler(): void {
    window.addEventListener('message', (event: MessageEvent<WebviewIncomingMessage>) => {
      const message = event.data;
      const handler = messageHandlers[message.type] as MessageHandler<typeof message> | undefined;
      if (handler) {
        handler(message, this);
      }
    });
  }

  private setupCleanup(): void {
    window.addEventListener('unload', () => {
      this.resizeObserver?.disconnect();
      this.themeObserver?.disconnect();
      if (this.themeApplyTimer !== null) {
        clearTimeout(this.themeApplyTimer);
      }
      this.state.forEach((t) => {
        t.terminal.dispose();
      });
    });
  }

  private signalReady(): void {
    const { cols, rows } = this.measureInitialDimensions();
    this.postMessage({ type: 'ready', cols, rows });
  }

  /**
   * Measures against a throwaway `.terminal-wrapper` inside the real `#terminals-container`,
   * rather than reconstructing that box from the viewport.
   *
   * FitAddon measures the wrapper, so this is the same box a real tab gets — with the vertical
   * tab bar, the group bar and the wrapper's own 10px/6px insets already taken out by the CSS
   * that owns them. The old arithmetic hardcoded the tab bar's 36px, knew nothing about the
   * group bar and ignored the insets; measured at a 320px panel it reported 35 rows where the
   * real wrapper fits 33.
   *
   * The status line is still not in it — it is hidden at this point and appears later, which is
   * why `StatusLineView` triggers a refit when it changes height.
   */
  private measureInitialDimensions(): { cols: number; rows: number } {
    const tempContainer = document.createElement('div');
    tempContainer.className = 'terminal-wrapper';
    tempContainer.style.visibility = 'hidden';
    this.terminalsContainer.appendChild(tempContainer);

    const tempTerminal = new Terminal(this.terminalOptions());
    const tempFitAddon = new FitAddon();
    tempTerminal.loadAddon(tempFitAddon);
    tempTerminal.open(tempContainer);
    tempFitAddon.fit();

    const cols = tempTerminal.cols;
    const rows = tempTerminal.rows;

    tempTerminal.dispose();
    tempContainer.remove();

    return { cols, rows };
  }

  postMessage(message: WebviewOutgoingMessage): void {
    this.vscode.postMessage(message);
  }

  /**
   * The outer bar: the group tabs, then the `+` behind them — the same order `renderTabBar` uses
   * for the inner bar. The button is sticky against the right edge, so a row of groups too wide
   * for a narrow panel scrolls under it instead of pushing it out of reach.
   */
  renderGroupBar(groups: GroupInfo[]): void {
    this.groupBar.replaceChildren();
    this.tooltips.releaseDetached();

    const closable = groups.length > 1;
    groups.forEach((group) => {
      this.groupBar.appendChild(this.createGroupElement(group, closable));
    });

    this.groupBar.appendChild(this.createGroupAddButton());

    // The inner `+` opens a terminal of the active group's CLI, so its tooltip has to follow the
    // group. `tabsUpdate` is sent before `groupsUpdate`, so the button already exists here and is
    // relabelled in place rather than waiting for the next tab-bar render.
    const active = groups.find((g) => g.isActive);
    this.activeGroupEngine = active ? active.engine : 'claude';
    const addButton = this.tabBar.querySelector<HTMLElement>('.tab-add');
    if (addButton) {
      addButton.dataset.tooltip = this.newTerminalTooltip();
    }

    // A rename in progress has to survive this rebuild. `groupsUpdate` fires for things that have
    // nothing to do with the tab being renamed — another group's terminal starting to wait for
    // input, say — and the field would otherwise vanish mid-word. Restored after appending, since
    // an element outside the document cannot take focus.
    if (this.renamingGroupId !== null) {
      const group = groups.find((g) => g.id === this.renamingGroupId);
      const element = this.groupBar.querySelector<HTMLDivElement>(
        `.group-tab[data-id="${CSS.escape(this.renamingGroupId)}"]`
      );
      if (group && element) {
        this.startGroupRename(element, group);
      } else {
        // The group is gone (closed elsewhere); drop the pending edit rather than keep a draft
        // for something that no longer exists.
        this.renamingGroupId = null;
        this.renameDraft = null;
        this.renameSelection = null;
      }
    }
  }

  /**
   * Turns the group tab's name into a text field. Enter commits, Escape reverts, losing focus
   * commits — the same bargain VS Code's own inline renames make.
   */
  private startGroupRename(element: HTMLDivElement, group: GroupInfo): void {
    const nameElement = element.querySelector<HTMLElement>('.group-tab-name');
    if (!nameElement) {
      return;
    }

    this.renamingGroupId = group.id;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'group-tab-rename';
    input.value = this.renameDraft ?? group.name;
    input.setAttribute('aria-label', `Rename ${group.name}`);
    // The field grows with what is typed, so a long folder name is never cut off mid-rename
    // either. `size` counts characters, which is close enough at this type size.
    const fitToValue = (): void => {
      input.size = Math.max(input.value.length + 1, 6);
    };
    fitToValue();
    nameElement.replaceWith(input);

    let finished = false;
    const finish = (commit: boolean): void => {
      if (finished) {
        return;
      }
      finished = true;
      const value = input.value;
      this.renamingGroupId = null;
      this.renameDraft = null;
      this.renameSelection = null;
      input.replaceWith(nameElement);
      if (commit) {
        // The host refuses an empty or unchanged name and answers with `groupsUpdate` either
        // way, so the bar always ends up showing the name that actually applies.
        this.postMessage({ type: 'renameGroup', id: group.id, name: value });
      }
    };

    const rememberCaret = (): void => {
      this.renameSelection = [input.selectionStart ?? 0, input.selectionEnd ?? 0];
    };
    input.oninput = (): void => {
      this.renameDraft = input.value;
      rememberCaret();
      fitToValue();
    };
    input.onkeyup = rememberCaret;
    input.onmouseup = rememberCaret;
    // Keystrokes must not reach the tab bar or the terminal behind it.
    input.onkeydown = (event): void => {
      event.stopPropagation();
      if (event.key === 'Enter') {
        event.preventDefault();
        finish(true);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        finish(false);
      }
    };
    // `isConnected` separates a real blur from the field being torn out by a redraw. Committing
    // on the latter would post the half-typed draft and cancel the restore above.
    input.onblur = (): void => {
      if (input.isConnected) {
        finish(true);
      }
    };
    input.onclick = (event): void => {
      event.stopPropagation();
    };
    input.ondblclick = (event): void => {
      event.stopPropagation();
    };

    input.focus();
    // A fresh rename selects the whole name; a field restored after a redraw of the bar keeps
    // the caret where it was — selecting everything made the next keystroke eat the draft.
    if (this.renameDraft !== null && this.renameSelection) {
      input.setSelectionRange(this.renameSelection[0], this.renameSelection[1]);
    } else {
      input.select();
    }
  }

  private createGroupAddButton(): HTMLButtonElement {
    const button = document.createElement('button');
    button.className = 'group-add';
    button.dataset.tooltip = 'New Terminal Tab';
    button.setAttribute('aria-label', 'New Terminal Tab');
    button.onclick = (): void => {
      this.postMessage({ type: 'newGroup' });
    };
    return button;
  }

  private createGroupElement(group: GroupInfo, closable: boolean): HTMLDivElement {
    const element = document.createElement('div');
    element.className = `group-tab ${group.isActive ? 'active' : ''}`;
    element.dataset.id = group.id;
    element.setAttribute('role', 'tab');
    element.setAttribute('aria-selected', String(group.isActive));
    element.setAttribute(
      'aria-label',
      group.hasWaitingTerminal ? `${group.name} — a terminal is waiting for input` : group.name
    );
    element.tabIndex = 0;
    element.onkeydown = (e): void => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        element.click();
      }
    };
    // The directory is the point of a group, so it belongs in the tooltip.
    const engineLabel = ENGINE_LABELS[group.engine];
    const count = `${String(group.terminalCount)} terminal${group.terminalCount === 1 ? '' : 's'}`;
    element.dataset.tooltip = `${group.name} — ${engineLabel} — ${count} — ${group.cwd}`;

    // The accent goes on a custom property, not on the element's own colour: the bar is drawn by
    // `.group-tab::after`, so the inactive state can dim the bar alone. Dimming the element would
    // take the name and — worse — the waiting-for-input pill down with it.
    if (group.accentColor) {
      element.style.setProperty('--group-accent', group.accentColor);
    }

    const nameElement = document.createElement('span');
    nameElement.className = 'group-tab-name';
    nameElement.textContent = group.name;
    element.appendChild(nameElement);

    // A pill here stands for a terminal waiting for input in a group that may be off screen —
    // without it that tab has nowhere to announce itself.
    if (group.hasWaitingTerminal) {
      const pill = document.createElement('span');
      pill.className = 'notification-pill';
      element.appendChild(pill);
    }

    // The last group has no close button: the panel is never without one.
    if (closable) {
      const closeButton = document.createElement('button');
      closeButton.className = 'group-tab-close';
      closeButton.dataset.tooltip = 'Close Terminal Tab';
      closeButton.setAttribute('aria-label', `Close ${group.name}`);
      closeButton.onclick = (event): void => {
        event.stopPropagation();
        this.postMessage({ type: 'closeGroup', id: group.id });
      };
      // Two quick clicks on the close button must not also open the rename field.
      closeButton.ondblclick = (event): void => {
        event.stopPropagation();
      };
      element.appendChild(closeButton);
    }

    element.onclick = (): void => {
      if (!group.isActive) {
        this.postMessage({ type: 'switchGroup', id: group.id });
      }
    };

    // Double-click renames. The two clicks underneath have already activated the group, which is
    // what you want anyway — you rename the tab you just moved to.
    element.ondblclick = (): void => {
      if (this.renamingGroupId === null) {
        this.startGroupRename(element, group);
      }
    };

    return element;
  }

  renderTabBar(tabsList: TabInfo[]): void {
    this.tabBar.replaceChildren();
    this.tooltips.releaseDetached();

    tabsList.forEach((tab, index) => {
      const tabElement = this.createTabElement(tab, index);
      this.tabBar.appendChild(tabElement);
    });

    const addButton = this.createAddButton();
    this.tabBar.appendChild(addButton);
  }

  private createTabElement(tab: TabInfo, index: number): HTMLDivElement {
    const tabElement = document.createElement('div');
    tabElement.className = `tab ${tab.isActive ? 'active' : ''}`;
    tabElement.dataset.id = tab.id;
    // Reachable by keyboard: a tab is a button in all but name.
    tabElement.setAttribute('role', 'tab');
    tabElement.setAttribute('aria-selected', String(tab.isActive));
    tabElement.setAttribute(
      'aria-label',
      tab.isWaitingForInput ? `${tab.name} — waiting for input` : tab.name
    );
    tabElement.tabIndex = 0;
    tabElement.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        tabElement.click();
      }
    };
    // Show the engine and the working directory: Claude Code keeps its session history per
    // directory, so a tab in an unexpected folder shows an unexpected /resume list.
    const engineLabel = ENGINE_LABELS[tab.engine];
    tabElement.dataset.tooltip = tab.cwd
      ? `${tab.name} — ${engineLabel} — ${tab.cwd}`
      : `${tab.name} — ${engineLabel}`;

    // The engine accent goes in as a custom property: the stylesheet dims it for inactive tabs
    // together with the number, while the waiting-for-input pill keeps its full contrast.
    if (tab.accentColor) {
      tabElement.dataset.accent = 'true';
      tabElement.style.setProperty('--tab-accent', tab.accentColor);
    }

    const nameSpan = document.createElement('span');
    nameSpan.className = 'tab-name';
    nameSpan.textContent = String(index + 1);

    const closeButton = document.createElement('button');
    closeButton.className = 'tab-close';
    closeButton.dataset.tooltip = 'Close Tab (Cmd+W)';
    closeButton.setAttribute('aria-label', `Close ${tab.name}`);
    closeButton.onclick = (e) => {
      e.stopPropagation();
      this.postMessage({ type: 'closeTab', id: tab.id });
    };

    tabElement.onclick = () => {
      if (!tab.isActive) {
        this.postMessage({ type: 'switchTab', id: tab.id });
      }
    };

    tabElement.appendChild(nameSpan);
    tabElement.appendChild(closeButton);

    // Add notification pill if waiting for input
    if (tab.isWaitingForInput) {
      const pill = document.createElement('span');
      pill.className = 'notification-pill';
      tabElement.appendChild(pill);
    }

    return tabElement;
  }

  private createAddButton(): HTMLButtonElement {
    const addButton = document.createElement('button');
    addButton.className = 'tab-add';
    // The button no longer asks which CLI to run — it opens the group's. Naming it here is the
    // only place that says so before you click.
    addButton.dataset.tooltip = this.newTerminalTooltip();
    addButton.onclick = () => {
      this.postMessage({ type: 'newTab' });
    };
    return addButton;
  }

  private newTerminalTooltip(): string {
    const label = ENGINE_LABELS[this.activeGroupEngine];
    return `New ${label} Terminal (Cmd+Shift+\`)`;
  }

  createTerminalElement(id: string, name = '', awaitingStart = false): TerminalEntry {
    const container = document.createElement('div');
    container.className = 'terminal-wrapper';
    container.id = `terminal-${id}`;
    // `visibility`, not `display`: the wrapper is absolutely positioned over the whole container,
    // so it has a box to measure while painting nothing. Opened under `display: none` the box is
    // 0x0 — measured — and xterm keeps its 80x24 default until some later fit, which is what put
    // the CLI's first frame into a window of the wrong size.
    container.style.visibility = 'hidden';
    this.terminalsContainer.appendChild(container);

    const terminal = new Terminal(this.terminalOptions());

    const fitAddon = new FitAddon();
    // The addon's default handler is window.open straight out of the webview. The host opens
    // links instead, through VS Code and its trusted-domains prompt — the output is untrusted.
    const webLinksAddon = new WebLinksAddon((_event, uri) => {
      this.postMessage({ type: 'openExternal', uri });
    });

    terminal.loadAddon(fitAddon);
    terminal.loadAddon(webLinksAddon);
    terminal.open(container);

    // Register file path link provider
    const fileLinkProvider = new FileLinkProvider(terminal, id, this.postMessage.bind(this));
    terminal.registerLinkProvider(fileLinkProvider);

    const entry: TerminalEntry = {
      terminal,
      fitAddon,
      element: container
    };

    terminal.onData((data) => {
      this.postMessage({ type: 'input', id, data });
    });

    // Cmd+V and Ctrl+V are the host's: it reads the pasteboard and answers with `pasteText` or a
    // Ctrl+V into the PTY (see `handlePasteRequest`). `preventDefault` on the keydown is what
    // stops Chromium's own paste, which would insert the browser's text a second time. macOS
    // only — elsewhere the pasteboard has no file URL to prefer, and xterm's paste stays as is.
    if (WebviewContext.IS_MAC) {
      terminal.attachCustomKeyEventHandler((event) => {
        const isPasteKey = (event.metaKey || event.ctrlKey) && !event.altKey && event.key === 'v';
        if (!isPasteKey) return true;
        if (event.type === 'keydown') {
          event.preventDefault();
          this.requestPaste(id);
        }
        return false;
      });
      // A paste that still reaches the DOM — VS Code's own paste command on the webview, the
      // context menu — is the host's too, and never xterm's: one Cmd+V in VS Code arrived at
      // Claude Code as two pastes on the previous build (an icon and the real image in one
      // message), so every route ends in the same request and `requestPaste` folds the doubles.
      container.addEventListener(
        'paste',
        (event) => {
          event.preventDefault();
          event.stopImmediatePropagation();
          this.requestPaste(id);
        },
        true
      );
    }

    ScrollManager.setupScrollTracking(entry);
    entry.name = name;
    this.state.set(id, entry);

    if (awaitingStart) {
      this.startStartupIndicator(entry, name);
    }

    // Fit right away, so nothing can land in an 80x24 default buffer, then let the report
    // settle: the status line and the editor row arrive in the messages right behind `createTab`
    // and take up to seven rows off the terminal's height.
    fitAddon.fit();
    this.scheduleReadyReport(id, entry);

    requestAnimationFrame(() => {
      // Showing the tab is `switchToTerminal`'s job; everything else goes back to hidden.
      if (this.state.getActiveId() !== id) {
        container.style.display = 'none';
      }
      container.style.visibility = '';
    });

    return entry;
  }

  /**
   * The "starting…" indicator, shown while a fresh tab waits for its process to print anything.
   *
   * Purely DOM: it never touches the PTY, so it cannot disturb the alternate-screen setup a TUI
   * does on its first frame. Measured on this machine, OpenCode needs 5.1–5.4 s from spawn to its
   * first visible output — until now that was five seconds of blank surface with nothing to say
   * whether anything was happening at all. Claude Code answers in a fraction of that, which is
   * why the indicator waits a quarter second before appearing: a fast start must never flash it.
   */
  private startStartupIndicator(entry: TerminalEntry, name: string): void {
    // A second start for the same entry would leave the first indicator and its interval behind
    // with no handle to clear them.
    this.clearStartupIndicator(entry);
    const startedAt = Date.now();
    // "OpenCode 2" is the tab, "OpenCode" is the program — the number says nothing here.
    const label = name.replace(/\s+\d+$/, '') || 'the terminal';

    entry.startupShowTimer = window.setTimeout(() => {
      entry.startupShowTimer = undefined;

      const indicator = document.createElement('div');
      indicator.className = 'terminal-startup';

      const spinner = document.createElement('span');
      spinner.className = 'terminal-startup-spinner';
      indicator.appendChild(spinner);

      const text = document.createElement('span');
      text.className = 'terminal-startup-label';
      text.textContent = `Starting ${label}…`;
      indicator.appendChild(text);

      const elapsed = document.createElement('span');
      elapsed.className = 'terminal-startup-elapsed';
      indicator.appendChild(elapsed);

      entry.element.appendChild(indicator);
      entry.startupIndicator = indicator;

      // Seconds only from the second one: a counter that starts at "0 s" reads like a stopwatch
      // nobody asked for, while a wait that has visibly passed two seconds is worth quantifying.
      entry.startupTickTimer = window.setInterval(() => {
        const seconds = Math.floor((Date.now() - startedAt) / 1000);
        elapsed.textContent = seconds >= 2 ? `${String(seconds)} s` : '';
      }, 250);
    }, WebviewContext.STARTUP_INDICATOR_DELAY_MS);
  }

  /** Removes the indicator and both its timers, whichever of them are still around. */
  clearStartupIndicator(entry: TerminalEntry): void {
    if (entry.startupShowTimer !== undefined) {
      window.clearTimeout(entry.startupShowTimer);
      entry.startupShowTimer = undefined;
    }
    if (entry.startupTickTimer !== undefined) {
      window.clearInterval(entry.startupTickTimer);
      entry.startupTickTimer = undefined;
    }
    if (entry.startupIndicator) {
      entry.startupIndicator.remove();
      entry.startupIndicator = undefined;
    }
  }

  /**
   * Reports the tab's measured size to the host, once, after it has stopped moving.
   *
   * The host holds the process until this arrives, so the number has to be the height the
   * terminal keeps — not the one it has for the two frames before the status line appears. Every
   * fit restarts the timer; the first quiet moment wins. The host starts the process anyway after
   * two seconds, so a dropped report costs a resize, not a dead tab.
   */
  private scheduleReadyReport(id: string, entry: TerminalEntry): void {
    if (entry.readySent) {
      return;
    }
    if (entry.readyTimer !== undefined) {
      window.clearTimeout(entry.readyTimer);
    }
    entry.readyTimer = window.setTimeout(() => {
      entry.readyTimer = undefined;
      entry.readySent = true;
      this.postMessage({
        type: 'terminalReady',
        id,
        cols: entry.terminal.cols,
        rows: entry.terminal.rows
      });
    }, WebviewContext.READY_SETTLE_MS);
  }

  /**
   * Wakes a restored tab whose process was never started.
   *
   * `terminalReady` is sent once per tab, so a tab restored cold has already spent its one report
   * and could never ask for a process. Clearing `readySent` lets it report again, which is what
   * the host waits for before spawning — the size still reaches the CLI before its first frame.
   */
  startRestoredTerminal(id: string): void {
    const entry = this.state.get(id);
    if (!entry) {
      return;
    }
    entry.readySent = false;
    this.startStartupIndicator(entry, entry.name ?? '');
    entry.fitAddon.fit();
    this.scheduleReadyReport(id, entry);
  }

  switchToTerminal(id: string, focus = true): void {
    const active = this.state.get(id);
    if (!active) {
      // Hiding every wrapper for an id nobody has would blank the panel with no way back but
      // the next switchTab. A stale id — a switch racing a close — costs a warning, nothing else.
      console.warn(`[webview] switchTab to unknown terminal ${id}`);
      return;
    }

    this.state.forEach((t, tid) => {
      t.element.style.display = tid === id ? 'block' : 'none';
      // A tab can still be in its measuring pass, where the wrapper is hidden but laid out.
      // Without this the freshly activated terminal would have `display: block` and stay
      // invisible until the next thing happened to clear it.
      t.element.style.visibility = '';
    });

    this.state.setActiveId(id);
    this.statusLine.setActive(id);

    // Double RAF ensures browser has completed layout after display change
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        this.fitTerminal(id, { report: true, focus });
      });
    });
  }

  removeTerminal(id: string): void {
    const t = this.state.get(id);
    if (t) {
      // A tab can be closed while it is still starting; its timers would otherwise keep ticking
      // against an element that is already gone — and a pending ready report would tell the host
      // the size of a terminal it has already torn down.
      this.clearStartupIndicator(t);
      if (t.readyTimer !== undefined) {
        window.clearTimeout(t.readyTimer);
        t.readyTimer = undefined;
      }
      if (t.resizeTimer !== undefined) {
        window.clearTimeout(t.resizeTimer);
        t.resizeTimer = undefined;
      }
      t.terminal.dispose();
      t.element.remove();
      this.state.delete(id);
    } else {
      console.warn(`[webview] removeTab for unknown terminal ${id}`);
    }
    if (this.state.getActiveId() === id) {
      this.state.setActiveId(null);
    }
    this.statusLine.remove(id);
  }

  setTabNotification(id: string, show: boolean): void {
    const tab = this.tabBar.querySelector(`.tab[data-id="${CSS.escape(id)}"]`);
    // Not a warning: a tab in another group has no element in this bar, and that is the
    // normal case — the group tab carries its pill instead.
    if (!tab) return;

    let pill = tab.querySelector('.notification-pill');
    if (show && !pill) {
      pill = document.createElement('span');
      pill.className = 'notification-pill';
      tab.appendChild(pill);
    } else if (!show && pill) {
      pill.remove();
    }
  }
}

// Entry point
(function () {
  try {
    const ctx = new WebviewContext();
    ctx.initialize();
  } catch (error) {
    console.error('Failed to initialize webview:', error);
  }
})();
