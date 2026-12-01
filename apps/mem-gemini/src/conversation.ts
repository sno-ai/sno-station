import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { writeJsonAtomic } from "./files.js";
import { conversationPath, pidRecordPath } from "./paths.js";
import { gitRoot, isTemporaryDirectory } from "./scope.js";

const execFileAsync = promisify(execFile);

export type Runtime = "agy" | "gemini";

/** One hook call, whichever runtime sent it. */
export interface GeminiEvent {
	runtime: Runtime;
	conversationId: string;
	cwd: string;
	transcriptPath: string | null;
	model: string | null;
	/** The typed message on a prompt event; empty elsewhere. */
	prompt: string;
	/** agy PreInvocation: 0 for the first model call of a user message. */
	invocationNum?: number;
}

// Field sets measured in the agy 1.5.20 and Gemini CLI 0.71.1 hook captures of 2026-11-30 and 2026-12-01.
const agySchema = z.looseObject({
	conversationId: z.string().min(1),
	cwd: z.string().min(1),
	transcriptPath: z.string().optional(),
	modelName: z.string().optional(),
	lastUserInput: z.string().optional(),
	invocationNum: z.number().optional(),
});
const geminiSchema = z.looseObject({
	session_id: z.string().min(1),
	cwd: z.string().min(1),
	transcript_path: z.string().optional(),
	prompt: z.string().optional(),
});

/** Gemini CLI stores hook-added context inside the user message as `<hook_context>` blocks. */
export function withoutHookContext(text: string): string {
	return text.replace(/<hook_context>[\s\S]*?<\/hook_context>/g, "").trim();
}

/** A payload with `conversationId` is agy, one with `session_id` is Gemini CLI. */
export function parseEvent(raw: unknown): GeminiEvent {
	const agy = agySchema.safeParse(raw);
	if (agy.success) {
		const input = agy.data;
		return {
			runtime: "agy", conversationId: input.conversationId, cwd: input.cwd,
			transcriptPath: input.transcriptPath ?? null, model: input.modelName ?? null,
			prompt: input.lastUserInput ?? "",
			...(input.invocationNum === undefined ? {} : { invocationNum: input.invocationNum }),
		};
	}
	const input = geminiSchema.parse(raw);
	return {
		runtime: "gemini", conversationId: input.session_id, cwd: input.cwd,
		transcriptPath: input.transcript_path ?? null, model: null, prompt: withoutHookContext(input.prompt ?? ""),
	};
}

/** One Gemini conversation, in the shared format Reach, heartbeat, rem-reflect and the quota check read. */
const recordSchema = z.object({
	conversation_id: z.string().min(1),
	runtime: z.enum(["agy", "gemini"]),
	project: z.string().nullable(),
	cwd: z.string(),
	model: z.string().nullable(),
	transcript_path: z.string().nullable(),
	agent_pid: z.number().int().positive().nullable(),
	reach_addr: z.string().nullable(),
	first_seen: z.string(),
	last_event: z.string(),
	ended_at: z.string().nullable(),
});

export type ConversationRecord = z.infer<typeof recordSchema>;

/** `primary` events (SessionStart, the prompt hook) may open a record; `end` is Gemini CLI's SessionEnd. */
export type EventKind = "primary" | "other" | "end";

/** True for the agent's own process: `agy`, or the node process running Gemini CLI (its name is MainThread). */
export function isAgentCommand(args: string): boolean {
	const program = args.split(" ", 1)[0] ?? "";
	return program === "agy" || program.endsWith("/agy") || args.includes("/bin/gemini") || args.includes("@google/gemini-cli");
}

/** The nearest ancestor of this process that is the agent, or null when none is found (logged). */
export async function findAgentPid(start: number = process.ppid): Promise<number | null> {
	try {
		const { stdout } = await execFileAsync("ps", ["-A", "-o", "pid=,ppid=,args="], { timeout: 2_000, maxBuffer: 16 * 1024 * 1024 });
		const processes = new Map<number, { parent: number; args: string }>();
		for (const line of stdout.split("\n")) {
			const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
			if (match) processes.set(Number(match[1]), { parent: Number(match[2]), args: match[3] ?? "" });
		}
		for (let pid = start; pid > 1;) {
			const current = processes.get(pid);
			if (!current) break;
			if (isAgentCommand(current.args)) return pid;
			pid = current.parent;
		}
	} catch (error) {
		console.error(JSON.stringify({ operation: "find-agent-process", reason: String(error), impact: "agent_pid unknown; no pid record" }));
		return null;
	}
	console.error(JSON.stringify({ operation: "find-agent-process", reason: "no-agent-ancestor", impact: "agent_pid unknown; no pid record" }));
	return null;
}

/**
 * The Reach seat of the agent this hook runs under, from `sno reach whoami`: the nearest agent process decides, and a
 * Gemini window's own environment names its window. Null when there is none (exit 1) or Reach is unavailable (logged).
 */
export async function reachSeat(): Promise<string | null> {
	try {
		const address = (await execFileAsync("sno", ["reach", "whoami"], { timeout: 1_000 })).stdout.trim();
		// A sno without this Reach verb prints its help with exit 0; only a one-line address is a seat.
		return /^[^\s@]+@[^\s@]+$/.test(address) ? address : null;
	} catch (error) {
		const code = error instanceof Error && "code" in error ? error.code : undefined;
		const stderr = error instanceof Error && "stderr" in error ? error.stderr : undefined;
		if (code !== 1 || stderr) {
			console.error(JSON.stringify({ operation: "resolve-reach-seat", reason: String(error), impact: "reach_addr unknown; asked again at the next event" }));
		}
		return null;
	}
}

/** The record after one event: the payload's model replaces any model; a later event never clears one. */
export function nextRecord(
	previous: ConversationRecord | undefined,
	event: GeminiEvent,
	kind: EventKind,
	project: string | null,
	agentPid: number | null,
	reachAddr: string | null,
	now: string,
): ConversationRecord {
	const base: ConversationRecord = previous ?? {
		conversation_id: event.conversationId,
		runtime: event.runtime,
		project,
		cwd: event.cwd,
		model: null,
		transcript_path: null,
		agent_pid: null,
		reach_addr: null,
		first_seen: now,
		last_event: now,
		ended_at: null,
	};
	return {
		...base,
		project: base.project ?? project,
		cwd: event.cwd,
		model: event.model ?? base.model,
		transcript_path: event.transcriptPath ?? base.transcript_path,
		agent_pid: agentPid ?? base.agent_pid,
		reach_addr: reachAddr ?? base.reach_addr,
		last_event: now,
		// A resumed conversation is live again.
		ended_at: kind === "end" ? now : kind === "primary" ? null : base.ended_at,
	};
}

export async function readRecord(conversationId: string): Promise<ConversationRecord | undefined> {
	try {
		return recordSchema.parse(JSON.parse(await readFile(conversationPath(conversationId), "utf8")));
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
}

export async function writeRecord(record: ConversationRecord): Promise<void> {
	await writeJsonAtomic(conversationPath(record.conversation_id), record);
}

/**
 * Writes the record for this event and returns it. A conversation first seen on a non-primary event gets no record
 * and returns undefined, as Cursor's: nothing of a conversation without a start or a prompt is captured.
 */
export async function touchConversation(event: GeminiEvent, kind: EventKind): Promise<ConversationRecord | undefined> {
	const previous = await readRecord(event.conversationId);
	if (!previous && kind !== "primary") return undefined;
	// Payload cwd, never $PWD: agy runs hooks inside the folder that holds the hook file. A conversation in a
	// temporary directory is a throwaway run (the memory child runs there) and never gets a project.
	const project = previous?.project ?? (isTemporaryDirectory(event.cwd) ? null : await gitRoot(event.cwd));
	const agentPid = kind === "primary" ? await findAgentPid() : null;
	// A seat set before the agent started is in its environment; one registered later (join-talk) is found by Reach.
	// A record without a seat asks again at every event, so a seat registered mid-conversation is picked up.
	const reachAddr = process.env["SNO_REACH_ADDR"] || (previous?.reach_addr ?? await reachSeat());
	const record = nextRecord(previous, event, kind, project, agentPid, reachAddr, new Date().toISOString());
	await writeRecord(record);
	return record;
}

/** The pid record any program inside the conversation reads to learn its conversation (build contract). */
export async function writePidRecord(record: ConversationRecord): Promise<void> {
	if (record.agent_pid === null) return;
	await writeJsonAtomic(pidRecordPath(record.agent_pid), {
		conversation_id: record.conversation_id, runtime: record.runtime, transcript_path: record.transcript_path, at: record.last_event,
	});
}
