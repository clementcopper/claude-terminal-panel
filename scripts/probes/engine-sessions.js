/**
 * Every CLI starts, restarts, resumes and continues with its own command line, and a stored
 * layout brings a Codex group back as Codex.
 *
 * Bundles the provider with `vscode` and `node-pty` aliased to recorders, so no CLI starts. The
 * spawn record sits on `globalThis` because the alias target is bundled separately from this file.
 * Red on the provider before Codex: the stored Codex group was dropped as corrupt, and a Claude
 * tab opened in its place.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { check, finish } = require('./lib');

const ROOT = path.resolve(__dirname, '..', '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-engine-sessions-'));
process.env.TMPDIR = scratch;

globalThis.__spawns = [];
globalThis.__told = [];
// The command is an absolute path, so `resolveCommand` passes it through on any machine
globalThis.__settings = {
  command: '/fake/claude',
  opencodeCommand: '/fake/opencode',
  codexCommand: '/fake/codex'
};

const vscodeStub = path.join(scratch, 'vscode.js');
fs.writeFileSync(
  vscodeStub,
  `const on = () => ({ dispose() {} });
module.exports = {
  ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
  TabInputText: class {},
  Uri: { joinPath: (base, ...rest) => ({ fsPath: [base.fsPath, ...rest].join('/') }), file: (p) => ({ fsPath: p }) },
  workspace: {
    workspaceFolders: undefined,
    getConfiguration: () => ({ get: (key, fallback) => globalThis.__settings[key] ?? fallback })
  },
  window: {
    activeColorTheme: { kind: 2 },
    tabGroups: { activeTabGroup: {}, onDidChangeTabs: on, onDidChangeTabGroups: on },
    onDidChangeActiveColorTheme: on,
    onDidChangeActiveTextEditor: on,
    onDidChangeTextEditorSelection: on,
    createOutputChannel: () => ({ appendLine() {}, dispose() {} }),
    showWarningMessage: async () => undefined,
    showInformationMessage: async (text) => void globalThis.__told.push(text)
  }
};`
);
const ptyStub = path.join(scratch, 'node-pty.js');
fs.writeFileSync(
  ptyStub,
  `module.exports = { spawn(file, args) {
  const pty = { pid: 1, onData: () => ({ dispose() {} }), onExit: (cb) => { pty.exit = cb; }, write() {}, resize() {}, kill() {} };
  globalThis.__spawns.push({ file, args, pty });
  return pty;
} };`
);

const bundle = path.join(scratch, 'provider.js');
execFileSync(
  path.join(ROOT, 'node_modules', '.bin', 'esbuild'),
  [
    path.join(ROOT, 'src', 'ClaudeTerminalViewProvider.ts'),
    '--bundle',
    '--platform=node',
    '--format=cjs',
    `--alias:vscode=${vscodeStub}`,
    `--alias:node-pty=${ptyStub}`,
    `--outfile=${bundle}`
  ],
  { stdio: 'pipe' }
);
const { ClaudeTerminalViewProvider } = require(bundle);

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
// Without the `--settings` pair: the status line producer is not what is under test
const line = ({ file, args }) =>
  [
    path.basename(file),
    ...args.filter((a, i) => a !== '--settings' && args[i - 1] !== '--settings')
  ].join(' ');
const lastSpawn = () =>
  globalThis.__spawns.length > 0
    ? line(globalThis.__spawns[globalThis.__spawns.length - 1])
    : 'none';

/** A provider restored from a stored layout with one group of this engine, its tab running. */
async function open(engine) {
  const layout = {
    version: 1,
    activeGroupIndex: 0,
    groups: [{ name: 'p', cwd: scratch, engine, terminalCount: 1, activeTerminalIndex: 0 }]
  };
  const provider = new ClaudeTerminalViewProvider(
    { fsPath: ROOT },
    { get: () => layout, update: async () => undefined }
  );
  // The webview's part: every new element reports its size, which is what lets the process start
  provider.postMessage = (message) => {
    if (message.type === 'createTab') {
      setTimeout(() => provider.handleTerminalReady(message.id, 80, 24), 5);
    }
  };
  provider.handleReady(80, 24);
  await settle();
  return provider;
}

(async () => {
  const expected = {
    claude: ['claude', 'claude --resume', 'claude --continue'],
    codex: ['codex --no-daemon', 'codex --no-daemon resume', 'codex --no-daemon resume --last'],
    // No start flag for earlier work: both commands stay a plain restart
    opencode: ['opencode', 'opencode', 'opencode']
  };
  for (const [engine, lines] of Object.entries(expected)) {
    globalThis.__spawns.length = 0;
    globalThis.__told.length = 0;
    const provider = await open(engine);
    const seen = [lastSpawn()];
    provider.resumeActiveTerminal();
    seen.push(lastSpawn());
    provider.continueActiveTerminal();
    seen.push(lastSpawn());
    check(`${engine}: restored, resumed, continued`, seen, lines);

    const before = globalThis.__spawns.length;
    await provider.createTerminalWithSessionFlag('resume');
    await settle();
    if (engine === 'opencode') {
      check(
        'opencode: a new resume tab is refused, with a message',
        [globalThis.__spawns.length - before, globalThis.__told.length],
        [0, 1]
      );
    } else {
      check(`${engine}: a new tab on the session list`, lastSpawn(), lines[1]);
      // Claude's cancelled picker exits with 1 and the tab goes on with a plain session. Codex
      // leaves its own with 0 or opens a new session itself, so a 1 there is a real crash.
      const started = globalThis.__spawns.length;
      globalThis.__spawns[started - 1].pty.exit({ exitCode: 1 });
      await new Promise((resolve) => setTimeout(resolve, 600));
      if (engine === 'claude') {
        check('claude: picker cancelled, plain session', lastSpawn(), lines[0]);
      } else {
        check(`${engine}: exit 1 starts nothing by itself`, globalThis.__spawns.length, started);
      }
    }
  }
  fs.rmSync(scratch, { recursive: true, force: true });
  finish('engine-sessions');
  process.exit(0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
