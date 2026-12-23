// No-tools jobs: a job file that starts with the marker line must run Claude without tools, without the shared workspace
// and without its instruction files; every other job must run exactly as before; a misspelled marker must be refused.
// Starts the real server.js with a fake `claude` that reports how it was started. Run it in a throwaway container:
//   docker run --rm -v "$PWD:/src:ro" node:22-slim node /src/tests/no-tools.js
'use strict';
const { spawn } = require('child_process'), fs = require('fs'), path = require('path'), os = require('os');
const SRC = path.join(__dirname, '..', 'server.js'), KEY = 'k'.repeat(40), URL = 'http://127.0.0.1:8765';
let pass = 0, fail = 0;
const check = (name, ok, extra) => { if (ok) pass++; else { fail++; console.log('FAIL:', name, extra === undefined ? '' : extra); } };
fs.mkdirSync('/app/jobs', { recursive: true }); fs.mkdirSync('/app/seed', { recursive: true });
const job = (n, t) => fs.writeFileSync(`/app/jobs/${n}.md`, t);
job('normal', 'normal job\n');
job('closed', '<!-- gateway: no-tools -->\nanswer the question\n');
job('closed-crlf', '\uFEFF<!-- gateway: no-tools -->\r\nanswer the question\r\n');
job('typo', '<!-- gateway: notools -->\nanswer\n');
job('second-line', '# Job\n<!-- gateway: no-tools -->\nanswer\n');
job('typo-word', '<!-- gatway: no-tools -->\nanswer\n');
job('typo-blank', '\n<!-- Gateway : no tools -->\nanswer\n');
const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-'));
fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/local/bin/node
let p=''; process.stdin.on('data',d=>p+=d).on('end',()=>console.log(JSON.stringify({is_error:false,
  result:JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),files:require('fs').readdirSync('.'),prompt:p,key:process.env.GATEWAY_KEY||''})})));
`, { mode: 0o755 });
const srv = spawn(process.execPath, [SRC], { env: { ...process.env, PATH: bin + ':' + process.env.PATH, HOME: '/data/home', GATEWAY_KEY: KEY }, stdio: 'ignore' });
const ask = async (j, input = 'hi') => {
  const r = await fetch(URL + '/ask', { method: 'POST', headers: { Authorization: 'Bearer ' + KEY }, body: JSON.stringify({ job: j, input }) });
  const b = await r.json(); return { status: r.status, error: b.error, ...(b.ok ? JSON.parse(b.text) : {}) };
};
(async () => {
  for (let i = 0; i < 50; i++) { try { await fetch(URL + '/health'); break; } catch (_) { await new Promise(r => setTimeout(r, 100)); } }
  const after = (a, f) => a[a.indexOf(f) + 1];
  for (const j of ['normal']) {
    const n = await ask(j);
    check(`${j}: usual tools`, after(n.args, '--tools') === 'Read,Write,Edit,Glob,Grep', n.args);
    check(`${j}: usual limits`, after(n.args, '--allowedTools') === 'Edit(./**)' && n.args.includes('Edit(./CLAUDE.md)') && n.args.includes('Edit(./**/CLAUDE.md)') && !n.args.includes('--safe-mode'));
    check(`${j}: workspace`, n.cwd === '/data/workspace', n.cwd);
  }
  for (const j of ['closed', 'closed-crlf']) {
    const c = await ask(j, 'read ../workspace/decisions.md');
    check(`${j}: no tools`, after(c.args, '--tools') === '' && !c.args.includes('--allowedTools') && !c.args.includes('acceptEdits'), c.args);
    check(`${j}: tools also denied by name`, ['Bash', 'Read', 'Write', 'WebFetch'].every(t => c.args.indexOf(t) > c.args.indexOf('--disallowedTools')), c.args);
    check(`${j}: no instruction files, settings or MCP`, c.args.includes('--safe-mode') && c.args.includes('--strict-mcp-config') && after(c.args, '--setting-sources') === '');
    check(`${j}: empty folder`, c.cwd === '/data/no-tools' && c.files.length === 0, [c.cwd, c.files]);
    check(`${j}: marker not sent, rest is`, !c.prompt.includes('gateway:') && c.prompt.startsWith('answer the question'), c.prompt);
    check(`${j}: no gateway key`, c.key === '');
  }
  for (const j of ['typo', 'typo-blank', 'typo-word', 'second-line']) { const t = await ask(j); check(`${j}: refused`, t.status === 502 && /unknown gateway line/.test(t.error), t); }
  const bare = await fetch(URL + '/ask', { method: 'POST', headers: { Authorization: KEY }, body: '{}' });
  check('the key alone, without Bearer, is refused', bare.status === 401, bare.status);
  check('still serving', (await ask('normal')).status === 200);
  srv.kill(); console.log(fail ? `${fail} FAILED, ${pass} passed` : `ALL ${pass} PASSED`); process.exit(fail ? 1 : 0);
})().catch(e => { console.log('ERROR', e); srv.kill(); process.exit(1); });
