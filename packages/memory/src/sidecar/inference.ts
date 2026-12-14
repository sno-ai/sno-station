/** One short-lived ONNX process for the service. The parent owns the idle deadline. */
import { LocalReranker } from "@snoai/embedder";
import { buildProvider } from "../engine/extraction/embedding-provider-factory";
import type { InferenceRequest } from "./inference-client";

let provider: ReturnType<typeof buildProvider>;
let reranker: LocalReranker;
const scoring = new Map<number, AbortController>();

process.on("disconnect", () => process.exit());
process.on("message", async (request: InferenceRequest) => {
	const { id } = request;
	if (request.op === "cancel") {
		scoring.get(id)?.abort();
		return;
	}
	try {
		if (request.op === "init") {
			provider = buildProvider(request.config);
			reranker = new LocalReranker(request.options);
			return;
		}
		let result: number[] | undefined;
		if (request.op === "prepare") {
			await reranker.prepare();
		} else if (request.op === "embed") {
			result = await provider.embed(request.text);
		} else {
			const controller = new AbortController();
			scoring.set(id, controller);
			if (request.reload) await reranker.prepare();
			result = await reranker.score(request.query, request.texts, controller.signal);
		}
		const preparing = request.op === "score" && !request.reload && !result;
		process.send?.({ id, result, preparing });
		// Initial scoring is non-blocking. Keep the download alive until it finishes.
		if (preparing) {
			process.send?.({ id, prepared: await reranker.prepare() });
		}
	} catch (error) {
		if (request.op === "init") throw error;
		process.send?.({ id, error: String(error) });
	} finally {
		scoring.delete(id);
	}
});
