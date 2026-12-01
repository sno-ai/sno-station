import { readFile } from "node:fs/promises";
import { readNewLines } from "@snoai/memory/coding-skin";
import { z } from "zod";
import { withoutHookContext } from "./conversation.js";

export interface TranscriptTurn {
	turnId: string;
	user: string;
	assistant: string;
}

/**
 * Where capture stopped: agy's step log is append-only, so a byte offset and the turn still waiting for its reply;
 * Gemini CLI's log rewrites and rewinds messages, so the timestamp of the last captured user message.
 */
export const transcriptCursorSchema = z.object({
	offset: z.number().int().nonnegative().default(0),
	pending: z.object({ turnId: z.string(), user: z.string(), assistant: z.string() }).optional(),
	capturedThrough: z.string().optional(),
});

export type TranscriptCursor = z.infer<typeof transcriptCursorSchema>;

export interface TranscriptRead {
	turns: TranscriptTurn[];
	cursor: TranscriptCursor;
	/** Gemini CLI: the model of the last reply (its hook input names none). */
	model?: string;
}

function logUnparsable(): void {
	console.error(JSON.stringify({ event: "transcript-row", reason: "unparsable", impact: "row skipped" }));
}

// agy steps (measured on agy 1.5.20, 2026-12-01): {step_index, source, type, status, created_at, content}. USER_INPUT opens a
// turn, PLANNER_RESPONSE content is the reply; SYSTEM_MESSAGE (our injections) and GENERIC (tool results) are skipped.
const stepSchema = z.looseObject({ step_index: z.number().int(), type: z.string(), content: z.string().optional() });

/** The typed text of an agy USER_INPUT step, without the wrappers agy adds around it. */
export function agyUserText(content: string): string {
	return content
		.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
		.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
		.replace(/<\/?USER_REQUEST>/g, "")
		.trim();
}

/**
 * Folds agy steps into turns. A next USER_INPUT ends a turn; agy writes no turn end and has no session end, so `stop`
 * (its Stop hook) ends the open turn too, but only once its reply is on disk.
 */
export function foldAgySteps(cursor: TranscriptCursor, lines: readonly string[], stop: boolean): TranscriptRead {
	let { pending } = cursor;
	const turns: TranscriptTurn[] = [];
	const finish = (): void => {
		if (pending?.user && pending.assistant) turns.push(pending);
		pending = undefined;
	};
	for (const line of lines) {
		let step: z.infer<typeof stepSchema>;
		try { step = stepSchema.parse(JSON.parse(line)); }
		catch { logUnparsable(); continue; }
		if (step.type === "USER_INPUT") {
			finish();
			pending = { turnId: `s${step.step_index}`, user: agyUserText(step.content ?? ""), assistant: "" };
		} else if (step.type === "PLANNER_RESPONSE" && pending && step.content?.trim()) {
			const text = step.content.trim();
			pending = { ...pending, assistant: pending.assistant ? `${pending.assistant}\n\n${text}` : text };
		}
	}
	if (stop && pending?.assistant) finish();
	const { pending: _previous, ...rest } = cursor;
	return { turns, cursor: { ...rest, ...(pending ? { pending } : {}) } };
}

// Gemini CLI records (replay rules from chatRecordingService in @google/gemini-cli 0.71.1): a message record
// (string `id`) replaces the message with that id in place; `$rewindTo` drops that message and every later one
// (all of them when the id is unknown); `$patch` changes `content` by id or removes `removeIds`; `$set` is metadata.
const messageSchema = z.looseObject({ id: z.string(), type: z.string().optional(), timestamp: z.string().optional(),
	content: z.unknown().optional(), model: z.string().optional() });
type Message = z.infer<typeof messageSchema>;
const patchSchema = z.looseObject({ id: z.string().optional(), content: z.unknown().optional(),
	updates: z.array(z.looseObject({ id: z.string(), content: z.unknown().optional() })).optional(),
	removeIds: z.array(z.string()).optional() });

/** Replays the log into the messages that are current at its end, in order. */
export function replayGeminiLog(lines: readonly string[]): Message[] {
	const messages = new Map<string, Message>();
	const patch = (update: { id?: string | undefined; content?: unknown }): void => {
		const existing = update.id === undefined ? undefined : messages.get(update.id);
		if (existing && update.content !== undefined) existing.content = update.content;
	};
	for (const line of lines) {
		let value: unknown;
		try { value = JSON.parse(line); }
		catch { logUnparsable(); continue; }
		if (value === null || typeof value !== "object") continue;
		if ("$rewindTo" in value && typeof value.$rewindTo === "string") {
			const ids = [...messages.keys()];
			const index = ids.indexOf(value.$rewindTo);
			for (const id of index < 0 ? ids : ids.slice(index)) messages.delete(id);
		} else if ("$patch" in value) {
			const parsed = patchSchema.safeParse(value.$patch);
			if (!parsed.success) continue;
			patch(parsed.data);
			for (const update of parsed.data.updates ?? []) patch(update);
			for (const id of parsed.data.removeIds ?? []) messages.delete(id);
		} else {
			const message = messageSchema.safeParse(value);
			if (message.success) messages.set(message.data.id, message.data);
		}
	}
	return [...messages.values()];
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.flatMap(part => part !== null && typeof part === "object" && "text" in part && typeof part.text === "string"
		? [part.text] : []).join("\n\n");
}

/**
 * Turns of a replayed Gemini CLI conversation after `capturedThrough`. A user message with text opens a turn; tool
 * results (user records of `functionResponse` parts) and the CLI's own `<session_context>` message do not. A turn is
 * complete when the next one opens, or at `stop` (AfterAgent, SessionEnd) once it has a reply.
 */
export function geminiTurns(messages: readonly Message[], cursor: TranscriptCursor, stop: boolean): TranscriptRead {
	const turns: Array<TranscriptTurn & { at: string }> = [];
	let model: string | undefined;
	for (const message of messages) {
		const text = withoutHookContext(contentText(message.content));
		if (message.type === "user") {
			if (text && !text.startsWith("<session_context>")) turns.push({ turnId: message.id, user: text, assistant: "", at: message.timestamp ?? "" });
		} else if (message.type === "gemini") {
			if (message.model) model = message.model;
			const last = turns.at(-1);
			if (last && text.trim()) last.assistant = last.assistant ? `${last.assistant}\n\n${text.trim()}` : text.trim();
		}
	}
	const complete = turns.filter((turn, index) => turn.assistant && (stop || index < turns.length - 1)
		&& (cursor.capturedThrough === undefined || turn.at > cursor.capturedThrough));
	const capturedThrough = complete.at(-1)?.at ?? cursor.capturedThrough;
	return {
		turns: complete.map(({ turnId, user, assistant }) => ({ turnId, user, assistant })),
		cursor: { ...cursor, ...(capturedThrough === undefined ? {} : { capturedThrough }) },
		...(model === undefined ? {} : { model }),
	};
}

/** Reads the transcript and returns the turns completed since the cursor, and the advanced cursor. */
export async function readTurns(
	runtime: "agy" | "gemini",
	path: string,
	cursor: TranscriptCursor,
	budgetMs: number,
	stop: boolean,
): Promise<TranscriptRead> {
	if (runtime === "gemini") return geminiTurns(replayGeminiLog((await readFile(path, "utf8")).split("\n").filter(Boolean)), cursor, stop);
	const lines: string[] = [];
	const read = await readNewLines(path, cursor.offset, budgetMs, line => lines.push(line));
	const folded = foldAgySteps(cursor, lines, stop && read.done);
	return { ...folded, cursor: { ...folded.cursor, offset: read.offset } };
}
