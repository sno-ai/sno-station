import { Temporal } from "@js-temporal/polyfill";
import { calendarInstructionSchema, type CalendarInstruction } from "../../../../packages/memory/src/engine/extraction/calendar-instruction";
import { readModelReplyJson } from "../../../../packages/memory/src/engine/shared/model-reply-text";
import { resolveLlmEndpoint } from "../../../../packages/memory/src/model/llm-endpoint-resolution";
/** Real LlmClient routing; the AgentLlmPort seam injects malformed external replies only. */
import { describe, expect, it } from "vitest";
import { hostname } from "node:os";
import { resolveMemoryDate, unresolvedMemoryDate } from "../../../../packages/memory/src/engine/extraction/date-resolution";
import type { Locale } from "../../../../packages/memory/src/engine/i18n/locales";
import type { AgentLlmCompletion, AgentLlmPort, AgentLlmRequest } from "../../../../packages/memory/src/model/agent-llm-port";
import { createLlmClient } from "../../../../packages/memory/src/model/llm-client";
import type { LlmClient } from "../../../../packages/memory/src/model/llm-client-types";
import type { LlmRoutingConfig } from "../../../../packages/memory/src/model/llm-mode-routing";
import { readFileSync } from "node:fs";
import { createMemUpdateFixture } from "../fixtures/mem-update-fixture";
import { DEFAULT_SETTINGS_PATH } from "../fixtures/settings-file-fixture";
import { startRecorder } from "./fixtures/model-recorders";

// The routing table is `settings.modelCalls`; the shipped default document carries the one `sno` writes.
const MODEL_CALLS = (JSON.parse(readFileSync(DEFAULT_SETTINGS_PATH, "utf8")) as { modelCalls: NonNullable<LlmRoutingConfig["modelCalls"]> }).modelCalls;
/** Observe the actual transport reply without supplying or changing any model output. */
function observeTimeInstructions(llm: LlmClient, instructions: CalendarInstruction[]): LlmClient {
	return { ...llm, async completeText(request) {
		const raw = await llm.completeText(request);
		if (raw) {
			const time = readModelReplyJson(raw, (value) => {
				if (typeof value !== "object" || value === null || !("time" in value)) return undefined;
				const parsed = calendarInstructionSchema.safeParse(value.time);
				return parsed.success ? parsed.data : undefined;
			});
			if (time) instructions.push(time);
		}
		return raw;
	} };
}

const SESSION_DATE_TIME = "2026-06-05T21:00:00-07:00";
const SESSION_TIMEZONE = "America/Los_Angeles";
function routing(locale: Locale = "en", mode: LlmRoutingConfig["mode"] = "rem-enhanced") {
	return {
		mode,
		language: locale,
		modelCalls: MODEL_CALLS,
	} satisfies LlmRoutingConfig;
}

class RecordingAgentPort implements AgentLlmPort {
	readonly requests: AgentLlmRequest[] = [];

	constructor(
		private readonly respond: (
			request: AgentLlmRequest,
			attempt: number,
		) => AgentLlmCompletion | Promise<AgentLlmCompletion>,
	) {}

	async complete(request: AgentLlmRequest): Promise<AgentLlmCompletion> {
		this.requests.push(request);
		return this.respond(request, this.requests.length);
	}
}

function client(port: AgentLlmPort, locale: Locale = "en"): LlmClient {
	return createLlmClient({
		preset: "mem_claw/sno_ai_extract",
		routing: routing(locale),
		agentPort: port,
	});
}

async function resolveExpression(
	expression: string,
	port: AgentLlmPort,
	locale: Locale = "en",
) {
	return resolveMemoryDate({
		text: `The event happened on ${expression}.`,
		expression,
		sessionDateTime: SESSION_DATE_TIME,
		sessionTimezone: SESSION_TIMEZONE,
		locale,
		llm: client(port, locale),
		routing: routing(locale),
	});
}

describe("date-resolution semantic contract", () => {
	it.each(["yesterday", "in four years", "2026-06-05", "The user likes quiet rooms"])("makes no semantic judgment without a model: %s", async (text) => {
		const input = { text, sessionDateTime: SESSION_DATE_TIME, sessionTimezone: SESSION_TIMEZONE };
		expect(await resolveMemoryDate(input)).toEqual(unresolvedMemoryDate(input));
		expect((await resolveMemoryDate(input)).interval).toEqual({ type: "unresolved", resolutionStatus: "unresolved", phrase: text });
	});

	it("keeps local-first unresolved even for recognizable time words", async () => {
		const port = new RecordingAgentPort(() => { throw new Error("Forbidden model call"); });
		const result = await resolveMemoryDate({ text: "yesterday", llm: client(port), routing: routing("en", "local-first") });
		expect(result).toMatchObject({ interval: { resolutionStatus: "unresolved" }, stage: { modelCalled: false } });
	});

	it.each([
		{ reason: "extra field", time: { kind: "none" }, date: "2026-06-05" },
		{ reason: "bad numeric type", time: { kind: "relative", amount: "-4", unit: "year", precision: "year" } },
		{ reason: "incomplete", time: { kind: "weekday", day_name: "tuesday" } },
	])("keeps the original claim unresolved for malformed model instructions %j", async (reply) => {
		const port = new RecordingAgentPort(() => ({ kind: "ok", text: JSON.stringify(reply) }));
		const result = await resolveExpression("yesterday", port);
		expect(result.interval).toEqual({ type: "unresolved", resolutionStatus: "unresolved", phrase: "yesterday" });
		expect(result.stage).toEqual({ modelCalled: true, reason: "invalid-model-instruction" });
	});

	it("does not salvage a date from keywords after a transport failure", async () => {
		const port = new RecordingAgentPort(() => ({ kind: "error", category: "transport", message: "HTTP 502" }));
		const result = await resolveExpression("yesterday at 3", port);
		expect(result.interval).toEqual({ type: "unresolved", resolutionStatus: "unresolved", phrase: "yesterday at 3" });
		expect(result.stage).toEqual({ modelCalled: true, reason: "model-unavailable" });
	});

	it("calculates a real model decision from the whole sentence", async () => {
		const apiKey = process.env.SNO_MEM_CLAW_LLM_INTERNAL_KEY;
		if (!apiKey) throw new Error("SNO_MEM_CLAW_LLM_INTERNAL_KEY is required");
		const timeInstructions: CalendarInstruction[] = [];
	const llm = observeTimeInstructions(createLlmClient({ preset: "mem_claw/sno_extract_chat", apiKey, timeoutMs: 90_000 }), timeInstructions);
		const config = await llm.getResolvedConfig();
		const endpoint = await resolveLlmEndpoint({ configuredPreset: "mem_claw/sno_extract_chat", callId: "E11", transport: "chat-completions" });
		const result = await resolveMemoryDate({ text: "I've known these friends for 4 years, since I moved from my home country.", expression: "for 4 years", sessionDateTime: "2023-06-09T19:55:00Z", sessionTimezone: "UTC", llm });
		process.stdout.write(JSON.stringify({ host: hostname(), model: config.model, endpoint: endpoint.url, result, timeInstructions }) + "\n");
		expect(result.stage.modelCalled).toBe(true);
		expect(result.timestamp).toBe(Date.parse("2023-06-09T19:55:00Z"));
		expect(result.interval).toMatchObject({ type: "bounded", date: "2019", precision: "year", from: Date.UTC(2019, 0, 1), until: Date.UTC(2020, 0, 1) });
		expect(timeInstructions).toEqual([expect.objectContaining({ kind: "relative", amount: -4, unit: "year", precision: "year" })]);
	}, 120_000);
});

it("updates an old event date without rewriting the memory's statement timestamp", async () => {
	const apiKey = process.env.SNO_MEM_CLAW_LLM_INTERNAL_KEY;
	if (!apiKey) throw new Error("SNO_MEM_CLAW_LLM_INTERNAL_KEY is required");
	const { dirname } = await import("node:path");
	const { createTestDb, createTestEmbedder } = await import("../../../apps/mem-claw/helpers/test-db");
	const { MemoryStore } = await import("../../../../packages/memory/src/store/store");
	const { createRetriever } = await import("../../../../packages/memory/src/engine/retrieval/retriever");
	const { createScopePolicy } = await import("../../../../packages/memory/src/engine/security/scopes");
	const { executeMemoryUpdateTool } = await import("../../../../packages/memory/src/engine/bindings/memory-update-tool");
	const fixture = createTestDb();
	const embedder = await createTestEmbedder();
	const store = new MemoryStore({ dbPath: fixture.dbPath, embedder });
	try {
		const statementTimestamp = Date.parse("2023-06-09T19:55:00Z");
		const row = await store.store({ text: "The user moved to Kyoto.", category: "episodic", projectId: "global", timestamp: statementTimestamp, timezone: "UTC", metadata: JSON.stringify({ kind: "episodic", memory_category: "episodic" }) });
		// Existing pre-cutover rows remain the text-update caller; new atomic rows are immutable.
		fixture.sqlite.prepare("UPDATE nodix_memories SET extractor_version = NULL WHERE id = ?").run(row.id);
		const timeInstructions: CalendarInstruction[] = [];
	const llm = observeTimeInstructions(createLlmClient({ preset: "mem_claw/sno_extract_chat", apiKey, timeoutMs: 90_000 }), timeInstructions);
		const ctx = { store, embedder, retriever: createRetriever(store, embedder), scopePolicy: createScopePolicy({ default: "global", agentAccess: { "date-test": ["global"] } }), stateDir: dirname(fixture.dbPath), sessionTimestamp: Date.parse("2026-09-11T00:00:00Z"), sessionTimezone: "UTC", profileToolLlm: llm };
		const result = await executeMemoryUpdateTool(ctx, { agentId: "date-test" }, "calendar-update", { id: row.id, text: "The user moved to Kyoto on March 15, 2020." });
		expect(result.isError, JSON.stringify(result)).not.toBe(true);
		const stored = store.getById(row.id);
		expect(stored?.timestamp).toBe(statementTimestamp);
		expect(JSON.parse(stored?.metadata ?? "{}")).toMatchObject({ temporal_date: "2020-03-15", temporal_precision: "day", valid_from: Date.UTC(2020, 2, 15) });
		const uncertain = await executeMemoryUpdateTool(ctx, { agentId: "date-test" }, "calendar-update-unresolved", { id: row.id, text: "The user moved to Kyoto, but the date of that move is unknown." });
		expect(uncertain.isError, JSON.stringify(uncertain)).not.toBe(true);
		const updated = store.getById(row.id);
		expect(updated?.timestamp).toBe(statementTimestamp);
		const metadata = JSON.parse(updated?.metadata ?? "{}");
		expect(metadata.temporal_resolution_status).toBe("unresolved");
		for (const field of ["event_at", "temporal_date", "temporal_precision", "temporal_timezone", "valid_from", "valid_until"]) expect(metadata).not.toHaveProperty(field);
		expect(fixture.sqlite.prepare("SELECT valid_from, valid_until FROM nodix_memories WHERE id = ?").get(row.id)).toEqual({ valid_from: null, valid_until: null });

	} finally { await store.close(); fixture.cleanup(); }
}, 120_000);


it("gets a real unresolved judgment for an undated claim without inventing an event interval", async () => {
	const apiKey = process.env.SNO_MEM_CLAW_LLM_INTERNAL_KEY;
	if (!apiKey) throw new Error("SNO_MEM_CLAW_LLM_INTERNAL_KEY is required");
	const timeInstructions: CalendarInstruction[] = [];
	const llm = observeTimeInstructions(createLlmClient({ preset: "mem_claw/sno_extract_chat", apiKey, timeoutMs: 90_000 }), timeInstructions);
	const endpoint = await resolveLlmEndpoint({ configuredPreset: "mem_claw/sno_extract_chat", callId: "E11", transport: "chat-completions" });
	const text = "I moved from my home country, but I have not said when.";
	for (let repeat = 0; repeat < 3; repeat += 1) {
		const result = await resolveMemoryDate({ text, sessionDateTime: "2023-06-09T19:55:00Z", sessionTimezone: "UTC", llm });
		process.stdout.write(JSON.stringify({ host: hostname(), model: endpoint.preset.model, endpoint: endpoint.url, name: "undated claim time judgment", repeat, result }) + "\n");
		expect(result.stage.modelCalled).toBe(true);
		expect(result.stage.reason.trim().length).toBeGreaterThan(0);
		expect(result.interval).toEqual({ type: "unresolved", resolutionStatus: "unresolved", phrase: text });
		expect(result.timestamp).toBe(Date.parse("2023-06-09T19:55:00Z"));
	}
}, 300_000);


it.each([
	["de", "Ich bin vor vier Jahren nach Kyoto gezogen."],
	["es", "Me mudé a Kioto hace cuatro años."],
	["fr", "J’ai déménagé à Kyoto il y a quatre ans."],
	["ja", "私は4年前に京都へ引っ越しました。"],
	["ko", "저는 4년 전에 교토로 이사했습니다."],
	["ru", "Я переехал в Киото четыре года назад."],
	["zh-Hant", "我四年前搬到了京都。"],
] as const)("interprets %s time through the real model, without locale keyword tables", async (locale, text) => {
	const apiKey = process.env.SNO_MEM_CLAW_LLM_INTERNAL_KEY;
	if (!apiKey) throw new Error("SNO_MEM_CLAW_LLM_INTERNAL_KEY is required");
	const timeInstructions: CalendarInstruction[] = [];
	const llm = observeTimeInstructions(createLlmClient({ preset: "mem_claw/sno_extract_chat", apiKey, timeoutMs: 90_000 }), timeInstructions);
	const endpoint = await resolveLlmEndpoint({ configuredPreset: "mem_claw/sno_extract_chat", callId: "E11", transport: "chat-completions" });
	const result = await resolveMemoryDate({ text, locale, sessionDateTime: "2023-06-09T19:55:00Z", sessionTimezone: "UTC", llm });
	process.stdout.write(JSON.stringify({ host: hostname(), model: endpoint.preset.model, endpoint: endpoint.url, locale, text, result, timeInstructions }) + "\n");
	expect(result.stage.modelCalled).toBe(true);
	expect(result.interval).toMatchObject({ type: "bounded", resolutionStatus: "resolved", date: "2019", precision: "year", from: Date.UTC(2019, 0, 1), until: Date.UTC(2020, 0, 1) });
	expect(timeInstructions).toEqual([expect.objectContaining({ kind: "relative", amount: -4, unit: "year", precision: "year" })]);
}, 120_000);


it("protects an undated row written by the same session from retirement", async () => {
	const { createTestDb, createTestEmbedder } = await import("../../../apps/mem-claw/helpers/test-db");
	const { MemoryStore } = await import("../../../../packages/memory/src/store/store");
	const { retireRowsByName } = await import("../../../../packages/memory/src/engine/extraction/retire-by-name");
	const fixture = createTestDb();
	const store = new MemoryStore({ dbPath: fixture.dbPath, embedder: await createTestEmbedder() });
	try {
		const eventTime = Date.parse("2023-06-09T19:55:00Z");
		const text = "The user moved from their home country.";
		const row = await store.store({ text, category: "episodic", projectId: "global", timestamp: eventTime, metadata: JSON.stringify({ kind: "episodic", temporal_resolution_status: "unresolved", source_session: "same-session", asserted_at: eventTime }) });
		expect(JSON.parse(store.getById(row.id)?.metadata ?? "{}")).not.toHaveProperty("valid_from");
		const judgedCandidateIds = new Set<string>();
		const result = await retireRowsByName({ store, llm: createLlmClient({ preset: "mem_claw/sno_extract_chat" }), scope: "global", retiredPosition: text, currentPositionId: "another-row", triggeringEventIdentity: "different-message", triggeringSessionIdentity: "same-session", eventTime, judgmentBudget: { remaining: 0 }, judgedCandidateIds });
		expect(result).toEqual({ retiredIds: [], completed: true });
		expect(judgedCandidateIds.has(row.id)).toBe(true);
		expect(JSON.parse(store.getById(row.id)?.metadata ?? "{}").invalidated_at).toBeUndefined();
	} finally { await store.close(); fixture.cleanup(); }
});


it("uses a source timezone that differs from the session timezone", async () => {
	const apiKey = process.env.SNO_MEM_CLAW_LLM_INTERNAL_KEY;
	if (!apiKey) throw new Error("SNO_MEM_CLAW_LLM_INTERNAL_KEY is required");
	const timeInstructions: CalendarInstruction[] = [];
	const llm = observeTimeInstructions(createLlmClient({ preset: "mem_claw/sno_extract_chat", apiKey, timeoutMs: 90_000 }), timeInstructions);
	const endpoint = await resolveLlmEndpoint({ configuredPreset: "mem_claw/sno_extract_chat", callId: "E11", transport: "chat-completions" });
	const result = await resolveMemoryDate({ text: "The deployment happened on June 4, 2026 at 15:00 PDT.", sessionDateTime: SESSION_DATE_TIME, sessionTimezone: "Asia/Tokyo", llm });
	process.stdout.write(JSON.stringify({ host: hostname(), model: endpoint.preset.model, endpoint: endpoint.url, name: "source timezone differs from session", timeInstructions, result }) + "\n");
	expect(timeInstructions).toEqual([expect.objectContaining({ kind: "absolute", year: 2026, month: 6, day: 4, hour: 15, minute: 0, precision: "minute" })]);
	const sourceTime = timeInstructions[0];
	if (sourceTime?.kind !== "absolute" || !sourceTime.timezone) throw new Error("Model omitted the source timezone");
	expect(Temporal.Instant.from("2026-06-04T22:00:00Z").toZonedDateTimeISO(sourceTime.timezone).offset).toBe("-07:00");
	expect(result.interval).toMatchObject({ type: "bounded", from: Date.parse("2026-06-04T22:00:00Z"), until: Date.parse("2026-06-04T22:01:00Z") });
	expect(result.timezone).toBe("Asia/Tokyo");
	expect(result.interval).toMatchObject({ timezone: sourceTime.timezone });
	expect(result.timestamp).toBe(Date.parse(SESSION_DATE_TIME));
}, 120_000);

/** The provider/host boundary is fault-injected; LlmClient, tool, embedding and SQLite are real. */
async function storeWithDateClient(llm: LlmClient) {
	const { dirname } = await import("node:path");
	const { createTestDb, createTestEmbedder } = await import("../../../apps/mem-claw/helpers/test-db");
	const { MemoryStore } = await import("../../../../packages/memory/src/store/store");
	const { createRetriever } = await import("../../../../packages/memory/src/engine/retrieval/retriever");
	const { createScopePolicy } = await import("../../../../packages/memory/src/engine/security/scopes");
	const { executeMemoryStoreTool } = await import("../../../../packages/memory/src/engine/bindings/memory-store-tool");
	const fixture = createTestDb();
	const embedder = await createTestEmbedder();
	const store = new MemoryStore({ dbPath: fixture.dbPath, embedder });
	try {
		const result = await executeMemoryStoreTool({ store, embedder, retriever: createRetriever(store, embedder), scopePolicy: createScopePolicy({ default: "global", agentAccess: { "date-failure": ["global"] } }), stateDir: dirname(fixture.dbPath), sessionTimestamp: Date.parse("2023-06-09T19:55:00Z"), sessionTimezone: "UTC", profileToolLlm: llm }, { agentId: "date-failure" }, "store-date-failure", { content: "The user moved to Kyoto yesterday.", category: "episodic" });
		const id = result.details.id;
		return { result, row: typeof id === "string" ? store.getById(id) : undefined, count: (fixture.sqlite.prepare("SELECT COUNT(*) AS count FROM nodix_memories WHERE project_id = 'global'").get() as { count: number }).count };
	} finally { await store.close(); fixture.cleanup(); }
}

it.each([
	{ name: "transport failure", completion: { kind: "error", category: "transport", message: "HTTP 502" } as const },
	{ name: "empty provider reply", completion: { kind: "ok", text: "" } as const },
	{ name: "host deadline", completion: { kind: "cancelled", reason: "deadline" } as const },
	{ name: "model cancellation", completion: { kind: "cancelled", reason: "aborted" } as const },
	{ name: "nonempty invalid schema", completion: { kind: "ok", text: '{"reason":"invalid","time":{"kind":"relative","amount":"yesterday"}}' } as const },
	{ name: "malformed JSON", completion: { kind: "ok", text: '{"reason": invalid-json' } as const },
])("preserves the memory through real LlmClient $name", async ({ completion }) => {
	const llm = client(new RecordingAgentPort(() => completion));
	const { result, row, count } = await storeWithDateClient(llm);
	expect(result.isError, JSON.stringify(result)).not.toBe(true);
	expect(count).toBe(1);
	expect(row?.text).toBe("The user moved to Kyoto yesterday.");
	const metadata = JSON.parse(row?.metadata ?? "{}");
	expect(metadata.temporal_resolution_status).toBe("unresolved");
	for (const key of ["event_at", "temporal_date", "valid_from", "valid_until"]) expect(metadata).not.toHaveProperty(key);
});

it.each([
	{ name: "terminal authentication error", completion: { kind: "error", category: "auth", message: "HTTP 401 unauthorized" } as const },
	{ name: "explicit cancellation", completion: { kind: "cancelled", reason: "aborted" } as const },
])("propagates $name when resolving a capture date", async ({ completion }) => {
	const port = new RecordingAgentPort(() => completion);
	await expect(resolveExpression("yesterday", port)).rejects.toThrow(/agent-llm (auth|cancelled)/);
});

it.each(["store", "update", "correct"] as const)("preserves text from manual %s when a registered model needs login", async (op) => {
	const { createTestEmbedder } = await import("../../../apps/mem-claw/helpers/test-db");
	const fixture = await createMemUpdateFixture(await createTestEmbedder(), { mode: "agent-native" });
	const closers: Array<() => Promise<void>> = [];
	try {
		const beforeRegistration = await fixture.post("/v1/mutate", { scope: fixture.scope, op: {
			op: "store", content: "The user moved to Kyoto.", category: "episodic",
		} });
		expect(beforeRegistration.body.result.isError).toBe(false);
		const originalId = beforeRegistration.body.result.details.id;
		const recorder = await startRecorder(closers, () => ({
			status: 503,
			body: { error: { kind: "error", category: "auth", message: "Claude login unavailable" } },
		}));
		const initialized = await fixture.post("/v1/init", { scope: fixture.scope, registration: {
			skinId: "mem-update-test",
			model: { baseUrl: recorder.url, credential: "fixture", model: "loopback-model" },
		} });
		expect(initialized.body.degraded).toBe(false);
		const content = "The user moved to Kyoto yesterday.";
		const mutation = op === "store" ? { op, content }
			: op === "update" ? { op, id: originalId, text: content }
			: { op, id: originalId, content };
		const { status, body } = await fixture.post("/v1/mutate", { scope: fixture.scope, op: mutation });
		expect(status).toBe(200);
		expect(body, JSON.stringify(body)).toMatchObject({ degraded: false });
		expect(body.result.isError).not.toBe(true);
		const id = op === "update" ? originalId : body.result.details.id;
		const found = await fixture.post("/v1/inspect", { scope: fixture.scope, op: { op: "get", id } });
		expect(found.body.result.entry?.text).toBe("The user moved to Kyoto yesterday.");
		expect(JSON.parse(found.body.result.entry?.metadata ?? "{}")).toMatchObject({
			temporal_resolution_status: "unresolved",
		});
	} finally {
		for (const close of closers) await close();
		await fixture.close();
	}
});


it("saves a valid real model date as the memory_store success control", async () => {
	const apiKey = process.env.SNO_MEM_CLAW_LLM_INTERNAL_KEY;
	if (!apiKey) throw new Error("SNO_MEM_CLAW_LLM_INTERNAL_KEY is required");
	const { result, row, count } = await storeWithDateClient(createLlmClient({ preset: "mem_claw/sno_extract_chat", apiKey, timeoutMs: 90_000 }));
	expect(result.isError, JSON.stringify(result)).not.toBe(true);
	expect(count).toBe(1);
	expect(row?.text).toBe("The user moved to Kyoto yesterday.");
	expect(JSON.parse(row?.metadata ?? "{}")).toMatchObject({ temporal_resolution_status: "resolved", temporal_date: "2023-06-08", temporal_precision: "day", valid_from: Date.UTC(2023, 5, 8) });
});


it("preserves the memory when the configured host model port is unavailable", async () => {
	const llm = createLlmClient({ preset: "mem_claw/sno_ai_extract", routing: routing() });
	const { result, row, count } = await storeWithDateClient(llm);
	expect(result.isError, JSON.stringify(result)).not.toBe(true);
	expect(count).toBe(1);
	expect(row?.text).toBe("The user moved to Kyoto yesterday.");
	expect(JSON.parse(row?.metadata ?? "{}")).toMatchObject({ temporal_resolution_status: "unresolved" });
});
