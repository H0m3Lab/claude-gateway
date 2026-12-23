// Text in and out (Codex + Antigravity reviews 2026-12-22): an answer keeps its accented letters however the output is cut up,
// input that is not text is refused, a file that is no usable job is not listed, and pruning the history leaves other
// files alone. Starts the real server.js with a fake `claude`. Run it in a throwaway container:
//   docker run --rm -v "$PWD:/src:ro" node:22-slim node /src/tests/text.js
'use strict';
const { spawn } = require('child_process'), fs = require('fs'), path = require('path'), os = require('os');

const SRC = path.join(__dirname, '..', 'server.js');
const KEY = 'k'.repeat(40), URL = 'http://127.0.0.1:8765';
let pass = 0, fail = 0;
const check = (name, ok, extra) => { if (ok) pass++; else { fail++; console.log('FAIL:', name, extra === undefined ? '' : extra); } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

fs.mkdirSync('/app/jobs', { recursive: true }); fs.mkdirSync('/app/seed', { recursive: true });
fs.writeFileSync('/app/jobs/test.md', 'test job\n');
fs.writeFileSync('/app/jobs/Bad_Name.md', 'x\n');
// A claude that writes its answer one byte at a time, so every accented letter is cut in two.
const ANSWER = 'caf\u00e9 \u20ac \ud83d\ude00 fin';
const slow = fs.mkdtempSync(path.join(os.tmpdir(), 'slow-'));
fs.writeFileSync(path.join(slow, 'claude'), `#!/usr/bin/env node
const b = Buffer.from(JSON.stringify({ result: ${JSON.stringify(ANSWER)}, is_error: false }));
process.stdin.resume(); let i = 0;
const next = () => i < b.length ? process.stdout.write(b.subarray(i, ++i), () => setTimeout(next, 3)) : process.exit(0);
next();
`, { mode: 0o755 });

function startServer(bin) {
  const env = { ...process.env, PATH: bin + ':/usr/local/bin:/usr/bin:/bin', HOME: '/data/home', GATEWAY_KEY: KEY,
    KEEP_HISTORY: '1' };
  const p = spawn(process.execPath, [SRC], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', () => {}); p.stderr.on('data', () => {});
  return p;
}
async function waitUp() {
  for (let i = 0; i < 50; i++) { try { await fetch(URL + '/health'); return; } catch (_) { await sleep(100); } }
  throw new Error('server did not start');
}
const ask = (input, job = 'test') => fetch(URL + '/ask', { method: 'POST',
  headers: { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' },
  body: JSON.stringify({ job, input }) });

(async () => {
  const s = startServer(slow);
  await waitUp();
  const hist = '/data/history/test';
  fs.mkdirSync(hist, { recursive: true }); fs.writeFileSync(hist + '/000-notes.txt', 'mine');
  for (let i = 0; i < 2; i++) {
    const a = await ask('hi').then(r => r.json());
    check('an answer cut inside its letters comes back whole', a.ok && a.text === ANSWER, a);
  }
  const left = fs.readdirSync(hist);
  check('history: 1 answer kept, the other file untouched', left.length === 2 && left.includes('000-notes.txt'), left);
  for (const bad of [{ message: 'hello' }, ['a'], 5, true]) {
    const r = await ask(bad);
    check('input that is not text is refused: ' + JSON.stringify(bad), r.status === 400 && /must be text/.test((await r.json()).error));
  }
  check('no input at all still works', (await ask(undefined)).status === 200);
  const h = await fetch(URL + '/health').then(r => r.json());
  check('a file that cannot be called is not listed', JSON.stringify(h.jobs) === '["test"]', h.jobs);
  check('and calling it is refused', (await ask('x', 'Bad_Name')).status === 400);
  s.kill();
  console.log(fail ? `${fail} FAILED, ${pass} passed` : `ALL ${pass} PASSED`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log('ERROR', e); process.exit(1); });
