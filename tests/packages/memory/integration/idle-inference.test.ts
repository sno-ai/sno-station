/** Exercise the installed inference process with real models and an accelerated idle clock. */
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { InferenceClient } from "../../../../packages/memory/src/sidecar/inference-client";
import { Embedder, rerankerOptions } from "../../../../packages/memory/src/engine/extraction/embedding-provider-client";

it("shares one inference process, releases it while clients live and scores the first request after idle", async () => {
	const config = { cacheDir: join(homedir(), ".cache/sno-station/models"), offline: true };
	const inference = new InferenceClient(config, rerankerOptions(config));
	const first = new Embedder(config, "", inference);
	const second = new Embedder(config, "", inference);
	const children = () => process.getActiveResourcesInfo().filter(resource => resource === "ProcessWrap").length;
	const before = children();
	const query = "Where does Nate live?";
	const texts = ["Nate lives in Berlin.", "Joanna likes tea."];
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		await Promise.all([first.warmup(), second.warmup()]);
		expect(children()).toBe(before + 1);
		const tokens = first.countTokens(query);
		const vector = await first.embed(query);
		expect(await first.scoreRelevance("warmup", ["warmup"])).toBeUndefined();
		// The background model load must finish before the idle clock starts.
		await vi.waitFor(() => {
			vi.advanceTimersByTime(600_000);
			expect(children()).toBe(before);
		}, { timeout: 15_000 });
		expect(second.countTokens(query)).toBe(tokens);
		await second.resumeRanking();
		const scores = await first.scoreRelevance(query, texts);
		expect(scores?.[0]).toBeGreaterThan(scores?.[1] ?? Infinity);
		vi.advanceTimersByTime(600_000);
		await vi.waitFor(() => expect(children()).toBe(before), { timeout: 5000 });
		const pending = second.embed(query);
		const ranking = first.scoreRelevance(query, texts);
		vi.advanceTimersByTime(10 * 60_000);
		expect(await pending).toEqual(vector);
		expect(await ranking).toEqual(scores);
		const controller = new AbortController();
		const cancelled = second.scoreRelevance(query, Array(32).fill(texts[0]), controller.signal);
		controller.abort();
		expect(await cancelled).toBeUndefined();
		await first.dispose();
		expect(await second.scoreRelevance(query, texts)).toEqual(scores);
	} finally {
		await Promise.all([first.dispose(), second.dispose()]);
		await inference.close();
		vi.useRealTimers();
	}
}, 60_000);
