/**
 * The built hook command run the way agy and Gemini CLI run it: their hook JSON on stdin (field sets from the hook
 * captures of agy 1.5.20 and Gemini CLI 0.71.1 in the plan's evidence), under a parent process that looks like the
 * agent (an `agy` executable; a node process running `…/bin/gemini`). Recall is off and the memory package path points
 * nowhere, so no sidecar starts; what is checked is what the hooks answer, the shared conversation and pid records,
 * and the capture spool they leave for the worker.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeSettingsFixture } from "../../packages/memory/fixtures/settings-file-fixture";

const repoRoot = resolve(import.meta.dirname, "../../..");
const CLI = join(repoRoot, "apps/mem-gemini/dist/cli.js");

let root: string;
let profile: string;
let repo: string;

beforeEach(() => {
	// Hooks ignore conversations under the temporary directory, so the workspace lives under the home cache.
	mkdirSync(join(homedir(), ".cache"), { recursive: true });
	root = mkdtempSync(join(homedir(), ".cache", "mem-gemini-hooks-"));
	profile = join(root, "profile");
	repo = join(root, "billing-service");
	mkdirSync(repo, { recursive: true });
	execFileSync("git", ["init", "-q", repo]);
	repo = execFileSync("git", ["-C", repo, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
	writeSettingsFixture(profile, { recall: { auto: false }, memoryPackage: { path: join(root, "no-memory-package") } });
	// A parent that passes its arguments and stdin to the hook command, as the agent does; with `--calls` it runs a list
	// of [event, input] calls one after another, as one agent process does across /clear.
	writeFileSync(join(root, "launcher.js"), `const { spawnSync } = require("node:child_process");
if (process.argv[2] === "--calls") {
	for (const [event, input] of JSON.parse(require("node:fs").readFileSync(0, "utf8"))) {
		spawnSync(process.execPath, [${JSON.stringify(CLI)}, event], { input: JSON.stringify(input), stdio: ["pipe", "inherit", "inherit"] });
	}
} else process.exitCode = spawnSync(process.execPath, [${JSON.stringify(CLI)}, ...process.argv.slice(2)], { stdio: "inherit" }).status ?? 1;
`);
	mkdirSync(join(root, "bin"));
	symlinkSync(process.execPath, join(root, "bin", "agy"));
	mkdirSync(join(root, "gemini-cli", "bin"), { recursive: true });
	writeFileSync(join(root, "gemini-cli", "bin", "gemini"), readFileSync(join(root, "launcher.js")));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

type Parent = "agy" | "gemini" | "none";

function hook(parent: Parent, event: string, input: unknown, env: Record<string, string> = {}): { stdout: string; pid: number } {
	const [program, args] = parent === "agy" ? [join(root, "bin", "agy"), [join(root, "launcher.js"), event]]
		: parent === "gemini" ? [process.execPath, [join(root, "gemini-cli", "bin", "gemini"), event]]
		: [process.execPath, [CLI, event]];
	const result = spawnSync(program, args, {
		input: typeof input === "string" ? input : JSON.stringify(input),
		encoding: "utf8",
		timeout: 20_000,
		env: { PATH: process.env.PATH ?? "", HOME: root, SNO_PROFILE_DIR: profile, ...env },
	});
	expect(result.status, result.stderr).toBe(0);
	return { stdout: result.stdout.trim(), pid: result.pid ?? 0 };
}

const record = (id: string) => JSON.parse(readFileSync(join(profile, "gemini", "conversations", `${id}.json`), "utf8"));
const pidRecord = (pid: number) => JSON.parse(readFileSync(join(profile, "gemini", "pids", `${pid}.json`), "utf8"));
const session = (id: string) => JSON.parse(readFileSync(join(profile, "sno-mem-gemini", "sessions", `${id}.json`), "utf8"));
const spool = (): Array<Record<string, unknown>> => {
	const directory = join(profile, "sno-mem-gemini", "spool");
	return existsSync(directory) ? readdirSync(directory).sort().map(name => JSON.parse(readFileSync(join(directory, name), "utf8"))) : [];
};

describe("agy hooks", () => {
	const id = "e95035e6-14c4-4f62-8cae-b8788db752b6";
	const base = (transcript: string) => ({ artifactDirectoryPath: join(root, "brain", id), conversationId: id, cwd: repo,
		lastUserInput: "From now on invoices round half-even.", modelName: "gemini-4-hydrogen-high", transcriptPath: transcript, workspacePaths: [repo] });
	const step = (index: number, type: string, content?: string) => JSON.stringify({ step_index: index, source: type === "USER_INPUT" ? "USER_EXPLICIT" : "MODEL",
		type, status: "DONE", created_at: "2026-12-01T05:31:06Z", ...(content === undefined ? {} : { content }) });

	it("records the conversation and its agent process, answers only the first model call, and spools each finished turn once", () => {
		const transcript = join(root, "brain", id, "transcript_full.jsonl");
		mkdirSync(join(root, "brain", id), { recursive: true });
		writeFileSync(transcript, `${step(0, "USER_INPUT", "<USER_REQUEST>\nFrom now on invoices round half-even.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-01T05:31:06Z.\n</ADDITIONAL_METADATA>")}\n`);
		const start = hook("agy", "session-start", { ...base(transcript), hookEventName: "SessionStart" });
		expect(start.stdout).toBe("{}");
		expect(record(id)).toMatchObject({ conversation_id: id, runtime: "agy", project: repo, cwd: repo, model: "gemini-4-hydrogen-high",
			transcript_path: transcript, agent_pid: start.pid, reach_addr: null, ended_at: null });
		expect(pidRecord(start.pid)).toMatchObject({ conversation_id: id, runtime: "agy", transcript_path: transcript });

		expect(hook("agy", "user-prompt-submit", { ...base(transcript), hookEventName: "PreInvocation", invocationNum: 1, initialNumSteps: 3 }).stdout).toBe("{}");
		expect(session(id).receipt["user-prompt-submit"]).toBeUndefined();
		expect(hook("agy", "user-prompt-submit", { ...base(transcript), hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 1 }).stdout).toBe("{}");
		expect(session(id).receipt["user-prompt-submit"]).toMatchObject({ invocations: 1 });

		writeFileSync(transcript, [readFileSync(transcript, "utf8").trim(), step(1, "PLANNER_RESPONSE"), step(2, "GENERIC", "Command exited with code 0."),
			step(3, "PLANNER_RESPONSE", "Done: invoices now round half-even.")].join("\n") + "\n");
		const stopInput = { ...base(transcript), hookEventName: "Stop", executionNum: 0, terminationReason: "COMPLETED", fullyIdle: true, continuationActive: false };
		expect(hook("agy", "stop", stopInput).stdout).toBe("{}");
		expect(spool()).toEqual([expect.objectContaining({ sessionId: id, turnId: "s0", project: repo,
			user: "From now on invoices round half-even.", assistant: "Done: invoices now round half-even.", state: "pending" })]);
		writeFileSync(transcript, [readFileSync(transcript, "utf8").trim(), step(4, "USER_INPUT", "<USER_REQUEST>\n[sno-oneshot] summarize\n</USER_REQUEST>"),
			step(5, "PLANNER_RESPONSE", "summary")].join("\n") + "\n");
		hook("agy", "stop", stopInput);
		expect(spool()).toHaveLength(1);
		expect(session(id).receipt.stop.skips).toEqual({ "[sno-oneshot]": 1 });
	});

	it("a window registered with Reach after the conversation started gives the record its seat at the next event", () => {
		// A stand-in `sno` answers `reach whoami` from a file, as Reach answers for the window the agent runs in.
		const seatFile = join(root, "seat");
		mkdirSync(join(root, "sno-bin"));
		writeFileSync(join(root, "sno-bin", "sno"), `#!/bin/bash\n[ "$1 $2" = "reach whoami" ] && [ -s ${JSON.stringify(seatFile)} ] && cat ${JSON.stringify(seatFile)} && exit 0\nexit 1\n`, { mode: 0o755 });
		const path = { PATH: `${join(root, "sno-bin")}:${process.env.PATH ?? ""}` };
		const input = { conversationId: id, cwd: repo, hookEventName: "SessionStart", lastUserInput: "hello" };
		hook("agy", "session-start", input, path);
		expect(record(id).reach_addr).toBeNull();
		writeFileSync(seatFile, "gemini.window@local\n");
		hook("agy", "user-prompt-submit", { ...input, hookEventName: "PreInvocation", invocationNum: 0 }, path);
		expect(record(id).reach_addr).toBe("gemini.window@local");
		// The squad view's record of the same event names the seat the conversation record resolved.
		const observations = readFileSync(join(profile, "station", "agents", `gemini--${id}.jsonl`), "utf8").trim().split("\n").map(line => JSON.parse(line));
		expect(observations.map(observation => observation.reachAddress)).toEqual([undefined, "gemini.window@local"]);
		// A seat in the agent's environment wins.
		hook("agy", "session-start", { ...input, conversationId: "0b1abdae-4146-4b3d-8ded-c8e3155a2f7a" }, { ...path, SNO_REACH_ADDR: "named.seat@local" });
		expect(record("0b1abdae-4146-4b3d-8ded-c8e3155a2f7a").reach_addr).toBe("named.seat@local");
	});

	it("does nothing inside the memory child", () => {
		expect(hook("agy", "session-start", { conversationId: id, cwd: repo, hookEventName: "SessionStart" }, { SNO_MEMORY_CHILD: "1" }).stdout).toBe("{}");
		expect(existsSync(join(profile, "gemini", "conversations", `${id}.json`))).toBe(false);
	});

	it("outside a git repository records no project and captures nothing", () => {
		const plain = join(root, "plain");
		mkdirSync(plain);
		const transcript = join(root, "plain.jsonl");
		writeFileSync(transcript, `${step(0, "USER_INPUT", "hello")}\n${step(1, "PLANNER_RESPONSE", "hi")}\n`);
		hook("agy", "session-start", { conversationId: id, cwd: plain, transcriptPath: transcript, hookEventName: "SessionStart" });
		hook("agy", "stop", { conversationId: id, cwd: plain, transcriptPath: transcript, hookEventName: "Stop" });
		expect(record(id).project).toBeNull();
		expect(spool()).toEqual([]);
	});

	it("answers {} to input it cannot read", () => {
		expect(hook("none", "stop", "not json").stdout).toBe("{}");
	});
});

describe("Gemini CLI hooks", () => {
	const id = "66681c1d-a81e-496d-93b1-0fca66a3fd0a";
	const base = (sessionId: string, transcript: string) => ({ session_id: sessionId, transcript_path: transcript, cwd: repo, timestamp: "2026-11-30T08:11:40.470Z" });
	const line = (value: unknown) => JSON.stringify(value);

	it("records the session, takes the model from the transcript, spools at AfterAgent and closes at SessionEnd; /clear moves the pid record", () => {
		const transcript = join(root, "chats", "session-2026-11-30T08-11-66681c1d.jsonl");
		mkdirSync(join(root, "chats"));
		writeFileSync(transcript, [
			line({ sessionId: id, projectHash: "1ce2", startTime: "2026-11-30T08:11:40.000Z", kind: "main" }),
			line({ id: "ctx", timestamp: "2026-11-30T08:11:40.001Z", type: "user", content: [{ text: "<session_context>\nThis is the Gemini CLI.\n</session_context>" }] }),
			line({ id: "u1", timestamp: "2026-11-30T08:11:49.858Z", type: "user", content: [{ text: "<hook_context>Sno memory brief.</hook_context>\n\nShip invoices rounded half-even." }] }),
			line({ $set: { lastUpdated: "2026-11-30T08:11:49.858Z" } }),
			line({ id: "g1", timestamp: "2026-11-30T08:12:35.808Z", type: "gemini", content: "Invoices now round half-even.", model: "gemini-3.8-flash" }),
		].join("\n") + "\n");
		const start = hook("gemini", "session-start", { ...base(id, transcript), hook_event_name: "SessionStart", source: "startup" });
		expect(start.stdout).toBe("{}");
		expect(record(id)).toMatchObject({ runtime: "gemini", project: repo, model: null, agent_pid: start.pid, transcript_path: transcript });
		expect(pidRecord(start.pid)).toMatchObject({ conversation_id: id, runtime: "gemini" });
		hook("gemini", "user-prompt-submit", { ...base(id, transcript), hook_event_name: "BeforeAgent",
			prompt: "<hook_context>Sno memory brief.</hook_context>\n\nShip invoices rounded half-even." });
		hook("gemini", "stop", { ...base(id, transcript), hook_event_name: "AfterAgent", prompt: "Ship invoices rounded half-even.",
			prompt_response: "Invoices now round half-even.", stop_hook_active: false });
		expect(spool()).toEqual([expect.objectContaining({ sessionId: id, turnId: "u1", project: repo,
			user: "Ship invoices rounded half-even.", assistant: "Invoices now round half-even." })]);
		expect(record(id).model).toBe("gemini-3.8-flash");

		hook("gemini", "session-end", { ...base(id, transcript), hook_event_name: "SessionEnd", reason: "clear" });
		expect(record(id).ended_at).toEqual(expect.any(String));
		expect(spool()).toHaveLength(1);
		expect(existsSync(join(profile, "sno-mem-gemini", "ended"))).toBe(true);
	});

	it("after /clear the same agent process names the new session in its pid record", () => {
		const next = "591be3b3-8ef5-493b-9193-2ff6c2e9aaf4";
		const transcript = join(root, "chats", "none.jsonl");
		const calls = [
			["session-start", { ...base(id, transcript), hook_event_name: "SessionStart", source: "startup" }],
			["session-end", { ...base(id, transcript), hook_event_name: "SessionEnd", reason: "clear" }],
			["session-start", { ...base(next, transcript), hook_event_name: "SessionStart", source: "clear" }],
		];
		const { pid } = hook("gemini", "--calls", calls);
		expect(record(id).agent_pid).toBe(pid);
		expect(record(next).agent_pid).toBe(pid);
		expect(pidRecord(pid)).toMatchObject({ conversation_id: next, runtime: "gemini" });
	});
});
