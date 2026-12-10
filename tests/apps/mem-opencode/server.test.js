import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

let directory;
const instances = [];

afterEach(async () => {
	for (const { events, dispose } of instances.splice(0)) {
		events.destroy();
		await dispose?.();
	}
	vi.unstubAllEnvs();
	if (directory) await rm(directory, { recursive: true, force: true });
});

async function openCode() {
	directory = await mkdtemp(join(tmpdir(), "sno-opencode-plugin-"));
	const log = join(directory, "captures.jsonl");
	await writeFile(log, "");
	await writeFile(join(directory, "sno"), `#!${process.execPath}
const fs = require("node:fs");
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const command = process.argv.slice(2).join(" ");
if (command === "memory hook session-start --harness opencode") {
	process.stdout.write(JSON.stringify({hookSpecificOutput: {additionalContext: "Project brief: use UTC in logs."}}));
}
if (command === "memory hook user-prompt-submit --harness opencode") {
	process.stdout.write(JSON.stringify({hookSpecificOutput: {additionalContext: "Relevant memory: " + input.prompt}}));
}
if (command === "memory hook stop --harness opencode") {
	const { ORCA_TASK, SNO_REACH_ADDR, TMUX, TMUX_PANE, OPENCODE_SESSION_ID } = process.env;
	fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({
		session: input.session_id, turn: input.turn_id, user: input.prompt, assistant: input.last_assistant_message,
		env: { ORCA_TASK, SNO_REACH_ADDR, TMUX, TMUX_PANE, OPENCODE_SESSION_ID },
	}) + "\\n");
	process.stdout.write("{}");
}
`, { mode: 0o700 });
	vi.stubEnv("PATH", directory + delimiter + process.env.PATH);
	vi.stubEnv("ORCA_TASK", "the service's task");
	vi.stubEnv("SNO_REACH_ADDR", "the service's seat");
	vi.stubEnv("TMUX", "the service's mux");
	vi.stubEnv("TMUX_PANE", "the service's pane");
	vi.stubEnv("OPENCODE_SESSION_ID", "ses_stale_service_id");

	// Load the same ES module entry that goes in OpenCode's plugin directory.
	const plugin = join(directory, "sno-memory.mjs");
	await copyFile(new URL("../../../apps/mem-opencode/server.js", import.meta.url), plugin);
	const { default: extension } = await import(/* @vite-ignore */ pathToFileURL(plugin).href);
	const other = join(directory, "other");
	await mkdir(other);
	for (const project of [directory, other]) {
		const hooks = new Map();
		const events = new PassThrough({ objectMode: true });
		const { promise: done, resolve: drained } = Promise.withResolvers();
		const dispose = await extension.setup({
			location: { directory: project },
			session: { hook: (name, callback) => { hooks.set(name, callback); return { dispose() {} }; } },
			event: { async *subscribe() { try { yield* events; } finally { drained(); } } },
		});
		instances.push({ hooks, events, done, dispose });
	}
	const { hooks } = instances[0];

	return {
		prompt: (sessionID, messageID, text) => hooks.get("prompt")({
			sessionID, messageID, prompt: { text, files: [], agents: [] }, delivery: "steer",
		}),
		async context(sessionID) {
			const event = { sessionID, agent: "build", model: {}, messages: [], options: {}, tools: [], system: [] };
			await hooks.get("context")(event);
			return event.system;
		},
		async captures(...emitted) {
			for (const event of emitted) {
				for (const { events } of instances) events.write(structuredClone(event));
			}
			for (const { events } of instances) events.end();
			await Promise.all(instances.map(({ done }) => done));
			// Capture starts a child without blocking the event subscriber. Wait for all writes, including duplicates.
			await vi.waitFor(() => expect(process.getActiveResourcesInfo()).not.toContain("ProcessWrap"));
			return (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
		},
	};
}

it("adds the brief and recall to the first prompt and only recall to the next prompt", async () => {
	const agent = await openCode();
	await agent.prompt("ses_da1849fd1ffe4xcjdtwZJnvjgC", "msg_25e7b60320018ABOkdJjKtCVSR", "Which time zone?");
	expect(await agent.context("ses_da1849fd1ffe4xcjdtwZJnvjgC")).toEqual([
		{ type: "text", text: "Project brief: use UTC in logs.\n\nRelevant memory: Which time zone?" },
	]);
	await agent.prompt("ses_da1849fd1ffe4xcjdtwZJnvjgC", "msg_25e7b86a20011EblJgIevg2Wn", "Show a log.");
	expect(await agent.context("ses_da1849fd1ffe4xcjdtwZJnvjgC")).toEqual([
		{ type: "text", text: "Relevant memory: Show a log." },
	]);
});

it("captures the completed turn once with its actual session when OpenCode emits each event twice", async () => {
	const agent = await openCode();
	const sessionID = "ses_da1849fd1ffe4xcjdtwZJnvjgC";
	const inboxID = "msg_25e7b60320018ABOkdJjKtCVSR";
	await agent.prompt(sessionID, inboxID, "Use UTC in logs.");
	// OpenCode 2.5.1 event envelopes measured in C-probe-plugin-log.jsonl.
	const enqueue = {
		id: "evt_25e7b6076001eWssVKa1wcfPOG", created: 1796881473654, type: "session.inbox.enqueued",
		durable: { aggregateID: sessionID, seq: 1, version: 1 }, location: { directory },
		data: { sessionID, inboxID, item: { type: "user", payload: { text: "Use UTC in logs.", files: [], agents: [] }, delivery: "steer" } },
	};
	const delivery = {
		id: "evt_25e7b608c0018AAqlC7JdptK2h", created: 1796881473676, type: "session.inbox.delivered",
		durable: { aggregateID: sessionID, seq: 4, version: 1 }, location: { directory }, data: { sessionID, inboxID },
	};
	const reply = {
		id: "evt_25e7b7586002jJi51DD8O0kQn9", created: 1796881479046, type: "session.text.ended",
		durable: { aggregateID: sessionID, seq: 18, version: 1 }, location: { directory },
		data: { sessionID, assistantMessageID: "msg_25e7b6d4e001ZrLT8KUwYYSYlc", ordinal: 0,
			text: "Recorded: use UTC in logs.", native: { itemId: "msg_04520dcb7941cc2b016b1a3c46e", phase: "final_answer" } },
	};
	const completion = {
		id: "evt_25e7b75a3001kyu2xG8VfTtrlA", created: 1796881479075, type: "session.execution.succeeded",
		durable: { aggregateID: sessionID, seq: 21, version: 1 }, data: { sessionID },
	};
	expect(await agent.captures(enqueue, delivery, reply, completion)).toEqual([{
		session: "ses_da1849fd1ffe4xcjdtwZJnvjgC",
		turn: "msg_25e7b60320018ABOkdJjKtCVSR",
		user: "Use UTC in logs.",
		assistant: "Recorded: use UTC in logs.",
		env: { OPENCODE_SESSION_ID: "ses_da1849fd1ffe4xcjdtwZJnvjgC" },
	}]);
});
