import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const modules = join(root, "node_modules");
const { platform, arch } = process;
const intelMac = platform === "darwin" && arch === "x64";

// Never search parent node_modules or follow links into another installation.
function matches(name, versions) {
	const dir = join(modules, name);
	if (!existsSync(dir) || realpathSync(dir) !== dir) return false;
	const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
	return pkg.name === name && versions.includes(pkg.version);
}

function remove(path) {
	try {
		if (existsSync(path) && realpathSync(path) === path) rmSync(path, { recursive: true });
	} catch (error) {
		console.warn(`Skipping optional cleanup of ${path}: ${error.message}`);
	}
}

function trimOnnx() {
	// Both Node entries bundle the web backend in these Transformers releases.
	if (!matches("@huggingface/transformers", ["4.3.0", "4.3.2"])) return;
	if (!intelMac && matches("onnxruntime-web", ["1.31.0-dev.20260914-8d85527a0"])) {
		const web = join(modules, "onnxruntime-web");
		if (existsSync(join(web, "dist/ort-wasm-simd-threaded.wasm"))) {
			remove(join(web, "dist"));
			remove(join(web, "lib"));
		}
	}
	if (!matches("onnxruntime-node", ["1.30.0"])) return;
	const bin = join(modules, "onnxruntime-node/bin/napi-v6");
	// 1.30.0 ships no darwin/x64 binding. Identify each foreign build by its own binding.
	for (const target of ["linux/x64", "linux/arm64", "darwin/arm64", "win32/x64", "win32/arm64"]) {
		const dir = join(bin, target);
		if (target !== `${platform}/${arch}` && existsSync(join(dir, "onnxruntime_binding.node"))) remove(dir);
	}
}

function trimSqlite(name) {
	if (!matches(name, ["13.0.3"])) return;
	const dir = join(modules, name);
	// Match lib/binding.js, including its separate Linux musl builds.
	const os = platform === "linux" && !process.report.getReport().header.glibcVersionRuntime
		? "linuxmusl" : platform;
	const keep = `${os}-${arch}.node`;
	if (!existsSync(join(dir, "prebuilds", keep))) return;
	for (const target of ["linux", "linuxmusl", "darwin", "win32"]) {
		for (const cpu of ["arm64", "x64"]) {
			const file = `${target}-${cpu}.node`;
			if (file !== keep) remove(join(dir, "prebuilds", file));
		}
	}
	remove(join(dir, "deps/sqlite3"));
	remove(join(dir, "src"));
}

function main() {
	const { npm_config_global, npm_config_global_prefix } = process.env;
	if (npm_config_global !== "true" || !npm_config_global_prefix) return;
	if (!["linux", "darwin"].includes(platform) || !["x64", "arm64"].includes(arch)) return;
	const globalModules = realpathSync(join(npm_config_global_prefix, "lib/node_modules"));
	if (root !== join(globalModules, "@snoai/memory") || realpathSync(modules) !== modules) return;
	trimOnnx();
	trimSqlite("better-sqlite3");
	trimSqlite("better-sqlite3-multiple-ciphers");
}

try {
	main();
} catch (error) {
	console.warn(`Skipping optional memory dependency cleanup: ${error.message}`);
}
