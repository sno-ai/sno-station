# Sno Memory for Gemini — Usage Guide

This guide covers day-to-day memory behavior, commands, repository scoping, and troubleshooting for `@snoai/mem-gemini`.

For initial installation and verification, see the [Gemini Onboarding Guide](onboarding.md).

## Day-to-day memory behavior

Sno Memory integrates with both of Google's coding command lines, the Antigravity CLI (`agy`) and the Gemini CLI (`gemini`), giving both shared, persistent project memory.

### How memory works in the Antigravity CLI vs the Gemini CLI

- **Antigravity CLI (`agy`)**:
  - **At the first message**: A short brief of key repository context, open tasks, and standing conventions is injected into the conversation. The Antigravity CLI starts a conversation at its first message, so the brief arrives with it.
  - **On each user message**: Memory matching the message is retrieved and injected as reference data before the model responds.
  - **At turn completion**: The hook reads the new turns from the conversation transcript and queues them. There is no end-of-conversation event, so they are saved after 30 quiet minutes.
- **Gemini CLI (`gemini`)**:
  - **At session start**: The project brief is injected when the session starts.
  - **On each user prompt**: Memory matching the prompt is retrieved and injected as reference data.
  - **At turn completion and session end**: The hook reads the new turns from the conversation transcript; they are saved when the session ends or after 30 quiet minutes.

A background worker processes captured turns asynchronously. Turns are flushed when a session ends or after 30 minutes of inactivity.

## The four memory commands

The installed Gemini skill (`~/.gemini/skills/sno-mem-gemini/SKILL.md`) teaches the Gemini agent four commands. You can also run them manually from your terminal inside the repository.

| Command | What it does | When to use |
| --- | --- | --- |
| `sno memory recall --harness gemini <query>` | Searches repository and global memory for relevant context | When researching a topic, checking past conventions, or answering a user question |
| `sno memory get --harness gemini <id>` | Prints the id and full text of one memory entry | When inspecting an entry referenced in search results or checking superseding records |
| `sno memory remember --harness gemini <text>` | Stores a new memory entry in the repository's store | When establishing a project rule, design decision, architecture constraint, or verified fact |
| `sno memory correct --harness gemini <id> <text>` | Stores a corrected entry and marks the previous entry superseded | When a decision changes or an existing memory is discovered to be inaccurate or outdated |

### How corrections supersede old memories

When `sno memory correct --harness gemini <id> <text>` runs:

1. A new memory entry is created with the updated text.
2. The old memory entry (`<id>`) is marked as superseded by the new record.
3. Automatic recall stops injecting the old entry. Explicit `recall` and `get` still show it, marked `retired; superseded by <id>`.

`correct` stores nothing, and says why, when the entry was already corrected or the new text is already stored.

## Repository scoping

Automatic recall and capture are scoped to one repository, its top-level git root; explicit `recall` and `get` also search global memory:

- **Inside a git repository**: The top-level git root (`git rev-parse --show-toplevel`) of the folder the conversation started in is the project scope. All subdirectories within the repository share the same memory space.
- **Another repository**: To interact with memory for another folder, navigate to that directory and execute explicit memory commands.
- **Outside a git repository**: Ambient capture and automatic recall are disabled. Explicit `sno memory` commands fall back to using the current working directory as the workspace scope.
- **Temporary directories**: Any path under the system temporary directory (`/tmp`, `/var/tmp`, or `os.tmpdir()`) is treated as a transient run: nothing is captured or recalled automatically there. Explicit `sno memory` commands still work.

## Operator commands and configuration

### Verification

Check integration status and hook registration at any time:

```bash
sno memory doctor --harness gemini
```

A healthy installation with both tools reports:
- `sidecar: healthy`
- `hooks: agy.SessionStart=present agy.PreInvocation=present agy.Stop=present gemini.SessionStart=present gemini.BeforeAgent=present gemini.AfterAgent=present gemini.SessionEnd=present`
- `permission rule: present`

With one tool installed, the `hooks` line lists only that tool's events.

### Controlling automatic features

Settings are saved in `~/.sno/settings.json` (or under `SNO_PROFILE_DIR` if configured):

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `recall.auto` | boolean | `true` | Set to `false` to disable automatic injection of briefs and prompt-relevant memories |
| `capture.ambient` | boolean | `true` | Set to `false` to disable automatic background capture of conversation turns |

Explicit commands (`sno memory remember`, `sno memory recall`, etc.) remain fully functional even when automatic settings are disabled.

## Troubleshooting: What to check when memory seems missing

If memories are not being recalled or captured as expected, verify the following:

1. **Verify git repository root**:
   Ensure your conversation or terminal is open inside a git work tree. Ambient recall and capture intentionally do not run in non-git directories or temporary folders.
2. **Check your sign-in**:
   Background capture saves each finished turn through the tool the conversation ran in (`agy` or `gemini`) with your login. When the Antigravity CLI account has no model access, the worker leaves the waiting turns in the queue and exits; after access is restored, the next worker run retries them. Other save failures, including a missing or expired Gemini CLI login, discard a turn after three failed attempts. `sno memory doctor` does not check the login.
3. **Run `sno memory doctor --harness gemini`**:
   - If `sidecar` is `unavailable`, run any `sno memory recall --harness gemini <query>` inside the repository; explicit commands start it.
   - If any hook reports `absent`, re-run `sno setup --harness gemini` to regenerate missing hook entries.
   - If `hooks` says neither `agy` nor `gemini` is on PATH, install one of them, or fix your PATH, and run setup again.
   - If a file reports `unparsable`, the file could not be read as the JSON the installer expects (unreadable, invalid JSON, or an unexpected shape); check the corresponding file in `~/.gemini`.
4. **Inspect the hook files**:
   Confirm that `~/.gemini/config/hooks.json` (Antigravity CLI) has a `sno-memory` group with an entry for each of its three events, and that `~/.gemini/settings.json` (Gemini CLI) has an entry for each of its four events, each running `'<path to sno>' memory hook <subcommand> --harness gemini`. Re-run `sno setup --harness gemini` instead of editing these entries by hand.
5. **Check recall query specifics**:
   `recall` looks for semantic and lexical relevance. If a query is overly generic, try searching with exact keywords from the original memory.
