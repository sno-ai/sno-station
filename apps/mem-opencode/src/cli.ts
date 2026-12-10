#!/usr/bin/env node
import { execFile } from "node:child_process";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { connect, type Mutation, type ScopeCtx } from "@snoai/memory/client";
import {
	CODING_SKIN_MANUAL_SESSION_ID,
	CODING_SKIN_SESSION_QUERY,
	isTemporaryDirectory,
	loadedFilesAtStart,
	observeAgentEvent,
	snoProgramPath,
} from "@snoai/memory/coding-skin";
import { z } from "zod";
import { withOpenCodeModel } from "./model.js";

const exec = promisify(execFile);
const skinId = "opencode";
const profile = process.env["SNO_PROFILE_DIR"] ?? join(homedir(), ".sno");
const eventSchema = z.object({
	session_id: z.string().min(1),
	cwd: z.string().min(1),
	prompt: z.string(),
	turn_id: z.string().optional(),
	last_assistant_message: z.string().optional(),
});
const settingsSchema = z.object({
	capture: z.object({ ambient: z.boolean() }),
	recall: z.object({
		auto: z.boolean(),
		sessionStart: z.object({ limit: z.number(), maxChars: z.number(), timeoutMs: z.number() }),
		prompt: z.object({ limit: z.number(), maxChars: z.number(), minScore: z.number(), minChars: z.number(), timeoutMs: z.number() }),
		explicitLimit: z.number(),
	}),
	mode: z.enum(["local-first", "agent-native", "rem-enhanced"]),
	modelCalls: z.object({
		E1: z.object({
			"local-first": z.string(),
			"agent-native": z.string(),
			"rem-enhanced": z.string(),
		}),
	}),
});

async function settings(): Promise<z.infer<typeof settingsSchema>> {
	return settingsSchema.parse(JSON.parse(await readFile(join(profile, "settings.json"), "utf8")));
}

async function scopeFor(cwd: string, id: string): Promise<ScopeCtx> {
	const project = await exec("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { timeout: 2000 })
		.then(result => result.stdout.trim(), () => cwd);
	return {
		principal: "client-replaced-by-sidecar-library",
		project,
		session: id,
		host: { agentId: skinId, sessionId: id, workspace: project },
	};
}

async function configure(action: string, args: string[]): Promise<string> {
	const index = args.indexOf("--opencode-home");
	const home = index >= 0 ? args[index + 1] : join(process.env["XDG_CONFIG_HOME"] || join(homedir(), ".config"), "opencode");
	if (!home || !isAbsolute(home)) throw new Error("--opencode-home must be absolute");
	const path = join(home, "plugins", "sno-memory.js");
	if (action === "uninstall") {
		await rm(path, { force: true });
		return "Sno memory for OpenCode removed";
	}
	const sno = snoProgramPath(process.env["SNO_EXECUTABLE"] ?? "");
	const source = await readFile(new URL("../server.js", import.meta.url), "utf8");
	const installed = source.replace('const sno = "sno";', () => `const sno = ${JSON.stringify(sno)};`);
	const current = await readFile(path, "utf8").catch((error: unknown) => {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	});
	if (action === "doctor") {
		if (!current) return "hooks: plugin=absent";
		return !sno || current === installed ? "hooks: plugin=present" : "hooks: stale-command";
	}
	if (!isAbsolute(sno)) throw new Error("SNO_EXECUTABLE must be the absolute path of sno; run sno setup");
	if (current !== installed) {
		await mkdir(dirname(path), { recursive: true });
		const pending = `${path}.${process.pid}.tmp`;
		try {
			await writeFile(pending, installed);
			await rename(pending, path);
		} finally {
			await rm(pending, { force: true });
		}
	}
	return "Sno memory for OpenCode installed";
}

async function hook(action: string): Promise<string> {
	const event = eventSchema.parse(JSON.parse(await text(process.stdin)));
	if (event.prompt.startsWith("[sno-oneshot]")) return "{}";
	const observation = observeAgentEvent(skinId, action, event);
	try {
		const config = await settings();
		const scope = await scopeFor(event.cwd, event.session_id);
		const start = action === "session-start";
		const { recall } = config;
		if (action === "stop") {
			const { turn_id, prompt, last_assistant_message } = event;
			if (config.capture.ambient && turn_id && last_assistant_message && !isTemporaryDirectory(event.cwd)) {
				const at = Date.now();
				await withOpenCodeModel(scope, config.modelCalls.E1[config.mode] === "host", async client => {
					const signal = AbortSignal.timeout(100_000);
					const capture = () => client.capture({ turnId: turn_id, rewindEpoch: 0, messages: [
						{ role: "user", content: prompt, at },
						{ role: "assistant", content: last_assistant_message, at },
					] }, scope, signal);
					let result = await capture();
					while (!result.degraded && result.accepted && !result.committed) {
						await sleep(450, undefined, { signal });
						result = await capture();
					}
					if (result.degraded) throw new Error(result.error ?? result.reason);
					if (!result.committed && !result.accepted && !result.skipped && !result.partial) {
						throw new Error("capture did not complete");
					}
				});
			}
			return "{}";
		}
		if (!recall.auto) return "{}";
		return await recallHook(start, event, scope, recall);
	} finally {
		await observation;
	}
}

async function recallHook(start: boolean, event: z.infer<typeof eventSchema>, scope: ScopeCtx,
	recall: z.infer<typeof settingsSchema>["recall"]): Promise<string> {
	const client = await connect({ skinId });
	if (client.degraded) throw new Error(client.error ?? client.reason);
	if (!start) await client.hostEvent({ kind: "prompt", prompt: event.prompt }, scope).catch(error => {
		console.error(`Sno memory for OpenCode: report prompt failed: ${error.message}`);
	});
	const { timeoutMs, ...limits } = start ? recall.sessionStart : recall.prompt;
	const signal = AbortSignal.timeout(timeoutMs);
	const query = start ? CODING_SKIN_SESSION_QUERY : event.prompt;
	// The first open can start a cold sidecar. Retry only its explicit model-preparing response.
	const ask = () => client.getRecall(query, scope, {
		...limits, source: "auto",
		injectionPhase: start ? "session-start" : "prompt",
		loadedFiles: loadedFilesAtStart("opencode", event.cwd, scope.project),
	}, signal);
	let result = await ask();
	while (start && !result.degraded && result.unavailable === "model-preparing" && !signal.aborted) {
		await sleep(450, undefined, { signal });
		result = await ask();
	}
	if (result.degraded) throw new Error(result.error ?? result.reason);
	if (result.unavailable) throw new Error(result.unavailable);
	return JSON.stringify({ hookSpecificOutput: { additionalContext: result.contextText } });
}

async function explicit(action: string, args: string[]): Promise<string> {
	const [id = "", ...rest] = args;
	const query = args.join(" ").trim();
	if (!query) throw new Error("invalid-input");
	const scope = await scopeFor(process.cwd(), process.env["OPENCODE_SESSION_ID"] ?? CODING_SKIN_MANUAL_SESSION_ID);
	return withOpenCodeModel(scope, action === "correct" && id !== "--undo", async client => {
		if (action === "recall") {
			const result = await client.getRecall(query, scope, {
				source: "manual", limit: (await settings()).recall.explicitLimit, includeMetadata: true,
			});
			if (result.degraded) throw new Error(result.error ?? result.reason);
			if (result.toolResult?.isError) throw new Error(result.contextText);
			return result.contextText;
		}
		if (action === "get") {
			const result = await client.inspect({ op: "get", id }, scope);
			if (result.degraded) throw new Error(result.error ?? result.reason);
			if (result.result.op !== "get" || !result.result.entry) throw new Error("not-found");
			return `${result.result.entry.id}\n${result.result.entry.text}`;
		}
		const mutation: Mutation = action === "remember" ? { op: "store", content: query, category: "episodic" }
			: id === "--undo" ? { op: "undo", id: rest[0] ?? "" } : { op: "correct", id, content: rest.join(" ") };
		const result = await client.mutate(mutation, scope);
		if (result.degraded) throw new Error(result.error ?? result.reason);
		if (result.result.isError) throw new Error(result.result.content.map(item => item.text).join("\n"));
		const memoryId = result.result.details["id"];
		if (typeof memoryId !== "string") throw new Error("missing memory id");
		return memoryId;
	});
}

const [action = "", ...args] = process.argv.slice(2);
async function main(): Promise<string> {
	switch (action) {
		case "install": case "doctor": case "uninstall": return configure(action, args);
		case "session-start": case "user-prompt-submit": case "stop": return hook(action);
		case "recall": case "get": case "remember": case "correct": return explicit(action, args);
		default: throw new Error("Run through sno memory --harness opencode");
	}
}

main().then(result => process.stdout.write(`${result}\n`), (error: unknown) => {
	console.error(`Sno memory for OpenCode: ${action} failed: ${error instanceof Error ? error.message : "unknown error"}`);
	process.exitCode = 1;
});
