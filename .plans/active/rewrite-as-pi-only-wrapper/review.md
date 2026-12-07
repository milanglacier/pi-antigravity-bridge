# Review of the rewrite

Three reviewers: one style reviewer (`review-style`), one logic reviewer for
the ACP client, process lifecycle, catalog, provider and MCP server (A), and
one logic reviewer for `stream.ts`, `bindings.ts`, `transcript.ts` and
`notices.ts` (B). Experiment scripts from reviewer A are in the session
scratchpad under `review/`. Line numbers refer to the tree at review time.

## Logic findings

### [P1] Compaction and branch summaries lose their instructions (B)

`src/stream.ts` `runOneOff`, `src/transcript.ts` `cutEntry` and `buildPrompt`.
Pi sends a summary request as one user message:
`<conversation>…</conversation>`, then the summary instructions at the end
(`pi-coding-agent/dist/core/compaction/compaction.js` `generateSummaryWithUsage`).
A one-off session has no tools, and `cutEntry` keeps only the first ~150 KB
with a note that the rest "cannot be read in this session". Confirmed with a
225 KB conversation: neither the instructions nor the newest turn were sent.
Compaction runs exactly when the context is large, so real compactions
summarize only the oldest part, and Pi then replaces the history with that.

Fix: give one-off sessions a private read-only MCP tool that the bridge
answers itself (limited to the files it wrote; it never ends a Pi turn), and
never cut the tail of the current message: keep the head and the tail inline
and move the middle to a file the model can read with that tool.

### [P1] Replaced agy sessions are never closed; each keeps a ~240 MB worker (A)

`src/runtime.ts` `closeSession` is only called for one-off sessions.
`bindSession` in `src/stream.ts` drops the session it replaces (replay, and
fork after a system prompt or tool change) without closing it, so its worker,
its `AgyRuntime.sessions` entry and its MCP route stay. Measured with the real
Pi and `agy`: workers went 1 → 5 over four turn + `/compact` cycles, each
about 240 MB RSS. `session/close` makes a worker exit within 3 s, and a closed
session can still be resumed later.

Fix: after a successful replay or fork, close the replaced session unless it
has a running turn (a later `/tree` back to it resumes it). Optionally also cap
loaded idle sessions.

### [P1] A second Pi session in the same process takes over the provider and binding state (B)

`src/index.ts`, `src/bindings.ts` (`setSource`, `take`, `takeAll`),
`src/stream.ts` (`cancelOthers`). pi-subagents runs subagents in-process with
the parent's model runtime and loads the default extensions. The subagent's
copy of this extension calls `pi.registerProvider`, which replaces the
provider by id in the shared runtime and is never undone. After that:

- the main session's requests go through the subagent's `AgyRuntime`; a call
  the main session holds (the subagent tool) is then resumed in a second `agy`
  process while the first still holds it;
- `cancelOthers` in one session cancels the other's turn, which Pi reports as
  aborted;
- `tracker.setSource` is process-wide, so the main session plans against the
  subagent's records (every turn forks) and loses its source when the subagent
  shuts down;
- `takeAll()` writes the other session's pending records into this session.

Fix: one runtime and one provider registration per process (in the global
store, like the tracker) with a reference count so one session's shutdown does
not dispose it; one source per Pi session id, looked up by
`options.sessionId`; `take`/`takeAll` return only the caller's records;
`cancelOthers` only touches sessions of the same Pi session.

### [P2] One failed model probe leaves the user with no models (A)

`src/provider.ts` `fetchModels`, `src/catalog.ts` `probeModels`. This is the
likely cause of the flaky first e2e test. Pi runs one network refresh per
start with a 15 s deadline; if the probe throws or misses it, nothing is
published, Pi discards the error, and nothing retries. RPC and print users
(for example Tau) get no Antigravity models until restart; interactive users
recover by opening `/model`. Returning users keep their stored list. Could not
be reproduced in 40+ stress runs; the trigger is unconfirmed.

Fix: retry once inside `fetchModels` on errors that are not aborts; keep the
last probe error in `ProviderState` and show it in `/antigravity-status`; in
the e2e test, print the status output or `agy` stderr when the list never
appears.

### [P2] Sign-in check runs ~6 `agy models` at once on every Pi start (A)

`src/provider.ts` `signInStatus`. No shared in-flight request; Pi calls
`check()` from several passes at once. Each call fetches the model list from
Google with a real account, and the burst repeats when the cache expires.

Fix: cache the pending promise per binary.

### [P2] A held tool call that Pi will never answer stays open for 165 s (B)

`src/stream.ts` (detached note), `src/runtime.ts` hold timer. After Esc during
a tool, a blocked tool, or a run that ends after a tool, Pi makes no further
provider call, so the `agy` turn stays held until the timer; after the timer's
cancel nothing calls `scheduleIdle`, so `agy` runs until session shutdown. The
late result is then sent with "It has now finished; do not call it again",
which is wrong for an error or abort.

Fix: in `agent_end`, give up any still-held call and cancel its turn; make the
note depend on `isError`; call `scheduleIdle` after the timer's cancel.

### [P2] Ordinary model text can end the turn as a quota or sign-in error (B)

`src/notices.ts`. Any reply line starting with `⚠` that mentions sign in,
quota, rate limit, 429 and similar becomes an error (for example "⚠ You must
sign in to npm first"); the binding is marked dirty and Pi may retry on
rate-limit text, so the same reply can loop.

Fix: match only `agy`'s exact notice formats, or only a notice that arrives as
its own chunk at the start of a message or right before the turn ends. Add a
unit test for `NoticeFilter`.

### [P2] A normal chat with no tools is treated as a summary request (B)

`src/stream.ts` `createStream` picks `runOneOff` whenever there are no tools.
With no active tools every turn opens a new session, replays everything, and
records no binding.

Fix: use one-off only for requests that look like summaries (a single user
message and no assistant history); otherwise bind normally with no MCP server.

### [P2] Tool or system prompt changes during a running agent turn are ignored (B)

`src/stream.ts` `bindSession` skips the fork while a call is held
(`changed && !running`), and the MCP route keeps the old tool list. A tool
turned on mid-run stays invisible to the model; a removed tool can still be
called.

Fix: when the tool list or system prompt changes while a call is held, answer
the held call, cancel the turn, fork with the new setup, and send the result
as a labeled prompt (the hold-limit path).

### [P3] Smaller logic findings

- (A) Signed-out users still get a probe: set `refreshModelsAuth:
  "configured"` so the network phase runs only when `check()` passes.
- (A) `ProviderState` is per extension instance, so the sign-in cache and
  plan reset on every session switch, and the plan is set only by probes
  (skipped for 24 h), so `/antigravity-status` usually says "unknown". Read
  `_meta.antigravity.tier` from `session/new`/`resume`/`fork` too, and keep
  `ProviderState` in the global store.
- (A) A cancelled `session/new` still creates a session and worker in `agy`.
  On abort, wait for the late response and close that session.
- (A) The idle timer can kill `agy` between `connect()` and `prompt()`. Count
  requests in progress as activity.
- (A) `agyEnv` overwrites a lowercase `no_proxy` on POSIX. Merge both
  spellings.
- (A) The permission check falls back to the tool call `title`, which can come
  from model text. Match on the tool name with the `mcp_pi_` prefix only.
- (B) Errored and aborted assistant messages are included in replays, updates
  and hashes. Filter them in `conversationMessages`, as pi-ai's
  `transformMessages` does.
- (B) The "Continue." prompt sent when there are no new messages makes `agy`'s
  history differ from Pi's. Add it to the hash chain or replay instead.
- (B) `session.detached` lives only in memory, so the time-limit note is lost
  after a fork, resume or restart. Carry it over on fork or store it in the
  binding record.
- (B) A text or thinking chunk still in flight on stdout when the MCP call
  arrives lands in the next Pi message; a queued `toolCall` event for a call
  that was already settled is still handed to Pi. Drop stale tool-call events
  for settled calls.

### Checked and found correct

Prefix check (rewind, fork, edit, regenerate, compaction and context edits all
replay); `/clone` forks only when the source state is known; a dirty record
blocks older records; resume re-sends the system prompt; each session is
resumed once per process; workers exit when the front process dies; the probe
only talks to loopback in tests and closes its session and process tree;
`.cmd` quoting matches cross-spawn; MCP routes are loopback with random paths.

## Test coverage gaps

Proposed tests, each for a real contract:

- a summary request over 150 KB keeps its instructions (would have caught the
  first P1);
- replaced `agy` sessions are closed;
- two Pi sessions in one process keep separate state;
- the hold-limit fallback, with a short limit against the fake `agy`;
- abort while a tool call is held;
- steering (tool result plus a user message in one call);
- `NoticeFilter` does not treat ordinary text as an error;
- a failing `agy models` marks the provider not configured, and a failed probe
  keeps a stale stored list;
- `/resume` in a new Pi process continues from the saved binding.

## Style findings

- [S2] `src/runtime.ts` comment points to the plan ("see steering in the
  plan"); state the reason in place.
- [S2] `src/stream.ts` `isJsonObject` duplicates `isRecord` from
  `acp/protocol.ts`.
- [S2] The "agy was not found" message is written out four times
  (`index.ts`, `provider.ts` twice, `runtime.ts`), and `acp/binary.ts`
  hard-codes `"PI_AGY_BIN"`. Define one message next to `LOGIN_HINT` and move
  `ENV_AGY_BIN` where `binary.ts` can import it without a cycle.
- [S2] Unused test code: `FakeGateway.setResponder`, `lastUserContent` (its
  docstring is also wrong), `Harness.root`/`work`, the fake agy's `cancelled`
  field.
- [S3] `acp/protocol.ts` keeps a stdio MCP server variant and a `resource`
  content block that nothing uses.
- [S3] The `mcp_<server>_` prefix is built in two places, and "exposed" names
  two different things (`schema.ts` without the prefix, `stream.ts` with it).
  One helper next to `MCP_SERVER_NAME`; rename the `stream.ts` one to say it
  is the name the model sees.
- [S3] `stream.ts` `replayPrompt`: simplify the "only user messages" check;
  rename `plainUserEntry`, which also returns labeled entries.
- [S3] Spell "cancelled" one way in model-facing text (`stream.ts` uses
  "canceled" once).
- [S3] `catalog.ts` `EFFORT_ORDER` only aliases `EFFORTS`.
- [S3] `transcript.ts` `messageKey`: say that the one-letter keys feed hashes
  saved in Pi sessions, so changing them forces replays.
- [S3] Explain magic numbers: `+ 2` in `textBytes`, the sign-in cache ages in
  `provider.ts`, `MAX_TOOL_NAME_LENGTH = 50` in `mcp/schema.ts`.
- [S3] `mcp/schema.ts` repeats the `sha256` helper from `transcript.ts`.
- [S3] `index.ts` writes binding records with the same loop twice.
- [S3] `config.ts` docstrings: plural for a single variable, and the made-up
  word "turn-less".
- [S3] `notices.ts`: name the inline quota regex and add parentheses to the
  mixed `||`/`&&`.
- [S3] `mcp/server.ts` repeats the client name from `acp/connection.ts`.
- [S3] e2e tests hard-code `"antigravity-binding"` and `"antigravity"`;
  import the constants.
- [S3] `test/runtime.test.ts` mostly tests the catalog; split or rename it.
- [S3] `test/helpers.ts`: say why the fake agy's temp directory name contains
  spaces.
- [S3] Import order in `stream.ts`, `test/runtime.test.ts`, `catalog.ts`.
- [S3] Rewrap the long README line about the agent file.
- [S3] `CHANGELOG.md` dropped upstream's released sections. Intended: this is
  a new package with a new name and version line, so the upstream history does
  not apply.

## Resolution

### Triage

The logic findings were sorted by how much they affect real use.

- **Fix now (real impact):** the three P1 findings. Compaction loses its
  instructions on every real compaction. Replaced sessions pile up workers
  during normal work (compaction, rewind, edit, regenerate, Esc). The
  second-session finding is real for this user: pi-subagents runs subagents in
  the same process with `extensions: true` by default and shares the parent's
  `ModelRuntime` (`parentModelRuntime`), so every subagent start registers the
  provider again and moved the tracker source.
- **Fix now (real but small, cheap to fix):** the notice filter false
  positive, the burst of `agy models` checks, the held call that outlives Pi's
  run, and the failed model probe.
- **Deferred (theoretical or nit):** tool or system prompt changes during a
  running agent turn, and every P3 item except the ones a fix above already
  covers. Worth doing later: drop errored and aborted assistant messages from
  replays, and read `_meta.antigravity.tier` from `session/new`, `resume` and
  `fork`.

### Fixes and decisions

**Compaction and branch summaries keep their instructions.** A current
message that is over the inline budget now keeps its start and its end inline,
and only the middle goes to a file. The note in the middle gives the byte
offset to read from. Pi puts the summary instructions at the end, so they
always reach the model.

Decision: the bridge serves its own read-only tool, `antigravity_read_history`,
only in sessions where Pi offers no `read` tool. That includes every summary
request, because Pi sends those with no tools and fails a summary whose reply
calls a tool ("Summarization attempted to call a tool"). The tool reads only
files under the replay directory and returns images as image content. The
runtime answers it on the MCP route, so the call never reaches Pi and never
ends a Pi turn. In every other session, prompts point to Pi's `read` as
before. The note in a cut message gives both the line range (for Pi's `read`)
and the byte range (for the history tool).

Considered and rejected: serving the history tool in every session. It would
keep history reads out of Pi's transcript (reads through Pi's `read` add the
history back after a compaction) and avoid approval prompts for the replay
directory. The user chose to keep Pi's `read` where it exists, so the model
sees only Pi's tools and the user sees the reads.

Decision: a request runs in a one-off session only when it looks like a summary
request: no tools and a single user message. This also fixes the P2 finding
"A normal chat with no tools is treated as a summary request". A tool-less
chat's first turn still runs one-off, which is harmless; its second turn binds
normally.

Measured with the real `agy` 1.5.25 while doing this: `agy` cuts any tool
result over roughly 10 KB (between 10,100 and 12,000 bytes, for the whole
result, not per content block) down to a ~10 KB preview, and points the model
to a copy under `~/.gemini/antigravity-cli/brain/`. `agy` expects the model to
read that copy with its own file tools, which the agent file turns off. In a
summary session nothing can read it; in a normal session only Pi's `read` can,
and its output is cut the same way.
The history tool therefore returns 8,000-byte pages. Checked end to end with a
220 KB message and `/compact`: the summary request kept Pi's instructions, the
model read the middle through the history tool, and no `agy` process was left.

**Replaced sessions are closed.** `AgyRuntime.use(session, owner)` records which
Pi session continues which `agy` session. When a Pi session moves to a
different `agy` session (after a replay, or a copy made because the system
prompt or tools changed), the runtime cancels and closes the sessions that Pi
session used before, unless it moved back to one of them meanwhile. A later
`/tree` back to a closed session resumes it. This replaces `cancelOthers`,
which cancelled turns of every Pi session. Measured with the real Pi and `agy`:
over four turn + `/compact` cycles, the worker count stays at 1 (it was 1 → 5).
Decision: no cap on loaded idle sessions; closing replaced sessions removes the
growth, and the idle stop handles the rest.

**One process-wide runtime and provider.** `index.ts` keeps the provider state,
runtime, binding tracker, provider and per-session working directories in one
global store. Each extension instance registers that same provider, so a
subagent's registration replaces the provider with itself. The tracker keeps
one entry source per Pi session id and looks it up by `options.sessionId`,
which Pi sets to `sessionManager.getSessionId()`. `takeAll` returns only the
caller's records. Session shutdown closes only that Pi session's `agy`
sessions, and the runtime is disposed when no Pi session is left. Switching
one session to another provider closes only that session's `agy` sessions and
stops `agy` only when nothing else is loaded. New sessions use their own Pi
session's working directory, so a subagent in a worktree gets its worktree.
Sharing `ProviderState` also covers the P3 note that the sign-in cache reset
on every session switch.

**Notice filter.** An error notice must be a line that starts with a plain `⚠`
(agy prints `⚠ %s`; models usually write the emoji `⚠️`) followed by
`agy`'s own wording: quota reached or exceeded, `RESOURCE_EXHAUSTED`,
exhausted capacity, usage or rate limit reached, too many requests, service
disabled, account disabled or suspended, authentication required, OAuth
session expired. The wording comes from upstream's patterns, which were
written against real `agy` output. "sign in" no longer counts, which also
stops `agy`'s plugin sign-in notice from ending a turn. Retry notices still
end the turn only for quota errors. Decision: no check that a notice arrives
as its own chunk, because that is not verified and a missed quota error is
worse than the remaining small risk.

**Sign-in check.** Concurrent checks share one `agy models` run per binary. The
shared run does not take a caller's abort signal; each caller stops waiting
when its own signal aborts. The cache ages are named constants with reasons.

**Held tool call after Pi's run ends.** When the hold limit gives up a call,
the runtime now restarts the idle timer once the cancelled turn ends, so
`agy` stops after the idle time instead of running until shutdown. The late
result note now says "Its real result follows." for an error result instead
of "It has now finished".

Decision: `agent_end` does not give up a held call. If the user writes again
within the hold limit, the held call gets Pi's real result and the turn goes
on with no mismatch between Pi and `agy`. Cancelling at `agent_end` would turn
every such case into the less exact late-result path, and the only cost of
waiting was the `agy` process left running, which the idle timer now handles.

**Failed model probe.** `fetchModels` retries the probe once on an error that
is not an abort. The last probe error is kept in `ProviderState` until a probe
succeeds, and `/antigravity-status` shows it. Not done: e2e diagnostics when
the model list never appears, because that is test tooling; add them if the
flaky first e2e test comes back.

### Found and fixed during this round: long tool results

**[P1] Pi tool results over 10 KiB were cut by `agy`, and Pi's paging hint
then misled the model.** Measured with the real `agy` 1.5.25: `agy` cuts the
text of any MCP tool result over 10 KiB (counted in bytes: 3,900 CJK
characters, 11,701 bytes, were cut) to its first and last ~5 KB, says only
that "the middle" is missing, and keeps the full text under
`~/.gemini/antigravity-cli/brain/`, where `agy` expects its own file tools to
read it. A Pi `read` of a 3,000-line file returns lines 1-867 with "Use
offset=868 to continue"; the model saw lines 1-107 and 854-867, so following
Pi's hint skipped lines 108-853 with no sign of it. `bash` output got two
notes and two files. Pi's own truncation differs per tool (`read`, `grep`,
`find`, `ls` keep the start; `bash` keeps the end; Pi's MCP tools keep 10 KB
of each end of 20 KB; codemode keeps both ends of ~40 KB; extension tools
vary), so every kind of tool could hit this.

Fix: one rule for every Pi tool result that goes back to `agy` through MCP
(`src/mcp/limit.ts`). A result whose text is at most 9,000 bytes passes
unchanged. A longer one is saved whole to the replay directory, and the model
gets a note at the top, about 4 KB of the start, a marker, and about 4 KB of
the end. Cuts fall on line breaks, or inside a line when one very long line
would otherwise use up the space. The note gives the lines left
out, the saved file, and the call that reads them: Pi's `read` with `offset`
and a `limit` sized to stay under the limit, or the history tool with a byte
offset where Pi has no `read`. It also says that its line numbers count the
lines of the saved result, that the saved result is what the tool returned
and may already be shortened by the tool, and that a file named in the tool's
own note (Pi's `bash`, codemode and MCP tools save one) holds the complete
output; otherwise the model sees two files and two sets of line
numbers with nothing to tell them apart. Keeping both ends keeps Pi's own notes, which
sit at the start (MCP, codemode) or the end (`read`, `bash`, `grep`). The
saved file is exactly what Pi returned, so the line numbers match it. Results
that reach `agy` as prompt text (replays, late results) are not affected;
the prompt budget covers them.

Decisions: no per-tool handling (such as mapping `read`'s left-out lines back
to the source file), because it needs each tool's argument meaning and does
not work for extension tools; no rewriting of the model's tool arguments
(such as adding a `limit` to `read`), because Pi's record would then differ
from the model's call and line sizes are unknown in advance; no use of
`agy`'s internal `mcpMaxOutputBytes` setting, which is undocumented.

Checked with the real `agy`: a 51 KB `bash` result reaches the model as
8.6 KB with no cut by `agy`, and a `read` with the note's `offset` and
`limit` returns exactly the first left-out line, at 8 KB, also uncut. The new
end-to-end test covers this, so a future `agy` with a lower limit fails it.

### New findings, not fixed

- **[P2] Images from Pi tools do not reach the model as images.** With the
  real `agy` 1.5.25 and the test gateway, every image in an MCP tool result
  (850 bytes to 120 KB) is replaced by a text line that says it was moved to
  a file under `~/.gemini/antigravity-cli/brain/`; small ones add that the
  model does not support `image/png`. The test gateway's model may simply be
  declared text-only, so this needs a check with a real Gemini model before
  any change. Images do not count toward the 10 KiB text limit.

- **[P3] `agy` offers `list_resources`, `read_resource` and `manage_task`
  whenever a session has an MCP server**, although the agent file lists them
  under `disabledTools`. Normal sessions already had them; summary sessions
  now have them too, since they serve the history tool. No harm seen; check
  whether another agent setting hides them.

### Tests

Added, each for a contract users rely on:

- `test/transcript.test.ts`: a long current message keeps its start and end,
  the history tool reads the middle, and it refuses a file outside its
  directory.
- `test/runtime.test.ts`: the `agy` session that a replay replaces is closed;
  a second Pi session in the process neither cancels the first one's held
  tool call nor takes its pending records.
- `test/notices.test.ts`: reply lines that only mention sign-in or rate limits
  stay text; `agy`'s quota notice ends the reply and its retry notices are
  dropped.
- `test/limit.test.ts`: a long tool result fits under the limit, keeps its
  start and end, saves the full text, and names exactly the lines left out
  with a page size that fits.
- `test/e2e/bridge.e2e.ts`: a long `bash` result reaches the model without a
  cut by `agy`, and the note's read returns the first left-out line.

Not added from the proposed list: the hold-limit fallback, abort while a call
is held, steering, failed `agy models` and stale stored list, and `/resume` in
a new process. They cover code that this round did not change in a way that
needs new coverage.

`npm run check` passes (19 tests). `npm run test:e2e` passes (6 tests) with
the real `agy` 1.5.25 and Pi 1.8.0.

### Style findings

All fixed except these two:

- The README table row for `/antigravity-status` stays on one line, because
  Markdown table rows cannot wrap.
- `CHANGELOG.md` without upstream's sections is intended.

Other changes made with the fixes:

- `modelToolName` in `mcp/server.ts` builds the `mcp_pi_` prefix.
  `schema.ts`'s `exposedToolName` is now `mcpToolName`, and the stream's helper
  is `modelName`.
- `AGY_NOT_FOUND` lives in `config.ts`, and `ENV_AGY_BIN` in `acp/binary.ts`.
- `CLIENT_NAME` is exported from `acp/connection.ts`.
- The unused stdio MCP server and `resource` content types are gone.
- The provider and catalog tests moved to `test/provider.test.ts`.
- The README now says how the model reads saved history, and that
  `/antigravity-status` shows a failed model list refresh.
- No changelog entries were added: these bugs never shipped.
