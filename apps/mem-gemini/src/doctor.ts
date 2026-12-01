import { readFile, stat } from "node:fs/promises";
import { CODING_SKIN_AGY_HOOKS, CODING_SKIN_GEMINI_CLI_HOOKS, isCodingSkinHookCommand } from "@snoai/memory/coding-skin";
import { z } from "zod";
import type { Runtime } from "./conversation.js";
import { AGY_GROUP, isOwnedPermissionRule, paths, readAgyHooks, readAgySettings, readGeminiSettings } from "./install.js";
import { connectMemory, isDegradedConnection } from "./memory-client.js";
import { sidecarDiscoveryPath } from "./paths.js";
import { manualScope, workspaceRoot } from "./scope.js";

const discoverySchema = z.object({ pid: z.number().int().positive(), port: z.number().int().positive(), token: z.string() });

export async function sidecarStatus(): Promise<"healthy" | "unhealthy" | "unavailable"> {
	try {
		const discovery = discoverySchema.parse(JSON.parse(await readFile(sidecarDiscoveryPath(), "utf8")));
		const response = await fetch(`http://127.0.0.1:${discovery.port}/healthz`, { signal: AbortSignal.timeout(5_000) });
		const body: unknown = await response.json();
		return response.ok && body && typeof body === "object" && "status" in body && body.status === "ok"
			? "healthy" : "unhealthy";
	} catch {
		return "unavailable";
	}
}

const commandSchema = z.looseObject({ command: z.string() });

/** `<runtime>.<event>=present|absent|unparsable` for each event of each installed runtime. */
async function hookStates(geminiHome: string, runtime: Runtime): Promise<string[]> {
	if (runtime === "agy") {
		const hooks = await readAgyHooks(geminiHome).catch(() => undefined);
		const group = z.record(z.string(), z.array(z.unknown())).safeParse(hooks?.[AGY_GROUP]);
		return Object.entries(CODING_SKIN_AGY_HOOKS).map(([event, { subcommand }]) => {
			if (hooks === undefined) return `agy.${event}=unparsable`;
			const present = group.success && (group.data[event] ?? []).some(entry => {
				const parsed = commandSchema.safeParse(entry);
				return parsed.success && isCodingSkinHookCommand(parsed.data.command, subcommand, "gemini");
			});
			return `agy.${event}=${present ? "present" : "absent"}`;
		});
	}
	const settings = await readGeminiSettings(geminiHome).catch(() => undefined);
	return Object.entries(CODING_SKIN_GEMINI_CLI_HOOKS).map(([event, { subcommand }]) => {
		if (settings === undefined) return `gemini.${event}=unparsable`;
		const present = (settings?.hooks?.[event] ?? []).some(group => (group.hooks ?? [])
			.some(entry => entry.command !== undefined && isCodingSkinHookCommand(entry.command, subcommand, "gemini")));
		return `gemini.${event}=${present ? "present" : "absent"}`;
	});
}

async function permissionState(geminiHome: string, runtime: Runtime): Promise<"present" | "absent" | "unparsable"> {
	if (runtime === "agy") {
		const settings = await readAgySettings(geminiHome).catch(() => undefined);
		if (settings === undefined) return "unparsable";
		return settings?.permissions?.allow?.some(isOwnedPermissionRule) ? "present" : "absent";
	}
	return await stat(paths(geminiHome).geminiPolicy).then(() => "present" as const, () => "absent" as const);
}

export async function doctor(geminiHome: string, runtimes: readonly Runtime[]): Promise<string[]> {
	const hooks = (await Promise.all(runtimes.map(runtime => hookStates(geminiHome, runtime)))).flat();
	const permissions = await Promise.all(runtimes.map(runtime => permissionState(geminiHome, runtime)));
	const permission = permissions.includes("unparsable") ? "unparsable" : permissions.includes("absent") ? "absent" : "present";
	const lines = [
		`sidecar: ${await sidecarStatus()}`,
		`hooks: ${runtimes.length > 0 ? hooks.join(" ") : "absent (neither agy nor gemini is on PATH)"}`,
		`permission rule: ${permission}`,
	];
	try {
		const client = await connectMemory();
		if (isDegradedConnection(client)) lines.push(`precision: ${client.error ?? client.reason}`);
		else {
			const inspected = await client.inspect({ op: "precision" }, manualScope(await workspaceRoot(process.cwd())));
			if (inspected.degraded) lines.push(`precision: ${inspected.error ?? inspected.reason}`);
			else if (inspected.result.op === "precision") lines.push(...inspected.result.lines);
		}
	} catch (error) { lines.push(`precision: ${String(error)}`); }
	return lines;
}
