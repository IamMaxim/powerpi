# powerpi

An opinionated rig for the [pi coding agent](https://github.com/badlogic/pi-mono):
pinned ecosystem packages, fetch-only whitelisted web access, a file-based
memory system, tweakable system prompts, and commit/MR doctrine — installable
on a fresh machine with one script.

pi ships deliberately minimal (no subagents, no permission gates, no web, no
MCP) and expects you to assemble those from its package ecosystem. This repo
is that assembly, plus the reasoning behind every choice.

## Quick start

```bash
git clone https://github.com/IamMaxim/powerpi ~/work/powerpi
~/work/powerpi/bootstrap.sh
```

The script installs the latest pi via the official installer
(`https://pi.dev/install.sh`, driven non-interactively), merges
`settings.baseline.json` into `~/.pi/agent/settings.json`, symlinks the
configs below into `~/.pi/`, and registers this repo as a local pi package
(extensions, skills, prompts). Re-run it any time; it's idempotent, and
because configs are symlinks, edits in the repo apply live.

Requirements: Node >= 22.19 and npm. pi installs itself as a managed install
under `~/.pi/agent/install`, so npm's global prefix only needs to be
user-writable for the `powersa` symlink. On Linux with distro-packaged Node
the prefix is `/usr` — don't sudo/chmod it; install Node via nvm instead
(`nvm install 22`), or point npm at a user prefix
(`npm config set prefix ~/.npm-global` + PATH). Bootstrap checks both and
tells you which fix applies.

Auth (pick one):

- **Self-hosted OpenAI-compatible endpoint** — bootstrap seeds
  `~/.pi/agent/models.json` from `config/models.json.template`; edit it there
  (baseUrl + served model ids), `export POWERPI_WORK_API_KEY=...`
- **OpenRouter, for testing** — `export OPENROUTER_API_KEY=...` (built-in
  provider; no models.json entry needed)

Keep secrets out of tracked dotfiles: put the exports in a chmod-600 file
(e.g. `~/.config/powerpi/env`) and source it from your shell rc.

### Corporate networks

A bare `Error: Connection error.` from pi is the OpenAI SDK swallowing the
real cause. Triage: `curl -v "$BASE_URL/models"` first; if curl works but pi
doesn't, it's Node-specific — almost always one of:

- **TLS interception / private CA** — Node ignores the system trust store.
  `export NODE_EXTRA_CA_CERTS=/path/to/corp-ca.pem` (alongside the API key in
  the env file).
- **Proxy env** — pi honors `HTTPS_PROXY`, which can route an *internal*
  endpoint through a proxy that can't reach it: set `NO_PROXY` (and lowercase
  `no_proxy`) for the endpoint host. The inverse applies if the endpoint is
  only reachable via the proxy.

For the raw cause: `NODE_DEBUG=undici,net,tls pi -p "hi"`.

Artifactory-style registries quarantine package versions for ~2 weeks from
the **first request**, not from npm publish — so pin-downgrading chases a
moving target. Request the pinned versions once, wait out the window (or ask
infra to release them), or install pi packages from git sources instead.

## What's installed, and why

| Package (pinned) | Why |
|---|---|
| `pi-subagents@0.91.0` | Delegation: named agents (reviewer/scout/oracle), parallel fan-out, background runs. The most mature of the four subagent implementations. |
| `pi-web-access@0.17.1` | **Fetch-only, whitelisted.** `web_search` is disabled; `fetch_content` works against an allowlist (github, crates.io, docs.rs, …) with hosted extraction providers pinned off — no URL or query leaves the machine except to the allowlisted host itself. GitHub repo cloning stays on. See `config/web-search.json`. |
| `pi-simplify@0.2.3` | `/simplify` reviews only changed lines (proper `git diff` scoping) for clarity/consistency. |
| `pi-open-tui@0.5.1` | Replaces pi's header/footer/editor chrome: model + thinking level + cwd up top, git state / context gauge / token counts / cost in the footer, framed editor. Public extension APIs only, no prototype patching, no network calls (its "telemetry" is on-screen turn stats). All of it paints through the active theme's named colors, which is what makes the pitcock theme below carry the whole UI. Configure via `/open-tui`. |

Versions are pinned deliberately, and to one coherent era — pi's extension
API moves fast enough that packages break against a pi from a different month
(`bootstrap.sh` installs the latest pi for the same reason). The current set
is from late 2026-12 (pi 1.12.0, pi-open-tui 0.5.1), so the newest pins may
still sit inside the ~2-week npm-proxy quarantine window on corporate
registries. pi packages run with full system access, so updates are
reviewed diffs, not `pi update --all`. To bump one:
`npm view <pkg> version`, review the changes, edit `settings.baseline.json`,
re-run bootstrap.

## What's in the repo itself

- **`extensions/memory.ts`** + **`skills/remember/`** — persistent file-based
  memory at `~/.pi/agent/memory/`: one file per fact with typed frontmatter,
  a `MEMORY.md` index injected into the system prompt each turn, and a skill
  teaching the agent the write conventions. Same format as my Claude Code
  memory, so the two can share a store later.
- **`extensions/compact-tools.ts`** + **`extensions/goal-ui.ts`** — trace-UI fork of
  [`pi-minimalist-ui`](https://github.com/zackerydev/pi-minimalist-ui):
  `compact-tools.ts` keeps user messages on a transparent background with a
  compact bold purple rail, one separator before an assistant message's first
  tool row, and the hidden-thinking label. Tool rows are owned by
  `pi-open-tui`'s compact tool view (`toolView.mode: "compact"`): one-line
  calls with summaries, edit/write previews, and `Ctrl+O` for native details.
  Consecutive tool rows and their hidden thinking blocks collapse into a
  single summary row until `Ctrl+O` expands them. While a run is active, the
  summary stays live with a spinner/elapsed time and a small slab showing the
  running tool's current output.
  Goal lifecycle messages are transparent compact rows that include the current
  objective, while `Ctrl+O` retains usage details. Editor, footer, and working
  indicator remain owned by `pi-open-tui`. The
  upstream MIT notice is retained in `LICENSES/pi-minimalist-ui.txt`.
- **`extensions/dsml-guard.ts`** — recovers turns broken by leaked DSML
  tool-call markup. The self-hosted DeepSeek endpoint sometimes emits
  malformed tool-call syntax (`< | DSML | tool calls>`-style tokens) as plain
  text or thinking instead of a parsed tool call; the turn then stops with
  nothing executed — silently fatal in one-shot runs. On such a turn the
  guard queues a follow-up message telling the model to re-issue the call,
  capped at 2 consecutive nudges so a persistently broken model can't loop.
- **`extensions/output-limit-guard.ts`** — breaks the truncated-tool-call
  loop on output-capped endpoints. When the self-hosted endpoint cuts a
  response at its output-token limit (typically one giant file-write call),
  pi fails the truncated calls and the model re-issues the same oversized
  call forever. Layer one wraps the `work` provider's stream
  (`$POWERPI_ELASTIC_PROVIDER` to change): a "length" stop silently repeats
  the *identical* request once with the cap raised to 64k
  (`$POWERPI_RETRY_MAX_TOKENS`), so the truncated attempt never enters the
  session. Layer two, any provider: if even that truncates, a steering
  message tells the model to split the work into a series of small tool
  calls, capped at 2 nudges per incident. The in-provider retry needs a real
  length-stop to verify end-to-end — unit-tested here, live behavior
  confirmed only up to extension load and provider composition.
- **`extensions/evidence-log.ts`** — append-only JSONL evidence at
  `~/.pi/agent/evidence.jsonl` (`$POWERPI_EVIDENCE_FILE` to move it) for
  diagnosing endpoint misbehavior constructively instead of by anecdote.
  Every request through the elastic provider leaves an `http` line (request
  body hash/size, duration, status); non-2xx and thrown fetches become
  `http_error` lines with the full response body and headers — ground truth
  for what the backend returned. Session-level lines capture `turn_error` /
  `truncation` (stopReason, rawStopReason, errorMessage, usage, last payload
  hash), `dsml_leak` (with an excerpt around the leak), and `elastic_retry`
  (the silent in-provider retry, which otherwise never reaches the session).
  A clean run writes nothing.
- **`extensions/zai-usage.ts`** — Z.AI GLM Coding Plan quota in the footer: plan tier plus 5-hour-window and weekly percentages (`z.ai max: 5h 0.4% · wk 0.1%`), straight from the server via `GET /api/monitor/usage/quota/limit` (undocumented, but the same call the Z.AI console makes; Bearer key resolved from the provider auth chain, `$ZAI_API_KEY` fallback). Handles both the current `CREDIT_LIMIT` shape and legacy `TOKENS_LIMIT` plans, recomputes percentages from used/total because the API rounds sub-1% values up, and auto-switches to `open.bigmodel.cn` for `-cn` providers (`$POWERPI_ZAI_USAGE_BASE`/`$POWERPI_ZAI_USAGE_PROVIDER` to override). The line goes through `ctx.ui.setStatus`, which pi-open-tui renders in its extension-status footer segment; `/zai-usage` toggles a detail widget (credits used/total, reset countdowns, tool quota). Refreshes at session start, after each assistant message (30s throttle), and every 2 minutes; gated on `ctx.hasUI` so powersa/subagent one-shots make no extra network calls.
- **`extensions/permission-gate.ts`** — auto-block fork of
  [`@diegopetrucci/pi-permission-gate`](https://github.com/diegopetrucci/pi-extensions)
  0.1.19 (upstream MIT notice in `LICENSES/pi-permission-gate.txt`). Same
  detection: `rm -rf`-class commands (`sudo`, `chmod 777`, shell wrappers,
  command substitution, `find -exec`), and `write`/`edit` into `.git`,
  `node_modules`, or secret-bearing `.env*` — including paths that only
  resolve there against cwd. The fork removes upstream's Yes/No prompt,
  which stalls unattended long-running sessions on a dialog nobody answers;
  matches are blocked outright instead, handing the decision back to the
  agent, which sees the reason and adapts (plain `rm`, `mktemp -d`
  scratch dirs). Detection logic is upstream's, transcribed unchanged.
- **`extensions/search-timeout.ts`** — caps bash `grep`/`rg` commands at a
  30-second timeout (including wrappers like `sudo`/`env`/`timeout` and
  command substitution) when the agent omits `timeout` or passes a larger
  value; shorter explicit timeouts are kept. Nothing is blocked — the system
  prompt steers agents toward scoped `rg` searches that exclude Rust's
  `target/` directory.
- **`bin/powersa.ts`** + **`prompts/roles/`** + **`extensions/powersa-tools.ts`**
  — pi subagents for delegation from a frontier orchestrator (Claude Code), so
  cheap models absorb exploration and routine edits while the frontier model
  keeps the reasoning. Roles: `scout` (read-only exploration) and `worker`
  (well-specified changes), appended to pi's normal system prompt. Model:
  `openrouter/deepseek/deepseek-v4.1-flash-1214`, or `$POWERSA_MODEL`
  ("provider/model-id") if set. Bootstrap symlinks it into the npm global bin.

  `powersa <role> "<task>" [--cwd <dir>]` is a one-shot run: tool-call
  progress and the session path go to stderr, the agent's final message goes
  to stdout, and the exit code is non-zero if the agent failed.

  For a swarm, each run gets a detached supervisor that drives
  `pi --mode rpc`, so the orchestrator can talk to agents while they work:

  ```
  powersa spawn <role> "<task>" [--cwd d] [--name n]   start in the background, print the id
  powersa ls [--all]                                   status, turns, tools, cost, latest note
  powersa monitor [--all] [--demo]                      full-screen live view of the runs, read-only
  powersa send <run> "<text>" [--now]                  follow-up; --now steers mid-run
  powersa reply <run> "<answer>"                       answer an agent's question
  powersa stop <run>... | --all                        abort
  powersa result <run> / log <run> [-f]                latest report / compact trace
  powersa events [-f]                                  started/asking/done/failed/stopped, all runs
  powersa wait <run>... [--any] [--timeout s]          block until finished or asking
  ```

  Inside a spawned run, `extensions/powersa-tools.ts` gives the agent two
  tools. `report_progress` sets the note that `ls` shows. `ask_orchestrator`
  blocks until `powersa reply` answers it, or for up to 30 minutes, after which
  the agent proceeds and states its assumption. One-shot runs get only
  `report_progress`, because nobody is there to answer. A finished run's
  supervisor exits, and `send` resumes the same pi session in a new one. At
  most `$POWERSA_MAX` (default 6) pi processes run at once; the rest wait as
  `queued`. A run whose supervisor died shows as `lost`, and `send` revives it.

  State lives in `~/.pi/powersa/` (`runs/<id>/` per run, `events.jsonl`
  across runs), and pi sessions in `~/.pi/powersa/sessions`, out of the
  interactive `--resume` list. From Claude Code, the subagent sees none of the
  caller's context, so give it a self-contained brief. Run
  `powersa events -f` under the Monitor tool to be woken by each lifecycle
  event, or `powersa wait` in background Bash.
- **`bin/powersa-monitor.ts`** + **`bin/powersa-monitor-view.ts`** —
  `powersa monitor`, the human's window on the swarm while Claude Code keeps
  driving it. Read-only and full-screen (pi-tui, the renderer pi itself runs
  in), polling `~/.pi/powersa` once a second. The first screen lists runs in
  order of what needs you (waiting, lost, running, queued, failed, stopped,
  done), each with the time since its last activity, a `stalled` mark after
  five silent minutes, and its latest note; `a` toggles the `ls` recent/all
  filter. `⏎` opens a run's trace: the supervisor's log merged with the pi
  session file, so tool calls with their arguments and results, thinking,
  per-turn cost, retries and questions are all there — for finished runs too,
  since the session outlives the supervisor. `⏎` expands an entry, `End`
  returns to the live end, `Tab` shows the event stream. Nothing in it writes
  to a run. `--demo` seeds a throwaway `POWERSA_HOME` with runs in every state
  and animates one, which is also how to try it before the first real spawn.
- **`system-prompts/APPEND_SYSTEM.md`** — appended to pi's default system
  prompt (symlinked to `~/.pi/agent/APPEND_SYSTEM.md`). Carries the working
  doctrine: think before coding, simplicity first, surgical changes,
  goal-driven execution. A full replacement prompt would go in
  `~/.pi/agent/SYSTEM.md`; keep experiments as files here and re-link.
- **`prompts/commit.md`, `prompts/mr.md`** — `/commit` and `/mr` enforce the
  house style for commit messages and MR descriptions (intent-first subject,
  prose over bullet inventories, mandatory verification sentence).
- **`config/`** — `web-search.json` (the fetch lockdown, symlinked into
  place), `mcp.json` (Z.AI GLM Coding Plan MCP servers: web search, web
  reader, zread, and the vision server; symlinked to `~/.pi/agent/mcp.json`,
  reusing the `zai` provider key from `auth.json`), and `models.json.template`
  (seeds `~/.pi/agent/models.json`, which stays a user-owned file — never
  symlinked, so real keys don't touch the repo).
- **`themes/pitcock.json`** — the default theme, ported from the pitcock
  design language: warm near-black surfaces, ivory text, a single amber
  accent (borders, selection, headings), semantic hues reserved for meaning
  (green success, red error, purple custom messages), and a warm "heat ramp"
  for thinking levels. Syntax highlighting is classic Monokai. Symlinked into
  `~/.pi/agent/themes/` (rather than shipped via the package registration) so
  pi live-reloads edits; switch away with `/theme`, but note the baseline
  resets `theme` on each bootstrap run.
- **`settings.baseline.json`** — telemetry off (`enableInstallTelemetry` is
  the only default-on phone-home in pi), analytics off, pinned packages, and a
  widened `retry` policy. pi's defaults tolerate only ~14s of provider errors
  (3 turn retries, and **zero** HTTP-level retries on OpenAI-compatible
  endpoints), so a sustained 429 kills subagent fan-outs. The baseline sets 6
  turn retries × 6 requests each with `Retry-After` honored up to 120s —
  minutes of tolerance. Subagents inherit it automatically: they are plain
  `pi` child processes reading the same settings.

Note pi natively loads `AGENTS.md`/`CLAUDE.md` from `~/.pi/agent/`, ancestor
directories, and the cwd — no extension needed for project instructions.

## Follow-ups (deliberately deferred)

- **`pi-hypa`** — context pruning of noisy tool output. Test and benchmark
  separately before trusting it with context.
- **`pi-mcp-adapter`** — adopt when internal MCP servers become part of the
  workflow; CLI utilities plus a skill describing them cover it so far.
- **`pi-lens`** — LSP/linter feedback loop for the agent; revisit against the
  current `cargo check` + CLI linter habit.
- **`pi-background-tasks`** — add when a slow build/test loop hurts.
- **`web_search`** — currently off; enabling means picking a search provider
  and accepting that queries leave the machine.

## Rejected (so it doesn't get re-litigated)

- `pi-ask` — interactive questioning is handled by answering in the
  transcript directly.
- `pi-acp` — no ACP editor in this setup.
- Notifications — local desktop use; you're at the desk.
