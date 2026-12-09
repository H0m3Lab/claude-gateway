// Queue limit test: one key holder must not be able to queue jobs without end (each waiting job keeps its body,
// up to 2 MB, in memory). Starts the real server.js with a fake `claude` that hangs for "SLOW" inputs, fills the
// queue, and checks that the calls over the limit get 429 at once while normal use still works.
// Needs to create /app/jobs, /app/seed and /data, so run it in a throwaway container:
//   docker run --rm -v "$PWD:/src:ro" node:22-slim node /src/tests/queue-limit.js
'use strict';
const { spawn } = require('child_process'), fs = require('fs'), path = require('path'), os = require('os');

const SRC = path.join(__dirname, '..', 'server.js');
const KEY = 'k'.repeat(40), URL = 'http://127.0.0.1:8765';
let pass = 0, fail = 0;
const check = (name, ok, extra) => { if (ok) pass++; else { fail++; console.log('FAIL:', name, extra === undefined ? '' : extra); } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// --- Fake world: a job file, an empty seed folder, and a fake claude on PATH
fs.mkdirSync('/app/jobs', { recursive: true }); fs.mkdirSync('/app/seed', { recursive: true });
fs.writeFileSync('/app/jobs/test.md', 'test job\n');
const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fakebin-'));
fs.writeFileSync(path.join(bin, 'claude'),
  '#!/bin/sh\nin=$(cat)\ncase "$in" in *SLOW*) sleep 120 ;; esac\n' +
  'echo \'{"result":"fine","is_error":false,"duration_ms":1,"num_turns":1,"total_cost_usd":0}\'\n', { mode: 0o755 });

function startServer(extraEnv) {
  const env = { ...process.env, PATH: bin + ':' + process.env.PATH, HOME: '/data/home', GATEWAY_KEY: KEY, ...extraEnv };
  if (extraEnv.MAX_QUEUE === undefined) delete env.MAX_QUEUE;
  const p = spawn(process.execPath, [SRC], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', () => {}); p.stderr.on('data', d => process.stderr.write(d));
  return p;
}
async function waitUp() {
  for (let i = 0; i < 50; i++) { try { await fetch(URL + '/health'); return; } catch (_) { await sleep(100); } }
  throw new Error('server did not start');
}
const ask = (input) => fetch(URL + '/ask', { method: 'POST',
  headers: { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' },
  body: JSON.stringify({ job: 'test', input }) });
const health = async () => (await fetch(URL + '/health')).json();

// Sends n slow jobs at once; returns how many were refused with 429 within 2 seconds (the rest stay queued).
async function flood(n) {
  const refused = [];
  for (let i = 0; i < n; i++) ask('SLOW ' + i).then(r => { if (r.status === 429) refused.push(r); }, () => {});
  await sleep(2000);
  return refused;
}
async function stop(p) { p.kill('SIGKILL'); await new Promise(r => p.on('close', r)); }

(async () => {
  // 1) Default limit
  let p = startServer({});
  await waitUp();
  const one = await ask('hello');
  check('a normal call still works', one.status === 200 && (await one.json()).text === 'fine', one.status);
  const refused = await flood(25);
  const h = await health();
  check('default: calls over 20 waiting/running get 429', refused.length === 5, `refused ${refused.length} of 25, busy ${h.busy}`);
  check('default: queue holds at most 20', h.busy === 20, `busy ${h.busy}`);
  if (refused.length) {
    const j = await refused[0].json();
    check('429 answer says the queue is full', j.ok === false && /queue full/.test(j.error), JSON.stringify(j));
  }
  await stop(p);

  // 2) MAX_QUEUE setting is honoured; a bad value falls back to the default
  p = startServer({ MAX_QUEUE: '2' });
  await waitUp();
  const r2 = await flood(5);
  check('MAX_QUEUE=2: 3 of 5 refused', r2.length === 3, `refused ${r2.length}`);
  await stop(p);
  p = startServer({ MAX_QUEUE: 'lots' });
  await waitUp();
  const r3 = await flood(22);
  check('MAX_QUEUE=lots falls back to 20', r3.length === 2, `refused ${r3.length}`);
  await stop(p);

  // 3) Bodies still uploading hold a place (Claude audit 2026-12-09): 5 slow uploads that never finish, MAX_QUEUE=2.
  //    Before: all 5 were reading (up to 2 MB each) and none was refused. Now 3 get 429 at once.
  p = startServer({ MAX_QUEUE: '2' });
  await waitUp();
  const net = require('net'), socks = [], answers = [];
  for (let i = 0; i < 5; i++) {
    const s = net.connect(8765, '127.0.0.1');
    s.on('data', d => answers.push(String(d))); s.on('error', () => {});
    s.write(`POST /ask HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${KEY}\r\nContent-Type: application/json\r\n` +
            'Content-Length: 1000000\r\n\r\n{"job":"test","input":"');
    socks.push(s);
  }
  await sleep(1500);
  const got429 = answers.filter(a => / 429 /.test(a.split('\r\n')[0])).length;
  check('slow uploads: 3 of 5 refused while 2 are uploading', got429 === 3, `429 answers ${got429}`);
  socks.forEach(s => s.destroy());
  await sleep(300);
  const after = await ask('hello');
  check('places come back when the uploads are dropped', after.status === 200, after.status);
  // a body over 2 MB in multi-byte characters is counted in bytes
  const big = await fetch(URL + '/ask', { method: 'POST', headers: { Authorization: 'Bearer ' + KEY },
    body: JSON.stringify({ job: 'test', input: '\u00e9'.repeat(1.1e6) }) }).then(r => r.status, () => 'dropped');
  check('2.2 MB of 2-byte characters is over the limit', big === 'dropped', big);
  await stop(p);

  console.log(`passed ${pass}, failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log('ERROR', e); process.exit(1); });
