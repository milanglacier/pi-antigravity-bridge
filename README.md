# @milanglacier/pi-antigravity-bridge

A [Pi](https://pi.dev) extension that lets you use the models from your Google
Antigravity account in Pi. It talks to the model through the official
Antigravity CLI (`agy acp`), and Pi does everything else: Pi's tools, Pi's
tool approvals, Pi's system prompt (including your `AGENTS.md` files and
skills), compaction, and the session tree. The model never sees Antigravity's
own tools.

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

Pi saves the model list and reads it from `agy` again when the saved list is
more than a day old.

Everything you know from Pi works as usual: tool calls and approvals,
images, steering while the model works, `/tree`, `/fork`, `/clone`,
`/resume`, and `/compact`.

### How a conversation reaches the model

Antigravity keeps its own copy of each conversation. When you continue a Pi
session normally, only your new messages are sent. When the history changes
in a way Antigravity cannot follow, such as after `/tree`, `/fork`, editing
an earlier message, or `/compact`, the extension starts a new Antigravity
conversation and sends Pi's history as one message.

If that history is too long for one message, the oldest part is saved to a
Markdown file, and the model is asked to read it. A single message that is
too long, such as a summary request for `/compact`, keeps its start and its
end, and its middle is saved the same way. Images from earlier messages are
saved the same way when they do not fit. The model reads these files with
Pi's `read` tool. Where Pi offers no `read` tool, such as in the request that
writes a `/compact` summary, the extension answers those reads itself.

Antigravity passes about 10 KB of a tool's output to the model at once. When a
tool's output is longer, the model gets its start and its end with a note
that names the lines left out, and the full output is saved in the same
folder for the model to read in parts. Pi still shows you the full output.
These files are kept in `~/.pi/agent/antigravity-bridge/replay/`. You can
delete them at any time; a conversation that still needs one will simply
not find it.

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

The extension writes one file into the `agy` data directory: the agent
definition `~/.gemini/config/agents/pi-bridge/agent.md`, which tells `agy` to
offer the model no tools of its own.

## Credits

This project started as a fork of
[onprs/Pi-Antigravity-Bridge](https://github.com/onprs/Pi-Antigravity-Bridge)
and was rewritten on the design of
[earendil-works/pi-claude-code](https://github.com/earendil-works/pi-claude-code).
It is released under the MIT license; see [LICENSE](LICENSE).
