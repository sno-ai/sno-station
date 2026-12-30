import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import {
	CODING_SKIN_HOOKS,
	CODING_SKIN_MODEL_COMMANDS,
	codingSkinHookCommand,
	isCodingSkinHookCommand,
	snoProgramPath,
	continuityBriefPath,
} from "@snoai/memory/coding-skin";
import { APP_NAME } from "./constants.js";
import { MESSAGES } from "./messages.js";

const CODEX_HOOKS = {
	...CODING_SKIN_HOOKS,
	PreCompact: { eventName: "pre_compact", subcommand: "pre-compact", timeout: 5 },
	PostCompact: { eventName: "post_compact", subcommand: "post-compact", timeout: CODING_SKIN_HOOKS.SessionStart.timeout },
	PermissionRequest: { eventName: "permission_request", subcommand: "permission-request", timeout: 5 },
	Interrupt: { eventName: "interrupt", subcommand: "interrupt", timeout: 3 },
} as const;
type CodexHookName = keyof typeof CODEX_HOOKS;

interface HookCommand {
	type: "command";
	command: string;
	timeout: number;
}

// Codex also accepts "mcp_tool", "prompt" and "agent" hooks, which have no command, and a group without hooks.
interface HookGroup {
	matcher?: string;
	hooks?: Array<HookCommand | { command?: undefined }>;
}

interface HooksFile {
	hooks: Partial<Record<CodexHookName, HookGroup[]>> & Record<string, HookGroup[] | undefined>;
}

export interface InstallOptions {
	codexHome: string;
	programPath: string;
	dryRun?: boolean;
	writeOutput: (line: string) => void;
}

function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value && typeof value === "object") {
		return `{${Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
			.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

export function computeTrustHash(value: unknown): string {
	return `sha256:${createHash("sha256").update(canonical(value)).digest("hex")}`;
}

// A hook written by this installer, or by the earlier one that ran `<mem-codex program> <event>`
// (replaced in place so the event is never hooked twice).
export function isOwnedHookCommand(command: string | undefined, subcommand: string): boolean {
	if (command === undefined) return false;
	if (isCodingSkinHookCommand(command, subcommand, "codex")) return true;
	const suffix = ` ${subcommand}`;
	const trimmed = command.trim();
	if (!trimmed.endsWith(suffix)) return false;
	const encodedProgram = trimmed.slice(0, -suffix.length);
	const program = encodedProgram.startsWith("'") && encodedProgram.endsWith("'")
		? encodedProgram.slice(1, -1).replaceAll("'\\''", "'")
		: encodedProgram;
	return program === APP_NAME || program.endsWith(`/${APP_NAME}`) || program.includes("/mem-codex/");
}

function isHookGroup(value: unknown): boolean {
	if (!value || typeof value !== "object") return false;
	if (!("hooks" in value)) return true;
	return Array.isArray(value.hooks) && value.hooks.every(hook =>
		hook && typeof hook === "object" && (!("command" in hook) || typeof hook.command === "string"));
}

function parseHooks(value: unknown): HooksFile | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	if (!("hooks" in value)) return { ...value, hooks: {} };
	const hooks = value.hooks;
	if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return undefined;
	for (const event of Object.keys(CODEX_HOOKS) as CodexHookName[]) {
		const groups = (hooks as Record<string, unknown>)[event];
		if (groups === undefined) continue;
		if (!Array.isArray(groups) || !groups.every(isHookGroup)) return undefined;
	}
	return value as HooksFile;
}

async function readHooks(path: string): Promise<HooksFile> {
	try {
		const parsed = parseHooks(JSON.parse(await readFile(path, "utf8")));
		if (!parsed) throw new SyntaxError(`Invalid hooks configuration: ${path}`);
		return parsed;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return { hooks: {} };
		throw error;
	}
}

function trustKey(path: string, event: CodexHookName, groupIndex: number, hookIndex: number): string {
	const details = CODEX_HOOKS[event];
	return `${path}:${details.eventName}:${groupIndex}:${hookIndex}`;
}

function trustSection(path: string, event: CodexHookName, groupIndex: number, hookIndex: number, hook: HookCommand): string {
	const details = CODEX_HOOKS[event];
	const key = trustKey(path, event, groupIndex, hookIndex);
	const hash = computeTrustHash({
		event_name: details.eventName,
		hooks: [{ ...hook, async: false }],
	});
	return `[hooks.state.${JSON.stringify(key)}]\nenabled = true\ntrusted_hash = ${JSON.stringify(hash)}\n`;
}

function stripTrustSections(text: string, keys: string[]): string {
	let stripped = text;
	for (const key of keys) {
		const header = `[hooks.state.${JSON.stringify(key)}]`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const pattern = new RegExp(`(?:^|\\n)${header}\\n(?:[^\\[]*(?=\\n\\[|$))`, "g");
		stripped = stripped.replace(pattern, "\n");
	}
	return stripped.trimEnd();
}

const SANDBOX_TABLE = "[sandbox_workspace_write]";
// TOML allows spaces inside the brackets and a trailing comment on a table header.
const SANDBOX_HEADER = /^\s*\[\s*sandbox_workspace_write\s*\]\s*(?:#.*)?$/;

// The task brief lives outside the workspace; its one directory becomes a writable root so keeping the brief asks for
// no approval. An existing table and array are extended in place, because a second table header is invalid TOML.
export function withBriefRoot(config: string, directory: string): string {
	const entry = JSON.stringify(directory);
	const lines = config.split("\n");
	const header = lines.findIndex(line => SANDBOX_HEADER.test(line));
	if (header < 0) {
		if (/^\s*sandbox_workspace_write\s*[.=]/m.test(config)) throw new Error("sandbox_workspace_write is set without its table header");
		return `${config.trimEnd()}${config.trim() ? "\n\n" : ""}${SANDBOX_TABLE}\nwritable_roots = [${entry}]`;
	}
	const next = lines.findIndex((line, index) => index > header && /^\s*\[/.test(line));
	const end = next < 0 ? lines.length : next;
	const key = lines.findIndex((line, index) => index > header && index < end && /^\s*writable_roots\s*=/.test(line));
	if (key < 0) lines.splice(header + 1, 0, `writable_roots = [${entry}]`);
	else if (!lines.slice(key, end).join("\n").split("]")[0]?.includes(entry)) lines[key] = (lines[key] ?? "").replace("[", `[${entry}, `);
	return lines.join("\n");
}

export function withoutBriefRoot(config: string, directory: string): string {
	const entry = JSON.stringify(directory);
	return config.replace(`${entry}, `, "").replace(`, ${entry}`, "").replace(`[${entry}]`, "[]")
		.replace(/^writable_roots = \[\]\n?/m, "").replace(/(^|\n)\[sandbox_workspace_write\]\n*(?=\n\[|$)/, "$1").trimEnd();
}

// Codex caps a SessionEnd hook at 3 seconds and prints a clamping warning in every session that asks for more.
export function codexHookTimeout(event: CodexHookName): number {
	return event === "SessionEnd" ? Math.min(CODEX_HOOKS[event].timeout, 3) : CODEX_HOOKS[event].timeout;
}

function rules(programPath: string): string {
	return CODING_SKIN_MODEL_COMMANDS.map(command =>
		`prefix_rule(pattern=[${JSON.stringify(programPath)}, "memory", ${JSON.stringify(command)}], decision="allow")`)
		.join("\n") + "\n";
}

async function skillText(): Promise<string> {
	return readFile(new URL("../skills/sno-mem-codex/SKILL.md", import.meta.url), "utf8");
}

// Removes the hooks, trust entries, rules and skill installCodex wrote. An emptied group stays as a placeholder while
// a later group follows, so every foreign hook keeps the position its trust entry names.
export async function uninstallCodex(options: { codexHome: string; writeOutput: (line: string) => void }): Promise<void> {
	const hooksPath = join(options.codexHome, "hooks.json");
	const configPath = join(options.codexHome, "config.toml");
	const hooks = await readHooks(hooksPath);
	const before = JSON.stringify(hooks);
	const ownedTrustKeys: string[] = [];
	// A user hook after a removed Sno hook in the same group moves down; its trust entry moves with it.
	const moved: Array<[string, string]> = [];
	for (const event of Object.keys(CODEX_HOOKS) as CodexHookName[]) {
		const groups = hooks.hooks[event];
		if (!groups) continue;
		for (const [groupIndex, group] of groups.entries()) {
			if (!group.hooks) continue;
			let removed = 0;
			group.hooks = group.hooks.filter((current, hookIndex) => {
				if (!isOwnedHookCommand(current.command, CODEX_HOOKS[event].subcommand)) {
					if (removed) moved.push([trustKey(hooksPath, event, groupIndex, hookIndex), trustKey(hooksPath, event, groupIndex, hookIndex - removed)]);
					return true;
				}
				ownedTrustKeys.push(trustKey(hooksPath, event, groupIndex, hookIndex));
				removed += 1;
				return false;
			});
		}
		while (groups.length && groups[groups.length - 1]?.hooks?.length === 0) groups.pop();
		if (groups.length === 0) delete hooks.hooks[event];
	}
	if (JSON.stringify(hooks) !== before) await writeFile(hooksPath, `${JSON.stringify(hooks, null, 2)}\n`, { mode: 0o600 });
	const config = await readFile(configPath, "utf8").catch(error => {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	});
	if (config !== undefined) {
		// Moves only go down and run in increasing order, so a renamed entry is never renamed again.
		const stripped = withoutBriefRoot(moved.reduce((text, [from, to]) =>
			text.replace(`[hooks.state.${JSON.stringify(from)}]`, `[hooks.state.${JSON.stringify(to)}]`),
		stripTrustSections(config, ownedTrustKeys)), dirname(continuityBriefPath("session")));
		if (stripped !== config.trimEnd()) await writeFile(configPath, stripped ? `${stripped}\n` : "", { mode: 0o600 });
	}
	await rm(join(options.codexHome, "rules", "sno-mem-codex.rules"), { force: true });
	await rm(join(options.codexHome, "skills", "sno-mem-codex"), { recursive: true, force: true });
	options.writeOutput(MESSAGES.uninstallComplete);
}

export async function installCodex(options: InstallOptions): Promise<void> {
	if (!isAbsolute(options.codexHome) || !isAbsolute(options.programPath)) {
		throw new Error("codex home and program path must be absolute");
	}
	const hooksPath = join(options.codexHome, "hooks.json");
	const configPath = join(options.codexHome, "config.toml");
	const rulesPath = join(options.codexHome, "rules", "sno-mem-codex.rules");
	const skillPath = join(options.codexHome, "skills", "sno-mem-codex", "SKILL.md");
	const programPath = snoProgramPath(options.programPath);
	const hooks = await readHooks(hooksPath);
	const trust: string[] = [];
	const ownedTrustKeys: string[] = [];
	for (const event of Object.keys(CODEX_HOOKS) as CodexHookName[]) {
		const details = CODEX_HOOKS[event];
		const currentGroups = hooks.hooks[event] ?? [];
		const hook: HookCommand = {
			type: "command",
			command: codingSkinHookCommand(programPath, details.subcommand, "codex"),
			timeout: codexHookTimeout(event),
		};
		let installed = false;
		for (const [groupIndex, group] of currentGroups.entries()) {
			if (!group.hooks) continue;
			const lastForeign = group.hooks.findLastIndex(current => !isOwnedHookCommand(current.command, details.subcommand));
			group.hooks = group.hooks.flatMap((current, hookIndex) => {
				if (!isOwnedHookCommand(current.command, details.subcommand)) return [current];
				ownedTrustKeys.push(trustKey(hooksPath, event, groupIndex, hookIndex));
				// A second copy is dropped unless a foreign hook follows it; an emptied group stays, so every
				// foreign hook keeps the position Codex trusts.
				if (installed && hookIndex > lastForeign) return [];
				installed = true;
				trust.push(trustSection(hooksPath, event, groupIndex, hookIndex, hook));
				return [hook];
			});
		}
		if (!installed) {
			ownedTrustKeys.push(trustKey(hooksPath, event, currentGroups.length, 0));
			trust.push(trustSection(hooksPath, event, currentGroups.length, 0, hook));
			currentGroups.push({ hooks: [hook] });
		}
		hooks.hooks[event] = currentGroups;
	}
	const currentConfig = await readFile(configPath, "utf8").catch(error => {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
		throw error;
	});
	const briefs = dirname(continuityBriefPath("session"));
	let preservedConfig = stripTrustSections(currentConfig, ownedTrustKeys);
	try { preservedConfig = withBriefRoot(preservedConfig, briefs); }
	catch (error) {
		options.writeOutput(`add task brief writable root ${briefs} to ${configPath}: ${String(error)}; Codex will ask before editing the brief`);
	}
	const writes = [
		{ path: hooksPath, content: `${JSON.stringify(hooks, null, 2)}\n` },
		{ path: configPath, content: `${preservedConfig}${preservedConfig ? "\n\n" : ""}${trust.join("\n")}` },
		{ path: rulesPath, content: rules(programPath) },
		{ path: skillPath, content: await skillText() },
	];
	for (const write of writes) {
		if (options.dryRun) {
			options.writeOutput(`${MESSAGES.dryRunPrefix} ${write.path}`);
			continue;
		}
		await mkdir(dirname(write.path), { recursive: true, mode: 0o700 });
		await writeFile(write.path, write.content, { mode: 0o600 });
	}
	if (!options.dryRun) {
		await mkdir(briefs, { recursive: true, mode: 0o700 });
		options.writeOutput(MESSAGES.installComplete);
	}
}
