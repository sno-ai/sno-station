import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { composeContinuityContext } from "../../../../packages/memory/config/work-continuity";

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "continuity-due-"));
	mkdirSync(join(root, "station", "handoff"), { recursive: true });
	writeFileSync(join(root, "station", "handoff", "due-session.md"), "## Next\nCheck the release report.\n");
	writeFileSync(join(root, "settings.json"), JSON.stringify({ recall: { sessionStart: { timeoutMs: 2000 } } }));
	const program = join(root, "sno");
	writeFileSync(program, `#!/bin/sh
cat >/dev/null
if [ "$1 $2" = "rem-reflect recall" ] && [ -n "$DUE_TEST_LESSONS" ]; then cat "$DUE_TEST_LESSONS"; exit 0; fi
if [ "$*" = "heartbeat --due --problems" ]; then
  touch "$SNO_PROFILE_DIR/problems-read"
  if [ -n "$DUE_TEST_PROBLEMS" ]; then cat "$DUE_TEST_PROBLEMS"; exit 0; fi
  case "$DUE_TEST_RESULT" in
    fail) echo 'due records unavailable' >&2; exit 7 ;;
    empty) exit 0 ;;
  esac
  printf '%s\n' 'Daily report: not started: login expired' 'Release check: unfinished: build failed'
fi
`, { mode: 0o700 });
	vi.stubEnv("SNO_PROFILE_DIR", root);
	vi.stubEnv("SNO_EXECUTABLE", program);
	vi.stubEnv("DUE_TEST_RESULT", "problems");
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(root, { recursive: true, force: true });
});

describe.each(["claude", "codex"] as const)("%s timed-task session context", harness => {
	it("delivers problem lines and instructions for writing a timed task", async () => {
		const output = await composeContinuityContext(harness, "SessionStart",
			{ session_id: "due-session", cwd: root }, async () => "");
		const text = JSON.parse(output).hookSpecificOutput.additionalContext;
		expect(text).toContain("Timed tasks did not run as planned:\nDaily report: not started: login expired\nRelease check: unfinished: build failed");
		expect(text).toContain("## Due");
		expect(text).toContain("file edit tool");
		expect(text).toContain("at: YYYY-MM-DD HH:MM <IANA time zone>");
		expect(text).toContain("repeat: daily");
		expect(text).toContain("repeat: weekly");
		expect(text).toContain("do: <the action, one line>");
		expect(text).toContain("separated from other entries by a blank line");
		expect(text).toContain('never write "last:"');
		expect(text).toContain("## Next\nCheck the release report.\n");
	});

	it("explains how to copy the full timed task action for cancellation", async () => {
		const output = await composeContinuityContext(harness, "SessionStart",
			{ session_id: "due-session", cwd: root }, async () => "");
		const text = JSON.parse(output).hookSpecificOutput.additionalContext;
		expect(text).toContain('the do text runs from after "do: " to the " | next: " that follows it');
		expect(text).toContain('the do text may itself contain " | "');
		expect(text).not.toContain('to the next " | "');
	});

	it("logs a failed problem read and still delivers the brief and memory", async () => {
		vi.stubEnv("DUE_TEST_RESULT", "fail");
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const output = await composeContinuityContext(harness, "SessionStart",
			{ session_id: "due-session", cwd: root }, async () => JSON.stringify({
				hookSpecificOutput: { additionalContext: "The release owner is Sam." },
			}));
		const text = JSON.parse(output).hookSpecificOutput.additionalContext;
		expect(text).toContain("## Next\nCheck the release report.\n");
		expect(text).toContain("The release owner is Sam.");
		expect(text).not.toContain("Timed tasks did not run as planned:");
		expect(log.mock.calls.flat().join("\n")).toContain('"operation":"heartbeat --due"');
		expect(log.mock.calls.flat().join("\n")).toContain("due records unavailable");
	});

	it("omits the problem heading when no timed tasks have problems", async () => {
		vi.stubEnv("DUE_TEST_RESULT", "empty");
		const output = await composeContinuityContext(harness, "SessionStart",
			{ session_id: "due-session", cwd: root }, async () => "");
		const text = JSON.parse(output).hookSpecificOutput.additionalContext;
		expect(text).not.toContain("Timed tasks did not run as planned:");
		expect(text).toContain("## Next\nCheck the release report.\n");
	});

	it("does not query timed tasks for an ordinary prompt", async () => {
		const output = await composeContinuityContext(harness, "UserPromptSubmit",
			{ session_id: "due-session", cwd: root }, async () => "");
		const text = JSON.parse(output).hookSpecificOutput.additionalContext;
		expect(existsSync(join(root, "problems-read"))).toBe(false);
		expect(text).not.toContain("## Due");
		expect(text).not.toContain("Daily report: not started: login expired");
		expect(text).toContain("## Next\nCheck the release report.\n");
	});

	it.each(["SessionStart", "UserPromptSubmit"] as const)("%s keeps memory readable beside a long brief and long lessons", async event => {
		const brief = join(root, "station", "handoff", "due-session.md");
		writeFileSync(brief, `## Next\nCheck the release report.\n${"One more dated step of the task log.\n".repeat(4000)}`);
		const lessons = join(root, "lessons.json");
		writeFileSync(lessons, JSON.stringify({ hookSpecificOutput: { additionalContext: `Lesson: count the invoices.\n${"One more lesson. ".repeat(4000)}` } }));
		vi.stubEnv("DUE_TEST_LESSONS", lessons);
		const memory = `Sno memory:\n${"The release owner is Sam. ".repeat(180)}END_OF_MEMORY`;
		const output = await composeContinuityContext(harness, event, { session_id: "due-session", cwd: root },
			async () => JSON.stringify({ hookSpecificOutput: { additionalContext: memory } }));
		const text: string = JSON.parse(output).hookSpecificOutput.additionalContext;
		// Claude Code replaces hook text over 10,000 characters with its first 2,000 characters.
		expect.soft(text.length).toBeLessThanOrEqual(10_000);
		expect.soft(text.startsWith(memory)).toBe(true);
		expect.soft(text).toContain("## Next\nCheck the release report.\n");
		expect.soft(text).toContain(brief);
		expect.soft(text).toContain("Lesson: count the invoices.");
	});

	it("keeps memory readable beside a long list of old timed tasks and names the newest ones", async () => {
		writeFileSync(join(root, "station", "handoff", "due-session.md"), `## Next\nCheck the release report.\n${"One more dated step of the task log.\n".repeat(4000)}`);
		const lessons = join(root, "lessons.json");
		writeFileSync(lessons, JSON.stringify({ hookSpecificOutput: { additionalContext: `Lesson: count the invoices.\n${"One more lesson. ".repeat(4000)}` } }));
		vi.stubEnv("DUE_TEST_LESSONS", lessons);
		const line = (action: string, last: string, result: string) => `/home/dev/.sno/station/handoff/7c1d0f0e-0000-4000-8000-000000000000.md | do: ${action} ${"Read the notes and compare the totals. ".repeat(20)}| next: none | repeat: none | last: ${last} America/Los_Angeles started, copy of open conversation 7c1d0f0e, on time, DUE_RESULT ${result} ${"More detail about the outcome. ".repeat(10)}`;
		const problems = join(root, "problems.txt");
		writeFileSync(problems, [
			...Array.from({ length: 40 }, (_, index) => line(`Old task ${index}.`, "2026-11-19 13:00", "unfinished")),
			line("Send the December invoice.", "2026-12-23 08:45", "waiting-for-you sign the invoice."),
			...Array.from({ length: 31 }, (_, index) => line(`Older task ${index}.`, "2026-11-30 10:00", "unfinished")),
		].join("\n"));
		vi.stubEnv("DUE_TEST_PROBLEMS", problems);
		const memory = `Sno memory:\n${"The release owner is Sam. ".repeat(180)}END_OF_MEMORY`;
		const output = await composeContinuityContext(harness, "SessionStart", { session_id: "due-session", cwd: root },
			async () => JSON.stringify({ hookSpecificOutput: { additionalContext: memory } }));
		const text: string = JSON.parse(output).hookSpecificOutput.additionalContext;
		expect.soft(text.length).toBeLessThanOrEqual(10_000);
		expect.soft(text.startsWith(memory)).toBe(true);
		expect.soft(text).toContain("## Next\nCheck the release report.\n");
		expect.soft(text).toContain("Lesson: count the invoices.");
		const listed = text.slice(text.indexOf("Timed tasks did not run as planned:"));
		expect.soft(listed.split("\n")[1]).toContain("Send the December invoice.");
		expect.soft(listed.split("\n")[1]).toContain("waiting-for-you sign the invoice.");
		expect.soft(listed).toContain("sno heartbeat --due --problems");
	});

	it.each(["SessionStart", "UserPromptSubmit"] as const)("%s keeps the end of an ordinary brief when no timed tasks are listed", async event => {
		vi.stubEnv("DUE_TEST_RESULT", "empty");
		writeFileSync(join(root, "station", "handoff", "due-session.md"), `## Next\n${"Check the release report. ".repeat(74)}END_OF_BRIEF`);
		const lessons = join(root, "lessons.json");
		writeFileSync(lessons, JSON.stringify({ hookSpecificOutput: { additionalContext: `Lesson: count the invoices.\n${"One more lesson. ".repeat(4000)}` } }));
		vi.stubEnv("DUE_TEST_LESSONS", lessons);
		const memory = `Sno memory:\n${"The release owner is Sam. ".repeat(event === "SessionStart" ? 110 : 160)}END_OF_MEMORY`;
		const output = await composeContinuityContext(harness, event, { session_id: "due-session", cwd: root },
			async () => JSON.stringify({ hookSpecificOutput: { additionalContext: memory } }));
		const text: string = JSON.parse(output).hookSpecificOutput.additionalContext;
		expect.soft(text.length).toBeLessThanOrEqual(10_000);
		expect.soft(text).toContain("END_OF_MEMORY");
		expect.soft(text).toContain("END_OF_BRIEF");
	});
});
