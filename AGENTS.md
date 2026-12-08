# pi-antigravity-bridge

A Pi extension that uses the Google Antigravity CLI (`agy acp`) only to talk to
the model. Pi owns everything else: tools, approvals, Pi's instructions,
compaction, and the session tree. `agy`'s built-in tools are never offered to
the model.

This repo is a fork of
[onprs/Pi-Antigravity-Bridge](https://github.com/onprs/Pi-Antigravity-Bridge),
rewritten on the design of
[earendil-works/pi-claude-code](https://github.com/earendil-works/pi-claude-code).
It does not track upstream; do not port upstream features without asking.

## Writing

Write in plain, simple language EVERYWHERE: **comments, docstrings, commit
messages, docs, README documentation, and explanations to the user**. Write
everything in English.

### Code, Comments & Docstrings

The text in the repo must read as the final, clean version. It should carry
no trace of the back and forth it took to get there, as if it had never been
written any other way. Describe only the current state:

- Describe only current behavior in code, docstrings and inline comments. Do
  not mention what changed or contrast it with earlier behavior.
- The only place where contrasting with earlier behavior is acceptable is in
  **commit messages or plans**, where readers have the relevant context.

### README

The README is for people who install and use the extension. It covers what it
does, how to install, configure, and run it, the available commands and
settings, and how to read their output.

- Keep implementation details out of the README: how something works inside,
  internal names, JSON field names, test setup, and investigation results. Put
  those in code comments, plans, review notes, or commit messages.
- Edit the README only when a change affects what a user does or sees.

### Commit Messages & Communication

Write commit messages and explanations to the user in plain English, since the
user has not read the code. Use complete sentences, not compressed jargon or
dense noun phrases. Bad: "lazy worker reaping". Good: "stop the agy process
after five idle minutes so Pi sessions that do not use Antigravity models do
not keep one running". Do not coin terminology; say what the thing does
instead.

Write the subject as a full, clear sentence that names the real outcome. In the
body, write full sentences that explain why each change was made.

## Changelog

Record only breaking changes, new features, and important bug fixes, described
as what users receive rather than how it was built. A bug has shipped only when
it reached a released version. A fix belongs in the changelog only for a bug
that shipped; bugs in features still under development stay out, including
mistakes made and fixed during the same task.

## Tests

Add a test only when it protects behavior that users rely on, or a contract that
other code depends on. Every test must be worth its maintenance and run time.

- Write a regression test only for a bug that shipped, as defined under
  Changelog. For a bug that never shipped, fix it and move on. If the feature's
  behavior needs coverage, test the final behavior, not the mistake made along
  the way, and do not call it a regression test.
- Do not write tests for test tooling: benchmarks, fixtures, test harnesses, or
  debugging scripts. To check them, run them once and report the result.
- Do not lock incidental details into tests, such as fixture hashes, exact item
  counts, or generated sizes, unless that value is a real contract.
- If you are unsure whether a test is worth keeping, ask instead of adding it.

There are two suites:

- **Unit tests** (`npm test`, part of `npm run check`) must never call a real
  model. They run against a fake `agy acp` process.
- **End-to-end tests** (`npm run test:e2e`) run the real `pi` and the real
  `agy`, but must never reach a real model or the user's sign-in. Run them
  after changes to the ACP protocol handling, the MCP bridge, or the provider
  contract, and when bumping Pi or `agy`, since those releases can break these
  areas without failing the unit tests.

To check that a real turn works, you may run a manual smoke test: the real
`pi` with the user's signed-in `agy` and a real prompt. The account cost is
acceptable, but keep the prompt trivial, such as "Reply with just ok.", so the
model does little work and uses few tokens.

## Types and checks

- Use the real Pi types from `@earendil-works/pi-*` in `node_modules`. Do not
  guess API shapes, and do not add local SDK shims, broad casts, or `any` to
  get a green typecheck.
- Run `npm run check` (typecheck and tests) with this directory as cwd after
  code changes.

## Code review

When asked to review a change, run the style review in its own subagent that
follows the `review-style` skill and checks only code and writing style. Keep
logic reviews, which cover correctness, behavior, performance, security, and
test coverage, out of that subagent; split them across as many reviewers as the
change needs.

Merge all results into one review and remove duplicates. Keep the style
reviewer's `[S1]`–`[S3]` tags so style findings stay apart from the logic
findings' `[P0]`–`[P3]` tags. If subagents are not available, do the style
review as a separate pass after the logic review.

# Important Notes About the Codebase and Rabbit Holes

These tips and notes are maintained as a reference for future development. They
document the “rabbit holes” we’ve encountered before. Agents should keep them
in mind to avoid introducing features or fixes that cause regressions.

## Writing Notes Guide

When a user asks to add a note to `AGENTS.md`, capture durable project knowledge that helps future agents avoid repeating the same mistakes.

Expected content:

- The problem, edge case, or project-specific constraint, described with short detail and examples to recognize it later.
- The intended behavior or invariant to preserve, expressed in terms of outcomes.
- Relevant context about where the issue appears, if it helps identify the area in the future.

Avoid turning the note into a step-by-step implementation plan. Do not include granular patch instructions.

## Record pitfalls, not a description of the code

This file records only pitfalls that the code does not make obvious. Do not note
implementation details, repeat what the code already shows, or write long
descriptions. Those details go stale and bury the warning. Record an outcome
only when it is a hard contract that must be preserved, not when the code
already makes it clear.

## Never touch agy's traffic, credentials, or private storage

`agy` signs in to Google with its own OAuth login. Do not proxy or rewrite its
requests, read its tokens, or read or write its conversation databases under
`~/.gemini`. Antigravity's terms treat rewriting requests as unsupported and a
risk to the user's account, and the database format changes between `agy`
releases. Use only the public ACP protocol and MCP. There are two allowed
exceptions: deleting the empty conversation files that a model-list probe
leaves behind, and checking whether `agy`'s sign-in file exists, without
opening it, so Pi can start without waiting for `agy models`. The fake model
gateway in the end-to-end tests does not break this rule, because it serves a
throwaway `agy` data directory and never sees real traffic.

## agy owns the conversation, Pi owns the transcript

Unlike Claude Code, `agy` cannot be pointed at a local relay, so the model sees
`agy`'s copy of the conversation, not Pi's. Every Pi turn must be checked
against what the bound `agy` session has already seen. When they no longer
match, start a new `agy` session and replay Pi's history instead of sending a
partial update that the model would misread.

## Antigravity refuses requests that carry Pi's system prompt

Antigravity's servers refuse a request when its system prompt identifies Pi,
for example Pi's default opening line ("You are a coding assistant running
inside pi, a coding agent harness") or Pi's docs section. Pi's prompt is
refused there even without those parts. `agy` retries quietly for about two
and a half minutes and then ends the turn with `⚠ RESOURCE_EXHAUSTED (code
429)`, so it first looks like a hang and then like a quota error. Pi's
instructions must therefore not go through `systemPrompt.append`; `agy`'s own
system prompt stays in place, and Pi's instructions travel in the prompts. The
fake model gateway in the end-to-end tests cannot catch this, so run a manual
smoke test after changing how instructions are sent and after bumping Pi or
`agy`.

## Keep the model limits current

`agy` adds and renames models often. Their context windows and output limits
are kept by hand in `src/catalog.ts`, and a model missing from it falls back
to a generic default, so Pi compacts at the wrong point. Review it on every
`agy` bump and as regular maintenance. Do not add a built-in model list: which
models are available depends on the account.
