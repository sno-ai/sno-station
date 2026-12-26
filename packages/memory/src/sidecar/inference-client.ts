import { fork, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import type { AutoTokenizer } from "@huggingface/transformers";
import { EMBEDDING_DIMENSION, LOCAL_EMBEDDING_MODEL, LOCAL_EMBEDDING_MODEL_REVISION, loadTransformers, ModelNotLoadedError, type LocalRerankerOptions } from "@snoai/embedder";
import type { EmbeddingConfig } from "../engine/extraction/embedding-provider-factory";

type Work = { op: "prepare" } | { op: "embed"; text: string } | { op: "score"; query: string; texts: string[]; reload: boolean };
export type InferenceRequest = { id: number } & (Work | { op: "cancel" } |
	{ op: "init"; config: EmbeddingConfig; options: LocalRerankerOptions });
type Response = { id: number; result?: number[]; error?: string; preparing?: boolean; prepared?: boolean };
type Tokenizer = Awaited<ReturnType<typeof AutoTokenizer.from_pretrained>>;

/** The pool owns the process. Individual clients keep their own vector caches. */
export class InferenceClient {
	readonly dimension: number;
	private tokenizer?: Tokenizer;
	private loading?: Promise<Tokenizer>;
	private child?: ChildProcess;
	private idle?: NodeJS.Timeout;
	private ranked = false;
	private preparing = false;
	private ready?: Promise<number[] | undefined>;
	private nextId = 0;
	private readonly pending = new Map<number, PromiseWithResolvers<number[] | undefined>>();

	constructor(private readonly config: EmbeddingConfig, private readonly options: LocalRerankerOptions) {
		this.dimension = config.dimensions ?? config.nativeDim ?? EMBEDDING_DIMENSION;
	}

	countTokens(text: string): number {
		if (!this.tokenizer) throw new ModelNotLoadedError(LOCAL_EMBEDDING_MODEL);
		return this.tokenizer.encode(text, { add_special_tokens: false }).length;
	}

	async embed(text: string): Promise<number[]> {
		// The parent's synchronous chunker still needs the tokenizer after the child exits.
		if (!this.tokenizer) {
			const dir = resolve(this.options.cacheDir, LOCAL_EMBEDDING_MODEL, LOCAL_EMBEDDING_MODEL_REVISION);
			this.loading ??= loadTransformers().then(({ AutoTokenizer }) =>
				AutoTokenizer.from_pretrained(dir, { local_files_only: true }));
			try { this.tokenizer = await this.loading; }
			finally { this.loading = undefined; }
		}
		const vector = await this.request({ op: "embed", text });
		if (!vector) throw new Error("Inference returned no embedding");
		return vector;
	}

	async embedDocuments(texts: string[]): Promise<number[][]> {
		const vectors: number[][] = [];
		for (const text of texts) vectors.push(await this.embed(text));
		return vectors;
	}

	/** Reload alongside query embedding, even when the vector is already cached. */
	resumeRanking(): Promise<number[] | undefined> | undefined {
		if (this.ranked) this.ready ??= this.request({ op: "prepare" });
		return this.ready;
	}

	/** Unlike interactive recall, the first-run check must wait for the model and exercise it. */
	async checkRanking(query: string, text: string): Promise<void> {
		const scores = await this.request({ op: "score", query, texts: [text], reload: true });
		if (!Number.isFinite(scores?.[0])) throw new Error("The local ranking model could not load or score the search result");
		this.ranked = true;
	}

	async score(query: string, texts: string[], signal?: AbortSignal): Promise<number[] | undefined> {
		if (!texts.length) return [];
		if (signal?.aborted) return undefined;
		const result = await this.request({ op: "score", query, texts, reload: this.ranked }, signal);
		if (result) this.ranked = true;
		return result;
	}

	private start(): ChildProcess {
		const entry = new URL("./sidecar/inference.js", import.meta.resolve("@snoai/memory/client"));
		const child = fork(entry, [], { execArgv: [], serialization: "advanced" });
		const fail = (error: Error) => {
			if (child !== this.child) return;
			this.stop();
			for (const call of this.pending.values()) call.reject(error);
			this.pending.clear();
		};
		child.on("error", fail);
		child.once("exit", (code, signal) => fail(new Error(`Inference process exited: ${signal ?? code}`)));
		child.on("message", ({ id, result, error, preparing, prepared }: Response) => {
			if (child !== this.child) return;
			if (prepared !== undefined) {
				this.ranked ||= prepared;
				this.preparing = false;
				this.scheduleIdleExit();
				return;
			}
			if (preparing) this.preparing = true;
			const call = this.pending.get(id);
			if (!call) return;
			if (error) call.reject(new Error(error));
			else call.resolve(result);
		});
		child.send({ id: 0, op: "init", config: this.config, options: this.options } satisfies InferenceRequest);
		return child;
	}

	private async request(work: Work, signal?: AbortSignal): Promise<number[] | undefined> {
		clearTimeout(this.idle);
		this.child ??= this.start();
		const child = this.child;
		const id = ++this.nextId;
		const cancel = () => child.send({ id, op: "cancel" });
		signal?.addEventListener("abort", cancel, { once: true });
		try {
			const call = Promise.withResolvers<number[] | undefined>();
			this.pending.set(id, call);
			child.send({ id, ...work });
			return await call.promise;
		} finally {
			signal?.removeEventListener("abort", cancel);
			this.pending.delete(id);
			if (this.child === child) this.scheduleIdleExit();
		}
	}

	private scheduleIdleExit(): void {
		if (this.pending.size || this.preparing) return;
		clearTimeout(this.idle);
		this.idle = setTimeout(() => this.stop(), 10 * 60_000).unref();
	}

	async close(): Promise<void> {
		await Promise.allSettled(Array.from(this.pending.values(), call => call.promise));
		this.stop();
	}

	private stop(): void {
		clearTimeout(this.idle);
		this.child?.kill();
		this.child = undefined;
		this.ready = undefined;
		this.preparing = false;
	}
}
