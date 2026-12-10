import { performance } from "node:perf_hooks";
import {
	CODING_SKIN_SESSION_QUERY,
	createObserveHasher,
	loadedFilesAtStart,
	observeAgentEvent,
} from "@snoai/memory/coding-skin";
import { z } from "zod";
import { readCaptureSettings, readRecallSettings } from "./settings.js";
import { ContractError } from "@snoai/memory/client";
import { importReceiptExists, importRepository } from "./import.js";
import type { HostEvent, MemoryClient, ScopeCtx } from "@snoai/memory/client";
import { connectMemory, isDegradedConnection } from "./memory-client.js";
import {
	withinDeadline,
} from "./recall.js";
import { hookScope, workspaceRoot } from "./scope.js";
import { startWorkerDetached } from "./worker.js";
import { reportSessionActivity } from "./session-activity.js";
import { reportSkillRuns } from "./skill-runs.js";
import {
	appendSpool,
	markSessionEnded,
	readLastSession,
	readSession,
	recordDegraded,
	recordInjection,
	recordInvocation,
	recordLookup,
	recordSkip,
	updateSession,
	writeSession,
	writeLastSession,
} from "./session-state.js";

const baseHookSchema = z.object({
	session_id: z.string().min(1),
	cwd: z.string().min(1),
	agent_id: z.string().optional(),
});
const sessionStartSchema = baseHookSchema.extend({ source: z.enum(["startup", "resume", "clear", "compact", "fork"]), transcript_path: z.string().min(1) });
const promptSchema = baseHookSchema.extend({ turn_id: z.string().min(1), prompt: z.string() });
const sessionEndSchema = baseHookSchema;
const toolSchema = baseHookSchema.extend({ tool_use_id: z.string().min(1), tool_name: z.string().min(1), tool_input: z.unknown() });
const postToolSchema = toolSchema.extend({ tool_response: z.unknown() });
const stopSchema = baseHookSchema.extend({ turn_id: z.string().min(1), last_assistant_message: z.string() });

function emptyEnvelope(event: "SessionStart" | "UserPromptSubmit"): string {
	return JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: "" } });
}

function closedReason(error: unknown): string {
	if (error instanceof z.ZodError) return "invalid-input";
	if (error instanceof ContractError || error instanceof Error && error.message.startsWith("settings unavailable:")) return error.message;
	if (error instanceof Error && error.name === "TimeoutError") return "timeout";
	return "engine-failed";
}

/** Every user prompt is reported, even one the recall path skips; a failed report is logged, never hidden. */
async function reportPrompt(client: MemoryClient, scope: ScopeCtx, prompt: string): Promise<void> {
	try {
		await client.hostEvent({ kind: "prompt", prompt }, scope);
	} catch (error) {
		console.error(JSON.stringify({ event: "prompt-submit-observe", reason: closedReason(error) }));
	}
}

export async function sessionStart(raw: unknown): Promise<string> {
	const started = performance.now();
	try {
		const recall = readRecallSettings();
		const input = sessionStartSchema.parse(raw);
		if (input.agent_id !== undefined) return emptyEnvelope("SessionStart");
		const { project, state } = await withinDeadline((async () => {
			const project = await workspaceRoot(input.cwd);
			const previous = await readLastSession(project);
			// A fresh session after another one in this workspace ends it as "new"; /clear ends it as "reset".
			const boundary = input.source === "startup" ? "new" as const : input.source === "clear" ? "reset" as const : undefined;
			if (boundary && previous && previous.sessionId !== input.session_id) {
				try {
					const boundaryClient = await withinDeadline(connectMemory(), Math.max(1, recall.sessionStart.timeoutMs - (performance.now() - started)));
					if (!isDegradedConnection(boundaryClient)) {
						const ended = await withinDeadline(boundaryClient.onSessionEnd([], {
							...hookScope(project, previous.sessionId),
							host: { sessionId: previous.sessionId, workspace: project,
								sessionFile: previous.transcriptPath, boundary, at: Date.now() },
						}), Math.max(1, recall.sessionStart.timeoutMs - (performance.now() - started)));
						if (ended.degraded) console.error(JSON.stringify({ event: "session-boundary", reason: ended.error ?? ended.reason }));
					} else console.error(JSON.stringify({ event: "session-boundary", reason: boundaryClient.error ?? boundaryClient.reason }));
				} catch (error) {
					console.error(JSON.stringify({ event: "session-boundary", reason: closedReason(error) }));
				}
			}
			await writeLastSession(project, input.session_id, input.transcript_path);
			const state = await readSession(input.session_id);
			if (!await importReceiptExists(project)) await importRepository(project);
			return { project, state };
		})(), Math.max(1, recall.sessionStart.timeoutMs - (performance.now() - started)));
		const client = await withinDeadline(connectMemory(), Math.max(1, recall.sessionStart.timeoutMs - (performance.now() - started)));
		if (isDegradedConnection(client)) {
			recordDegraded(state, "SessionStart", client.error ?? client.reason);
			recordInvocation(state, "SessionStart", performance.now() - started);
			await writeSession(state);
			return emptyEnvelope("SessionStart");
		}
		const currentBoundary = input.source === "clear" || input.source === "compact" ? "reset" as const : undefined;
		if (currentBoundary) {
			const ended = await withinDeadline(client.onSessionEnd([], {
				...hookScope(project, input.session_id),
				host: { sessionId: input.session_id, workspace: project, boundary: currentBoundary, at: Date.now() },
			}), Math.max(1, recall.sessionStart.timeoutMs - (performance.now() - started)));
			if (ended.degraded) recordDegraded(state, "SessionStart", ended.error ?? ended.reason);
		}
		if (!recall.auto) return emptyEnvelope("SessionStart");
		recordLookup(state, "SessionStart");
		const recalled = await withinDeadline(
			client.getRecall(CODING_SKIN_SESSION_QUERY, hookScope(project, input.session_id), { source: "auto", injectionPhase: "session-start", loadedFiles: loadedFilesAtStart("codex", input.cwd, project), limit: recall.sessionStart.limit, maxChars: recall.sessionStart.maxChars }),
			Math.max(1, recall.sessionStart.timeoutMs - (performance.now() - started)),
		);
		if (recalled.degraded) recordDegraded(state, "SessionStart", recalled.error ?? recalled.reason);
		else if (recalled.unavailable) recordDegraded(state, "SessionStart", recalled.unavailable);
		const text = recalled.degraded ? "" : recalled.contextText;
		recordInjection(state, "SessionStart", recalled.degraded ? 0 : recalled.memoryIds?.length ?? 0, text.length);
		recordInvocation(state, "SessionStart", performance.now() - started);
		await writeSession(state);
		return text ? JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } }) : emptyEnvelope("SessionStart");
	} catch (error) {
		console.error(JSON.stringify({ event: "session-start", reason: closedReason(error) }));
		return emptyEnvelope("SessionStart");
	}
}

export async function userPromptSubmit(raw: unknown): Promise<string> {
	const started = performance.now();
	try {
		const recall = readRecallSettings();
		const input = promptSchema.parse(raw);
		if (input.agent_id !== undefined) return emptyEnvelope("UserPromptSubmit");
		const project = await workspaceRoot(input.cwd);
		const state = await readSession(input.session_id);
		state.oneshot ??= input.prompt.startsWith("[sno-oneshot]");
		state.prompts[input.turn_id] = { prompt: input.prompt, at: Date.now() };
		await writeSession(state);
		const client = await withinDeadline(connectMemory(), Math.max(1, recall.prompt.timeoutMs - (performance.now() - started)));
		if (isDegradedConnection(client)) {
			recordDegraded(state, "UserPromptSubmit", client.error ?? client.reason);
			recordInvocation(state, "UserPromptSubmit", performance.now() - started);
			await writeSession(state);
			return emptyEnvelope("UserPromptSubmit");
		}
		const scope = hookScope(project, input.session_id);
		const observeInRecall = recall.auto && input.prompt.trim().length > 0;
		if (!observeInRecall) {
			await withinDeadline(reportPrompt(client, scope, input.prompt),
				Math.max(1, recall.prompt.timeoutMs - (performance.now() - started)));
			if (!recall.auto) return emptyEnvelope("UserPromptSubmit");
		}
		recordLookup(state, "UserPromptSubmit");
		const recalled = await withinDeadline(
			client.getRecall(input.prompt, scope, {
				source: "auto", injectionPhase: "prompt",
				loadedFiles: loadedFilesAtStart("codex", input.cwd, project),
				limit: recall.prompt.limit, minScore: recall.prompt.minScore, maxChars: recall.prompt.maxChars,
				...(observeInRecall ? { observePrompt: true } : {}),
			}),
			Math.max(1, recall.prompt.timeoutMs - (performance.now() - started)),
		);
		if (recalled.degraded) recordDegraded(state, "UserPromptSubmit", recalled.error ?? recalled.reason);
		else if (recalled.unavailable) recordDegraded(state, "UserPromptSubmit", recalled.unavailable);
		const text = recalled.degraded ? "" : recalled.contextText;
		recordInjection(state, "UserPromptSubmit", recalled.degraded ? 0 : recalled.memoryIds?.length ?? 0, text.length);
		recordInvocation(state, "UserPromptSubmit", performance.now() - started);
		await writeSession(state);
		return text ? JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: text } }) : emptyEnvelope("UserPromptSubmit");
	} catch (error) {
		console.error(JSON.stringify({ event: "user-prompt-submit", reason: closedReason(error) }));
		return emptyEnvelope("UserPromptSubmit");
	}
}

export async function stop(raw: unknown, capture = true): Promise<void> {
	const observation = observeAgentEvent("codex", "stop", raw);
	await Promise.all([observation, capture ? captureStop(raw) : undefined]);
}

async function captureStop(raw: unknown): Promise<void> {
	const started = performance.now();
	let sessionId: string | undefined;
	try {
		readRecallSettings();
		const input = stopSchema.parse(raw);
		if (input.agent_id !== undefined) return;
		try {
			await reportSessionActivity((await readSession(input.session_id)).activity, input,
				(activity) => updateSession(input.session_id, (state) => { state.activity = activity; }));
		} catch (error) {
			console.error(JSON.stringify({
				event: "session-activity",
				reason: error instanceof Error ? error.message : String(error),
				impact: "no session.activity row for this turn; the next send covers the same records",
			}));
		}
		if (!readCaptureSettings().ambient) return;
		sessionId = input.session_id;
		const project = await workspaceRoot(input.cwd);
		const state = await readSession(input.session_id);
		const prompt = state.prompts[input.turn_id]?.prompt.trim() ?? "";
		const assistant = input.last_assistant_message.trim();
		if (state.oneshot) {
			recordSkip(state, "Stop", "[sno-oneshot]");
		} else if (!prompt || !assistant) {
			recordSkip(state, "Stop", "empty-turn");
		} else {
			await appendSpool({
				sessionId: input.session_id,
				turnId: input.turn_id,
				project,
				childCwd: project,
				user: prompt,
				assistant,
				at: Date.now(),
			});
			startWorkerDetached();
		}
		recordInvocation(state, "Stop", performance.now() - started);
		await writeSession(state);
	} catch (error) {
		const reason = closedReason(error);
		console.error(JSON.stringify({ event: "stop", reason }));
		if (sessionId) {
			try {
				const state = await readSession(sessionId);
				recordDegraded(state, "Stop", reason);
				recordInvocation(state, "Stop", performance.now() - started);
				await writeSession(state);
			} catch {
				// The hook still exits successfully when even its receipt cannot be written.
			}
		}
	}
}

function stable(value: unknown): string {
	return value === undefined ? "" : JSON.stringify(value);
}

/** Reports one host fact to the sidecar; the hook exits successfully either way, and a failed report is logged. */
async function reportHostEvent(input: { session_id: string; cwd: string }, hook: string, event: HostEvent): Promise<void> {
	const started = performance.now();
	let sessionId: string | undefined;
	try {
		const recall = readRecallSettings();
		sessionId = input.session_id;
		const project = await workspaceRoot(input.cwd);
		const client = await withinDeadline(connectMemory(), Math.max(1, recall.prompt.timeoutMs - (performance.now() - started)));
		if (isDegradedConnection(client)) {
			await updateSession(input.session_id, (state) => {
				recordDegraded(state, hook, client.error ?? client.reason);
				recordInvocation(state, hook, performance.now() - started);
			});
			return;
		}
		await withinDeadline(client.hostEvent(event, hookScope(project, input.session_id)), Math.max(1, recall.prompt.timeoutMs - (performance.now() - started)));
		await updateSession(input.session_id, (state) => recordInvocation(state, hook, performance.now() - started));
	} catch (error) {
		const reason = closedReason(error);
		console.error(JSON.stringify({ event: hook, reason }));
		if (sessionId) {
			try {
				await updateSession(sessionId, (state) => {
					recordDegraded(state, hook, reason);
					recordInvocation(state, hook, performance.now() - started);
				});
			} catch {
				// The hook still exits successfully when even its receipt cannot be written.
			}
		}
	}
}

export async function preToolUse(raw: unknown): Promise<void> {
	try {
		readRecallSettings();
		const input = toolSchema.parse(raw);
		if (input.agent_id !== undefined) return;
		await updateSession(input.session_id, (state) => {
			state.toolStarts[input.tool_use_id] = Date.now();
		});
	} catch (error) {
		console.error(JSON.stringify({ event: "pre-tool-use", reason: closedReason(error) }));
	}
}

/** One tool.call per PostToolUse; latency is measured from the matching PreToolUse, 0 when none was recorded. */
export async function postToolUse(raw: unknown): Promise<void> {
	let input: z.infer<typeof postToolSchema>;
	try {
		readRecallSettings();
		input = postToolSchema.parse(raw);
		if (input.agent_id !== undefined) return;
	} catch (error) {
		console.error(JSON.stringify({ event: "post-tool-use", reason: closedReason(error) }));
		return;
	}
	let latencyMs = 0;
	try {
		await updateSession(input.session_id, (state) => {
			const startedAt = state.toolStarts[input.tool_use_id];
			if (startedAt === undefined) console.error(JSON.stringify({ event: "post-tool-use", reason: "no-pre-tool-use", tool_use_id: input.tool_use_id }));
			else { latencyMs = Math.max(0, Date.now() - startedAt); delete state.toolStarts[input.tool_use_id]; }
		});
	} catch (error) {
		console.error(JSON.stringify({ event: "post-tool-use", reason: closedReason(error) }));
	}
	const hash = createObserveHasher();
	await reportHostEvent(input, "PostToolUse", {
		kind: "tool", toolName: input.tool_name, decision: "allow",
		inputHash: hash(stable(input.tool_input)), outputHash: hash(stable(input.tool_response)), latencyMs,
	});
}

export async function sessionEnd(raw: unknown): Promise<void> {
	const started = performance.now();
	let sessionId: string | undefined;
	try {
		const recall = readRecallSettings();
		const input = sessionEndSchema.parse(raw);
		if (input.agent_id !== undefined) return;
		sessionId = input.session_id;
		if (readCaptureSettings().ambient) {
			await markSessionEnded(input.session_id);
			startWorkerDetached();
		}
		const state = await readSession(input.session_id);
		try {
			await reportSkillRuns(state, input.cwd);
			await writeSession(state);
		} catch (error) {
			console.error(JSON.stringify({
				event: "skill-runs",
				error: error instanceof Error ? error.message : String(error),
			}));
		}
		const project = await workspaceRoot(input.cwd);
		const client = await withinDeadline(connectMemory(), Math.max(1, recall.sessionStart.timeoutMs - (performance.now() - started)));
		if (isDegradedConnection(client)) {
			recordDegraded(state, "SessionEnd", client.error ?? client.reason);
			recordInvocation(state, "SessionEnd", performance.now() - started);
			await writeSession(state);
			return;
		}
		const ended = await withinDeadline(
			client.onSessionEnd([], hookScope(project, input.session_id)),
			Math.max(1, recall.sessionStart.timeoutMs - (performance.now() - started)),
		);
		if (ended.degraded) recordDegraded(state, "SessionEnd", ended.error ?? ended.reason);
		recordInvocation(state, "SessionEnd", performance.now() - started);
		await writeSession(state);
	} catch (error) {
		const reason = closedReason(error);
		console.error(JSON.stringify({ event: "session-end", reason }));
		if (sessionId) {
			try {
				const state = await readSession(sessionId);
				recordDegraded(state, "SessionEnd", reason);
				recordInvocation(state, "SessionEnd", performance.now() - started);
				await writeSession(state);
			} catch {
				// The hook still exits successfully when even its receipt cannot be written.
			}
		}
	}
}
