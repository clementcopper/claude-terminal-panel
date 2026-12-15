/**
 * A Codex tab's status row: context, model and limits out of Codex's own session file.
 *
 * Bundles src/codexStatus.ts (no `vscode` in it) and drives `tick()` against files in the format
 * Codex 0.177.4 writes, with the `lsof` lookup replaced. Checks the last request against the total,
 * a line cut in half, a paid plan's two windows against Free's 30 days, a subagent's thread in the
 * same process, and `/new` inside the tab. Red without the module: there was no row at all.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { check, finish } = require('./lib');

const ROOT = path.resolve(__dirname, '..', '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-codex-status-'));
const bundle = path.join(scratch, 'codexStatus.js');
execFileSync(
  path.join(ROOT, 'node_modules', '.bin', 'esbuild'),
  [
    path.join(ROOT, 'src', 'codexStatus.ts'),
    '--bundle',
    '--platform=node',
    '--format=cjs',
    `--outfile=${bundle}`
  ],
  { stdio: 'pipe' }
);
const { CodexStatusWatcher, parseOpenFiles } = require(bundle);

const A = '01a278fa-b0e0-7740-8beb-152d129f5089';
const SUB = '01a27901-0000-7740-8beb-152d129f5089';
const B = '01a27902-14c1-7430-8cf4-b2677f7d75dd';
const at = '2026-12-15T09:15:47.152Z';
const line = (type, payload) => JSON.stringify({ timestamp: at, type, payload }) + '\n';
const meta = (id, source = 'user') =>
  line('session_meta', {
    session_id: id,
    cwd: `${os.homedir()}/p`,
    source: 'cli',
    thread_source: source,
    base_instructions: { text: 'ä'.repeat(5000) }
  });
const turn = (model, effort) => line('turn_context', { cwd: `${os.homedir()}/p`, model, effort });
const started = () => line('event_msg', { type: 'task_started', model_context_window: 258400 });
const used = (last, total, primary, secondary = null) =>
  line('event_msg', {
    type: 'token_count',
    info: {
      total_token_usage: { total_tokens: total },
      last_token_usage: { input_tokens: last - 70, output_tokens: 70, total_tokens: last },
      model_context_window: 258400
    },
    rate_limits: { limit_id: 'codex', primary, secondary }
  });
const month = { used_percent: 3, window_minutes: 43200, resets_at: 1799916605 };
const fiveHours = { used_percent: 12, window_minutes: 300, resets_at: 1797340000 };
const week = { used_percent: 40, window_minutes: 10080, resets_at: 1797800000 };
const now = new Date();
const two = (n) => String(n).padStart(2, '0');
const day = path.join(
  scratch,
  'sessions',
  String(now.getFullYear()),
  two(now.getMonth() + 1),
  two(now.getDate())
);
fs.mkdirSync(day, { recursive: true });
const rollout = (id) => path.join(day, `rollout-2026-12-15T10-13-45-${id}.jsonl`);

(async () => {
  check(
    'lsof: the lock names the thread, the file joins it',
    [
      ...parseOpenFiles(
        `p1\nn/u/.codex/thread-writer-locks/${A}.lock\nn/u/.codex/thread-writer-locks/${B}.lock\nn/u/.codex/sessions/2026/12/15/rollout-2026-12-15T10-13-45-${A}.jsonl\nn/dev/ttys001`
      )
    ],
    [
      [A, `/u/.codex/sessions/2026/12/15/rollout-2026-12-15T10-13-45-${A}.jsonl`],
      [B, undefined]
    ]
  );

  let open = new Map([[A, undefined]]);
  let last;
  let asked = 0;
  const watcher = new CodexStatusWatcher(
    (_id, snapshot) => (last = snapshot),
    () => {
      asked += 1;
      return Promise.resolve(open);
    },
    scratch
  );
  const locks = path.join(scratch, 'thread-writer-locks');
  fs.mkdirSync(locks);
  /** Codex's side: which threads the process holds, lock files and all. */
  const holds = (entries) => {
    open = new Map(entries);
    for (const name of fs.readdirSync(locks)) fs.unlinkSync(path.join(locks, name));
    for (const id of open.keys()) fs.writeFileSync(path.join(locks, `${id}.lock`), '');
  };
  const tick = () => watcher.tick();
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  holds([[A, undefined]]);
  watcher.track('t1', 1, `${os.homedir()}/p`);
  check('fresh tab: directory, no ring yet', [last.cwd, last.totalTokens], ['~/p', 0]);

  fs.writeFileSync(
    rollout(A),
    meta(A) + started() + turn('gpt-6-luna', 'high') + used(20164, 79491, month)
  );
  // Not told by lsof: the file is found by the thread's name
  await tick();
  check(
    'the last request counts, not the session total',
    [
      last.model,
      last.effort,
      last.usedTokens,
      last.totalTokens,
      Math.round(last.usedPercent * 10) / 10
    ],
    ['gpt-6-luna', 'high', 20164, 258400, 7.8]
  );
  check(
    'Free: one 30-day window, named as such',
    [last.sessionPercent, last.weekPercent, last.weekLabel, /^Jan \d+$/.test(last.weekResetsAt)],
    [undefined, 3, 'Month', true]
  );

  const next = used(50000, 130000, fiveHours, week);
  fs.appendFileSync(rollout(A), next.slice(0, 90));
  await tick();
  check('half a line changes nothing', last.usedTokens, 20164);
  fs.appendFileSync(rollout(A), next.slice(90));
  await tick();
  check(
    'completed line; paid plan: session and week',
    [last.usedTokens, last.stepIndex, last.sessionPercent, last.weekPercent, last.weekLabel],
    [50000, 1, 12, 40, undefined]
  );

  fs.writeFileSync(rollout(SUB), meta(SUB, 'subagent') + used(999, 999, month));
  holds([
    [A, rollout(A)],
    [SUB, rollout(SUB)]
  ]);
  await tick();
  check("a subagent's thread does not take the row", last.usedTokens, 50000);

  // `/clear`: the old thread stays open, the new one has no file until the next prompt
  holds([
    [A, rollout(A)],
    [B, undefined]
  ]);
  await tick();
  check('a thread without a file waits a moment', last.usedTokens, 50000);
  await wait(1600);
  await tick();
  check(
    '/clear: context back to zero, model and limits stay',
    [last.usedTokens, last.totalTokens, last.model, last.weekPercent],
    [0, 258400, 'gpt-6-luna', 40]
  );
  fs.writeFileSync(
    rollout(B),
    meta(B) + started() + turn('gpt-6-luna', 'low') + used(12462, 12462, week)
  );
  await tick();
  check('the new session fills the row', [last.usedTokens, last.effort], [12462, 'low']);

  const before = asked;
  for (let i = 0; i < 5; i++) await tick();
  check('nothing new among the locks: the process is not asked', asked - before, 0);

  watcher.forget('t1');
  check(
    'closed tab: nothing kept, no timer',
    [watcher.get('t1'), watcher.timer],
    [undefined, undefined]
  );
  fs.rmSync(scratch, { recursive: true, force: true });
  finish('codex status');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
