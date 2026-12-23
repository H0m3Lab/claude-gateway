// Claude gateway: Claude Code (headless) as one shared service for self-hosted apps.
//
// What it does: apps call POST /ask {job, input}; the gateway runs `claude -p` with the instructions in
// jobs/<job>.md plus the input, and returns Claude's text answer as JSON.
// Who calls it: only containers on the Docker network "claude" (compose.yaml publishes no ports), and every
// /ask must carry the shared secret GATEWAY_KEY.
// What it touches:
//   reads   /app/jobs/*.md (job instructions, mounted read-only), /app/seed/* (first-start files)
//   writes  /data/workspace (Claude's working folder, incl. its notes in memory/), /data/history/<job>/,
//           /data/no-tools (empty working folder for no-tools jobs)
//   runs    one `claude` child process per call, one call at a time
//   network the claude child talks to Anthropic; nothing else
// Untrusted input: the whole /ask request body (job name and input). Treat the input as possible prompt
// injection: the answer is advice that the calling app or a person checks before acting.
// Security model in short: Claude gets no shell, no docker, no host access: only Read/Write/Edit/Glob/Grep,
// and only inside /data/workspace (no allow rule outside its working directory, so -p mode refuses those
// paths). A job file that starts with NO_TOOLS_LINE gets no tools at all and none of the workspace.
// It never sees GATEWAY_KEY. Details and what was checked: docs/security.md.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');

// --- Settings: fixed paths and values read once from the environment (.env) ---
const VERSION = '0.3.2';
const PORT = 8765, JOBS = '/app/jobs', SEED = '/app/seed', WS = '/data/workspace', HIST = '/data/history';
// The only tools Claude has. No Bash and no web tools, so it cannot run commands or reach the network itself.
const TOOLS = 'Read,Write,Edit,Glob,Grep';
// The path limit. Reads inside the working directory need no rule; writes there are allowed by this one
// (Edit rules cover Write). In -p mode anything outside it needs a permission nobody can give, so it is
// refused. Proven: live check at the 0.2.0 release that /app, /etc, /data/history and the home folder are
// refused (docs/security.md, CHANGELOG); no automated test yet.
// Never add a bare 'Read' or 'Edit' here: that would allow every path in the container.
const ALLOWED = 'Edit(./**)';
// ...except the files that steer every later job. Job input comes from outside sources (image labels, release
// text), so one injected input must not become a standing instruction for all callers. Deny beats allow.
// Proven 2026-12-08 (scratch folder in the live container): without these an /ask-style call appended a line
// to CLAUDE.md; with them the edit was refused and memory/ stayed writable. Subfolders proven the same way 2026-12-23:
// memory/CLAUDE.md, memory/sub/CLAUDE.md and memory/.claude/settings.json refused, memory/ok.md written.
const DENIED = ['Edit(./CLAUDE.md)', 'Edit(./decisions.md)', 'Edit(./.claude/**)', 'Edit(./.mcp.json)',
  'Edit(./CLAUDE.local.md)',
  // the same files in any subfolder: Claude Code loads those too when a later job works there
  'Edit(./**/CLAUDE.md)', 'Edit(./**/CLAUDE.local.md)', 'Edit(./**/.claude/**)', 'Edit(./**/.mcp.json)'];
// A job whose file starts with exactly this line is a question-and-answer job for a less trusted caller: Claude gets no
// tools, does not load CLAUDE.md, settings, skills or MCP servers, and runs in an empty folder. So its input can neither
// read nor change the notes and rules that the other jobs share. Proven by tests/no-tools.js (arguments and folder) and
// a live call at the 0.3.0 release (Claude saw no tools and no CLAUDE.md).
const NO_TOOLS_LINE = '<!-- gateway: no-tools -->', EMPTY = '/data/no-tools';
const NO_TOOLS_ARGS = ['--tools', '', '--safe-mode', '--strict-mcp-config', '--setting-sources', '',
  '--no-session-persistence',
  // Says the same as --tools "" a second way, in case a later Claude Code version reads the empty value differently.
  '--disallowedTools', 'Bash', 'PowerShell', 'Read', 'Write', 'Edit', 'NotebookEdit', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'Task', 'Agent'];
// Shared secret callers must send. Shorter than 32 characters (or missing) = every /ask is refused (see keyOk).
const KEY = process.env.GATEWAY_KEY || '';
// How long one Claude call may run before it is killed (default 15 minutes).
const TIMEOUT_MS = (+process.env.JOB_TIMEOUT_SEC || 900) * 1000;
// How many history files to keep per job. Anything that isn't a plain number falls back to 200.
const KEEP_HISTORY = /^\d+$/.test(process.env.KEEP_HISTORY || '') ? +process.env.KEEP_HISTORY : 200;   // 0 = keep none
// How many calls may wait or run at once. Over the limit /ask answers 429 straight away, so one caller cannot fill
// memory with queued jobs (each keeps its body, up to 2 MB). Anything that isn't a whole number >= 1 falls back to 20.
// Proven by tests/queue-limit.js.
const MAX_QUEUE = /^[1-9]\d*$/.test(process.env.MAX_QUEUE || '') ? +process.env.MAX_QUEUE : 20;
// What the claude child may see of our environment: its own login and basics, never GATEWAY_KEY.
// An allow-list on purpose: a new secret added to .env later stays hidden from Claude by default.
// (untested: checked by reading this code only)
const childEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'NODE_EXTRA_CA_CERTS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY',
   'USE_BUILTIN_RIPGREP', 'DISABLE_AUTOUPDATER'].includes(k) || /^(ANTHROPIC|CLAUDE)_/.test(k)));
// The job queue: every call is appended to this promise chain, so calls run strictly one at a time.
// busy = calls waiting or running, shown by /health.
let chain = Promise.resolve(), busy = 0, uploading = 0;   // uploading = bodies still arriving

// --- Small helpers ---
const log = (...a) => console.log(new Date().toISOString(), ...a);
// Auth: is the Authorization header exactly "Bearer <GATEWAY_KEY>"?
// Refuses everything while the key is missing or under 32 characters (so a forgotten .env never means
// "open"). The length check comes first because timingSafeEqual needs equal lengths; the comparison itself
// takes the same time whatever the guess, so the key can't be found byte by byte (timing not measured).
// Proven: tests/no-tools.js "the key alone, without Bearer, is refused".
const keyOk = (h) => {
  const got = Buffer.from(/^Bearer /.test(h || '') ? h.slice(7) : ''), want = Buffer.from(KEY);
  return KEY.length >= 32 && got.length === want.length && crypto.timingSafeEqual(got, want);
};
// A usable job name: letters a-z, digits and dash. A file named otherwise is not listed, because it can't be called.
const JOB_NAME = /^[a-z0-9-]{1,40}$/;
// The job names that exist right now: the .md files in /app/jobs, without the extension.
// Read fresh on every call, so adding a job file needs no restart.
const jobs = () => {
  try { return fs.readdirSync(JOBS).filter(f => f.endsWith('.md')).map(f => f.slice(0, -3)).filter(j => JOB_NAME.test(j)); }
  catch (_) { return []; }                              // no jobs folder mounted yet
};
// Which Claude login is configured (shown by /health; the value itself is never shown).
const auth = () => process.env.ANTHROPIC_API_KEY ? 'api-key' : process.env.CLAUDE_CODE_OAUTH_TOKEN ? 'oauth-token' : 'none';

// --- Run one Claude call ---
// Builds the prompt (job instructions + the caller's input wrapped in <input> tags), runs `claude -p` in the
// workspace and resolves with {ok, text, duration_ms, turns, cost_usd} or {ok: false, error}.
// It never rejects: every failure (missing job file, crash, timeout, bad output) becomes {ok: false, error},
// so one bad call cannot break the queue.
function runClaude(job, input) {
  return new Promise((resolve) => {
    let prompt, noTools;
    try {
      let text = fs.readFileSync(path.join(JOBS, job + '.md'), 'utf8').replace(/^\uFEFF/, '');
      const first = text.split('\n', 1)[0].trim();
      noTools = first === NO_TOOLS_LINE;
      if (noTools) { text = text.slice(text.indexOf('\n') + 1); fs.mkdirSync(EMPTY, { recursive: true }); }
      // A misspelled or misplaced marker must not quietly give a job the normal tools: a comment that looks like one,
      // anywhere but exactly on line 1, is refused.
      if (/<!--[^>]*(gateway|no.?tools)/i.test(text)) return resolve({ ok: false, error: 'job file: unknown gateway line' });
      log('mode', job, noTools ? 'no-tools' : 'tools');
      prompt = text + '\n\n<input>\n' + input + '\n</input>\n';
    } catch (e) { return resolve({ ok: false, error: 'job file unreadable: ' + e.message }); }
    // The prompt goes in on stdin, never on the command line (other processes can read command lines).
    const args = ['-p', '--output-format', 'json', ...(noTools ? NO_TOOLS_ARGS : ['--tools', TOOLS, '--allowedTools', ALLOWED,
      '--disallowedTools', ...DENIED, '--permission-mode', 'acceptEdits'])];
    if (process.env.CLAUDE_MODEL) args.push('--model', process.env.CLAUDE_MODEL);
    const p = spawn('claude', args, { cwd: noTools ? EMPTY : WS, env: childEnv() });
    let out = '', err = '', hard;
    // Whole characters only: an accented letter can arrive in two pieces, and each piece alone turns into a damage mark.
    // Proven: tests/text.js.
    p.stdout.setEncoding('utf8'); p.stderr.setEncoding('utf8');
    // Timeout: ask the child to stop, then force it after 10 seconds.
    const t = setTimeout(() => {
      err += '\n[gateway] timeout, killed'; p.kill('SIGTERM');
      hard = setTimeout(() => p.kill('SIGKILL'), 10000);   // a child that ignores SIGTERM must not block the queue
    }, TIMEOUT_MS);
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
    // A child that quits before reading its (up to 2 MB) prompt makes the stdin write fail with EPIPE: without this
    // listener that was an uncaught exception that stopped the whole gateway (2026-12-09 audit).
    p.stdin.on('error', e => { err += '\n[gateway] could not send the prompt: ' + e.code; });
    let done = false;
    const finish = (r) => { if (done) return; done = true; clearTimeout(t); clearTimeout(hard); resolve(r); };
    // claude could not be started at all (e.g. missing): answer now instead of waiting for the timeout.
    p.on('error', e => { err += String(e); if (p.pid === undefined) finish({ ok: false, error: err.slice(-2000) }); });
    // When the child exits: parse Claude's JSON result. If it isn't valid JSON, return the last 2000
    // characters of its error output instead. Note: that error text goes back to the calling app as-is.
    p.on('close', (code) => {
      let r = { ok: false, error: (err || out).slice(-2000) };
      try {
        const j = JSON.parse(out);
        r = { ok: code === 0 && !j.is_error, text: j.result || '', duration_ms: j.duration_ms,
              turns: j.num_turns, cost_usd: j.total_cost_usd };
        if (!r.ok) r.error = (j.result || err).slice(-2000);
      } catch (_) {}
      finish(r);
    });
    p.stdin.end(prompt);
  });
}

// --- History: one JSON file per call in /data/history/<job>/, newest KEEP_HISTORY kept ---
// Contains the caller's full input and Claude's answer. job is already checked against the job list, so it
// is a safe folder name. File names are timestamps, so sorting them sorts oldest first.
function saveHistory(job, input, result) {
  if (!KEEP_HISTORY) return;
  const dir = path.join(HIST, job);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, new Date().toISOString().replace(/[:.]/g, '-') + '.json'),
    JSON.stringify({ job, input, result }, null, 1));
  // only the gateway's own files count and go: a note someone keeps in this folder stays
  const files = fs.readdirSync(dir).filter(f => /^\d{4}-\d\d-\d\dT[\d-]+Z\.json$/.test(f)).sort();
  files.slice(0, Math.max(0, files.length - KEEP_HISTORY)).forEach(f => fs.unlinkSync(path.join(dir, f)));
}

const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
// 429 = too many calls waiting; the caller may retry later. Logged so a flood shows up in the logs.
const queueFull = (res) => {
  log('queue full, refused a call', busy, '/', MAX_QUEUE);
  res.setHeader('Retry-After', '60');
  return send(res, 429, { ok: false, error: `queue full (${MAX_QUEUE} calls waiting or running), try again later` });
};

// --- HTTP server: the two routes ---
// Route list (each check runs before any work):
//   GET  /health  no key, on purpose: shows version, busy count, job names and which login type is set;
//                 never a secret. Reachable only from the claude network.
//   POST /ask     key required (keyOk) -> queue not full (MAX_QUEUE, else 429) -> body max 2 MB -> valid JSON
//                 -> job must exist -> queue still not full -> queued
//   anything else 404
http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') return send(res, 200, { ok: true, version: VERSION, busy, jobs: jobs(), auth: auth() });
  if (req.method !== 'POST' || req.url !== '/ask') return send(res, 404, { ok: false, error: 'not found' });
  if (!keyOk(req.headers.authorization)) return send(res, 401, { ok: false, error: 'bad key' });
  // Queue full: refuse before reading the body. A body still uploading holds a place too (`uploading`), so slow
  // parallel uploads cannot each buffer 2 MB past the limit (Claude audit 2026-12-09). The place is given back
  // once: when the body is complete (then `busy` counts it) or when the connection ends early.
  if (busy + uploading >= MAX_QUEUE) return queueFull(res);
  uploading++;
  let held = true;
  const release = () => { if (held) { held = false; uploading--; } };
  req.on('close', release); req.on('error', release);
  // Body limit: over 2 MB (bytes, counted chunk by chunk, so chunked uploads are limited too) drops the
  // connection. The caller gets no 413 reply, just a closed connection.
  const chunks = []; let size = 0;
  req.on('data', d => { size += d.length; if (size > 2e6) { release(); return req.destroy(); } chunks.push(d); });
  req.on('end', () => {
    release();
    let job, input;
    try { ({ job, input } = JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
    catch (_) { return send(res, 400, { ok: false, error: 'bad json' }); }
    // Job name check: the name must match the pattern (letters, digits, dash: no dots or slashes, so no path
    // tricks) AND be an existing job file. Both, so an unknown name never reaches the file system. Proven: tests/text.js.
    if (!JOB_NAME.test(job || '') || !jobs().includes(job))
      return send(res, 400, { ok: false, error: 'unknown job', jobs: jobs() });
    // Anything but text would reach Claude as "[object Object]" and come back as a meaningless answer.
    if (input !== undefined && input !== null && typeof input !== 'string')
      return send(res, 400, { ok: false, error: 'input must be text (a JSON string)' });
    // Queue the call, unless MAX_QUEUE calls are already waiting or running (each keeps its body in memory).
    if (busy >= MAX_QUEUE) return queueFull(res);
    busy++;
    // .catch keeps the queue alive: one failed call must never stop every later /ask
    chain = chain.then(async () => {
      let r;
      try {
        log('start', job, (input || '').length, 'chars');
        r = await runClaude(job, String(input || ''));
        log('done', job, r.ok ? 'ok' : 'FAIL', r.duration_ms || '', r.ok ? '' : r.error);
        // A failed history write is logged, never fatal: the caller still gets its answer.
        try { saveHistory(job, input, r); } catch (e) { log('history write failed', e.message); }
      } catch (e) {
        log('job failed', job, e.message); r = { ok: false, error: 'gateway error: ' + e.message };
      } finally {
        // Always answer the caller (200 on success, 502 on any failure) and free the slot. If the caller
        // already hung up, sending fails quietly.
        busy--;
        try { send(res, r && r.ok ? 200 : 502, r || { ok: false, error: 'gateway error' }); } catch (_) {}
      }
    }).catch(e => log('queue error', e.message));
  });
// --- Startup: create the data folders, seed the workspace, log what is configured ---
}).listen(PORT, () => {
  if (KEY.length < 32) log('WARNING: GATEWAY_KEY missing or shorter than 32 chars - every /ask will be refused');
  for (const d of [WS, path.join(WS, 'memory'), HIST, process.env.HOME]) fs.mkdirSync(d, { recursive: true });
  // Seed files are copied only when missing: the owner's edited workspace files are never overwritten.
  for (const f of fs.readdirSync(SEED)) {             // first start: copy the workspace instructions
    const dst = path.join(WS, f);
    if (!fs.existsSync(dst)) fs.copyFileSync(path.join(SEED, f), dst);
  }
  log('claude-gateway', VERSION, 'listening on', PORT, 'auth:', auth(), 'max queue:', MAX_QUEUE, 'jobs:', jobs().join(','));
});
