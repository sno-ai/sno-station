import { homedir } from "node:os";
import { readFile, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { CODING_SKIN_HOOKS, codingSkinHookCommand, observeAgentEvent, shellQuote, snoProgramPath } from "@snoai/memory/coding-skin";
import { z } from "zod";
import { writeJsonAtomic } from "./files.js";
import { captureTranscript } from "./hooks.js";
import { workspaceRoot } from "./scope.js";
import { markSessionEnded } from "./session-state.js";
import { readCaptureSettings } from "./settings.js";
import { startWorkerDetached } from "./worker.js";

const hooks = {
	...CODING_SKIN_HOOKS,
	PostToolUseFailure: { subcommand: "post-tool-use", timeout: 5 },
	StopFailure: { subcommand: "stop-failure", timeout: 5 },
	Notification: { subcommand: "notification", timeout: 5 },
	PreCompact: { subcommand: "pre-compact", timeout: 5 },
};

export const grokEvents = new Set<string>(Object.values(hooks).map(hook => hook.subcommand));

const inputSchema = z.object({
	sessionId: z.string().optional(), session_id: z.string().optional(), cwd: z.string(),
	transcriptPath: z.string().optional(), transcript_path: z.string().optional(),
	lastAssistantMessage: z.string().optional(), last_assistant_message: z.string().optional(),
	toolName: z.string().optional(), tool_name: z.string().optional(),
	toolUseId: z.string().optional(), tool_use_id: z.string().optional(),
	toolInput: z.unknown().optional(), tool_input: z.unknown().optional(),
	notificationType: z.string().optional(), notification_type: z.string().optional(),
	reason: z.string().optional(), prompt: z.string().optional(),
});

export async function runGrokHook(event: string, raw: unknown): Promise<void> {
	const input = inputSchema.parse(raw);
	const sessionId = input.session_id ?? input.sessionId;
	const transcript = input.transcript_path ?? input.transcriptPath;
	const observation = observeAgentEvent("grok", event, {
		...input, session_id: sessionId, transcript_path: transcript,
		last_assistant_message: input.last_assistant_message ?? input.lastAssistantMessage,
		tool_name: input.tool_name ?? input.toolName, tool_use_id: input.tool_use_id ?? input.toolUseId,
		tool_input: input.tool_input ?? input.toolInput,
		notification_type: input.notification_type ?? input.notificationType,
	});
	try {
		await captureGrok(event, sessionId, transcript, input.cwd, input.reason);
	} finally {
		await observation;
	}
}

async function captureGrok(event: string, sessionId: string | undefined, transcript: string | undefined, cwd: string, reason: string | undefined): Promise<void> {
	const ended = event === "session-end";
	if ((!ended && (event !== "stop" || reason !== "end_turn")) || !sessionId || !readCaptureSettings().ambient) return;
	const spooled = transcript && !ended ? await captureTranscript(
		{ conversation_id: sessionId, transcript_path: transcript }, await workspaceRoot(cwd), "stop", true,
	) : 0;
	if (ended) await markSessionEnded(sessionId);
	if (spooled || ended) startWorkerDetached();
}

export async function configureGrok(action: string, home?: string): Promise<string> {
	const grokHome = home ?? process.env["GROK_HOME"] ?? join(homedir(), ".grok");
	if (!isAbsolute(grokHome)) throw new Error("--grok-home must be absolute");
	const path = join(grokHome, "hooks", "sno.json");
	const current = await readFile(path, "utf8").catch((error: unknown) => {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	});
	if (action === "doctor") {
		const present = current !== undefined && JSON.stringify(JSON.parse(current)).includes("memory hook stop --harness grok");
		return `hooks: stop=${present ? "present" : "absent"}`;
	}
	if (action === "uninstall") {
		if (current !== undefined) await rm(path);
		return "Sno memory for Grok removed";
	}
	const sno = snoProgramPath(process.env["SNO_EXECUTABLE"] ?? "");
	if (!sno || !isAbsolute(sno)) throw new Error("SNO_EXECUTABLE must be the absolute path of sno; run sno setup");
	const command = (value: string, timeout: number) => ({ type: "command", command: value, timeout });
	const entries = Object.fromEntries(Object.entries(hooks).map(([event, hook]) => [event, [{
		hooks: [
			command(codingSkinHookCommand(sno, hook.subcommand, "grok"), hook.timeout),
			...(event === "SessionStart" || event === "UserPromptSubmit"
				? [command(`${shellQuote(sno)} rem-reflect recall --agent grok${event === "UserPromptSubmit" ? " --first-message" : ""}`, 5)]
				: []),
		],
	}]]));
	const settings = { hooks: entries };
	if (current !== `${JSON.stringify(settings, null, 2)}\n`) await writeJsonAtomic(path, settings);
	return "Sno memory for Grok installed";
}
