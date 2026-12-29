/** @file model-downloader.test.ts
 * @purpose Model downloads reach the pinned revision and survive the network failures users meet.
 * @boundary Real downloader and real filesystem; the download host is a local HTTP server used as the mirror. The fixed
 * https addresses are reached through a local proxy that ends each tunnel in a local TLS server.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { afterEach, expect, it } from "vitest";
import { downloadModel, forgetDownload, hubModelSpec, type ModelSpec } from "../../../../packages/embedder/src/downloader.ts";
import { LocalEmbedProvider } from "../../../../packages/embedder/src/local-provider.ts";
import { LOCAL_RERANK_MODEL } from "../../../../packages/embedder/src/local-reranker.ts";
import { embeddingModelSpec, ensureModelDownloaded, isModelCached } from "../../../../packages/embedder/src/model-download.ts";

const EMBEDDING_MODEL = "tss-deposium/pplx-embed-v1-0.6b-onnx-int8-standard";
const PINNED_REVISION = "a18fdffe7480e6ea5643acb7757142b33838817a";

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	// One cache directory per process is the provider's rule; each test here uses its own.
	LocalEmbedProvider.resetStaticState();
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "sno-downloader-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

async function host(handle: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ url: string; requests: string[]; server: Server }> {
	const requests: string[] = [];
	const server = createServer((req, res) => { requests.push(req.url ?? ""); handle(req, res); });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(() => { server.closeAllConnections(); server.close(); });
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, requests, server };
}

it("fetches the pinned revision when the cache holds a complete download of another revision", async () => {
	const cacheDir = tempDir();
	// What an earlier release left: the model files and a completion marker for an older revision.
	const modelDir = join(cacheDir, EMBEDDING_MODEL);
	mkdirSync(join(modelDir, "onnx"), { recursive: true });
	for (const file of ["config.json", "tokenizer.json", "tokenizer_config.json", "onnx/model_quantized.onnx"]) {
		writeFileSync(join(modelDir, file), "older revision");
	}
	writeFileSync(join(cacheDir, ".download-complete"), JSON.stringify({ model: EMBEDDING_MODEL, revision: "0".repeat(40), dtype: "q8" }));
	const mirror = await host((_req, res) => { res.statusCode = 404; res.end(); });

	await expect(ensureModelDownloaded({ cacheDir, mirror: mirror.url })).rejects.toThrow();
	expect(mirror.requests.some((url) => url.includes(`/${EMBEDDING_MODEL}/resolve/${PINNED_REVISION}/`))).toBe(true);
}, 30_000);

it("moves an earlier release's complete files into the revision directory and removes every older copy", async () => {
	const cacheDir = tempDir();
	const modelRoot = join(cacheDir, SMALL.id);
	// The flat layout an earlier release wrote, its marker at the cache root, and an older revision.
	mkdirSync(join(modelRoot, "onnx"), { recursive: true });
	writeFileSync(join(modelRoot, "config.json"), CONFIG);
	writeFileSync(join(modelRoot, "onnx/model.onnx"), WEIGHTS);
	writeFileSync(join(cacheDir, ".download-complete"), JSON.stringify({ model: SMALL.id, revision: SMALL.revision }));
	mkdirSync(join(modelRoot, "r0", "onnx"), { recursive: true });
	writeFileSync(join(modelRoot, "r0", "onnx", "model.onnx"), "older revision");
	const mirror = await host((_req, res) => { res.statusCode = 404; res.end(); });

	const dir = await downloadModel(SMALL, { cacheDir, mirror: mirror.url });

	expect(mirror.requests).toEqual([]);
	expect(readdirSync(modelRoot)).toEqual([SMALL.revision]);
	expect(existsSync(join(cacheDir, ".download-complete"))).toBe(false);
	expect(readFileSync(join(dir, "onnx/model.onnx")).equals(WEIGHTS)).toBe(true);
}, 30_000);

it("downloads through the proxy the environment names", async () => {
	const cacheDir = tempDir();
	const mirror = await host((_req, res) => { res.statusCode = 404; res.end(); });
	// A proxy receives the absolute URL of a plain-HTTP request; this one answers it itself.
	const proxy = await host((_req, res) => { res.statusCode = 404; res.end(); });
	const saved = { HTTP_PROXY: process.env.HTTP_PROXY, http_proxy: process.env.http_proxy, NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
	cleanups.push(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
	process.env.HTTP_PROXY = proxy.url;
	process.env.http_proxy = proxy.url;
	process.env.NO_PROXY = "";
	process.env.no_proxy = "";

	await expect(ensureModelDownloaded({ cacheDir, mirror: mirror.url })).rejects.toThrow();
	expect(mirror.requests).toEqual([]);
	expect(proxy.requests.some((url) => url.startsWith(`${mirror.url}${EMBEDDING_MODEL}/resolve/`))).toBe(true);
}, 30_000);

it("drops a download that stops sending data after 30 seconds, not five minutes, and tries again", async () => {
	const cacheDir = tempDir();
	let calls = 0;
	// The first answer sends the headers and a little of the body, then nothing.
	const mirror = await host((req, res) => {
		calls += 1;
		if (calls === 1) { res.writeHead(200, { "content-length": String(body(req.url).length) }); res.write(body(req.url).subarray(0, 10)); return; }
		res.end(body(req.url));
	});
	const started = Date.now();
	const dir = await downloadModel(SMALL, { cacheDir, mirror: mirror.url });
	expect(readFileSync(join(dir, "config.json")).equals(CONFIG)).toBe(true);
	expect(Date.now() - started).toBeGreaterThanOrEqual(30_000);
	expect(Date.now() - started).toBeLessThan(60_000);
}, 90_000);

// A small model of two files for the downloader's own behaviour.
const WEIGHTS = Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 7) % 251));
const CONFIG = Buffer.from('{"model_type":"bert"}');
const sha = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
const SMALL: ModelSpec = {
	id: "test-org/small-model",
	revision: "r1",
	files: [
		{ path: "config.json", size: CONFIG.length, sha256: sha(CONFIG) },
		{ path: "onnx/model.onnx", size: WEIGHTS.length, sha256: sha(WEIGHTS) },
	],
};
const body = (url: string | undefined): Buffer => (url?.endsWith("config.json") ? CONFIG : WEIGHTS);

it("retries a server error and a rate limit, then completes the download", async () => {
	const cacheDir = tempDir();
	let calls = 0;
	const mirror = await host((req, res) => {
		calls += 1;
		if (calls === 1) { res.statusCode = 500; res.end(); return; }
		if (calls === 2) { res.writeHead(429, { "retry-after": "1" }); res.end(); return; }
		res.end(body(req.url));
	});
	const dir = await downloadModel(SMALL, { cacheDir, mirror: mirror.url });
	expect(readFileSync(join(dir, "onnx/model.onnx")).equals(WEIGHTS)).toBe(true);
	expect(readFileSync(join(dir, "config.json")).equals(CONFIG)).toBe(true);
}, 60_000);

it("says which file failed and why when the host cannot be reached", async () => {
	const cacheDir = tempDir();
	await expect(downloadModel(SMALL, { cacheDir, mirror: "http://127.0.0.1:9/" }))
		.rejects.toThrow(/test-org\/small-model config\.json: .*ECONNREFUSED.* after 5 attempts/);
}, 60_000);

/** Serves `bytes` honouring a `Range: bytes=N-` request; records each request's range. */
function serveRange(req: IncomingMessage, res: ServerResponse, bytes: Buffer, ranges: string[]): void {
	const range = req.headers.range ?? "";
	ranges.push(range);
	const start = Number(/^bytes=(\d+)-$/.exec(range)?.[1] ?? 0);
	if (start > 0) {
		res.writeHead(206, { "content-length": String(bytes.length - start), "content-range": `bytes ${start}-${bytes.length - 1}/${bytes.length}` });
		res.end(bytes.subarray(start));
		return;
	}
	res.writeHead(200, { "content-length": String(bytes.length) });
	res.end(bytes);
}

it("resumes a file from where the connection broke instead of starting over", async () => {
	const cacheDir = tempDir();
	const ranges: string[] = [];
	let cut = false;
	const mirror = await host((req, res) => {
		if (!req.url?.endsWith("model.onnx")) { res.end(body(req.url)); return; }
		if (!cut) {
			cut = true;
			res.writeHead(200, { "content-length": String(WEIGHTS.length) });
			res.write(WEIGHTS.subarray(0, 120_000), () => setTimeout(() => req.socket.destroy(), 100));
			return;
		}
		serveRange(req, res, WEIGHTS, ranges);
	});
	const dir = await downloadModel(SMALL, { cacheDir, mirror: mirror.url });
	expect(readFileSync(join(dir, "onnx/model.onnx")).equals(WEIGHTS)).toBe(true);
	expect(ranges[0]).toMatch(/^bytes=[1-9]\d*-$/);
}, 60_000);

it("resumes the part a killed process left behind", async () => {
	const cacheDir = tempDir();
	const dir = join(cacheDir, SMALL.id, SMALL.revision);
	mkdirSync(join(dir, "onnx"), { recursive: true });
	writeFileSync(join(dir, "onnx/model.onnx.part"), WEIGHTS.subarray(0, 50_000));
	const ranges: string[] = [];
	const mirror = await host((req, res) => (req.url?.endsWith("model.onnx") ? serveRange(req, res, WEIGHTS, ranges) : res.end(body(req.url))));
	await downloadModel(SMALL, { cacheDir, mirror: mirror.url });
	expect(readFileSync(join(dir, "onnx/model.onnx")).equals(WEIGHTS)).toBe(true);
	expect(ranges).toEqual(["bytes=50000-"]);
}, 60_000);

it("loads a custom embedding model only through the downloader: listed and fetched into its revision directory", async () => {
	const cacheDir = tempDir();
	const tree = [
		{ type: "file", path: "config.json", size: CONFIG.length },
		{ type: "file", path: "onnx/model_quantized.onnx", size: WEIGHTS.length, lfs: { oid: sha(WEIGHTS) } },
		{ type: "file", path: "README.md", size: 5 },
	];
	const mirror = await host((req, res) => {
		if (req.url?.startsWith("/api/models/test-org/custom-embedder/tree/r1")) { res.end(JSON.stringify(tree)); return; }
		if (req.url?.endsWith("config.json") || req.url?.endsWith("model_quantized.onnx")) { res.end(body(req.url)); return; }
		res.statusCode = 404;
		res.end();
	});
	const provider = new LocalEmbedProvider({ model: "test-org/custom-embedder", revision: "r1", cacheDir, mirror: mirror.url, dtype: "q8" });
	cleanups.push(() => { void provider.dispose(); });
	// The fake weights cannot run; what matters is how the files arrived.
	await expect(provider.warmup()).rejects.toThrow();
	expect(mirror.requests[0]).toMatch(/^\/api\/models\/test-org\/custom-embedder\/tree\/r1/);
	const dir = join(cacheDir, "test-org/custom-embedder", "r1");
	expect(readFileSync(join(dir, "onnx/model_quantized.onnx")).equals(WEIGHTS)).toBe(true);
	expect(mirror.requests.some((url) => url.includes("README.md"))).toBe(false);
}, 60_000);

it("fetches a file again when its content does not match the pinned SHA-256", async () => {
	const cacheDir = tempDir();
	let weightCalls = 0;
	const corrupt = Buffer.from(WEIGHTS).fill(0, 1000, 2000);
	const mirror = await host((req, res) => {
		if (!req.url?.endsWith("model.onnx")) { res.end(body(req.url)); return; }
		weightCalls += 1;
		res.end(weightCalls === 1 ? corrupt : WEIGHTS);
	});
	const dir = await downloadModel(SMALL, { cacheDir, mirror: mirror.url });
	expect(readFileSync(join(dir, "onnx/model.onnx")).equals(WEIGHTS)).toBe(true);
	expect(weightCalls).toBe(2);
}, 60_000);

it("never blocks the model on a SHA-256 that keeps differing: the second download is kept", async () => {
	const cacheDir = tempDir();
	const corrupt = Buffer.from(WEIGHTS).fill(0, 1000, 2000);
	const mirror = await host((req, res) => res.end(req.url?.endsWith("model.onnx") ? corrupt : body(req.url)));
	const dir = await downloadModel(SMALL, { cacheDir, mirror: mirror.url });
	expect(readFileSync(join(dir, "onnx/model.onnx")).equals(corrupt)).toBe(true);
	expect(existsSync(join(dir, ".complete"))).toBe(true);
}, 60_000);

it("offline, uses an earlier release's complete files instead of refusing", async () => {
	const cacheDir = tempDir();
	const modelRoot = join(cacheDir, SMALL.id);
	mkdirSync(join(modelRoot, "onnx"), { recursive: true });
	writeFileSync(join(modelRoot, "config.json"), CONFIG);
	writeFileSync(join(modelRoot, "onnx/model.onnx"), WEIGHTS);
	const mirror = await host((_req, res) => { res.statusCode = 404; res.end(); });

	const dir = await downloadModel(SMALL, { cacheDir, mirror: mirror.url, offline: true });

	expect(mirror.requests).toEqual([]);
	expect(readFileSync(join(dir, "onnx/model.onnx")).equals(WEIGHTS)).toBe(true);
}, 30_000);

it("fetches a file again when the hub lists a new SHA-256 for it at the same revision and size", async () => {
	const cacheDir = tempDir();
	const updated = Buffer.from('{"model_type":"xlmr"}');
	let served = CONFIG;
	const mirror = await host((req, res) => res.end(req.url?.endsWith("config.json") ? served : body(req.url)));
	await downloadModel(SMALL, { cacheDir, mirror: mirror.url });
	// Upstream replaced config.json on the same branch with a file of the same size.
	served = updated;
	const files = SMALL.files.map((file) => (file.path === "config.json" ? { ...file, sha256: sha(updated) } : file));
	const dir = await downloadModel({ ...SMALL, files }, { cacheDir, mirror: mirror.url });
	expect(readFileSync(join(dir, "config.json")).equals(updated)).toBe(true);
}, 30_000);

it("uses a custom model already on disk when the hub cannot list its files", async () => {
	const cacheDir = tempDir();
	const tree = [{ type: "file", path: "config.json", size: CONFIG.length }, { type: "file", path: "onnx/model_quantized.onnx", size: WEIGHTS.length, lfs: { oid: sha(WEIGHTS) } }];
	let down = false;
	const mirror = await host((req, res) => {
		if (down) { res.statusCode = 503; res.end(); return; }
		if (req.url?.startsWith("/api/models/")) { res.end(JSON.stringify(tree)); return; }
		res.end(body(req.url));
	});
	const options = { cacheDir, mirror: mirror.url };
	await downloadModel(await hubModelSpec("test-org/custom", "r1", "q8", options), options);
	down = true;
	const spec = await hubModelSpec("test-org/custom", "r1", "q8", options);
	const dir = await downloadModel(spec, options);
	expect(readFileSync(join(dir, "onnx/model_quantized.onnx")).equals(WEIGHTS)).toBe(true);
}, 60_000);

it("sends the Hugging Face token to the hub only, not to a mirror", async () => {
	const cacheDir = tempDir();
	const seen: Array<{ url: string; auth: string | undefined }> = [];
	// A proxy sees each plain-HTTP request's absolute URL and headers.
	const proxy = await host((req, res) => { seen.push({ url: req.url ?? "", auth: req.headers.authorization }); res.statusCode = 404; res.end(); });
	const saved = { HTTP_PROXY: process.env.HTTP_PROXY, http_proxy: process.env.http_proxy, NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy, HF_TOKEN: process.env.HF_TOKEN };
	cleanups.push(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
	Object.assign(process.env, { HTTP_PROXY: proxy.url, http_proxy: proxy.url, NO_PROXY: "", no_proxy: "", HF_TOKEN: "hf_test_token" });

	await expect(downloadModel(SMALL, { cacheDir, mirror: "http://huggingface.co/" })).rejects.toThrow();
	await expect(downloadModel(SMALL, { cacheDir, mirror: "http://mirror.example/" })).rejects.toThrow();
	expect(seen.find((request) => request.url.startsWith("http://huggingface.co/"))?.auth).toBe("Bearer hf_test_token");
	expect(seen.find((request) => request.url.startsWith("http://mirror.example/"))?.auth).toBeUndefined();
}, 30_000);

it("keeps a custom model whose revision is a ref with slashes", async () => {
	const cacheDir = tempDir();
	const tree = [{ type: "file", path: "config.json", size: CONFIG.length }, { type: "file", path: "onnx/model_quantized.onnx", size: WEIGHTS.length }];
	const mirror = await host((req, res) => (req.url?.startsWith("/api/models/") ? res.end(JSON.stringify(tree)) : res.end(body(req.url))));
	const options = { cacheDir, mirror: mirror.url };
	const dir = await downloadModel(await hubModelSpec("test-org/custom", "refs/pr/1", "q8", options), options);
	expect(readFileSync(join(dir, "onnx/model_quantized.onnx")).equals(WEIGHTS)).toBe(true);
	expect(mirror.requests.some((url) => url.includes("/resolve/refs%2Fpr%2F1/"))).toBe(true);
}, 30_000);

it("counts a complete download of any shipped dtype as cached when the caller names none", () => {
	const cacheDir = tempDir();
	const spec = embeddingModelSpec("fp32");
	const dir = join(cacheDir, spec.id, spec.revision);
	for (const file of spec.files) {
		mkdirSync(dirname(join(dir, file.path)), { recursive: true });
		writeFileSync(join(dir, file.path), "");
		truncateSync(join(dir, file.path), file.size);
	}
	writeFileSync(join(dir, ".complete"), JSON.stringify({ revision: spec.revision, files: spec.files }));
	expect(isModelCached(cacheDir)).toBe(true);
	expect(isModelCached(cacheDir, undefined, "q8")).toBe(false);
});

it("leaves another revision alone while its download holds the lock", async () => {
	const cacheDir = tempDir();
	// Another process is downloading revision r2: its directory, a part file and its live lock.
	const other = join(cacheDir, SMALL.id, "r2");
	mkdirSync(join(other, "onnx"), { recursive: true });
	writeFileSync(join(other, "onnx/model.onnx.part"), WEIGHTS.subarray(0, 1000));
	writeFileSync(`${other}.lock`, `${process.pid}\\n${Date.now()}\\n`);
	const mirror = await host((req, res) => res.end(body(req.url)));
	await downloadModel(SMALL, { cacheDir, mirror: mirror.url });
	expect(existsSync(join(other, "onnx/model.onnx.part"))).toBe(true);
	expect(existsSync(`${other}.lock`)).toBe(true);
}, 30_000);

it("keeps another revision's complete download, which an install of another version still loads from the same cache", async () => {
	const cacheDir = tempDir();
	const other = join(cacheDir, SMALL.id, "r2");
	mkdirSync(join(other, "onnx"), { recursive: true });
	writeFileSync(join(other, "onnx/model.onnx"), WEIGHTS);
	writeFileSync(join(other, ".complete"), JSON.stringify({ model: SMALL.id, revision: "r2", files: SMALL.files }));
	const mirror = await host((req, res) => res.end(body(req.url)));
	await downloadModel(SMALL, { cacheDir, mirror: mirror.url });
	expect(readFileSync(join(other, "onnx/model.onnx")).equals(WEIGHTS)).toBe(true);
	expect(existsSync(join(other, ".complete"))).toBe(true);
}, 30_000);

it("fetches a small file again when the hub lists a new blob id for it on the same branch", async () => {
	const cacheDir = tempDir();
	const updated = Buffer.from('{"model_type":"xlmr"}');
	let served = CONFIG;
	let blob = "1111111111111111111111111111111111111111";
	const mirror = await host((req, res) => {
		if (req.url?.startsWith("/api/models/")) {
			res.end(JSON.stringify([{ type: "file", path: "config.json", size: served.length, oid: blob }, { type: "file", path: "onnx/model_quantized.onnx", size: WEIGHTS.length }]));
			return;
		}
		res.end(req.url?.endsWith("config.json") ? served : body(req.url));
	});
	const options = { cacheDir, mirror: mirror.url };
	await downloadModel(await hubModelSpec("test-org/custom", "main", "q8", options), options);
	// The branch moved: config.json changed, same size, new blob id.
	served = updated;
	blob = "2222222222222222222222222222222222222222";
	const dir = await downloadModel(await hubModelSpec("test-org/custom", "main", "q8", options), options);
	expect(readFileSync(join(dir, "config.json")).equals(updated)).toBe(true);
}, 30_000);

it("keeps the working file when the download of its update fails", async () => {
	const cacheDir = tempDir();
	let blob = "1111111111111111111111111111111111111111";
	let failing = false;
	const mirror = await host((req, res) => {
		if (req.url?.startsWith("/api/models/")) {
			res.end(JSON.stringify([{ type: "file", path: "config.json", size: CONFIG.length, oid: blob }, { type: "file", path: "onnx/model_quantized.onnx", size: WEIGHTS.length }]));
			return;
		}
		if (failing) { res.statusCode = 404; res.end(); return; }
		res.end(body(req.url));
	});
	const options = { cacheDir, mirror: mirror.url };
	const dir = await downloadModel(await hubModelSpec("test-org/custom", "main", "q8", options), options);
	// The branch moved, and the new config.json cannot be fetched.
	blob = "2222222222222222222222222222222222222222";
	failing = true;
	await expect(downloadModel(await hubModelSpec("test-org/custom", "main", "q8", options), options)).rejects.toThrow();
	expect(readFileSync(join(dir, "config.json")).equals(CONFIG)).toBe(true);
}, 30_000);

it("leaves the transformers library free to download other models after loading one", async () => {
	const { env } = await import("@huggingface/transformers");
	const before = env.allowRemoteModels;
	const cacheDir = tempDir();
	const tree = [{ type: "file", path: "config.json", size: CONFIG.length }, { type: "file", path: "onnx/model_quantized.onnx", size: WEIGHTS.length }];
	const mirror = await host((req, res) => (req.url?.startsWith("/api/models/") ? res.end(JSON.stringify(tree)) : res.end(body(req.url))));
	const provider = new LocalEmbedProvider({ model: "test-org/custom-embedder", revision: "r2", cacheDir, mirror: mirror.url, dtype: "q8" });
	cleanups.push(() => { void provider.dispose(); });
	await expect(provider.warmup()).rejects.toThrow();
	expect(env.allowRemoteModels).toBe(before);
}, 60_000);

it("names the pinned revision when the bundled model is configured with a blank revision", async () => {
	const cacheDir = tempDir();
	const spec = embeddingModelSpec("q8");
	const dir = join(cacheDir, spec.id, spec.revision);
	for (const file of spec.files) {
		mkdirSync(dirname(join(dir, file.path)), { recursive: true });
		writeFileSync(join(dir, file.path), "");
		truncateSync(join(dir, file.path), file.size);
	}
	writeFileSync(join(dir, ".complete"), JSON.stringify({ revision: spec.revision, files: spec.files }));
	const mirror = await host((_req, res) => { res.statusCode = 404; res.end(); });
	const provider = new LocalEmbedProvider({ model: EMBEDDING_MODEL, cacheDir, mirror: mirror.url, dtype: "q8" });
	cleanups.push(() => { void provider.dispose(); });
	// The sparse stand-in cannot run; what matters is that no second revision is fetched.
	await expect(provider.warmup()).rejects.toThrow();
	expect(mirror.requests).toEqual([]);
	expect(readdirSync(join(cacheDir, spec.id))).toEqual([spec.revision]);
}, 60_000);

it("does not fetch a kept mismatching file again while the model works, and heals it after a failed load", async () => {
	const cacheDir = tempDir();
	const corrupt = Buffer.from(WEIGHTS).fill(0, 1000, 2000);
	let healthy = false;
	const mirror = await host((req, res) => res.end(req.url?.endsWith("model.onnx") && !healthy ? corrupt : body(req.url)));
	const dir = await downloadModel(SMALL, { cacheDir, mirror: mirror.url });
	const afterFirst = mirror.requests.length;
	// The next start uses the kept file: a persistent mismatch is not downloaded again on every start.
	await downloadModel(SMALL, { cacheDir, mirror: mirror.url });
	expect(mirror.requests.length).toBe(afterFirst);
	// The loader could not open it: the next start checks every file again and replaces the bad one.
	forgetDownload(cacheDir, SMALL);
	healthy = true;
	await downloadModel(SMALL, { cacheDir, mirror: mirror.url });
	expect(readFileSync(join(dir, "onnx/model.onnx")).equals(WEIGHTS)).toBe(true);
}, 60_000);

it("forgets a download whose model failed to load, so the next start checks its files again", async () => {
	const cacheDir = tempDir();
	const tree = [{ type: "file", path: "config.json", size: CONFIG.length }, { type: "file", path: "onnx/model_quantized.onnx", size: WEIGHTS.length }];
	const mirror = await host((req, res) => (req.url?.startsWith("/api/models/") ? res.end(JSON.stringify(tree)) : res.end(body(req.url))));
	const provider = new LocalEmbedProvider({ model: "test-org/custom-embedder", revision: "r3", cacheDir, mirror: mirror.url, dtype: "q8" });
	cleanups.push(() => { void provider.dispose(); });
	await expect(provider.warmup()).rejects.toThrow();
	const marker = JSON.parse(readFileSync(join(cacheDir, "test-org/custom-embedder", "r3", ".complete"), "utf8")) as { verify?: boolean };
	expect(marker.verify).toBe(true);
}, 60_000);

it("forgets a download at most once per process, so a load that keeps failing for another reason does not re-check the files each time", async () => {
	const cacheDir = tempDir();
	const mirror = await host((req, res) => res.end(body(req.url)));
	const spec: ModelSpec = { ...SMALL, revision: "r-once" };
	const dir = await downloadModel(spec, { cacheDir, mirror: mirror.url });
	forgetDownload(cacheDir, spec);
	await downloadModel(spec, { cacheDir, mirror: mirror.url });
	forgetDownload(cacheDir, spec);
	expect(existsSync(join(dir, ".complete"))).toBe(true);
}, 30_000);

it("keeps a custom model's file list when its download is forgotten, so offline still finds it", async () => {
	const cacheDir = tempDir();
	const tree = [{ type: "file", path: "config.json", size: CONFIG.length }, { type: "file", path: "onnx/model_quantized.onnx", size: WEIGHTS.length }];
	const mirror = await host((req, res) => (req.url?.startsWith("/api/models/") ? res.end(JSON.stringify(tree)) : res.end(body(req.url))));
	const options = { cacheDir, mirror: mirror.url };
	const spec = await hubModelSpec("test-org/custom", "r-forget", "q8", options);
	await downloadModel(spec, options);
	forgetDownload(cacheDir, spec);
	const offline = { cacheDir, offline: true };
	const dir = await downloadModel(await hubModelSpec("test-org/custom", "r-forget", "q8", offline), offline);
	expect(readFileSync(join(dir, "onnx/model_quantized.onnx")).equals(WEIGHTS)).toBe(true);
}, 30_000);

type Site = "refuses" | "drops" | ((req: IncomingMessage, res: ServerResponse) => void);
interface Asked { url: string; range: string | undefined; auth: string | undefined }

/** A key and certificate for the test's https hosts, made for this run and trusted by this process only. */
function throwAwayCertificate(): { key: string; cert: string } {
	const dir = tempDir();
	const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
	execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2",
		"-subj", "/CN=sno-test", "-addext", "subjectAltName=DNS:huggingface.co,DNS:sno.ai,DNS:mirror.example", "-keyout", key, "-out", cert],
		{ stdio: "ignore" });
	return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
}

/**
 * The https hosts as this process sees them: every connection goes to a local proxy, which refuses the tunnel, drops the
 * connection, or ends it in a TLS server answering as that host. `connections` has every host asked for, `asked` every request.
 */
async function internet(sites: Record<string, Site>): Promise<{ connections: string[]; asked: Asked[] }> {
	const connections: string[] = [];
	const asked: Asked[] = [];
	const certificate = throwAwayCertificate();
	const trusted = getCACertificates("default");
	setDefaultCACertificates([...trusted, certificate.cert]);
	const tls = createTlsServer(certificate, (req, res) => {
		const name = req.headers.host ?? "";
		asked.push({ url: `https://${name}${req.url}`, range: req.headers.range, auth: req.headers.authorization });
		const site = sites[name];
		if (typeof site === "function") site(req, res);
	});
	const proxy = await host((_req, res) => { res.statusCode = 501; res.end(); });
	proxy.server.on("connect", (req, socket) => {
		connections.push(req.url ?? "");
		cleanups.push(() => socket.destroy());
		socket.on("error", () => {});
		const site = sites[(req.url ?? "").replace(/:443$/, "")] ?? "refuses";
		if (site === "refuses") { socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); return; }
		socket.write("HTTP/1.1 200 Connection Established\r\n\r\n", () => { if (site === "drops") socket.destroy(); else tls.emit("connection", socket); });
	});
	const env = { HTTPS_PROXY: proxy.url, https_proxy: proxy.url, NO_PROXY: "", no_proxy: "", HF_TOKEN: "hf_test_token" };
	const saved = Object.keys(env).map((key) => [key, process.env[key]] as const);
	Object.assign(process.env, env);
	cleanups.push(() => {
		for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
		setDefaultCACertificates(trusted);
		tls.closeAllConnections();
	});
	return { connections, asked };
}

const PINNED: ModelSpec = { ...SMALL, pinned: true };
const HUB_FILES = "https://huggingface.co/test-org/small-model/resolve/r1/";
const MIRROR_FILES = "https://sno.ai/mirror/huggingface.co/test-org/small-model/resolve/r1/";
const serve = (req: IncomingMessage, res: ServerResponse): void => serveRange(req, res, body(req.url), []);
const notFound = (_req: IncomingMessage, res: ServerResponse): void => { res.statusCode = 404; res.end(); };
/** A server error that asks to be tried again at once, so all five tries take no time. */
const unavailable = (_req: IncomingMessage, res: ServerResponse): void => { res.writeHead(503, { "retry-after": "0" }); res.end(); };
const urlAndRange = (asked: Asked[]): Array<[string, string | undefined]> => asked.map(({ url, range }) => [url, range]);

/** Sends the first `count` bytes of the weights, waits until they are all in `part`, then breaks the connection. */
function breakAfter(count: number, part: string, req: IncomingMessage, res: ServerResponse): void {
	res.writeHead(200, { "content-length": String(WEIGHTS.length) });
	res.write(WEIGHTS.subarray(0, count));
	const poll = setInterval(() => {
		if (statSync(part, { throwIfNoEntry: false })?.size !== count) return;
		clearInterval(poll);
		req.socket.destroy();
	}, 20);
	cleanups.push(() => clearInterval(poll));
}

it.each(["refuses", "drops"] as const)("takes every file of a pinned model from the mirror when huggingface.co %s the connection", async (failure) => {
	const cacheDir = tempDir();
	const net = await internet({ "huggingface.co": failure, "sno.ai": serve });
	const dir = await downloadModel(PINNED, { cacheDir });
	// One try at the hub for the first file; the second file asks the mirror first.
	expect(net.connections).toEqual(["huggingface.co:443", "sno.ai:443", "sno.ai:443"]);
	expect(urlAndRange(net.asked)).toEqual([[`${MIRROR_FILES}config.json`, undefined], [`${MIRROR_FILES}onnx/model.onnx`, undefined]]);
	expect(readFileSync(join(dir, "config.json")).equals(CONFIG)).toBe(true);
	expect(readFileSync(join(dir, "onnx/model.onnx")).equals(WEIGHTS)).toBe(true);
	expect(existsSync(join(dir, ".complete"))).toBe(true);
}, 30_000);

it("asks the mirror for both shipped models at their pinned revisions", async () => {
	const net = await internet({ "huggingface.co": "drops", "sno.ai": notFound });
	await expect(ensureModelDownloaded({ cacheDir: tempDir() })).rejects.toThrow();
	await expect(downloadModel(LOCAL_RERANK_MODEL, { cacheDir: tempDir() })).rejects.toThrow();
	expect(net.asked.map((request) => request.url)).toEqual([
		"https://sno.ai/mirror/huggingface.co/tss-deposium/pplx-embed-v1-0.6b-onnx-int8-standard/resolve/a18fdffe7480e6ea5643acb7757142b33838817a/config.json",
		"https://sno.ai/mirror/huggingface.co/sno-lab/multilingual-reranker-small-int8/resolve/ce76796ae42628f54f501271aeac16df8ecc8a6f/config.json",
	]);
}, 60_000);

it("switches to the mirror after one try of 15 seconds when huggingface.co accepts and never answers", async () => {
	const cacheDir = tempDir();
	const net = await internet({ "huggingface.co": () => {}, "sno.ai": serve });
	const started = performance.now();
	const dir = await downloadModel(PINNED, { cacheDir });
	const elapsed = performance.now() - started;
	expect(net.asked.map((request) => request.url)).toEqual([`${HUB_FILES}config.json`, `${MIRROR_FILES}config.json`, `${MIRROR_FILES}onnx/model.onnx`]);
	expect(elapsed).toBeGreaterThanOrEqual(14_900);
	expect(elapsed).toBeLessThan(20_000);
	expect(readFileSync(join(dir, "onnx/model.onnx")).equals(WEIGHTS)).toBe(true);
}, 45_000);

it("continues a pinned file on the same host from the byte already on disk", async () => {
	const cacheDir = tempDir();
	const part = join(cacheDir, SMALL.id, SMALL.revision, "onnx/model.onnx.part");
	let broken = false;
	const net = await internet({
		"huggingface.co": (req, res) => {
			if (!req.url?.endsWith("model.onnx") || broken) { serve(req, res); return; }
			broken = true;
			breakAfter(120_000, part, req, res);
		},
		"sno.ai": serve,
	});
	const dir = await downloadModel(PINNED, { cacheDir });
	expect(urlAndRange(net.asked)).toEqual([
		[`${HUB_FILES}config.json`, undefined], [`${HUB_FILES}onnx/model.onnx`, undefined], [`${HUB_FILES}onnx/model.onnx`, "bytes=120000-"],
	]);
	expect(readFileSync(join(dir, "onnx/model.onnx")).equals(WEIGHTS)).toBe(true);
}, 30_000);

it("continues a file on the mirror from the byte huggingface.co stopped at", async () => {
	const cacheDir = tempDir();
	const part = join(cacheDir, SMALL.id, SMALL.revision, "onnx/model.onnx.part");
	let broken = false;
	const net = await internet({
		"huggingface.co": (req, res) => {
			if (!req.url?.endsWith("model.onnx")) { serve(req, res); return; }
			// After the break the hub drops every request for the file.
			if (broken) { req.socket.destroy(); return; }
			broken = true;
			breakAfter(120_000, part, req, res);
		},
		"sno.ai": serve,
	});
	const dir = await downloadModel(PINNED, { cacheDir });
	expect(urlAndRange(net.asked)).toEqual([
		[`${HUB_FILES}config.json`, undefined], [`${HUB_FILES}onnx/model.onnx`, undefined], [`${HUB_FILES}onnx/model.onnx`, "bytes=120000-"],
		[`${MIRROR_FILES}onnx/model.onnx`, "bytes=120000-"],
	]);
	expect(readFileSync(join(dir, "onnx/model.onnx")).equals(WEIGHTS)).toBe(true);
}, 30_000);

it("waits for an office proxy that scans a whole model file before it passes anything on", async () => {
	const cacheDir = tempDir();
	const scanned = (req: IncomingMessage, res: ServerResponse): void => {
		if (!req.url?.endsWith("model.onnx")) { serve(req, res); return; }
		const wait = setTimeout(() => serve(req, res), 40_000);
		cleanups.push(() => clearTimeout(wait));
	};
	const net = await internet({ "huggingface.co": scanned, "sno.ai": scanned });
	const started = performance.now();
	const dir = await downloadModel(PINNED, { cacheDir });
	expect(performance.now() - started).toBeLessThan(120_000);
	expect(net.asked.map((request) => request.url)).toEqual([
		`${HUB_FILES}config.json`, `${HUB_FILES}onnx/model.onnx`, `${MIRROR_FILES}onnx/model.onnx`, `${MIRROR_FILES}onnx/model.onnx`,
	]);
	expect(readFileSync(join(dir, "onnx/model.onnx")).equals(WEIGHTS)).toBe(true);
}, 200_000);

it("takes a pinned file from the mirror when huggingface.co sends a damaged one every time", async () => {
	const cacheDir = tempDir();
	const damaged = Buffer.from(WEIGHTS).fill(0, 1000, 2000);
	const net = await internet({
		"huggingface.co": (req, res) => serveRange(req, res, req.url?.endsWith("model.onnx") ? damaged : body(req.url), []),
		"sno.ai": serve,
	});
	const dir = await downloadModel(PINNED, { cacheDir });
	expect(urlAndRange(net.asked)).toEqual([
		[`${HUB_FILES}config.json`, undefined], [`${HUB_FILES}onnx/model.onnx`, undefined], [`${MIRROR_FILES}onnx/model.onnx`, undefined],
	]);
	expect(readFileSync(join(dir, "onnx/model.onnx")).equals(WEIGHTS)).toBe(true);
}, 30_000);

it.each(["refuses", notFound] as const)("asks huggingface.co again after a damaged file when the mirror has none (%s)", async (mirror) => {
	const cacheDir = tempDir();
	const damaged = Buffer.from(WEIGHTS).fill(0, 1000, 2000);
	let answers = 0;
	await internet({
		"huggingface.co": (req, res) => {
			if (!req.url?.endsWith("model.onnx")) { serve(req, res); return; }
			answers += 1;
			serveRange(req, res, answers === 1 ? damaged : WEIGHTS, []);
		},
		"sno.ai": mirror,
	});
	const dir = await downloadModel(PINNED, { cacheDir });
	expect(answers).toBe(2);
	expect(readFileSync(join(dir, "onnx/model.onnx")).equals(WEIGHTS)).toBe(true);
}, 60_000);

it("throws away a mirror file with a wrong SHA-256 and loads it once more from zero", async () => {
	const cacheDir = tempDir();
	const wrong = Buffer.from(WEIGHTS).fill(0, 1000, 2000);
	let answers = 0;
	const net = await internet({
		"huggingface.co": "drops",
		"sno.ai": (req, res) => {
			if (!req.url?.endsWith("model.onnx")) { serve(req, res); return; }
			answers += 1;
			serveRange(req, res, answers === 1 ? wrong : WEIGHTS, []);
		},
	});
	const dir = await downloadModel(PINNED, { cacheDir });
	expect(urlAndRange(net.asked)).toEqual([
		[`${MIRROR_FILES}config.json`, undefined], [`${MIRROR_FILES}onnx/model.onnx`, undefined], [`${MIRROR_FILES}onnx/model.onnx`, undefined],
	]);
	expect(readFileSync(join(dir, "onnx/model.onnx")).equals(WEIGHTS)).toBe(true);
}, 30_000);

it("keeps the mirror's second download when its SHA-256 is wrong again, as with any other host", async () => {
	const cacheDir = tempDir();
	const corrupt = Buffer.from(WEIGHTS).fill(0, 1000, 2000);
	const net = await internet({
		"huggingface.co": "drops",
		"sno.ai": (req, res) => serveRange(req, res, req.url?.endsWith("model.onnx") ? corrupt : body(req.url), []),
	});
	const dir = await downloadModel(PINNED, { cacheDir });
	expect(net.connections).toEqual(["huggingface.co:443", "sno.ai:443", "sno.ai:443", "sno.ai:443"]);
	expect(readFileSync(join(dir, "onnx/model.onnx")).equals(corrupt)).toBe(true);
	expect(existsSync(join(dir, ".complete"))).toBe(true);
}, 30_000);

it("never keeps a mirror file of the wrong size", async () => {
	const cacheDir = tempDir();
	const tooLong = Buffer.concat([WEIGHTS, Buffer.from("extra")]);
	await internet({
		"huggingface.co": "drops",
		"sno.ai": (req, res) => serveRange(req, res, req.url?.endsWith("model.onnx") ? tooLong : body(req.url), []),
	});
	await expect(downloadModel(PINNED, { cacheDir })).rejects.toThrow(/got 200005 bytes, expected 200000 \(https:\/\/sno\.ai\//);
	const dir = join(cacheDir, SMALL.id, SMALL.revision);
	expect(existsSync(join(dir, "onnx/model.onnx"))).toBe(false);
	expect(existsSync(join(dir, ".complete"))).toBe(false);
}, 45_000);

it("names both hosts and both causes when neither has the file", async () => {
	const net = await internet({ "huggingface.co": "drops", "sno.ai": notFound });
	const error = await downloadModel(PINNED, { cacheDir: tempDir() }).then(() => undefined, (reason: unknown) => reason);
	expect(String(error)).toMatch(/https:\/\/huggingface\.co\/ test-org\/small-model config\.json: .*socket disconnected.* after 1 attempt; https:\/\/sno\.ai\/mirror\/huggingface\.co\/ .*HTTP 404 \(https:\/\/sno\.ai\/mirror\/huggingface\.co\/test-org\/small-model\/resolve\/r1\/config\.json\) after 1 attempt$/);
	expect(net.connections).toEqual(["huggingface.co:443", "sno.ai:443"]);
}, 30_000);

it("uses a mirror the user set alone, even while it fails", async () => {
	const net = await internet({ "mirror.example": unavailable, "huggingface.co": serve, "sno.ai": serve });
	await expect(downloadModel(PINNED, { cacheDir: tempDir(), mirror: "https://mirror.example" })).rejects.toThrow(/HTTP 503 .* after 5 attempts/);
	expect(net.connections).toEqual(Array(5).fill("mirror.example:443"));
}, 30_000);

it("asks nobody for a pinned model while offline", async () => {
	const net = await internet({ "huggingface.co": serve, "sno.ai": serve });
	await expect(downloadModel(PINNED, { cacheDir: tempDir(), offline: true })).rejects.toThrow(/config\.json is not in .* and downloads are off/);
	expect(net.connections).toEqual([]);
}, 30_000);

it("does not take a pinned file from the mirror when huggingface.co answers 404", async () => {
	const net = await internet({ "huggingface.co": notFound, "sno.ai": serve });
	await expect(downloadModel(PINNED, { cacheDir: tempDir() })).rejects.toThrow(/HTTP 404 \(https:\/\/huggingface\.co\/.* after 1 attempt$/);
	expect(net.connections).toEqual(["huggingface.co:443"]);
}, 30_000);

it("asks the mirror for a pinned model only, and never sends it the Hugging Face token", async () => {
	const tree = [{ type: "file", path: "config.json", size: CONFIG.length, lfs: { oid: sha(CONFIG) } },
		{ type: "file", path: "onnx/model_quantized.onnx", size: WEIGHTS.length, lfs: { oid: sha(WEIGHTS) } }];
	const net = await internet({
		"huggingface.co": (req, res) => { if (req.url?.startsWith("/api/models/")) res.end(JSON.stringify(tree)); else unavailable(req, res); },
		"sno.ai": serve,
	});
	const custom = await hubModelSpec("test-org/custom", "r1", "q8", { cacheDir: tempDir() });
	await expect(downloadModel(custom, { cacheDir: tempDir() })).rejects.toThrow(/HTTP 503 .* after 5 attempts/);
	expect(net.connections).toEqual(Array(6).fill("huggingface.co:443"));

	// The same hub failure sends a pinned model to the mirror; the hub got the token, the mirror did not.
	net.asked.length = 0;
	await downloadModel(PINNED, { cacheDir: tempDir() });
	expect(net.asked.map(({ url, auth }) => [url, auth])).toEqual([
		...Array(5).fill([`${HUB_FILES}config.json`, "Bearer hf_test_token"]),
		[`${MIRROR_FILES}config.json`, undefined], [`${MIRROR_FILES}onnx/model.onnx`, undefined],
	]);
}, 30_000);
