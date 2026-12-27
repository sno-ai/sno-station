import { constants, readFileSync, statSync } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { aborted } from "node:util";
import { embeddingModelSpec, isModelCached, LOCAL_EMBEDDING_MODEL, LOCAL_EMBEDDING_MODEL_REVISION, LOCAL_RERANK_MODEL, LocalReranker } from "@snoai/embedder";
import { snoObserve } from "@snoai/observability";
import { z } from "zod";
import type { PluginConfig } from "../../config/plugin-config-schema";
import { getSidecarSocketPath } from "../contract/profile";
import { rerankerOptions, type Embedder } from "../engine/extraction/embedding-provider-client";
import type { PluginObservability } from "../engine/observability/adapter";
import { readInstalledPackageVersion, readNamedPackageVersion } from "../engine/observability/version-metadata";
import { DEFAULT_RETRIEVAL_CONFIG, MemoryRetriever } from "../engine/retrieval/retriever";
import { removeDbManifestEntry } from "../store/memory-kinds-cutover-migrator";
import { MemoryStore } from "../store/store";
import type { InferenceClient } from "./inference-client";

const resultSchema = z.object({
	version: z.string(), checkedAt: z.string(), failure: z.string().optional(), lastSent: z.string().optional(),
});
const text = "The spare keys to the garden shed are inside the blue ceramic bowl.";
const query = "Where are the spare keys for the shed?";

function runtimeVersion(): string | undefined {
	const name = process.platform === "darwin" && process.arch === "x64" ? "onnxruntime-web" : "onnxruntime-node";
	try {
		const require = createRequire(import.meta.resolve("@huggingface/transformers"));
		return readNamedPackageVersion(dirname(require.resolve(name)), name);
	} catch { return undefined; } // A missing runtime must still produce a diagnostic.
}

async function checkStore(embedder: Embedder, signal: AbortSignal): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "sno-memory-check-"));
	const dbPath = join(dir, "check.db");
	try {
		signal.throwIfAborted();
		const store = new MemoryStore({ dbPath, vectorDim: embedder.dimensions, embedder });
		try {
			const written = await store.store({ text, category: "episodic", projectId: "global" });
			signal.throwIfAborted();
			// A keyword hit must not disguise a broken vector index.
			const retriever = new MemoryRetriever(store, embedder, undefined, { ...DEFAULT_RETRIEVAL_CONFIG, mode: "vector", rerank: "none" });
			const [hit] = await retriever.retrieve({ query, limit: 1, minScore: 0, signal });
			if (hit?.entry.id !== written.id || hit.entry.text !== text) throw new Error("Search did not return the stored memory");
		} finally { await store.close(); }
	} finally {
		await rm(dir, { recursive: true, force: true });
		removeDbManifestEntry(dbPath);
	}
}

async function checkRanking(config: PluginConfig, inference?: InferenceClient): Promise<void> {
	if (config.retrieval.rerank === "none") return;
	if (inference) return inference.checkRanking(query, text);
	const ranker = new LocalReranker(rerankerOptions(config.embedding));
	try {
		if (!await ranker.prepare()) throw new Error("The local ranking model could not load");
	} finally { await ranker.dispose(); }
}

export class MemoryCheck {
	// The service owns this persistent file even when no model has downloaded.
	// Write in place: replacing the inode would break the startup lock.
	private readonly path = `${getSidecarSocketPath()}.lock`;
	private readonly version: string;
	private result?: z.infer<typeof resultSchema>;
	private lastSent?: string;

	constructor(private readonly config: PluginConfig) {
		const { model, revision, dtype } = config.embedding;
		this.version = JSON.stringify([readInstalledPackageVersion(), process.version, runtimeVersion(),
			model || LOCAL_EMBEDDING_MODEL, revision || LOCAL_EMBEDDING_MODEL_REVISION, dtype,
			config.retrieval.rerank === "none" ? null : LOCAL_RERANK_MODEL.revision]);
		try {
			const raw = readFileSync(this.path, "utf8");
			const saved = raw && resultSchema.parse(JSON.parse(raw));
			if (saved) {
				this.lastSent = saved.lastSent;
				if (saved.version === this.version) this.result = saved;
			}
		} catch { /* A missing or interrupted record needs its first complete check. */ }
	}

	doctor(): string | undefined {
		const failure = this.result?.failure;
		if (this.result && !failure?.startsWith("Memory check failed during model download: ") &&
			!failure?.startsWith("Memory check failed during ranking: ")) return failure;
		return this.downloadProgress() ?? failure;
	}

	downloadProgress(): string | undefined {
		const { embedding, retrieval } = this.config;
		if (embedding.model && embedding.model !== LOCAL_EMBEDDING_MODEL ||
			embedding.revision && embedding.revision !== LOCAL_EMBEDDING_MODEL_REVISION ||
			!["q8", "fp32"].includes(embedding.dtype)) return undefined;
		const specs = [embeddingModelSpec(embedding.dtype)];
		if (retrieval.rerank !== "none") specs.push(LOCAL_RERANK_MODEL);
		const { cacheDir } = rerankerOptions(embedding);
		let total = 0;
		let downloaded = 0;
		for (const spec of specs) for (const file of spec.files) {
			const path = join(cacheDir, spec.id, spec.revision, file.path);
			total += file.size;
			const size = statSync(path, { throwIfNoEntry: false })?.size;
			downloaded += size === file.size ? size : Math.min(file.size, statSync(`${path}.part`, { throwIfNoEntry: false })?.size ?? 0);
		}
		if (downloaded < total) return `search models are still downloading (${Math.floor(downloaded / 1e6)} of ${Math.ceil(total / 1e6)} MB)`;
	}

	async run(embedder: Embedder, inference: InferenceClient | undefined, observe: PluginObservability, signal: AbortSignal, retry: boolean): Promise<boolean | undefined> {
		const failureStage = this.result?.failure;
		if (signal.aborted || (this.result && !failureStage) ||
			(retry && failureStage?.startsWith("Memory check failed during store and recall: "))) return;
		const stopped = aborted(signal, this);
		let stage = "runtime";
		let failure: string | undefined;
		try {
			await Promise.race([embedder.warmup(), stopped]);
			if (signal.aborted) return;
			stage = "ranking";
			await Promise.race([checkRanking(this.config, inference), stopped]);
			if (signal.aborted) return;
			stage = "store and recall";
			await checkStore(embedder, signal);
		} catch (error) {
			if (signal.aborted) return;
			const { embedding } = this.config;
			if (stage === "runtime" && inference && !isModelCached(rerankerOptions(embedding).cacheDir, embedding.revision, embedding.dtype))
				stage = "model download";
			const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
			const message = cause instanceof Error ? cause.message : String(cause);
			failure = `Memory check failed during ${stage}: ${message.split("\n")[0]?.replace(/\.+$/, "")}.`;
		}
		if (signal.aborted) return;
		const now = new Date();
		const status = failure ? `${stage.replaceAll(" ", "_")}_failed` : "ok";
		if (status !== this.lastSent && observe.enabled && this.config.memoryTelemetry.enabled && snoObserve.consent.get() !== "off") {
			if (await Promise.race([this.report(observe, now.getTime(), status), stopped])) this.lastSent = status;
		}
		if (signal.aborted) return;
		this.result = { version: this.version, checkedAt: now.toISOString(), failure, lastSent: this.lastSent };
		const file = await open(this.path, constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW);
		try { await file.writeFile(JSON.stringify(this.result)); }
		finally { await file.close(); }
		return stage === "ranking" && failure !== undefined;
	}

	private report(observe: PluginObservability, id: number, status: string): Promise<boolean> {
		return observe.tryEmit({ eventType: "memory.telemetry", payload: {
			sync_kind: "memory_events", first_event_id: id, last_event_id: id, event_count: 1, event_types: { recall: 1 },
			events: [{ event_id: id, event_type: "recall", timestamp_ms: id, agent_id: observe.agentId,
				memory_kind: "self_check", status }],
		} });
	}
}
