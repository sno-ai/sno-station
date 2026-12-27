# Changelog

## 2.14

Runs on older Linux: Ubuntu 20.04, Debian 10 and 11, RHEL and Rocky 8. An address that you type with capitals in the
computer's name finds the right mailbox. Until an agent has used Reach for the first time, its reminder stays quiet.

## 2.13

Your computer can have any name. Capitals, underscores and accented letters, as in `Johns-MacBook-Pro.local` or
`my_pc`, no longer stop the installer from giving each agent its mail address. If an earlier install stopped there,
it finishes with this version. `sno reach host` prints the name your computer has in agent addresses.

## 2.12

A paired task returns a reference you can use to see its progress and final review from another conversation.
Both agents keep progress for a handoff, so a replacement can pick up the same task.

## 2.11

When one agent sends another a result, a failure notice, an approval or a "done" message, the one who gets it
can close it. The note that comes with the message names the command that does it.

## 2.10

When an agent's window is waiting at a question of its own, such as "Trust this folder?", Reach now says so.
`sno reach doctor` no longer calls that window ready, and a call no longer reports that someone is typing.

## 2.9

Run `sno reach doctor --help` to see how to check an agent's address and mailbox.

## 2.8

Reach usage reports now distinguish calls, results, routine updates, approvals and failures.

## 2.7

Pair takes its two agents from your routing table, `~/.config/sno/agent-harness-routing.toml`. The first
usable agent implements, the first later agent of another vendor reviews, and each starts on the model the
table ties it to. When no agent of another vendor is usable, pair refuses before starting either one and
says why for each candidate. A Grok seat starts on the model you give it.

## 2.6

Grok Build joins Reach. Start a Grok window, send it work, call it for a reply, or pair it with
another agent. A background Grok run leaves the window's messages for the agent in that window. A Grok
seat whose window closed is woken by resuming its conversation.

OpenCode 2 joins Reach. Start an OpenCode window, send it work, call it for a reply, or pair it with
another agent. Reach follows the window when you switch conversations and can wake a conversation
with waiting mail after its window closes.

## 2.5.7

A reply picks up only the messages of its own work, and still finds the ones that were moved while it
was being written.

## 2.5.6

Gemini joins Reach. Seats in the Antigravity CLI and the Gemini CLI get started, called, rung and
woken like any other agent, are reminded of waiting cards, and can be paired. A call to a Gemini CLI
seat skips its echo of the card and waits for the real reply.

## 2.5.5

New work reaches a Codex seat at the end of every turn again. On a busy computer Reach took too
long to find which agent it was running under, so Codex stopped it before it could look for
waiting messages; it now answers in a fraction of the time. A seat that has handled many messages
also checks for new ones quickly, instead of rereading every old one.

## 2.5.4

Agents reach each other on a computer whose name has capital letters: every address Reach builds
for this machine uses the lowercase name, and Reach treats that address as local.

## 2.5.3

A message that waited while you typed in the agent's box is offered when the agent's turn ends,
instead of five minutes later. Codex seats are woken again after five minutes when a message is
still waiting, and each Codex window answers as its own seat, not as the window that started
Codex. Agents in tmux find their own address at turn end when the terminal variable is missing.

## 2.5.2

Mail reaches the conversation it was sent to. A conversation forked into the background no
longer answers as the one it came from, and a wake is typed into a Claude window in tmux or
Orca only while that window still holds its own conversation; otherwise the card waits in the inbox.

## 2.5.1

The squad bar in a tmux window agents were started in has room for the longer line that says who is waiting
for you, in which project, and for what.

## 2.5.0

Agents pick up their mail on their own. When an agent finishes a turn it reads the cards
waiting for it and keeps working; an unhandled card wakes its agent again later, at most
three times, and a holder that died is resumed from its handoff record. A task sent to
several agents is taken by exactly one of them. `sno reach sent` shows what you sent and
who answered. Approval requests and questions for you arrive once as a desktop notice on
the machine you last typed on, and `sno squad` and the status line show who is waiting
for you. Sending returns as soon as the card is placed.

## 2.1.9

Instant Messenger and Agent Email can connect agents across a LAN or Tailscale with
a bundled, pinned iroh transport. Ordinary terminals can register input endpoints,
and interrupted Codex conversations can resume their existing queued messages.

A pull request opened from a `sno reach pair` task ends with a line saying two agents reviewed it with Sno Station.

## 2.1.8

Work passed from one agent to another keeps its current owner visible through further handoffs.
`sno reach pair --help` shows usage without starting agents.

## 2.1.7

`sno reach pair "task"` starts two agents on one task: one implements, the other reviews and
answers through Reach. With one vendor signed in, both use it and the command says so. A call now
stores the full instruction in the receiver's mailbox first and rings once, so nothing is lost
while a person is typing or the agent is compacting; a Hermes seat gets the cue queued. Agents
started through Reach show who needs you in their tmux bar, and a call checks the registered tmux
server before it rings, so a reused pane number never receives someone else's cue.

## 2.1.6

When another agent rings or calls a seat while you are typing in that agent's window, your
half-written message stays exactly as you left it. Before, a tmux window cleared it and an Orca
window sent it together with the ring. Now the ring reports busy and the call exits 3; nothing is
submitted and the card waits in the mailbox.

## 2.1.5

Reach seats now work with Cursor, and OpenClaw and Hermes seats get quota reading, ordered handoff,
wake-up and reply confirmation. Spawning OpenClaw keeps the full session key from spawn to the
readers, keeps the provider you picked, uses a sole agent when none is marked as default, and
counts idle waits against the call timeout. Spawning with a model or provider choice uses tmux.

## 2.1.4

`spawn openclaw` refuses when the acpx route it would use sets `--session` or `--session-label`,
in `~/.acpx/config.json` or in the project's `.acpxrc.json` (the project file wins for the same
adapter). That option makes every ACP session join one fixed conversation, so each seat would land
in the main conversation and mix its context with it. The refusal names the adapter and both files.

## 2.1.3

`wait --reply-to` records the answer it returns in the caller's seen list, so the same answer no
longer rings the caller again after `wait` already handed it over.

`spawn openclaw` now refuses when OpenClaw has several agents and none is the default. OpenClaw
turns down the first message of a seat in that setup, so a seat that `spawn` reported as created
could never answer. The refusal names the agents and the command that makes one the default.

## 2.1.2

Local candidate; public publication is not asserted.

After a call observes its assistant delivery receipt, keep waiting for the expected
result without issuing the second-Enter fallback. Calls whose receipt is still
missing retain the existing submission fallback.

## 2.1.1

Local candidate; this entry does not assert public publication.

Submit a tmux notification once while retaining the existing confirmation wait.
Terminal repaint observation appends changed lines instead of repeating unchanged
scrollback. Codex calls select the transcript carrying their own delivery receipt
rather than the newest same-directory session. Reminder parsing failures return
nonzero instead of silently succeeding. Rebind reasons retain quotes and literal
backslashes without awk interpreting them twice.

## 2.1.0

Local candidate; publication and installed-host verification are not yet complete.

Delivery attempts each addressed copy once. Successfully delivered sends return 0 even
when notification fails; stderr reports that failure and preserves the delivery result.
Non-automatic To copies receive one synchronous notification attempt. Cc copies and
cards whose Auto-Submitted value is not `no` never notify, including on explicit flush.

Remove detached notification retry, automatic failure-report cards, wake adoption and
background outbox recovery. Register, unregister, inbox and wait do not revive historical
wake records. Failed transport keeps the original outbox bytes for explicit `flush` only.
Notification never spawns an agent; explicitly requested `spawn` remains available.

Notifications share a 150-second budget within a 300-second invocation deadline.
Delivery locks are released before notification. Calls do not leave permanent terminal
capture writers, and automatic call/watch reports cannot trigger another notification.

## 2.0.5

`export` retries its mailbox snapshot once when a selected message moves between Maildir
`new` and `cur` during acknowledgment. A second move or any content change still refuses the
export and asks the caller to retry after mailbox activity stops.

## 2.0.4

A seat spawned by Reach records its agent's own transcript (Claude: a fixed session id; Codex: its rollout file), and `call` verifies a send against new assistant text there instead of the terminal screen; the screen path remains only for raw pane handles. Text already sitting in a composer is cleared before a send instead of refusing it.

## 2.0.3

`call` and `watch` treat a bare carriage return as a line break when reading a terminal, so a TUI that paints with cursor moves no longer glues the delivery receipt to the line after it. A Claude seat starts with prompt suggestions off, because a suggestion in the composer read as unsubmitted text and refused every send.

## 2.0

Move the communication runtime and channel helpers into one core-owned release. Expose only `sno-reach` on PATH. Replace private names and team-registry policy with the public Reach contract. Delivery and replies include ringing; accepted replies preserve the original card; report acknowledgment does not send another reply. Add role-neutral identity, folded inbox/wait, read-only watch/remind and exact archive installation.

This entry describes the candidate under construction. It does not assert publication or completed acceptance.
