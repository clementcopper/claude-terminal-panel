import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { StatusLineSnapshot } from './types';

/**
 * The status row of a Codex tab.
 *
 * Codex has no status line command to hand its numbers to, but it appends every model request's
 * usage, the context window and the account's limits to the session file it writes anyway
 * (`~/.codex/sessions/…/rollout-<time>-<thread>.jsonl`). This reads them from there.
 *
 * Deliberately apart from `StatusLineWatcher`: that one shares rate limits across every tab and
 * remembers a snapshot per directory, and both would mix OpenAI's numbers into Claude's rings.
 */

/** How often the session file is looked at; a request takes seconds, so this reads as live. */
const READ_EVERY_MS = 1000;
/**
 * How often the process is asked what it has open. One `lsof` costs about 130 ms, so it runs when
 * the folder of Codex's lock files changes (a start, `/new`, `/clear`, `/resume`, a subagent);
 * until a thread is known it is asked again soon, after that only as a safety net.
 */
const LOCATE_UNKNOWN_MS = 2000;
const LOCATE_KNOWN_MS = 30_000;
/**
 * `/clear` opens a thread whose file only comes with the next prompt. A subagent's comes at once,
 * so a thread without a file for this long is the person's new, empty session.
 */
const EMPTY_AFTER_MS = 1500;
const CHUNK_BYTES = 1 << 20;

const DAY_MIN = 24 * 60;

/** What one process has open: the threads it writes, and their files where they exist yet. */
export type OpenThreads = Map<string, string | undefined>;

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const LOCK_RE = new RegExp(`/thread-writer-locks/(${UUID})\\.lock$`);
const ROLLOUT_RE = new RegExp(`/rollout-[^/]*-(${UUID})\\.jsonl$`);

/** The lock exists from the first second, the session file only from the first prompt on. */
export function parseOpenFiles(lsof: string): OpenThreads {
  const threads: OpenThreads = new Map();
  for (const line of lsof.split('\n')) {
    if (!line.startsWith('n')) continue;
    const file = line.slice(1);
    const lock = LOCK_RE.exec(file);
    if (lock && !threads.has(lock[1])) threads.set(lock[1], undefined);
    const rollout = ROLLOUT_RE.exec(file);
    if (rollout) threads.set(rollout[1], file);
  }
  return threads;
}

function locateWithLsof(pid: number): Promise<OpenThreads | undefined> {
  return new Promise((resolve) => {
    execFile(
      process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof',
      ['-a', '-p', String(pid), '-Fn'],
      { timeout: 5000, maxBuffer: 4 << 20 },
      // lsof exits 1 for a file it could not stat and still lists the rest
      (_error, stdout) => {
        resolve(stdout.length > 0 ? parseOpenFiles(stdout) : undefined);
      }
    );
  });
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function collapseHome(dir: string): string {
  const home = os.homedir();
  if (dir === home) return '~';
  return dir.startsWith(home + path.sep) ? `~${dir.slice(home.length)}` : dir;
}

function formatReset(epochSeconds: number, withDate: boolean): string {
  const at = new Date(epochSeconds * 1000);
  return withDate
    ? at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    : at
        .toLocaleString('en-US', {
          weekday: 'short',
          hour: 'numeric',
          minute: '2-digit',
          hour12: true
        })
        .replace(',', '');
}

/** One session file, read line by line into the latest numbers. */
export class CodexSession {
  private model = '';
  private effort: string | undefined;
  private cwd: string | undefined;
  private usedTokens = 0;
  private totalTokens = 0;
  private updatedAtMs = 0;
  /** Requests of the running turn, for the ring's tooltip. */
  private requests = 0;
  private limits: Partial<StatusLineSnapshot> = {};

  /** Returns whether the line changed anything the row shows. */
  feed(line: string): boolean {
    // Most of the file is conversation. The type sits at the head of a record, so a look at its
    // start saves parsing megabytes of output.
    if (!/"(session_meta|turn_context|task_started|token_count)"/.test(line.slice(0, 300))) {
      return false;
    }
    let entry: Record<string, unknown> | undefined;
    try {
      entry = record(JSON.parse(line));
    } catch {
      return false;
    }
    const payload = record(entry?.payload);
    if (!entry || !payload) return false;

    if (entry.type === 'session_meta') {
      this.cwd = str(payload.cwd) ?? this.cwd;
      return true;
    }
    if (entry.type === 'turn_context') {
      this.model = str(payload.model) ?? this.model;
      this.effort = str(payload.effort);
      this.cwd = str(payload.cwd) ?? this.cwd;
      return true;
    }
    if (entry.type !== 'event_msg') return false;
    if (payload.type === 'task_started') {
      this.requests = 0;
      this.totalTokens = num(payload.model_context_window) ?? this.totalTokens;
      return true;
    }
    if (payload.type !== 'token_count') return false;

    const info = record(payload.info);
    // The last request, not the total: that one adds up every request of the session
    const last = num(record(info?.last_token_usage)?.total_tokens);
    if (last !== undefined) {
      this.usedTokens = last;
      this.requests += 1;
    }
    this.totalTokens = num(info?.model_context_window) ?? this.totalTokens;
    const at = Date.parse(str(entry.timestamp) ?? '');
    if (!Number.isNaN(at)) this.updatedAtMs = at;
    this.readLimits(record(payload.rate_limits));
    return true;
  }

  /**
   * Codex names its windows `primary` and `secondary`; which is which depends on the plan (five
   * hours and a week on a paid one, a single 30-day window on Free), so the length decides.
   */
  private readLimits(rateLimits: Record<string, unknown> | undefined): void {
    if (!rateLimits) return;
    const limits: Partial<StatusLineSnapshot> = {};
    for (const window of [record(rateLimits.primary), record(rateLimits.secondary)]) {
      const percent = num(window?.used_percent);
      const minutes = num(window?.window_minutes);
      if (!window || percent === undefined || minutes === undefined) continue;
      const resetsAt = num(window.resets_at);
      if (minutes <= DAY_MIN) {
        limits.sessionPercent = percent;
        limits.sessionResetsAt = resetsAt;
      } else {
        const monthly = minutes > 14 * DAY_MIN;
        limits.weekPercent = percent;
        limits.weekResetsAt = resetsAt === undefined ? undefined : formatReset(resetsAt, monthly);
        limits.weekLabel = monthly ? 'Month' : undefined;
      }
    }
    this.limits = limits;
  }

  /** The row before the first request of a session: what the account and the tab already say. */
  carryOver(previous: StatusLineSnapshot): void {
    this.model = previous.model;
    this.effort = previous.effort;
    this.totalTokens = previous.totalTokens;
    this.limits = {
      sessionPercent: previous.sessionPercent,
      sessionResetsAt: previous.sessionResetsAt,
      weekPercent: previous.weekPercent,
      weekResetsAt: previous.weekResetsAt,
      weekLabel: previous.weekLabel
    };
  }

  snapshot(fallbackCwd: string): StatusLineSnapshot {
    const atMs = this.updatedAtMs || Date.now();
    return {
      model: this.model,
      effort: this.effort,
      cwd: collapseHome(this.cwd ?? fallbackCwd),
      usedTokens: this.usedTokens,
      totalTokens: this.totalTokens,
      usedPercent: this.totalTokens > 0 ? (this.usedTokens / this.totalTokens) * 100 : 0,
      ...this.limits,
      ...(this.requests > 0 ? { stepIndex: this.requests - 1, liveAt: atMs } : {}),
      updatedAt: atMs / 1000
    };
  }
}

interface Thread {
  file?: string;
  appearedAt: number;
  /** Known once the file's first line has been read. */
  isSubagent?: boolean;
}

interface Tab {
  pid: number;
  cwd: string;
  session: CodexSession;
  threads: Map<string, Thread>;
  /** The thread the row shows. */
  current?: string;
  offset: number;
  nextLocateAt: number;
  snapshot?: StatusLineSnapshot;
}

export class CodexStatusWatcher {
  private readonly tabs = new Map<string, Tab>();
  private timer: NodeJS.Timeout | undefined;
  private ticking = false;
  private lockListing = '';

  constructor(
    private readonly onSnapshot: (terminalId: string, snapshot: StatusLineSnapshot) => void,
    private readonly locate: (pid: number) => Promise<OpenThreads | undefined> = locateWithLsof,
    private readonly codexHome = process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex')
  ) {}

  /** Called right after a Codex tab's process is spawned. */
  track(terminalId: string, pid: number, cwd: string): void {
    const tab: Tab = {
      pid,
      cwd,
      session: new CodexSession(),
      threads: new Map(),
      offset: 0,
      nextLocateAt: 0
    };
    this.tabs.set(terminalId, tab);
    this.emit(terminalId, tab);
    this.timer ??= setInterval(() => void this.tick(), READ_EVERY_MS);
    this.timer.unref();
  }

  /** The process is gone or being replaced. */
  forget(terminalId: string): void {
    this.tabs.delete(terminalId);
    if (this.tabs.size === 0) this.dispose();
  }

  get(terminalId: string): StatusLineSnapshot | undefined {
    return this.tabs.get(terminalId)?.snapshot;
  }

  dispose(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.tabs.clear();
  }

  async tick(): Promise<void> {
    // A slow disk or lsof must not stack up reads of the same file
    if (this.ticking) return;
    this.ticking = true;
    try {
      const listing = (await listDir(path.join(this.codexHome, 'thread-writer-locks'))).join();
      const changed = listing !== this.lockListing;
      this.lockListing = listing;
      for (const [terminalId, tab] of [...this.tabs]) {
        if (changed || Date.now() >= tab.nextLocateAt) await this.refreshThreads(tab);
        await this.findFiles(tab);
        const next = await pickThread(tab);
        // Replaced or closed while lsof ran
        if (this.tabs.get(terminalId) !== tab) continue;
        if (next !== undefined && next !== tab.current) this.switchTo(terminalId, tab, next);
        if (await this.read(tab)) this.emit(terminalId, tab);
      }
    } finally {
      this.ticking = false;
    }
  }

  private emit(terminalId: string, tab: Tab): void {
    if (this.tabs.get(terminalId) !== tab) return;
    tab.snapshot = tab.session.snapshot(tab.cwd);
    this.onSnapshot(terminalId, tab.snapshot);
  }

  private async refreshThreads(tab: Tab): Promise<void> {
    const open = await this.locate(tab.pid);
    if (open) {
      for (const id of tab.threads.keys()) if (!open.has(id)) tab.threads.delete(id);
      for (const [id, file] of open) {
        const known = tab.threads.get(id);
        if (known) known.file ??= file;
        else tab.threads.set(id, { file, appearedAt: Date.now() });
      }
    }
    tab.nextLocateAt = Date.now() + (tab.threads.size > 0 ? LOCATE_KNOWN_MS : LOCATE_UNKNOWN_MS);
  }

  /** A new thread's file sits in the folder of the day it was opened, named after the thread. */
  private async findFiles(tab: Tab): Promise<void> {
    for (const [id, thread] of tab.threads) {
      if (thread.file !== undefined) continue;
      const day = new Date(thread.appearedAt);
      const folder = path.join(
        this.codexHome,
        'sessions',
        String(day.getFullYear()),
        String(day.getMonth() + 1).padStart(2, '0'),
        String(day.getDate()).padStart(2, '0')
      );
      const name = (await listDir(folder)).find((entry) => entry.endsWith(`-${id}.jsonl`));
      if (name) thread.file = path.join(folder, name);
    }
  }

  private switchTo(terminalId: string, tab: Tab, next: string): void {
    const previous = tab.current === undefined ? undefined : tab.snapshot;
    tab.current = next;
    tab.offset = 0;
    tab.session = new CodexSession();
    if (previous) tab.session.carryOver(previous);
    this.emit(terminalId, tab);
  }

  /** Reads what was appended since the last time, up to the last complete line. */
  private async read(tab: Tab): Promise<boolean> {
    const { session } = tab;
    const file = tab.current === undefined ? undefined : tab.threads.get(tab.current)?.file;
    if (!file) return false;
    let changed = false;
    let handle: fs.promises.FileHandle | undefined;
    try {
      handle = await fs.promises.open(file, 'r');
      const { size } = await handle.stat();
      let rest = Buffer.alloc(0);
      let position = tab.offset;
      while (position < size) {
        const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, size - position));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
        if (bytesRead === 0) break;
        position += bytesRead;
        const data = Buffer.concat([rest, chunk.subarray(0, bytesRead)]);
        const end = data.lastIndexOf(0x0a) + 1;
        for (const line of data.subarray(0, end).toString('utf8').split('\n')) {
          if (line.length > 0 && session.feed(line)) changed = true;
        }
        rest = data.subarray(end);
      }
      // A half-written line is read again whole; offsets count bytes, never characters
      tab.offset = position - rest.length;
    } catch {
      // Not there yet, or archived: the next look finds the thread again
    } finally {
      await handle?.close();
    }
    return changed;
  }
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await fs.promises.readdir(dir);
  } catch {
    return [];
  }
}

/**
 * The person's own thread with the latest sign of life. Codex keeps the old one open after
 * `/clear`, and subagents run in the same process with threads of their own.
 */
async function pickThread(tab: Tab): Promise<string | undefined> {
  let best: string | undefined;
  let bestAt = -1;
  for (const [id, thread] of tab.threads) {
    let at = thread.appearedAt;
    if (thread.file === undefined) {
      if (Date.now() - thread.appearedAt < EMPTY_AFTER_MS) continue;
    } else {
      thread.isSubagent ??= await isSubagentFile(thread.file);
      if (thread.isSubagent) continue;
      try {
        at = Math.max(at, (await fs.promises.stat(thread.file)).mtimeMs);
      } catch {
        // Archived meanwhile; its appearance still counts
      }
    }
    if (at >= bestAt) {
      best = id;
      bestAt = at;
    }
  }
  return best;
}

async function isSubagentFile(file: string): Promise<boolean> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(file, 'r');
    // The first line carries the base instructions too, so it is long; the field sits before them
    // or after, hence the generous read and no JSON.parse of a cut line.
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(1 << 17), 0, 1 << 17, 0);
    const first = buffer.subarray(0, bytesRead).toString('utf8').split('\n', 1)[0];
    const source = /"thread_source":"([^"]+)"/.exec(first);
    return source !== null && source[1] !== 'user';
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}
