import { createRequire, registerHooks } from "node:module";

export async function loadTransformers(): Promise<typeof import("@huggingface/transformers")> {
	if (process.platform !== "darwin" || process.arch !== "x64") return import("@huggingface/transformers");

	// Transformers 4.3 requires the native binding even before selecting a device.
	// Its own web dependency registers "cpu" in Node and resolves its WASM files locally.
	const entry = import.meta.resolve("@huggingface/transformers");
	const require = createRequire(entry);
	const ort: typeof import("onnxruntime-web") = require("onnxruntime-web");
	// Keep the runtime's local defaults instead of letting Transformers set CDN URLs.
	ort.env.wasm.wasmPaths = {};
	const hooks = registerHooks({
		resolve(specifier, context, next) {
			return next(context.parentURL === entry && specifier === "onnxruntime-node" ? "onnxruntime-web" : specifier, context);
		},
	});
	try {
		return await import("@huggingface/transformers");
	} finally {
		hooks.deregister();
	}
}
