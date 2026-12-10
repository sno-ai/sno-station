/** Short unambiguous UUID prefixes in injected auto-recall lines and prefix resolution in get/correct/undo. */
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { defaultSettings, settingsToPluginConfig } from "../../../../packages/memory/config/settings";
import { MemoryContractRuntime } from "../../../../packages/memory/src/engine/contract-runtime";
import { PluginObservability } from "../../../../packages/memory/src/engine/observability/adapter";
import { AccessTracker } from "../../../../packages/memory/src/engine/retrieval/access-tracker";
import { createRetriever } from "../../../../packages/memory/src/engine/retrieval/retriever";
import { MemoryTelemetryUsageOutbox } from "../../../../packages/memory/src/engine/telemetry/memory-telemetry-outbox";
import { MemoryStore } from "../../../../packages/memory/src/store/store";
import { createTestDb, createTestEmbedder } from "../../../apps/mem-claw/helpers/test-db";

let embedder: Awaited<ReturnType<typeof createTestEmbedder>>;
let database: ReturnType<typeof createTestDb>;
let store: MemoryStore;
let access: AccessTracker;
let runtime: MemoryContractRuntime;
const logger = { info: () => {}, warn: () => {}, error: vi.fn() };
const scope = { principal: "owner", project: "agent:precision", session: "short-uuid" };

beforeAll(async () => {
	embedder = await createTestEmbedder();
}, 150_000);

beforeEach(async () => {
	database = createTestDb();
	store = new MemoryStore({ dbPath: database.dbPath, embedder });
	access = new AccessTracker({ store });
	const settings = defaultSettings();
	settings.mode = "local-first";
	settings.rerank.mode = "none";
	settings.telemetry.observe.enabled = false;
	const config = settingsToPluginConfig(settings, "research");
	const retriever = createRetriever(store, embedder, undefined, config.retrieval);
	runtime = new MemoryContractRuntime({
		config,
		store,
		embedder,
		retriever,
		accessTracker: access,
		telemetryUsage: new MemoryTelemetryUsageOutbox({ sqlite: store.sqlite, dbPath: database.dbPath }),
		logger,
		stateDir: dirname(database.dbPath),
		recallSettings: settings.recall,
		observability: new PluginObservability(config, dirname(database.dbPath), logger),
	});
	await runtime.init(scope, { skinId: "codex" });
});

afterEach(async () => {
	try {
		await runtime?.close();
	} finally {
		await access?.destroy();
		await store?.close();
		database?.cleanup();
	}
});

it("shortens UUID tags in auto-recall lines and resolves short prefixes in get, correct and undo", async () => {
	const ruleText = "Require owner approval before publishing any release artifact.";
	const factText = "The local billing worker listens on port 8090.";
	const rule = await store.store({
		text: ruleText,
		category: "episodic",
		projectId: scope.project,
		importance: 0.9,
		metadata: JSON.stringify({ precision_kind: "rule" }),
	});
	const fact = await store.store({
		text: factText,
		category: "episodic",
		projectId: scope.project,
		importance: 0.8,
		metadata: JSON.stringify({ precision_kind: "fact" }),
	});

	const start = await runtime.getRecall("start", { ...scope, session: "start-short" }, {
		source: "auto",
		injectionPhase: "session-start",
	});
	expect(start.degraded).toBe(false);
	if (start.degraded) return;
	const shortRuleId = rule.id.slice(0, 8);
	expect(start.memoryIds).toEqual([rule.id]);
	expect(start.contextText).toContain(`${ruleText} [id:${shortRuleId}]`);
	expect(start.contextText).not.toContain(rule.id);
	expect(Buffer.byteLength(start.contextText, "utf8")).toBeLessThan(
		Buffer.byteLength(start.contextText.replace(shortRuleId, rule.id), "utf8"),
	);

	const prompt = await runtime.getRecall("Which port does the local billing worker listen on?", { ...scope, session: "prompt-short" }, {
		source: "auto",
		injectionPhase: "prompt",
		minScore: 0,
		limit: 1,
	});
	expect(prompt.degraded).toBe(false);
	if (prompt.degraded) return;
	const shortFactId = fact.id.slice(0, 8);
	expect(prompt.memoryIds).toEqual([fact.id]);
	expect(prompt.contextText).toContain(`${factText} [id:${shortFactId}]`);
	expect(prompt.contextText).not.toContain(fact.id);

	const inspected = await runtime.inspect({ op: "get", id: shortFactId }, scope);
	expect(inspected.degraded).toBe(false);
	if (!inspected.degraded && inspected.result.op === "get") {
		expect(inspected.result.entry?.id).toBe(fact.id);
		expect(inspected.result.entry?.text).toBe(factText);
	}

	const corrected = await runtime.mutate({ op: "correct", id: shortFactId, content: "The local billing worker listens on port 9090." }, scope);
	expect(corrected.degraded).toBe(false);
	if (!corrected.degraded) {
		expect(corrected.result.isError).toBe(false);
		const successorId = String(corrected.result.details.id);
		const undone = await runtime.mutate({ op: "undo", id: successorId.slice(0, 8) }, scope);
		expect(undone.degraded).toBe(false);
		if (!undone.degraded) expect(undone.result.isError).toBe(false);
	}
});

it("extends UUID prefix on collision and rejects ambiguous prefixes in get", async () => {
	const firstId = "12345678-aaaa-4111-8111-000000000001";
	const secondId = "12345678-bbbb-4222-8222-000000000002";
	for (const [id, text] of [
		[firstId, "Rule one for prefix collision check."],
		[secondId, "Rule two for prefix collision check."],
	] as const) {
		database.sqlite.prepare(`INSERT INTO nodix_memories
			(id, text, category, project_id, importance, timestamp, timezone, metadata, content_hash, fact_id)
			VALUES (?, ?, 'episodic', 'agent:precision', 0.9, 1000, 'UTC', '{"precision_kind":"rule"}', ?, ?)`).run(
			id, text, createHash("sha256").update(text).digest("hex"), id);
	}

	const start = await runtime.getRecall("start", { ...scope, session: "collision" }, {
		source: "auto",
		injectionPhase: "session-start",
	});
	expect(start.degraded).toBe(false);
	if (start.degraded) return;
	expect(start.contextText).toContain("Rule one for prefix collision check. [id:12345678-aaaa]");
	expect(start.contextText).toContain("Rule two for prefix collision check. [id:12345678-bbbb]");

	const ambiguous = await runtime.inspect({ op: "get", id: "12345678" }, scope);
	expect(ambiguous.degraded).toBe(false);
	if (!ambiguous.degraded && ambiguous.result.op === "get") {
		expect(ambiguous.result.entry).toBeNull();
	}

	const resolved = await runtime.inspect({ op: "get", id: "12345678-aaaa" }, scope);
	expect(resolved.degraded).toBe(false);
	if (!resolved.degraded && resolved.result.op === "get") {
		expect(resolved.result.entry?.id).toBe(firstId);
	}
});
