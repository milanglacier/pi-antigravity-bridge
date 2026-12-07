# Rewrite the bridge so Pi provides every tool and agy only talks to the model

## Context

This repo was forked from `onprs/Pi-Antigravity-Bridge` v0.1.22 (commit
`c45da89`). Upstream has about 17,000 lines of source and three tool modes
(`hybrid`, `agy-tools`, `pi-tools`). We want one mode only: Pi provides every
tool, approval, the system prompt, compaction and the session tree, and
`agy acp` is used only to reach the model. The model for this design is
`earendil-works/pi-claude-code`, installed at
`~/.pi/agent/git/github.com/earendil-works/pi-claude-code` (read its
`ARCHITECTURE.md`, `src/provider.ts`, `src/model-catalog.ts`).

This is a rewrite, not a trim. Port the pieces of upstream that still fit
(ACP protocol client, event mapping, MCP bridge, binary resolution), keep the
MIT license and credit upstream in the README, and delete everything else.

### Problems in upstream that motivate the rewrite

1. **A Pi session that never uses an Antigravity model still keeps an `agy`
   process running.**
   - `probeLiveAntigravityCatalog` (`src/catalog/model-discovery.ts`) takes its
     connection from the shared pool (`processManager.acquire`) and closes only
     the ACP session, so the process stays in the pool until Pi exits. The pool
     has no idle timeout.
   - `session_start` (`src/index.ts`) starts its own background refresh when
     the extension's cache file is older than 6 hours, on top of Pi's own
     refresh.
   - `refreshModels` probes whenever `allowNetwork` is true and ignores Pi's
     stored catalog (`context.stored.checkedAt`).
2. **Pi's system prompt never reaches the model** in normal turns. Upstream
   uses it only for compaction and branch summaries, and tries to make up for
   it with a generated `agy` plugin.
3. **Branch restore reads and copies `agy`'s private SQLite databases**
   (`src/session/checkpoint-sync.ts`). This breaks when `agy` changes its
   storage format.

### Facts established while designing (agy 1.5.25 on this machine)

- `initialize` advertises `sessionCapabilities` `resume`, `close`, `load`,
  `list`, `fork`, `additionalDirectories`, `promptCapabilities.image` and
  `embeddedContext`, and `_meta.antigravity.systemPrompt: { append: true }`.
- The binary contains the messages
  `Ignoring invalid systemPrompt in _meta.antigravity: missing 'append' key`
  and `Ignoring unsupported systemPrompt format in _meta.antigravity (expected
  object, got %T)`, so `session/new` accepts
  `_meta: { antigravity: { systemPrompt: { append: "<text>" } } }`.
- `agy changelog` for 1.5.23 says: "Added support for the standard ACP
  `session/fork` method ... letting clients branch an existing conversation
  into a new active session that is immediately ready for prompts without
  replaying inherited history." Standard fork copies the session at its
  current end; it cannot rewind.
- Upstream's `src/session/reconcile.ts` states that a single `USER_INPUT` step
  is capped at 64,000 tokens and cut at 192 KB. This is not verified yet.
- Hiding built-in tools needs a custom agent (`--agent` with `tools: []`).
  The higher quota rate for custom agents that upstream's
  `docs/QUOTA-INVESTIGATION.md` describes has been reverted by Google, so
  there is no cost reason to avoid the custom agent.
- Pi 1.8.0 refresh contract (`@earendil-works/pi-ai/dist/models.d.ts`,
  `RefreshModelsContext`): providers get `stored` (with `checkedAt`),
  `publish({ persist })`, `allowNetwork`, `force`. `createProvider({
  fetchModels })` already restores `stored` and persists fetched models; the
  freshness check is the provider's job.
- Pi `/clone` copies the current branch into a new session ("at" position);
  `/fork` starts a new session from an earlier user message ("before"
  position). Both emit `session_before_fork` and then `session_start` with
  `reason: "fork"`.

## Design

### Provider and model catalog

- Register the provider the way pi-claude-code does (`createProvider` with
  `fetchModels`, ambient auth whose `check()` reports configured only when
  `agy` is installed and signed in). Read the Pi 1.8.0 types before choosing
  between `createProvider` and `pi.registerProvider` with `refreshModels`.
- Drop the extension's own catalog cache file. When the stored catalog is less
  than 24 hours old and the refresh is not forced, return it without starting
  any process.
- When a probe is needed, start a dedicated short-lived `agy acp` outside any
  pool: `initialize`, `session/new`, read the models and thinking levels,
  `session/close`, kill the process tree. Delete the empty conversation file
  the probe leaves behind (upstream `removeEmptyProbeSessionFiles`).
- Keep upstream's model and thinking-level aggregation
  (`aggregateAcpModels`, `resolveSessionModelSelection`) where it still fits.

### Process lifecycle

- One `agy acp --agent <managed agent> --disable-telemetry` process per Pi
  process, started on the first Antigravity turn.
- Kill it after 5 idle minutes with no turn in flight, when the user switches
  to a non-Antigravity model, and on `session_shutdown`. Kill the whole
  process tree: on POSIX spawn with `detached: true` and kill the process
  group; on Windows use `taskkill /PID <pid> /T /F`.
- A later turn starts a new process and reattaches with `session/resume`
  (verify in E5). Only if that fails, replay.

### Windows

Support Windows. Resolve `agy.exe` directly, and support `.cmd`/`.bat`
launchers through `cmd.exe /d /s /c` with `windowsVerbatimArguments` and
correct quoting (port from upstream `src/acp/binary-resolver.ts` and compare
with pi-claude-code's `.cmd` handling). Test the quoting, because it is a real
contract. Windows is not tested on a real machine; say so in the README.

### Managed custom agent

Write the managed agent file the way upstream does for `pi-bridge`
(`assets/agents/pi-bridge.md`): `tools: []`, `excludeDefaultComponents: true`,
`inheritCustomizations: false`, `inheritMcp: false`, and disable
`list_resources`, `read_resource`, `manage_task`. Do not put instructions in
its body; Pi's system prompt goes through `systemPrompt.append`.

### System prompt

Send Pi's current system prompt (`getCurrentSystemPrompt(context.messages)`)
in `session/new` (and `session/fork` if supported) as
`_meta.antigravity.systemPrompt.append`. When Pi's system prompt changes in
the middle of a bound session, start a new session and replay, unless E1
shows a cheaper supported way.

### Pi tools through MCP

- Serve Pi's current tools (`getCurrentTools(context.messages)`) from a local
  loopback MCP server, passed to `agy` in `session/new` `mcpServers`. Check
  which MCP transports `agy acp` accepts; upstream uses an HTTP server plus a
  stdio shim (`src/mcp/http-mcp-bridge.ts`, `src/mcp/stdio-shim.ts`).
- When `agy` calls a tool, hold the MCP request open, end the Pi turn with the
  tool call (`stopReason: "toolUse"`), let Pi run it, and answer the held
  request with Pi's tool result on the next `streamSimple`. Collect tool calls
  that arrive together into one assistant message.
- Keep upstream's fallback for long tools: if the held request nears `agy`'s
  MCP timeout (upstream uses 165 s), cancel the `agy` turn and send the tool
  result later as a new prompt.
- Auto-approve `session/request_permission` for our own MCP tools. Pi does the
  real approval.
- Pi abort: `session/cancel` and release held requests.
- Steering: when the next `streamSimple` carries both tool results and new user
  messages, answer the held requests and send the user messages as a prompt to
  the running turn (agy supports steering by sending another prompt).
- Requests with no tools (compaction and branch summaries) run in a one-off
  session that is closed afterwards and never bound.

### Keeping agy's session in step with Pi's history

- After each completed Pi turn, record a binding with `pi.appendEntry`:
  `{ agySessionId, prefix }`, where `prefix` is a hash chain over the Pi
  messages `agy` has seen. Because custom entries live in the session tree,
  `/resume` and `/tree` find the binding for the current branch.
- On each `streamSimple`, compare `context.messages` with the binding's
  prefix:
  - **Prefix matches.** Send only the new messages to the bound session. Tool
    results answer held requests; user messages become a prompt; turns from
    other models are serialized as text into the prompt.
  - **Prefix does not match** (`/tree` rewind, `/fork`, edit, regenerate,
    `/compact`). Start a new session and replay (below).
- `/clone` and any `/fork` whose history still equals the source binding's
  full prefix: call `session/fork` on the source `agy` session so both Pi
  sessions have their own `agy` session without a replay. Decide by prefix
  match, not by command name.

### Replay

The replay is one prompt, because ACP cannot add assistant messages without a
generation. Build it from content blocks, not one text blob: text blocks
labeled by role, native image blocks, and `resource` blocks for large tool
output.

- After `/compact`, Pi's `context.messages` already holds the summary instead
  of older messages, so replays are usually small.
- Keep the replay under the single-step budget measured in E3. Inline the
  newest messages that fit. Write older history to
  `<pi agent dir>/antigravity-bridge/replay/transcript-<id>.md` and tell the
  model to read it with Pi's `read` tool before continuing.
- Images: write every history image to
  `<pi agent dir>/antigravity-bridge/replay/<sha256>.<ext>` (written once,
  stable path), and leave a marker in its place, such as
  `[image: <path> - use read to view it]`. Inline as native image blocks only
  the latest turn's images and any newer images that still fit the budget. No
  image is dropped; older ones are loaded on demand.

### Commands

Keep one status command (like pi-claude-code's `/claude-code-status`):
executable path, sign-in state, tier, whether a process is running. Point the
user to `agy acp --login` for sign-in. Drop `/agy mode`, `/agy bridge`,
`/agy agent-mode`, `/agy sessions`, and the config file options that only
served removed features. Keep `PI_AGY_BIN` and `PI_AGY_GEMINI_DIR`.

### Removed

`hybrid` and `agy-tools` modes, mirror tools and renderers, background-task
UI, sandbox, execution modes, permission prompts for built-in tools, bridge
toggles and the plugin mounter, SQLite checkpoint sync, session import,
`shareAgySkillsToPi`, the extension's catalog cache, auth hot-reload beyond
restarting the process, and upstream's Chinese docs.

## Experiments to run before building on them

Use the cheapest available model and the shortest prompts. Report the quota
used. Record the results in this plan.

- **E1** `systemPrompt.append`: confirm the format, that the model follows it
  under the custom agent, and whether `session/fork` and `session/resume` keep
  it.
- **E2** `session/fork` under the custom agent: does it accept new
  `mcpServers`, and does the forked session see the earlier history?
- **E3** Single-step size: send a prompt of about 80k tokens. Does `agy` cap
  or cut it, and at what size? Set the replay budget from this.
- **E4** MCP: which transports work, what the tool-call timeout is, and
  whether calls to our MCP tools ask for permission.
- **E5** `session/resume` in a new process after the old one was killed: does
  the model still see the history?

### Results (agy 1.5.25, 2026-12-07)

E1, E2, E4 and E5 ran against the fake model gateway (a throwaway `HOME` and
`--gemini-dir`, `AGY_LLM_GATEWAY_URL` pointing at a local Gemini-format
server), so they used no quota. E3 also ran there; see below for why the real
backend was not needed. The only real-account call was one model-list probe
(`initialize` + `session/new` + `session/close`, no prompt, no quota); it left
one empty conversation file, `ee51331c-c44f-40a6-8032-21d5a791f2aa.db*`, that
the sandbox did not let me delete. Scripts are in the session scratchpad
(`exp/e1*.mts`, `e2*.mts`, `e3*.mts`, `e4.mts`, `e6.mts`).

- **Custom agent needs `--process-per-session` for ACP MCP servers.** Without
  it, a custom agent (`--agent pi-bridge`, any frontmatter, even an empty
  one) never shows `mcp_pi_*` tools to the model, although `agy` does call
  `tools/list` on our server. With `--process-per-session` they appear. The
  default agent shows them either way. HTTP MCP (`type: "http"`) works; no
  stdio shim is needed. `initialize` does not advertise `mcpCapabilities` in
  either mode.
- **The managed agent leaves three `agy` tools.** With upstream's `pi-bridge`
  frontmatter the model sees exactly `mcp_pi_<tool>...`, `list_resources`,
  `read_resource` and `manage_task`. `disabledTools` in the agent file has no
  effect (it is an MCP server field), and a `tools:` allowlist naming the MCP
  tool makes every prompt end with no model request. Accepted: the three
  leftovers are harmless.
- **E1 system prompt.** Under the custom agent the request's
  `systemInstruction` is exactly the `systemPrompt.append` text (35 bytes in
  the test; the default agent adds about 14 KB of its own prompt first).
  Neither `session/fork` nor `session/resume` keeps it: both send an empty
  `systemInstruction` unless the call carries its own `_meta` append, which
  then works. Resuming a session that is already loaded in the same process
  appends a second copy of the prompt and a second copy of the MCP server,
  so a session is resumed only once per process. Whether a real model obeys
  the prompt was not tested; it is the whole system instruction, so it is
  the strongest instruction the model gets.
- **E2 fork.** `session/fork` copies the full history (the forked request
  carries every earlier turn) and takes new `mcpServers` and a new `_meta`
  system prompt. The first `session/fork` in each `agy` process fails with
  "failed to clone trajectory"; the same call succeeds when retried, with or
  without a delay. Fork therefore also serves as the cheap way to change the
  system prompt or the tool list of a bound session (E1 "cheaper supported
  way").
- **E3 single step.** `agy` cuts the text of one user step at 192,000 bytes
  (the whole `<USER_REQUEST>` wrapper, all text blocks together) and appends
  `<truncated N bytes>`. A 90,000-word, 180 KB prompt passed untouched, so
  `agy` applies no local token cap; the 64,000-token claim is not an `agy`
  limit. ACP `resource` blocks are inlined into the same step as
  `@[path] (editor contents)`, so they count against the same 192 KB and give
  no extra room. The real backend was not tested because a byte budget well
  under 192 KB (150 KB of text is at most about 50k tokens even for dense CJK
  text) stays under any 64k-token backend cap. Replay budget: 150,000 bytes of
  inline text per prompt.
- **E4 MCP.** HTTP transport works with `--process-per-session`. `agy`
  injects a required `toolSummary` string into every MCP tool's schema and
  strips it before calling our server. Every MCP call is preceded by
  `session/request_permission` (`allow` / `deny` options), so the bridge must
  answer `allow`. Parallel function calls in one model response are run one
  at a time: the second MCP request arrives only after the first is
  answered. The tool-call timeout is 180 s ("timed out after 3m0s"); the
  model then gets an error result and the turn continues. `session/cancel`
  closes the held HTTP request at once, resolves the prompt with
  `cancelled`, and records "Tool execution was canceled" as the tool result.
  A second `session/prompt` sent while a tool call is held (steering) makes
  the first prompt resolve with `end_turn` at once; the second prompt then
  carries the rest of the turn, and its text is added after the tool result.
- **E5 resume.** After killing the process, `session/resume` in a new
  process restores the full history. `agy` adds a low-priority system
  message that subagents and background tasks were stopped by a restart.

## Steps

1. Scaffold: rename the package to `@milanglacier/pi-antigravity-bridge`
   (upstream owns the unscoped npm name), reset the version to `0.1.0`, start
   a new English `CHANGELOG.md`, update Pi dev dependencies to the installed
   1.8.0 line, strict `tsconfig`, remove upstream source, tests, docs and
   assets that the new design does not use.
2. ACP client, binary resolution (with Windows), process lifecycle.
3. Provider and model catalog with the short-lived probe.
4. Run E1–E5 and record the results here.
5. Streaming without tools, including one-off summary requests.
6. MCP bridge with held tool calls.
7. Bindings, prefix checks, `session/fork` for clones, and replay with files.
8. Status command, README in English, CHANGELOG.
9. End-to-end suite (`npm run test:e2e`) against the fake model gateway.

### Progress (2026-12-07)

All steps are done; nothing is committed. Files:

- `src/acp/` — `protocol.ts` (ACP types, NDJSON parser), `binary.ts`
  (resolution, `.cmd` launch through `cmd.exe`, process tree kill),
  `connection.ts` (one `agy acp` process), `agent-file.ts` (managed agent).
- `src/catalog.ts` (model aggregation, model/thinking selection, short-lived
  probe, probe file cleanup), `src/provider.ts` (provider, sign-in check,
  24-hour freshness), `src/runtime.ts` (long-lived process, idle kill, MCP
  routes, sessions, turns, held calls), `src/stream.ts` (streamSimple,
  continue/fork/replay, one-off summary sessions), `src/bindings.ts`,
  `src/transcript.ts` (prefix hashes, prompt building, replay files),
  `src/notices.ts` (quota notices in reply text), `src/mcp/` (loopback MCP
  server, schema clean-up), `src/index.ts` (events, status command).
- Unit tests: `test/*.test.ts` with `test/fixtures/fake-agy.mjs` (launched
  through a shell script, or a `.cmd` file on Windows, from a directory with
  a space in its name). End-to-end: `test/e2e/` (fake Gemini gateway, Pi RPC
  harness, a fixture extension that adds `/e2e-tree` because RPC mode has no
  tree navigation).

### Deviations from the design, and why

- **`--process-per-session`.** The process is started as `agy acp --agent
  pi-bridge --process-per-session --disable-telemetry`. Without the flag a
  custom agent never sees the ACP MCP servers (E1/E4 results). There is
  still one front process per Pi process; each `agy` session runs in a worker
  child, and the whole tree is killed together.
- **No stdio shim.** HTTP MCP works, so only the loopback HTTP server is
  used.
- **One tool call per assistant message.** `agy` runs parallel function calls
  one at a time and asks for the next only after the previous one is
  answered (E4), so tool calls cannot be collected into one Pi message. Each
  Pi turn ends with the single call that `agy` is waiting on.
- **System prompt and tool changes use `session/fork`.** When Pi's system
  prompt or tool list changes while the history still matches, the bound
  session is forked with the new `_meta` prompt and MCP route instead of a
  replay (E1/E2 show fork copies history and takes new values). Fork is
  retried once because the first fork in each `agy` process fails.
- **No `resource` blocks.** `agy` inlines them into the same 192 KB step
  (E3), so large content is written to files instead: history beyond the
  150 KB budget goes to `transcript-<hash>.md`, a single oversized current
  message is cut and saved as `message-<hash>.md`, and history images beyond
  their budget (8 images, 4 MB) are saved as `<sha256>.<ext>`.
- **Bindings are saved from `turn_end`.** The plan's `pi.appendEntry` record
  is returned as a `custom` entry from the `turn_end` handler, so it lands
  right after the assistant message it describes; `agent_end` and
  `session_shutdown` save any record left over. A record also carries the
  owning Pi session id and hashes of the system prompt and tools, and a
  turn that ended in an error or abort writes a `dirty` record so that
  session is never continued.
- **Clone detection needs this process's memory.** A record copied from
  another Pi session is forked only when this Pi process knows that `agy`
  session's current state (kept in a process-wide tracker that survives
  Pi's per-session extension reload). Otherwise, for example after a
  restart, the clone replays, because the source may have moved on.
- **Sign-in check.** `check()` runs `agy models` (about one second, no model
  request) and caches the answer for ten minutes (fifteen seconds when
  signed out). `agy models` has no `--gemini-dir` flag, so it checks the
  default sign-in even when `PI_AGY_GEMINI_DIR` is set.
- **No seed models.** The provider has no static models; before the first
  probe the list is empty, which avoids showing models the account lacks.
- **Permission requests.** `agy` asks permission for every MCP call; the
  bridge allows calls to Pi's tools and rejects anything else.
- **The process is killed on every `session_shutdown`**, including session
  switches. The next turn resumes the `agy` session in a new process (E5).
- **Long tool calls.** After 165 s the held MCP call is given up and the
  `agy` turn is cancelled; `agy` records "Tool execution was canceled".
  Pi's result is later sent as a labeled message that tells the model the
  call finished. This path has no automated test.
- **The manual real-model smoke test was dropped.** The end-to-end suite
  replaced it, per the updated Verification section. No real model request
  was made during this work.

### Known gaps

- A Pi crash between `agy` finishing a turn and Pi saving the reply can leave
  the `agy` session one turn ahead of the saved binding; the next run would
  then send that turn's user message again. Aborted and failed turns are
  covered by `dirty` records.
- `list_resources`, `read_resource` and `manage_task` stay visible to the
  model (see E1–E5 results); their permission requests are rejected.
- `options.onPayload` is called with the ACP prompt, but a replacement payload
  it returns is ignored.

## Verification

- `npm run check` passes with this directory as cwd.
- Tests use a fake `agy acp` over stdio. Cover the contracts: catalog
  freshness (no process when fresh), probe process is killed, idle kill,
  prefix match vs replay decisions, held tool call round trip, `.cmd` quoting.
- End-to-end suite, `npm run test:e2e`, kept out of `npm run check`. It runs
  the real `pi` (the version in `package-lock.json`, driven through its RPC or
  print mode) with this extension loaded by path, and the real `agy` binary,
  with no real model and no sign-in. Each test uses a scratch cwd, an isolated
  Pi agent dir, and a temporary `HOME` and `--gemini-dir` for `agy`, so it
  never touches the user's `~/.pi` or `~/.gemini`. `agy` talks to a local fake
  model gateway:
  - Set `AGY_LLM_GATEWAY_URL=http://127.0.0.1:<port>` and
    `AGY_LLM_GATEWAY_API_KEY=<anything>`. Verified on agy 1.5.25: with an
    empty `HOME`, `agy acp` needs no sign-in, lists models from
    `GET /v1beta/models?pageSize=1000` (`{"models":[{"name":"models/<id>",
    "displayName", "supportedGenerationMethods", "inputTokenLimit", ...}]}`),
    and sends turns to
    `POST /v1beta/models/<id>:streamGenerateContent?alt=sse` (Gemini
    request format, SSE reply with `data: <GenerateContentResponse>`).
  - `agy` also sends side requests, such as a conversation title request
    whose `systemInstruction` starts with "You are a conversation title
    generator". The fake server must route requests by content, not order.
  - Script replies per test (text, thinking, function calls that name our MCP
    tools). Assert on what the fake server received as well as on Pi's
    output: this is how to check that Pi's system prompt arrived in
    `systemInstruction` (verified: `systemPrompt.append` text appears there),
    that replays carry the right history and images, and that Pi's tools
    appear as function declarations.
  Cover at least:
  - model list appears, and a session that never picks an Antigravity model
    leaves no `agy` process (check the process table);
  - a plain text turn with thinking;
  - a turn where the model calls a Pi tool (`read` or `bash`) and uses its
    result;
  - Pi's system prompt reaches the model (for example, an instruction in a
    project `AGENTS.md` that the reply must follow);
  - a `/tree`-style rewind or edit that forces a replay, and a clone that
    uses `session/fork`, with the model still seeing the earlier history;
  - `/compact` followed by a turn.
  Skip the suite with a clear message when `agy` is missing. Run it once at
  the end and report the result.
