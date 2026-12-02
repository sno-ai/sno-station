# Local squad observations

Sno Station records observations from Claude Code, Codex, Cursor, Gemini and Hermes without the memory service. A reader computes activity, process presence, resume evidence and human waits when a view opens. Known Reach seats without supported capture remain visible with unknown observations, including OpenClaw.

`sno squad` shows your local agents. The Rust command runs the packaged Station reader with Node, inherits terminal input/output, and returns its exit code. `sno --json squad` emits one JSON object. It takes no work-set argument. Without a terminal, or when Gemini CLI or agy runs it (their shells are terminals nobody types into), it prints one snapshot; `--json` prints one JSON object. With a terminal, arrows or j/k select a row, Enter opens a result, Space reads local observations, r explicitly reads account quota, and q/Escape restores the terminal and exits.

For installed integrations:

```js
import { readAgentView, compactAgentView, observeAgentEvent } from '@snoai/memory/coding-skin';

const view = await readAgentView();
const segment = compactAgentView(view, { harness: 'claude', sessionId: currentSessionId });
```

`readAgentView` returns `observedAt`, `agents`, `work`, `quota` and `errors`. Agent rows expose `harness`, `sessionId`, `reachAddress`, `cwd`, `description`, `doing`, `process`, `resumable`, `waitingForHuman`, `waitingReason`, `group`, `subgroup`, `lastEvent`, `ageSeconds`, `resultId`, `humanSeen`, `finalReply`, `work`, `delivery`, `resumeEvidence` and `missingReasons`. Missing evidence is the literal `unknown`; errors retain their operation, target, cause and affected result. An unreadable primary inventory fails the command; an optional-source failure preserves usable observations.

Hooks append JSON lines under the active profile's `station/agents/`, one file per harness/session. The single record format is `{harness,sessionId,at,event,input,pid?,processStart?,reachAddress?,cwd?}`. The file name is the URL-encoded harness, `--`, URL-encoded session identity, and `.jsonl`. Nothing persists the computed groups or axes, except an empty `<file>.jsonl.waiting` marker that the hook keeps beside a session's file while that open session waits for the developer, so a status redraw still reads it after 15 minutes. Human inspection appends `human-seen` for a particular completion. Passive JSON/status/tmux reads never acknowledge results.

Permission and question waits take precedence over working. Ask tools precede the final-question-mark rule. An ordinary final answer proves an idle finished turn, with outcome and human-wait status unknown unless separately observed. Asynchronous question submission does not prove an answer. Old current activity becomes unknown after the existing 900-second Reach observation horizon; its actual age and last reason remain visible. An unresolved wait stays until the developer answers. The status line keeps showing it after 15 minutes only while its session is open and its agent process is not seen to have exited; `sno squad` always shows it. Historical completion is retained. A matching Linux PID and process-start value establishes presence; tmux attachment distinguishes detached sessions. Unsupported process inspection stays unknown. A saved vendor session record supplies resume evidence, rather than an estimate from context percentage.

Claude Code and Cursor installers compose the user's existing status command and preserve its configuration for uninstall; a later user replacement remains untouched. The user's command receives identical stdin. Its output is kept, with one final line break removed when the squad segment appends. State-render failure leaves the user's output and exit status intact. The current session is excluded by the client's actual identity. These status lines update when their client refreshes; they are not idle alarms. The Gemini installer adds its status line to the Antigravity CLI only when no other tool has set one there; otherwise it keeps the existing line and says so. The Gemini CLI has no status line.

Reach-created tmux sessions append a local command to their session's inherited `status-right`. ACP sessions, global options and unrelated sessions are unchanged. Refresh uses tmux's own redraw facility, with no new watcher. See the [tmux manual](https://man.openbsd.org/tmux.1) for its session attachment and status formats. Missing display components leave the agent running.

Quota is read only through the existing subscription reader on explicit full-screen refresh. Local redraw, JSON, status lines and tmux do not probe account endpoints. Unknown, unauthenticated and not-applicable results retain their meaning; a reader failure is not exhaustion.

Work discovery reuses Reach message headers and its existing progress parser. A transfer card names the original Message-ID in its body, keeps the same X-Work, and goes from the current owner to the receiver. The original item retains its owner while the receiver prepares. After Reach verifies the release response naming that transfer card, it appends `handoff-released` to the receiver's captured session. The observation identifies the original message, transfer card, work and both agents. The view then assigns that same item to the receiver and reads its progress from the transfer card. Readiness does not move ownership. A missing or ambiguous association leaves ownership unconfirmed with a diagnostic; other work stays visible.
