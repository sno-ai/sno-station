# Sno Memory for Gemini — Onboarding

This walkthrough describes the first run of `@snoai/mem-gemini`, which gives Google's two coding command
lines, the Antigravity CLI (`agy`) and the Gemini CLI (`gemini`), the same memory that Claude Code, Codex
and Cursor use through Sno.

## Start setup

Requirements:

- Gemini: the Antigravity CLI (`agy`) or the Gemini CLI (`gemini`) on your PATH. The
  Antigravity desktop app and editor plugins are not supported. `sno setup` finds either command by itself;
  when both are installed, each gets its own hooks.
- One sign-in inside the tool you use. Automatic capture runs through that tool with your login; without it,
  turns are never stored.
- Node.js 22.22.3 or newer on the 22 line, 24.15.0 or newer on the 24 line, or 25.9.0 or newer
- `git` on your PATH (memory is scoped to the repository you work in)

Complete the [memory service setup](../memory-setup.md), then install the Gemini integration:

```bash
sno setup --harness gemini
```

The memory service setup writes `~/.sno/settings.json`. Keep a private backup of that file, because it
holds the only key for the encrypted store. The Gemini hooks read `settings.json` from the folder named by
`SNO_PROFILE_DIR` when that variable is set, so if you use it, put the file there.

## What the install changes

In your Gemini folder (`~/.gemini`), `sno setup --harness gemini` writes these things:

| Where | What it adds |
| --- | --- |
| `config/hooks.json` (Antigravity CLI) | One group named `sno-memory` with an entry for each of three events: `SessionStart`, `PreInvocation`, `Stop`. Sno Reach keeps a group of its own in the same file, `sno-reach`; leave it in place, `doctor` does not check it |
| `antigravity-cli/settings.json` (Antigravity CLI) | The permission rules `command(sno)` and `command(<path to sno>)`, and the Sno status line when no other tool has set one |
| `settings.json` (Gemini CLI) | One entry for each of four events: `SessionStart`, `BeforeAgent`, `AfterAgent`, `SessionEnd`, and three folders added to the folders Gemini CLI may read in every project: the skills folder, the Reach mailbox folder (`$SNO_REACH_ROOT`, else `~/.local/state/sno-reach`, which holds every Reach seat's messages on this computer) and `~/.local/lib/sno-reach`. Sno Reach keeps an entry of its own on `BeforeAgent`, named `sno-reach`; leave it in place, `doctor` does not check it |
| `policies/sno.toml` (Gemini CLI) | A rule that lets the Gemini CLI run `sno` and the path to `sno` without asking every time |
| `skills/sno-mem-gemini/SKILL.md` | The skill that teaches the Gemini agent four commands: recall, get, remember, correct |

Only the files of the tools you have installed are written. Entries that other tools wrote into the same
files stay where they are. The installer replaces only its own entries, so running it again to refresh the
integration is safe. If one of the files cannot be parsed, the installer leaves that file as it was, prints
which file it skipped, and reports the install as incomplete; fix the file and run it again.

## Which conversations have memory

- Automatic recall and capture work only inside a git repository. They read and write that repository's
  memory. Global memory is not injected automatically; `sno memory recall` and `get` search it too.
- Outside a git repository, and under the system temporary directory, nothing is recalled and nothing is
  captured into memory. The explicit `sno memory` commands still work there. Their scope is the git root of
  the folder you run them in, or the folder itself when there is no git root.
- A conversation belongs to the repository of the folder it was started in. To reach another repository's
  memory, run the memory commands from inside that repository's folder.

## Step 1: verify

Open a new Gemini conversation inside a git repository, then run:

```bash
sno memory doctor --harness gemini
```

The output starts with three lines. With both tools installed they read:

```text
sidecar: healthy
hooks: agy.SessionStart=present agy.PreInvocation=present agy.Stop=present gemini.SessionStart=present gemini.BeforeAgent=present gemini.AfterAgent=present gemini.SessionEnd=present
permission rule: present
```

With one tool installed, the `hooks` line lists only that tool's events.

The memory service starts on demand: the first hook that needs it starts it. If `sidecar` shows
`unavailable` before you have opened any conversation, open one in a git repository and run the command
again; `unhealthy` means the service answered but reported a problem. `absent` next to a hook means the install did not write that entry; run `sno setup --harness
gemini` again. `unparsable` means that Gemini file could not be read as the JSON the installer expects.

## Step 2: create the first useful memory

Start with information that will help every day: preferred language and tone, project rules,
package-manager rules, preferred tools or commands, and actions the agent should not repeat.

```bash
sno memory remember --harness gemini "Prefer tabs in this repository"
sno memory recall --harness gemini "indentation"
```

Run the commands from inside the repository. You can also ask the Gemini agent to remember something;
the installed skill makes it run the same commands in the terminal. Do not use temporary debug state,
test output, or private infrastructure details as first memories.

## What happens in a conversation

- **At the start**, the conversation receives a short brief of what the repository already established.
  The Antigravity CLI starts a conversation at its first message, so the brief arrives with that message.
- **With each message**, memory that matches the prompt is added to what the agent sees. Injected memory is
  marked as data, not instructions.
- **When a turn completes**, the hook reads the new turns from the conversation transcript. The Gemini CLI
  reads it again when the conversation ends.
- **After that**, a background worker stores a conversation's turns when the conversation ends, or once it
  has been quiet for 30 minutes, whichever comes first. The Antigravity CLI has no end event, so its turns
  are stored after 30 quiet minutes. A conversation you leave open is not recalled in another conversation
  right away.

A hook never blocks Gemini. If one fails or receives input it cannot read, it answers Gemini with an empty
reply and the conversation continues without memory for that step; the cause is written to the hook's
error output.

## Turning parts off

Two settings in `settings.json` (in `~/.sno`, or in `SNO_PROFILE_DIR` when it is set) control the automatic parts. Explicit
`sno memory remember` and `sno memory recall` keep working either way.

| Setting | Effect when `false` |
| --- | --- |
| `recall.auto` | No brief at the start and no memory added to prompts |
| `capture.ambient` | Turns are not captured |

## Onboarding acceptance checklist

Onboarding is complete when:

- you have signed in once inside `agy` or `gemini`;
- `sno setup --harness gemini` finishes without an error and does not say it skipped Gemini;
- `doctor` prints `healthy`, every hook of each installed tool `present`, and the permission rule `present`
  after a new conversation;
- the user can create a first memory and find it again with `recall`;
- entries other tools wrote into `config/hooks.json` and `settings.json` are unchanged;
- no secret, private hostname, internal path, or deployment instruction appears in the output.
