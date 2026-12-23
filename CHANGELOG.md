# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Docs
- The comment on the write rules says how the subfolder rules were tested.

## [0.3.2] - 2026-12-23

### Security
- A job can no longer write instruction files (`CLAUDE.md`, `CLAUDE.local.md`, `.claude/`, `.mcp.json`) in subfolders of the
  workspace. Claude Code reads those too when a later job works there.
- `/ask` accepts the key only as `Authorization: Bearer <key>`, as documented. A key without `Bearer` is refused.

## [0.3.1] - 2026-12-22

### Fixed
- An accented letter or symbol in Claude's answer could come back damaged when the output arrived in pieces.
- `input` that is not text (an object, a list, a number) reached Claude as `[object Object]`. It is refused with a clear
  message (400).
- Pruning the history removed any file in a job's history folder. It only touches the gateway's own files now.
- `/health` listed job files whose name can't be called.

### Security
- `compose.yaml`: the container is read-only except `/data` and `/tmp`, has a process limit and a health check. Copy these
  lines into your own compose file, then `docker compose up -d`. Nothing else changes.

## [0.3.0] - 2026-12-14

### Added
- **No-tools jobs:** a job file whose first line is `<!-- gateway: no-tools -->` runs Claude without any tools, without
  `CLAUDE.md`, settings or MCP servers, and in an empty folder. Use it for callers you trust less (for example another
  AI model asking questions): their input can neither read nor change the notes and rules the other jobs share. A
  misspelled or misplaced marker is refused instead of falling back to the normal tools. Test: `tests/no-tools.js` (in CI).

## [0.2.5] - 2026-12-09

### Security
- The queue limit (`MAX_QUEUE`) counted a call only after its body had arrived, so many slow uploads in parallel
  could each buffer up to 2 MB. A body still uploading now holds a place, and the 2 MB limit counts bytes (it
  counted characters). Claude weekly audit 2026-12-09; `tests/queue-limit.js` covers both.

## [0.2.4] - 2026-12-09

### Security
- **`set-token.sh` could leave the token readable (low):** a `.env.new` left behind by an interrupted run kept its
  old permissions, because `umask 077` only applies to newly created files, so the token could be written into a
  world-readable file and moved over `.env`. The script now removes any leftover `.env.new` first. New test
  `tests/set-token-perms.sh` (in CI): before the fix `.env` ended up `0644`, after it `0600`. Found while adding the
  code comments (2026-12-08).

## [0.2.3] - 2026-12-09

### Fixed
- A `claude` that quit before reading a large prompt (login or model error) made the prompt write fail with EPIPE,
  which stopped the whole gateway. The error is now handled and the call gets an answer.
- If `claude` cannot be started at all, the call is answered at once instead of waiting for the job timeout.

## [0.2.2] - 2026-12-09

### Security
- **No limit on queued calls (medium):** every authenticated `/ask` was queued, with no cap on how many could wait,
  and each waiting call keeps its body (up to 2 MB) in memory, so one caller could exhaust the container's memory.
  At most `MAX_QUEUE` calls (new setting, default `20`) may now wait or run at once; further calls get HTTP 429
  `queue full` with `Retry-After: 60` straight away, before their body is read. Callers that send a few jobs a day
  are not affected. New test `tests/queue-limit.js` (in CI): before the fix all 25 flood calls were queued.
  Found by a Codex read-only audit, proven before fixing.

## [0.2.1] - 2026-12-08

### Security
- One prompt-injected job input could rewrite the workspace `CLAUDE.md` (the allow rule `Edit(./**)` covered it), turning
  it into a standing instruction for every later job from every caller. Edits to `CLAUDE.md`, `CLAUDE.local.md`,
  `decisions.md`, `.claude/` and `.mcp.json` are now denied (deny beats allow); `memory/` stays writable. Proven with a
  real call in a scratch folder: before, the edit went through; after, it was refused. Found by Codebrief's weekly AI audit.

### Docs
- Plain-English comments section by section in `server.js` (file header, route list with the check each
  route passes, what each security check stops and whether it is proven), plus `Dockerfile` and
  `set-token.sh`. No code changes.

## [0.2.0] - 2026-12-08

### Security
- Claude could read (and write) any file in the container, not only its workspace: `--tools` limits the tool
  names, and `--allowedTools Read,...` allowed every path. The only allow rule is now `Edit(./**)`, so reads and
  writes outside `/data/workspace` are refused (tested with `/app`, `/etc` and the home folder).
- The claude process got the gateway's whole environment, including `GATEWAY_KEY`. It now gets only its login
  and a few basics.
- docs/security.md said a hostile input could at worst cause a misleading answer; it now lists what such an
  input can still do.

### Fixed
- One failed call (for example a job file that cannot be read) stopped the request queue: every later `/ask`
  hung and the process could exit. Each call is now isolated and the queue always continues.
- A job that ignored the timeout's SIGTERM blocked the queue; it is killed 10 s later.
- `KEEP_HISTORY=0` kept 200 calls; it now keeps none.

## [0.1.0] - 2026-11-19

First public release, split out of [Stackbrief](https://github.com/H0m3Lab/stackbrief) so any app can use it.

### Added
- `POST /ask {job, input}` (bearer `GATEWAY_KEY`) runs Claude Code headless with `jobs/<job>.md`;
  `GET /health` shows version, queue, jobs and login type.
- One workspace shared by all jobs: the owner's `decisions.md` (read-only) and Claude's own `memory/`.
- Claude limited to Read/Write/Edit/Glob/Grep in its workspace; no ports, all capabilities dropped.
- Call history per job, settings for model, timeout and history size.
- Example jobs (`summarize`, `release-notes`) and `set-token.sh` for subscription tokens.

[Unreleased]: https://github.com/H0m3Lab/claude-gateway/compare/v0.3.2...HEAD
[0.1.0]: https://github.com/H0m3Lab/claude-gateway/releases/tag/v0.1.0
