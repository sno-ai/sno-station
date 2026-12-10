// Gemini hooks for both runtimes, adapted from apps/mem-cursor/src/hooks.ts. Input is agy's or Gemini CLI's hook JSON
// (parseEvent tells them apart); output is the runtime's context answer or `{}`. Every hook exits 0 and logs failures.
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import type { MemoryClient, ScopeCtx } from "@snoai/memory/client";
import { ContractError } from "@snoai/memory/client";
import {
	appendObserveLedgerRows,
	CODING_SKIN_AGY_HOOKS,
	CODING_SKIN_GEMINI_CLI_HOOKS,
	CODING_SKIN_SESSION_QUERY,
	EMPTY_ACTIVITY_CURSOR,
	foldActivity,
	isAgentText,
	loadedFilesAtStart,
	type ObserveLedgerRow,
} from "@snoai/memory/coding-skin";
import { detectProjectId, getSnoProfileDir } from "@snoai/observability";
import { z } from "zod";
import { type ConversationRecord, parseEvent, type Runtime, touchConversation, writePidRecord, writeRecord } from "./conversation.js";
import { connectMemory, isDegradedConnection } from "./memory-client.js";
import { withinDeadline } from "./recall.js";
import { hookScope } from "./scope.js";
import {
	appendSpool,
	changeSession,
	markSessionEnded,
	readSession,
	recordDegraded,
	recordInjection,
	recordInvocation,
	recordLookup,
	recordSkip,
	type SessionState,
} from "./session-state.js";
import { readCaptureSettings, readRecallSettings } from "./settings.js";
import { readTurns } from "./transcript.js";
import { startWorkerDetached } from "./worker.js";

export type HookName = "session-start" | "user-prompt-submit" | "stop" | "session-end";

const EMPTY = "{}";

/** True when the call must do nothing: inside our own memory child, or an agy model call after a message's first. */
export function ignoredCall(raw: unknown, env: NodeJS.ProcessEnv): boolean {
	if (env["SNO_MEMORY_CHILD"] === "1") return true;
	const invocation = z.object({ conversationId: z.string(), invocationNum: z.number() }).safeParse(raw);
	return invocation.success && invocation.data.invocationNum !== 0;
}

/** The whole budget of a hook, one second short of the timeout the runtime gives it. */
function hookBudgetMs(runtime: Runtime, hook: HookName): number {
	const timeoutMs = runtime === "agy"
		? 1000 * (Object.values(CODING_SKIN_AGY_HOOKS).find(entry => entry.subcommand === hook)?.timeout ?? 5)
		: Object.values(CODING_SKIN_GEMINI_CLI_HOOKS).find(entry => entry.subcommand === hook)?.timeout ?? 5_000;
	return timeoutMs - 1000;
}

/** The runtime's context answer. */
function answer(runtime: Runtime, hook: HookName, text: string): string {
	if (!text) return EMPTY;
	if (runtime === "agy") return JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }] });
	return JSON.stringify({ hookSpecificOutput: { hookEventName: hook === "session-start" ? "SessionStart" : "BeforeAgent", additionalContext: text } });
}

/** agy keeps injected steps in the conversation: text equal to the last injection is not sent again. */
function injectable(runtime: Runtime, state: SessionState, text: string): string {
	return runtime === "agy" && text === state.lastInjection ? "" : text;
}

function closedReason(error: unknown): string {
	if (error instanceof z.ZodError) return "invalid-input";
	if (error instanceof ContractError || error instanceof Error && error.message.startsWith("settings unavailable:")) return error.message;
	if (error instanceof Error && error.name === "TimeoutError") return "timeout";
	return "engine-failed";
}

function logFailure(hook: HookName, operation: string, error: unknown, impact: string): void {
	console.error(JSON.stringify({ event: hook, operation, reason: closedReason(error), impact }));
}

/** Records a failed hook in its receipt; a receipt that cannot be written is logged and dropped. */
async function recordFailure(conversationId: string | undefined, hook: HookName, error: unknown, started: number): Promise<void> {
	if (!conversationId) return;
	try {
		await changeSession(conversationId, state => {
			recordDegraded(state, hook, closedReason(error));
			recordInvocation(state, hook, performance.now() - started);
		});
	} catch (receiptError) {
		logFailure(hook, "receipt-write", receiptError, "no receipt for this call");
	}
}

/** The conversation's project; null (logged) outside a git work tree, where nothing is injected or captured. */
function projectOf(record: ConversationRecord, hook: HookName): string | null {
	if (!record.project) console.error(JSON.stringify({ event: hook, reason: "no-git-root", cwd: record.cwd, impact: "nothing injected or captured" }));
	return record.project;
}

/** Every user prompt is reported, even one the recall path skips; a failed report is logged, never hidden. */
async function reportPrompt(client: MemoryClient, scope: ScopeCtx, prompt: string): Promise<void> {
	try {
		await client.hostEvent({ kind: "prompt", prompt }, scope);
	} catch (error) {
		logFailure("user-prompt-submit", "prompt-observe", error, "prompt not reported to the sidecar");
	}
}

/** Folds the hook times recorded since the last send into one session.activity row. */
function takeActivity(state: SessionState, project: string, closeRun: boolean): ObserveLedgerRow | undefined {
	const folded = foldActivity(state.activity ?? EMPTY_ACTIVITY_CURSOR, state.activityRecords, closeRun);
	state.activity = folded.cursor;
	state.activityRecords = [];
	if (!folded.payload) return undefined;
	return {
		agent_id: "gemini",
		ts_ms: folded.payload.window_end_ms,
		project_id: detectProjectId(project),
		event_type: "session.activity",
		lane: "memory",
		payload: { harness: "gemini", ...folded.payload },
	};
}

function appendActivity(row: ObserveLedgerRow | undefined, hook: HookName): void {
	if (!row) return;
	try { appendObserveLedgerRows(getSnoProfileDir(), [row]); }
	catch (error) { logFailure(hook, "session-activity", error, "no session.activity row for this send"); }
}

/** Recalls through the sidecar; `delivered` is true when the answer did not degrade, even when it is empty. */
async function recall(
	conversationId: string,
	project: string,
	deadlineMs: number,
	query: string,
	boundary: "reset" | undefined,
	options: Parameters<MemoryClient["getRecall"]>[2],
	beforeRecall?: (client: MemoryClient) => Promise<void>,
): Promise<{ text: string; delivered: boolean; items: number; reason?: string }> {
	const started = performance.now();
	const remaining = (): number => Math.max(1, deadlineMs - (performance.now() - started));
	const client = await withinDeadline(connectMemory(), remaining());
	if (isDegradedConnection(client)) return { text: "", delivered: false, items: 0, reason: client.error ?? client.reason };
	await withinDeadline(beforeRecall?.(client) ?? Promise.resolve(), remaining());
	const retryOptions = { ...options };
	delete retryOptions.observePrompt;
	let first = true;
	const ask = () => {
		const opts = first ? options : retryOptions;
		first = false;
		return withinDeadline(client.getRecall(query, hookScope(project, conversationId, boundary), opts), remaining());
	};
	let recalled = await ask();
	// A sidecar this hook has just started answers "model-preparing" until its embedding model loads; print mode has no
	// later prompt, so the brief waits for it within the hook's budget.
	while (!recalled.degraded && recalled.unavailable === "model-preparing" && remaining() > 1_000) {
		await sleep(500);
		recalled = await ask();
	}
	if (recalled.degraded) return { text: "", delivered: false, items: 0, reason: recalled.error ?? recalled.reason };
	// An unavailable answer is not a delivered brief: the mark stays and the next prompt asks again.
	if (recalled.unavailable) return { text: recalled.contextText, delivered: false, items: recalled.memoryIds?.length ?? 0, reason: recalled.unavailable };
	return { text: recalled.contextText, delivered: true, items: recalled.memoryIds?.length ?? 0 };
}

export async function sessionStart(raw: unknown): Promise<string> {
	const hook = "session-start";
	const started = performance.now();
	let conversationId: string | undefined;
	try {
		const settings = readRecallSettings();
		const event = parseEvent(raw);
		conversationId = event.conversationId;
		const record = await touchConversation(event, "primary");
		if (!record) return EMPTY;
		// After /clear the same process starts a new conversation, so the record is rewritten every time.
		await writePidRecord(record).catch(error => logFailure(hook, "pid-record", error, "programs in this conversation cannot find it by process"));
		const at = Date.now();
		const project = projectOf(record, hook);
		if (!project || !settings.auto) {
			await changeSession(event.conversationId, state => {
				state.activityRecords.push({ ts: at });
				if (!project) recordSkip(state, hook, "no-git-root");
				recordInvocation(state, hook, performance.now() - started);
			});
			return EMPTY;
		}
		const result = await recall(event.conversationId, project, hookBudgetMs(event.runtime, hook) - (performance.now() - started),
			CODING_SKIN_SESSION_QUERY, undefined,
			{ source: "auto", injectionPhase: "session-start", loadedFiles: loadedFilesAtStart("gemini", record.cwd, project), limit: settings.sessionStart.limit, maxChars: settings.sessionStart.maxChars });
		let text = "";
		await changeSession(event.conversationId, state => {
			text = injectable(event.runtime, state, result.text);
			if (text && event.runtime === "agy") state.lastInjection = text;
			state.activityRecords.push({ ts: at });
			recordLookup(state, hook);
			if (result.delivered) state.briefOwed = false;
			if (result.reason) recordDegraded(state, hook, result.reason);
			recordInjection(state, hook, text ? result.items : 0, text.length);
			recordInvocation(state, hook, performance.now() - started);
		});
		return answer(event.runtime, hook, text);
	} catch (error) {
		logFailure(hook, "brief", error, "no memory brief at conversation start; the first prompt retries it");
		await recordFailure(conversationId, hook, error, started);
		return EMPTY;
	}
}

export async function userPromptSubmit(raw: unknown): Promise<string> {
	const hook = "user-prompt-submit";
	const started = performance.now();
	let conversationId: string | undefined;
	try {
		const settings = readRecallSettings();
		const event = parseEvent(raw);
		conversationId = event.conversationId;
		const record = await touchConversation(event, "primary");
		if (!record) return EMPTY;
		const state = await changeSession(event.conversationId, current => {
			current.activityRecords.push({ ts: Date.now(), incoming: isAgentText(event.prompt) ? "agent" : "human" });
		});
		const project = projectOf(record, hook);
		if (!project || !settings.auto) {
			await changeSession(event.conversationId, current => {
				if (!project) recordSkip(current, hook, "no-git-root");
				recordInvocation(current, hook, performance.now() - started);
			});
			return EMPTY;
		}
		// An owed brief (a failed start) arrives here ahead of the per-prompt block; the reset clears this conversation's
		// injection record in the sidecar so the brief's items can come back.
		const owed = state.briefOwed;
		const loadedFiles = loadedFilesAtStart("gemini", record.cwd, project);
		const observeInRecall = event.prompt.trim().length > 0;
		const result = await recall(event.conversationId, project,
			owed ? hookBudgetMs(event.runtime, hook) - (performance.now() - started) : Math.min(settings.prompt.timeoutMs, hookBudgetMs(event.runtime, hook)),
			event.prompt, owed ? "reset" : undefined,
			owed
				? { source: "auto", injectionPhase: "first-prompt", loadedFiles, ...(observeInRecall ? { observePrompt: true } : {}) }
				: { source: "auto", injectionPhase: "prompt", loadedFiles, limit: settings.prompt.limit, minScore: settings.prompt.minScore, maxChars: settings.prompt.maxChars, ...(observeInRecall ? { observePrompt: true } : {}) },
			observeInRecall ? undefined : client => reportPrompt(client, hookScope(project, event.conversationId), event.prompt));
		let text = "";
		await changeSession(event.conversationId, current => {
			text = injectable(event.runtime, current, result.text);
			if (text && event.runtime === "agy") current.lastInjection = text;
			recordLookup(current, hook);
			if (owed && result.delivered) current.briefOwed = false;
			if (result.reason) recordDegraded(current, hook, result.reason);
			recordInjection(current, hook, text ? result.items : 0, text.length);
			recordInvocation(current, hook, performance.now() - started);
		});
		return answer(event.runtime, hook, text);
	} catch (error) {
		logFailure(hook, "recall", error, "nothing injected for this prompt");
		await recordFailure(conversationId, hook, error, started);
		return EMPTY;
	}
}

/** Spools each transcript turn completed since the saved cursor, except `[sno-oneshot]` turns. */
async function captureTranscript(record: ConversationRecord, project: string, hook: HookName): Promise<number> {
	if (!record.transcript_path) {
		console.error(JSON.stringify({ event: hook, reason: "no-transcript-path", impact: "nothing captured this time" }));
		return 0;
	}
	const state = await readSession(record.conversation_id);
	const read = await readTurns(record.runtime, record.transcript_path, state.transcript ?? { offset: 0 },
		hookBudgetMs(record.runtime, hook) / 4, true);
	const turns = read.turns.filter(turn => !turn.user.startsWith("[sno-oneshot]"));
	for (const turn of turns) {
		await appendSpool({ sessionId: record.conversation_id, turnId: turn.turnId, project, user: turn.user, assistant: turn.assistant, at: Date.now() });
	}
	await changeSession(record.conversation_id, current => {
		current.transcript = read.cursor;
		if (turns.length < read.turns.length) recordSkip(current, hook, "[sno-oneshot]");
	});
	// Gemini CLI's hook input names no model; its replies do.
	if (read.model && read.model !== record.model) await writeRecord({ ...record, model: read.model });
	return turns.length;
}

export async function stop(raw: unknown): Promise<string> {
	const hook = "stop";
	const started = performance.now();
	let conversationId: string | undefined;
	try {
		const event = parseEvent(raw);
		conversationId = event.conversationId;
		const record = await touchConversation(event, "other");
		const project = record && projectOf(record, hook);
		if (!record || !project) return EMPTY;
		let row: ObserveLedgerRow | undefined;
		await changeSession(event.conversationId, state => {
			state.activityRecords.push({ ts: Date.now() });
			row = takeActivity(state, project, false);
		});
		appendActivity(row, hook);
		if (readCaptureSettings().ambient && await captureTranscript(record, project, hook) > 0) startWorkerDetached(record.runtime);
		await changeSession(event.conversationId, state => recordInvocation(state, hook, performance.now() - started));
	} catch (error) {
		logFailure(hook, "capture", error, "this turn is not captured now; it is read again at the next stop");
		await recordFailure(conversationId, hook, error, started);
	}
	return EMPTY;
}

/** Gemini CLI only: agy has no end event, so its turns wait for the worker's quiet window. */
export async function sessionEnd(raw: unknown): Promise<string> {
	const hook = "session-end";
	const started = performance.now();
	let conversationId: string | undefined;
	try {
		const event = parseEvent(raw);
		conversationId = event.conversationId;
		const record = await touchConversation(event, "end");
		const project = record && projectOf(record, hook);
		if (!record || !project) return EMPTY;
		let row: ObserveLedgerRow | undefined;
		await changeSession(event.conversationId, state => {
			state.activityRecords.push({ ts: Date.now() });
			row = takeActivity(state, project, true);
		});
		appendActivity(row, hook);
		try {
			if (readCaptureSettings().ambient) {
				await captureTranscript(record, project, hook);
				await markSessionEnded(event.conversationId);
				startWorkerDetached(record.runtime);
			}
		} catch (error) {
			logFailure(hook, "capture", error, "this conversation's turns wait until it has been quiet for 30 minutes");
		}
		const remaining = (): number => Math.max(1, hookBudgetMs(event.runtime, hook) - (performance.now() - started));
		const client = await withinDeadline(connectMemory(), remaining());
		let degraded: string | undefined;
		if (isDegradedConnection(client)) degraded = client.error ?? client.reason;
		else {
			const ended = await withinDeadline(client.onSessionEnd([], hookScope(project, event.conversationId)), remaining());
			if (ended.degraded) degraded = ended.error ?? ended.reason;
		}
		await changeSession(event.conversationId, state => {
			if (degraded) recordDegraded(state, hook, degraded);
			recordInvocation(state, hook, performance.now() - started);
		});
	} catch (error) {
		logFailure(hook, "session-end", error, "the sidecar is not told this conversation ended");
		await recordFailure(conversationId, hook, error, started);
	}
	return EMPTY;
}
