/**
 * Gemini hooks against a real sidecar (local-first, the machine's embedding model cache): the conversation-start brief
 * in each runtime's answer format, the next prompt not repeating it, nothing outside a git repository, and a Gemini CLI
 * turn captured by the real detached worker and found again by recall.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { connect, type MemoryClient } from "../../../packages/memory/src/contract/client";
import { startRemSidecar } from "../../../packages/memory/src/sidecar/server";
import { sessionEnd, sessionStart, stop, userPromptSubmit } from "../../../apps/mem-gemini/src/hooks.ts";
import { createTestDb } from "../mem-claw/helpers/test-db";
import { writeSettingsFixture } from "../../packages/memory/fixtures/settings-file-fixture";
import { LOCAL_EMBEDDING_CACHE_DIR_DEFAULT } from "../../../packages/embedder/src/constants.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");
const FACT = "Release builds are cut from the main branch every Tuesday at 10:00 Pacific.";

let root: string;
let repo: string;
let database: ReturnType<typeof createTestDb>;
let sidecar: Awaited<ReturnType<typeof startRemSidecar>> | undefined;
let client: MemoryClient;
const saved = { profile: process.env.SNO_PROFILE_DIR, entry: process.argv[1] };

beforeAll(async () => {
	// Hooks ignore conversations under the temporary directory, so the workspace lives under the home cache.
	mkdirSync(join(homedir(), ".cache"), { recursive: true });
	root = mkdtempSync(join(homedir(), ".cache", "mem-gemini-inject-"));
	mkdirSync(join(root, "billing-service"));
	execFileSync("git", ["init", "-q", join(root, "billing-service")]);
	repo = execFileSync("git", ["-C", join(root, "billing-service"), "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
	database = createTestDb();
	process.env.SNO_PROFILE_DIR = root;
	writeSettingsFixture(root, { mode: "local-first", rerank: { mode: "none" },
		store: { path: database.dbPath, encryptionKey: database.encryptionKey }, embedding: { cacheDir: LOCAL_EMBEDDING_CACHE_DIR_DEFAULT } });
	mkdirSync(join(root, "sno-station-mem"), { recursive: true });
	sidecar = await startRemSidecar();
	const connected = await connect({ skinId: "gemini" });
	if (connected.degraded) throw new Error(connected.reason);
	client = connected;
	const scope = { principal: "caller", project: repo, session: "manual", host: { sessionId: "manual", workspace: repo } };
	await client.init(scope, { skinId: "gemini" });
	const stored = await client.mutate({ op: "store", content: FACT, category: "episodic" }, scope);
	if (stored.degraded || stored.result.isError) throw new Error("seed memory not stored");
	database.sqlite.prepare("UPDATE nodix_memories SET metadata = json_set(metadata, '$.precision_kind', 'rule') WHERE text = ?").run(FACT);
}, 120_000);

afterAll(async () => {
	const lock = join(root, "sno-mem-gemini", "worker.lock");
	if (existsSync(lock)) {
		const pid = Number(readFileSync(lock, "utf8").split(" ")[0]);
		try { process.kill(pid); } catch { /* already gone */ }
	}
	await sidecar?.stop();
	database.cleanup();
	rmSync(root, { recursive: true, force: true });
	if (saved.profile === undefined) delete process.env.SNO_PROFILE_DIR;
	else process.env.SNO_PROFILE_DIR = saved.profile;
	process.argv[1] = saved.entry ?? "";
});

const agy = (conversation: string, cwd = repo) => ({ conversationId: conversation, cwd, modelName: "gemini-4-hydrogen-high",
	transcriptPath: join(root, "brain", conversation, "transcript_full.jsonl"), workspacePaths: [cwd] });
const gemini = (session: string, transcript: string) => ({ session_id: session, cwd: repo, transcript_path: transcript, timestamp: "2026-11-30T08:11:40.470Z" });
const injected = (answer: string): string =>
	(JSON.parse(answer) as { injectSteps?: Array<{ systemMessage: { systemMessage: string } }> }).injectSteps?.[0]?.systemMessage.systemMessage ?? "";

describe("Gemini injection against a real sidecar", () => {
	it("agy: the brief is a system-message step at start, and the next relevant prompt does not repeat it", async () => {
		const id = "15104767-7c90-4efa-abab-ddea828901cc";
		const question = "When are release builds cut from the main branch?";
		expect(injected(await sessionStart({ ...agy(id), hookEventName: "SessionStart", lastUserInput: question }))).toContain(FACT);
		expect(await userPromptSubmit({ ...agy(id), hookEventName: "PreInvocation", invocationNum: 0, lastUserInput: question })).toBe("{}");
	}, 60_000);

	it("Gemini CLI: the brief is SessionStart additionalContext", async () => {
		const answer = JSON.parse(await sessionStart({ ...gemini("57f21e8c-0ee9-4a8d-ab08-26157e000989", join(root, "none.jsonl")), hook_event_name: "SessionStart", source: "startup" }));
		expect(answer.hookSpecificOutput.hookEventName).toBe("SessionStart");
		expect(answer.hookSpecificOutput.additionalContext).toContain(FACT);
	}, 60_000);

	it("outside a git repository nothing is injected", async () => {
		const plain = join(root, "plain");
		mkdirSync(plain, { recursive: true });
		expect(await sessionStart({ ...agy("7add2559-e89a-409e-bd8c-35faf464b60c", plain), hookEventName: "SessionStart" })).toBe("{}");
	}, 60_000);

	it("Gemini CLI: a finished turn is captured by the real worker and recalled", async () => {
		// The worker is started as `<entry> worker gemini`: point the entry at the built command, as the hook would run it.
		process.argv[1] = join(repoRoot, "apps/mem-gemini/dist/cli.js");
		const id = "f9f06d13-6295-44e4-9c0b-7e9d0a842455";
		const decision = "Invoices in the billing service always round half-even to the cent.";
		const transcript = join(root, "session-f9f06d13.jsonl");
		writeFileSync(transcript, [
			JSON.stringify({ sessionId: id, projectHash: "1ce2", startTime: "2026-11-30T08:11:40.000Z", kind: "main" }),
			JSON.stringify({ id: "u1", timestamp: "2026-11-30T08:11:49.858Z", type: "user", content: [{ text: `Decision for this repo: ${decision}` }] }),
			JSON.stringify({ id: "g1", timestamp: "2026-11-30T08:11:55.000Z", type: "gemini", content: `Recorded. ${decision}`, model: "gemini-3.8-flash" }),
		].join("\n") + "\n");
		await userPromptSubmit({ ...gemini(id, transcript), hook_event_name: "BeforeAgent", prompt: `Decision for this repo: ${decision}` });
		expect(await stop({ ...gemini(id, transcript), hook_event_name: "AfterAgent", stop_hook_active: false })).toBe("{}");
		await sessionEnd({ ...gemini(id, transcript), hook_event_name: "SessionEnd", reason: "exit" });
		const spool = join(root, "sno-mem-gemini", "spool");
		await vi.waitFor(() => expect(readdirSync(spool)).toEqual([]), { timeout: 60_000, interval: 500 });
		const recalled = await client.getRecall("how are invoices rounded", { principal: "caller", project: repo, session: "manual",
			host: { sessionId: "manual", workspace: repo } }, { source: "manual", limit: 5 });
		expect(recalled.degraded ? "" : recalled.contextText).toContain("half-even");
	}, 90_000);
});
