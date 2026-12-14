# Security notes

## Claude has nothing that can act
Every job runs Claude Code with `--tools Read,Write,Edit,Glob,Grep`, working directory = its own
workspace in the data volume. No Bash, no web fetch, no Docker socket, no host mounts, no published ports,
all capabilities dropped, `no-new-privileges`, non-root user.

## Claude only sees its workspace
`--tools` limits which tools exist, not which paths they reach. The path limit comes from the permission
rules: the only allow rule is `Edit(./**)` (the workspace), and in `-p` mode any read or write outside it
needs a permission nobody can give, so it is refused (checked: `/app`, `/etc`, `/data/history`, the home
folder). Claude Code also refuses `/proc` files. The claude process gets a filtered environment without
`GATEWAY_KEY`. Edits to the instruction files (`CLAUDE.md`, `CLAUDE.local.md`, `decisions.md`, `.claude/`, `.mcp.json`) are
denied, so a prompt-injected input cannot plant a standing instruction for later jobs (proven 2026-12-08).

Jobs whose file starts with `<!-- gateway: no-tools -->` get none of this: no tools, no instruction files, an empty
working folder. What follows is about the normal jobs; a hostile input to a no-tools job can only influence its own answer
(`tests/no-tools.js`).

What a hostile string in a job's input can still do:
- make Claude write a misleading answer, or misleading notes in its own `memory/`, which later jobs read;
- make Claude repeat what is in the workspace (your `decisions.md`, its notes, other jobs' notes) in its
  answer, which goes back to the calling app;
- Claude's own login (`CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY`) is in the claude process itself, so
  it cannot be hidden from it completely; the tools cannot read it, but treat the token as exposed if you
  ever add a tool that runs commands.

So treat answers as advice that the calling app or a person checks before acting, and keep secrets out of
the workspace.

## Who can call it
Only containers on the `claude` network can reach it, and every `/ask` needs
`Authorization: Bearer $GATEWAY_KEY` (at least 32 characters, compared in constant time). Every app you
give the key to can spend your AI quota and read what Claude remembers about your setup through its
answers, so give it only to apps you trust. Don't publish the port beyond `127.0.0.1`, and never put it
behind a reverse proxy.

## What leaves your network
To Anthropic: the job's instructions, its input, `decisions.md`, and whatever Claude reads from its
workspace (its notes). Don't put secrets in inputs, jobs or `decisions.md`.

## Keeping it updated
The Claude Code version is pinned with the build arg `CLAUDE_CODE_VERSION` and the auto-updater is off.
Rebuild for OS updates: `docker compose build --pull && docker compose up -d`.
