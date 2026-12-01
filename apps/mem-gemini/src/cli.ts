#!/usr/bin/env node
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { observeAgentEvent } from "@snoai/memory/coding-skin";
import { parseEvent, readRecord, type Runtime } from "./conversation.js";
import { doctor } from "./doctor.js";
import { correctCommand, getCommand, recallCommand, rememberCommand, undoCommand } from "./explicit.js";
import { ignoredCall, sessionEnd, sessionStart, stop, userPromptSubmit } from "./hooks.js";
import { installGemini, uninstallGemini } from "./install.js";
import { statusLine } from "./status-line.js";
import { runWorker } from "./worker.js";

const USAGE = "Run through sno: sno memory <recall|get|remember|correct|doctor> --harness gemini, or sno memory hook <event> --harness gemini";

const HOOKS: Record<string, (raw: unknown) => Promise<string>> = {
	"session-start": sessionStart,
	"user-prompt-submit": userPromptSubmit,
	stop,
	"session-end": sessionEnd,
};

async function readStdinText(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks).toString("utf8");
}

function option(args: string[], name: string): string | undefined {
	const index = args.indexOf(name);
	return index >= 0 ? args[index + 1] : undefined;
}

function geminiHome(args: string[], required: boolean): string {
	const home = option(args, "--gemini-home") ?? (required ? undefined : join(homedir(), ".gemini"));
	if (!home || !isAbsolute(home)) throw new Error("--gemini-home must be absolute");
	return home;
}

/** The runtimes whose program is on PATH; a `~/.gemini` folder alone proves nothing. */
function installedRuntimes(): Runtime[] {
	const directories = (process.env["PATH"] ?? "").split(delimiter).filter(Boolean);
	return (["agy", "gemini"] as const).filter(name => directories.some(directory => {
		try { accessSync(join(directory, name), constants.X_OK); return true; } catch { return false; }
	}));
}

/** The fields the squad view reads, under the names it knows (agy says lastUserInput; Gemini CLI says prompt_response). */
function observed(input: unknown): Record<string, unknown> {
	const event = parseEvent(input);
	const raw = input !== null && typeof input === "object" ? input : {};
	const reply = "prompt_response" in raw && typeof raw.prompt_response === "string" ? { last_assistant_message: raw.prompt_response } : {};
	return { ...raw, session_id: event.conversationId, cwd: event.cwd, ...(event.prompt ? { prompt: event.prompt } : {}), ...reply };
}

async function main(): Promise<number> {
	const [command = "", ...args] = process.argv.slice(2);
	const writeOutput = (line: string): void => { process.stdout.write(`${line}\n`); };
	if (command === "status-line") {
		writeOutput(await statusLine(await readStdinText()));
		return 0;
	}
	const hook = HOOKS[command];
	if (hook) {
		const text = await readStdinText();
		const input: unknown = text.trim() ? JSON.parse(text) : {};
		if (ignoredCall(input, process.env)) { writeOutput("{}"); return 0; }
		const answer = await hook(input);
		// After the hook, so the squad view gets the seat the conversation record resolved for this event.
		const seat = (await readRecord(parseEvent(input).conversationId).catch(() => undefined))?.reach_addr;
		await observeAgentEvent("gemini", command, { ...observed(input), ...(seat ? { reach_addr: seat } : {}) });
		writeOutput(answer);
		return 0;
	}
	if (command === "worker") {
		// Hooks name their runtime; the sidecar restarts the recorded worker bare, so it takes the installed one, agy first.
		const runtime = args[0] === "agy" || args[0] === "gemini" ? args[0] : installedRuntimes()[0];
		if (!runtime) throw new Error("worker needs agy or gemini on PATH");
		await runWorker(runtime);
		return 0;
	}
	if (command === "install") {
		const programPath = process.env["SNO_EXECUTABLE"];
		if (!programPath || !isAbsolute(programPath)) throw new Error("SNO_EXECUTABLE must be the absolute path of sno; run sno setup");
		await installGemini({ geminiHome: geminiHome(args, true), programPath, runtimes: installedRuntimes(), dryRun: args.includes("--dry-run"), writeOutput });
		return 0;
	}
	if (command === "uninstall") {
		await uninstallGemini({ geminiHome: geminiHome(args, true), dryRun: args.includes("--dry-run"), writeOutput });
		return 0;
	}
	if (command === "doctor") {
		const lines = await doctor(geminiHome(args, false), installedRuntimes()).catch(() => ["doctor: unavailable"]);
		for (const line of lines) writeOutput(line);
		return 0;
	}
	const explicit = {
		recall: () => recallCommand(args.join(" ")),
		get: () => getCommand(args[0] ?? ""),
		remember: () => rememberCommand(args.join(" ")),
		correct: () => args[0] === "--undo" ? undoCommand(args[1] ?? "") : correctCommand(args[0] ?? "", args.slice(1).join(" ")),
	}[command];
	if (explicit) {
		const result = await explicit();
		writeOutput(result.text);
		return result.ok ? 0 : 1;
	}
	process.stderr.write(`${USAGE}\n`);
	return 2;
}

const command = process.argv[2] ?? "";
main().then(code => {
	process.exitCode = code;
	if (command in HOOKS || command === "worker") process.stdout.write("", () => process.exit(code));
}, error => {
	if (command in HOOKS) {
		// Unreadable hook input: the agent still gets an empty answer and the conversation continues.
		process.stderr.write(`${JSON.stringify({ event: command, reason: "invalid-input", impact: "hook did nothing" })}\n`);
		process.stdout.write("{}\n", () => process.exit(0));
		return;
	}
	process.stderr.write(`${error instanceof Error ? error.message : "engine-failed"}\n`);
	process.exitCode = 1;
});
