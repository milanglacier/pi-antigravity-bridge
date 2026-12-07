# @milanglacier/pi-antigravity-bridge

A [Pi](https://pi.dev) extension that lets you use the models from your Google
Antigravity account in Pi. It talks to the model through the official
Antigravity CLI (`agy`), and Pi does everything else: Pi's tools, Pi's
tool approvals, Pi's instructions (your `AGENTS.md` files, skills, and tool
rules), compaction, and the session tree. The model never sees Antigravity's
own tools.

Antigravity keeps its own system prompt. Pi's instructions reach the model at
the start of the conversation, and again when they change. Parts of Pi's
default system prompt that only describe Pi itself are left out: its opening
introduction, its tool list (the model gets the tools directly), and the
pointers to Pi's documentation.

## Requirements

- Pi 1.8 or newer.
- Node.js 22.19 or newer.
- The Antigravity CLI (`agy`), installed and signed in. Run `agy` once in a
  terminal and sign in, or run `agy acp --login`.

Windows is supported, but it has not been tested on a real Windows machine.

## Install

```bash
pi install git:github.com/milanglacier/pi-antigravity-bridge
```

To try it for one session without installing:

```bash
pi -e git:github.com/milanglacier/pi-antigravity-bridge
```

## Use

1. Start Pi and open `/model`.
2. Pick a model from the `antigravity` provider. The list shows the models
   your Antigravity plan offers, one entry per model.
3. Choose a thinking level as usual. It maps to the model's Antigravity
   thinking levels; if the model lacks the exact level, the closest one is
   used.

The model list is read from `agy` again when it is more than a day old.

Everything you know from Pi works as usual: tool calls and approvals,
images, steering while the model works, `/tree`, `/fork`, `/clone`,
`/resume`, and `/compact`.

### Long history and long tool output

After you change the history with `/tree`, `/fork`, `/compact`, or by editing
an earlier message, the model receives the whole Pi history again. If that
history is too long, its oldest part is saved to a Markdown file, and the
model reads that file with Pi's `read` tool when it needs it.

When a tool's output is longer than about 10 KB, the model sees only its start
and its end, and it reads the rest from a file when it needs it. Pi still shows
you the full output.

### Background process

The extension starts one `agy` process the first time you send a message to
an Antigravity model. It stops that process after five minutes without a
message, when you switch to a model from another provider, and when Pi
exits. A Pi session that never uses an Antigravity model starts `agy` only
briefly, to read the model list and the sign-in state.

## Command

| Command | What it shows |
|---|---|
| `/antigravity-status` | The `agy` executable and its version, whether you are signed in, your Antigravity plan, why the last model list refresh failed (if it did), and whether the `agy` process is running. |

## Settings

Set these as environment variables:

| Variable | Meaning |
|---|---|
| `PI_AGY_BIN` | Path to the `agy` executable. By default it is found on `PATH` or in the usual install locations. |

## Files

The extension writes files in two places:

- `~/.pi/agent/antigravity-bridge/replay/` holds the history and tool output
  files that the model reads. You can delete them at any time, but the model
  then cannot read that part of a conversation that still uses them.
- `~/.gemini/config/agents/pi-bridge/agent.md` tells `agy` not to offer the
  model its own tools.

## Credits

This project started as a fork of
[onprs/Pi-Antigravity-Bridge](https://github.com/onprs/Pi-Antigravity-Bridge)
and was rewritten on the design of
[earendil-works/pi-claude-code](https://github.com/earendil-works/pi-claude-code).
It is released under the MIT license; see [LICENSE](LICENSE).
