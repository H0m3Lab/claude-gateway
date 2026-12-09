// Child failure test (Antigravity weekly audit 2026-12-09): if `claude` exits before reading a large prompt, writing
// the prompt to its stdin fails with EPIPE. Without an 'error' listener on stdin that is an uncaught exception and the
// whole gateway (shared by every app) stops. And a `claude` that cannot be started at all must still answer the call.
// Starts the real server.js with fake `claude` programs. Run it in a throwaway container:
//   docker run --rm -v "$PWD:/src:ro" node:22-slim node /src/tests/child-fails.js
'use strict';
const { spawn } = require('child_process'), fs = require('fs'), path = require('path'), os = require('os');

const SRC = path.join(__dirname, '..', 'server.js');
const KEY = 'k'.repeat(40), URL = 'http://127.0.0.1:8765';
let pass = 0, fail = 0;
const check = (name, ok, extra) => { if (ok) pass++; else { fail++; console.log('FAIL:', name, extra === undefined ? '' : extra); } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

fs.mkdirSync('/app/jobs', { recursive: true }); fs.mkdirSync('/app/seed', { recursive: true });
fs.writeFileSync('/app/jobs/test.md', 'test job\n');
// A claude that quits at once without reading its input (as on a login or model error).
const quits = fs.mkdtempSync(path.join(os.tmpdir(), 'quits-'));
fs.writeFileSync(path.join(quits, 'claude'), '#!/bin/sh\necho "not logged in" >&2\nexit 1\n', { mode: 0o755 });
// No claude at all on PATH (spawn fails with ENOENT).
const none = fs.mkdtempSync(path.join(os.tmpdir(), 'none-'));

function startServer(bin) {
  const env = { ...process.env, PATH: bin + ':/usr/local/bin:/usr/bin:/bin', HOME: '/data/home', GATEWAY_KEY: KEY,
    CLAUDE_TIMEOUT_MS: '20000' };
  const p = spawn(process.execPath, [SRC], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', () => {}); p.stderr.on('data', () => {});
  return p;
}
async function waitUp() {
  for (let i = 0; i < 50; i++) { try { await fetch(URL + '/health'); return; } catch (_) { await sleep(100); } }
  throw new Error('server did not start');
}
const ask = (input) => fetch(URL + '/ask', { method: 'POST',
  headers: { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' },
  body: JSON.stringify({ job: 'test', input }) });
const withTimeout = (p, ms) => Promise.race([p, sleep(ms).then(() => 'timeout')]);

(async () => {
  // 1. Child quits before reading 1.5 MB: the server must answer and keep running.
  let s = startServer(quits);
  await waitUp();
  for (let i = 0; i < 5; i++) {
    const r = await withTimeout(ask('x'.repeat(1500 * 1024)).then(r => r.status).catch(e => 'error ' + e.cause?.code), 15000);
    check(`large prompt to a child that quit, round ${i + 1}: answered`, typeof r === 'number', r);
  }
  check('gateway still running after the children quit', s.exitCode === null, 'exit code ' + s.exitCode);
  check('health still answers', await fetch(URL + '/health').then(r => r.ok).catch(() => false));
  s.kill(); await sleep(300);

  // 2. claude missing: the call must be answered quickly (not hang until the timeout), the next one too.
  s = startServer(none);
  await waitUp();
  const t0 = Date.now();
  const r1 = await withTimeout(ask('hello').then(r => r.status).catch(() => 'error'), 10000);
  check('missing claude: answered within 10 s', typeof r1 === 'number', r1);
  const r2 = await withTimeout(ask('again').then(r => r.status).catch(() => 'error'), 10000);
  check('missing claude: the queue keeps moving', typeof r2 === 'number', r2);
  check('missing claude: quick', Date.now() - t0 < 10000);
  s.kill();

  console.log(fail ? `${fail} FAILED, ${pass} passed` : `ALL ${pass} PASSED`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log('ERROR', e); process.exit(1); });
