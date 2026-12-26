import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The cleanup after an install knows the file layout of exactly these versions. When a dependency moves on, look at
// its new layout and add the version, or the 450 MB of files for other systems stay on every computer again.
describe("cleanup of files for other systems", () => {
	const root = join(import.meta.dirname, "../../../..");
	const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
	const script = readFileSync(join(root, "packages/memory/scripts/trim-dependencies.mjs"), "utf8");
	it.each([
		"@huggingface/transformers",
		"onnxruntime-node",
		"onnxruntime-web",
		"better-sqlite3",
		"better-sqlite3-multiple-ciphers",
	])("knows the installed version of %s", (name) => {
		expect(script).toContain(`"${lock.packages[`node_modules/${name}`].version}"`);
	});
});
