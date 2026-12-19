import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
	CODING_SKIN_AGY_HOOKS,
	CODING_SKIN_GEMINI_CLI_HOOKS,
	codingSkinHookCommand,
	isCodingSkinHookCommand,
	shellQuote,
} from "@snoai/memory/coding-skin";
import { z } from "zod";
import { APP_NAME } from "./constants.js";
import type { Runtime } from "./conversation.js";

// Every file below is shared with other writers (Orca, Reach, rem-reflect, the user). Schemas are loose at every level,
// and only our own group, handlers, rules and keys are written; everything else keeps its content and order.
const looseRecord = z.record(z.string(), z.unknown());
const commandEntry = z.looseObject({ command: z.string().optional() });
const geminiGroup = z.looseObject({ hooks: z.array(commandEntry).optional() });
const geminiSettingsSchema = z.looseObject({
	hooks: z.record(z.string(), z.array(geminiGroup)).optional(),
	context: z.looseObject({ includeDirectories: z.array(z.string()).optional() }).optional(),
});
type GeminiSettings = z.infer<typeof geminiSettingsSchema>;
const agySettingsSchema = z.looseObject({
	permissions: z.looseObject({ allow: z.array(z.string()).optional() }).optional(),
	statusLine: z.unknown().optional(),
});
type AgySettings = z.infer<typeof agySettingsSchema>;
type AgyHooks = z.infer<typeof looseRecord>;

/** Our group in agy's `config/hooks.json`. */
export const AGY_GROUP = "sno-memory";

export interface InstallOptions {
	geminiHome: string;
	programPath: string;
	/** The runtimes on PATH; each gets its own hooks. */
	runtimes: readonly Runtime[];
	dryRun?: boolean;
	writeOutput: (line: string) => void;
}

type Output = Pick<InstallOptions, "dryRun" | "writeOutput">;

export const paths = (geminiHome: string) => ({
	agyHooks: join(geminiHome, "config", "hooks.json"),
	agySettings: join(geminiHome, "antigravity-cli", "settings.json"),
	geminiSettings: join(geminiHome, "settings.json"),
	geminiPolicy: join(geminiHome, "policies", "sno.toml"),
	skills: join(geminiHome, "skills"),
	// Reach keeps a seat's cards here; the seat reads them with shell commands.
	reachRoot: process.env["SNO_REACH_ROOT"] || join(homedir(), ".local", "state", "sno-reach"),
	// sno installs Reach's program and its guide for agents here (no setting moves it).
	reachProgram: join(homedir(), ".local", "lib", "sno-reach"),
	skill: join(geminiHome, "skills", APP_NAME, "SKILL.md"),
});

export function statusLineCommand(programPath: string): string {
	return `${shellQuote(programPath)} memory status-line --harness gemini`;
}

export function isOwnedStatusLine(value: unknown): boolean {
	const command = z.looseObject({ command: z.string() }).safeParse(value);
	return command.success && command.data.command.trim().endsWith(" memory status-line --harness gemini");
}

/** `command(<abs path to sno>)` and `command(sno)`: agy matches command prefixes word by word. */
export function isOwnedPermissionRule(rule: string): boolean {
	return rule === "command(sno)" || rule.startsWith("command(/") && rule.endsWith(")") && basename(rule.slice(8, -1)) === "sno";
}

/** Reads a JSON file: null when absent, undefined when it cannot be parsed (left untouched). */
export async function readJson<T>(path: string, schema: z.ZodType<T>): Promise<T | null | undefined> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		throw error;
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	// The parsed value, not the schema's output: a parse moves declared keys first, and the file keeps its key order.
	return schema.safeParse(value).success ? value as T : undefined;
}

export const readAgyHooks = (geminiHome: string) => readJson(paths(geminiHome).agyHooks, looseRecord);
export const readAgySettings = (geminiHome: string) => readJson(paths(geminiHome).agySettings, agySettingsSchema);
export const readGeminiSettings = (geminiHome: string) => readJson(paths(geminiHome).geminiSettings, geminiSettingsSchema);

/** Replaces our group whole (or removes it); every other group keeps its content and position. */
export function updateAgyHooks(file: AgyHooks, programPath: string | undefined): AgyHooks {
	const updated = { ...file };
	if (programPath === undefined) delete updated[AGY_GROUP];
	else {
		updated[AGY_GROUP] = Object.fromEntries(Object.entries(CODING_SKIN_AGY_HOOKS).map(([event, { subcommand, timeout }]) =>
			[event, [{ type: "command", command: codingSkinHookCommand(programPath, subcommand, "gemini"), timeout }]]));
	}
	return updated;
}

/** Our permission rules and status line; a status line another tool set is reported and kept. */
export function updateAgySettings(settings: AgySettings, programPath: string | undefined, skill: string, output: Output): AgySettings {
	const readSkill = `read_file(${skill})`;
	const allow = (settings.permissions?.allow ?? []).filter(rule => !isOwnedPermissionRule(rule) && rule !== readSkill);
	if (programPath !== undefined) allow.push(`command(${programPath})`, "command(sno)", readSkill);
	const updated: AgySettings = { ...settings };
	const permissions = withList({ ...settings.permissions }, "allow", allow);
	if (Object.keys(permissions).length > 0) updated.permissions = permissions;
	else delete updated.permissions;
	const foreign = settings.statusLine !== undefined && !isOwnedStatusLine(settings.statusLine);
	if (foreign) {
		if (programPath !== undefined) output.writeOutput("Antigravity CLI already has a status line from another tool; Sno's status line was not added");
	} else if (programPath === undefined) delete updated.statusLine;
	else updated.statusLine = { type: "command", command: statusLineCommand(programPath) };
	return updated;
}

/** Replaces our handler of each event in place, appends it in a new group when missing, keeps every other handler. */
export function updateGeminiSettings(settings: GeminiSettings, programPath: string | undefined, directories: readonly string[]): GeminiSettings {
	const hooks = { ...settings.hooks };
	for (const [event, { subcommand, timeout }] of Object.entries(CODING_SKIN_GEMINI_CLI_HOOKS)) {
		const owned = (entry: z.infer<typeof commandEntry>): boolean =>
			entry.command !== undefined && isCodingSkinHookCommand(entry.command, subcommand, "gemini");
		const handler = programPath === undefined ? undefined
			: { type: "command", command: codingSkinHookCommand(programPath, subcommand, "gemini"), timeout, name: `sno-memory-${subcommand}` };
		let placed = false;
		const groups = (hooks[event] ?? []).flatMap(group => {
			if (!group.hooks?.some(owned)) return [group];
			const handlers = group.hooks.flatMap(entry => {
				if (!owned(entry)) return [entry];
				if (placed || !handler) return [];
				placed = true;
				return [handler];
			});
			return handlers.length > 0 ? [{ ...group, hooks: handlers }] : [];
		});
		if (handler && !placed) groups.push({ hooks: [handler] });
		if (groups.length > 0) hooks[event] = groups;
		else delete hooks[event];
	}
	// Gemini CLI refuses to read a skill outside its workspace unless the folder is listed here, and turns an allowed
	// shell command into a question (or a refusal in print mode) when an argument names a path outside it, such as a
	// Reach card a seat is asked to read or the Reach guide it looks up.
	const includeDirectories = (settings.context?.includeDirectories ?? []).filter(directory => !directories.includes(directory));
	if (programPath !== undefined) includeDirectories.push(...directories);
	// Keys keep their place in the file; a list or object left empty by an uninstall is removed.
	const updated: GeminiSettings = { ...settings };
	if (Object.keys(hooks).length > 0) updated.hooks = hooks;
	else delete updated.hooks;
	const context = withList({ ...settings.context }, "includeDirectories", includeDirectories);
	if (Object.keys(context).length > 0) updated.context = context;
	else delete updated.context;
	return updated;
}

/** Sets `key` to the list, or removes the key when the list is empty. */
function withList<T extends object>(value: T, key: string, list: string[]): T {
	if (list.length > 0) Object.assign(value, { [key]: list });
	else Reflect.deleteProperty(value, key);
	return value;
}

/**
 * Gemini CLI asks before every shell command; a user policy file lets `sno` run without asking. Gemini CLI itself
 * requires a space or quote after a prefix (COMMAND_PREFIX_BOUNDARY in 0.71.1), so the prefixes carry none.
 */
export function geminiPolicy(programPath: string): string {
	const prefixes = ["sno", programPath].map(prefix => JSON.stringify(prefix)).join(", ");
	return `# Written by sno setup: Gemini CLI runs sno without asking.\n[[rule]]\ntoolName = "run_shell_command"\ncommandPrefix = [${prefixes}]\ndecision = "allow"\npriority = 100\n`;
}

/** Writes one config file through `update`; an unparsable file is reported and left as it is, an absent one is created only when installing. */
async function rewrite<T>(path: string, current: T | null | undefined, update: (value: T) => T, empty: T, installing: boolean, output: Output): Promise<boolean> {
	if (current === undefined) {
		output.writeOutput(`${basename(path)} parse error; left unchanged: ${path}`);
		return false;
	}
	if (current === null && !installing) return true;
	if (output.dryRun) output.writeOutput(`would write ${path}`);
	else {
		await mkdir(dirname(path), { recursive: true, mode: 0o700 });
		await writeFile(path, `${JSON.stringify(update(current ?? empty), null, 2)}\n`, { mode: 0o600 });
	}
	return true;
}

/** Writes (programPath set) or removes (undefined) our entries for one runtime; false when a file could not be parsed. */
async function apply(geminiHome: string, runtime: Runtime, programPath: string | undefined, output: Output): Promise<boolean> {
	const files = paths(geminiHome);
	const installing = programPath !== undefined;
	if (runtime === "agy") {
		const hooks = await rewrite(files.agyHooks, await readAgyHooks(geminiHome), value => updateAgyHooks(value, programPath), {}, installing, output);
		const settings = await rewrite(files.agySettings, await readAgySettings(geminiHome),
			value => updateAgySettings(value, programPath, files.skill, output), {}, installing, output);
		return hooks && settings;
	}
	const directories = [files.skills, files.reachRoot, files.reachProgram];
	// Gemini refuses to start when an included folder is missing, even before onboarding creates a seat.
	if (installing && !output.dryRun) {
		for (const directory of directories) await mkdir(directory, { recursive: true, mode: 0o700 });
	}
	const settings = await rewrite(files.geminiSettings, await readGeminiSettings(geminiHome),
		value => updateGeminiSettings(value, programPath, directories), {}, installing, output);
	if (output.dryRun) output.writeOutput(`would ${installing ? "write" : "remove"} ${files.geminiPolicy}`);
	else if (programPath === undefined) await rm(files.geminiPolicy, { force: true });
	else {
		await mkdir(dirname(files.geminiPolicy), { recursive: true, mode: 0o700 });
		await writeFile(files.geminiPolicy, geminiPolicy(programPath), { mode: 0o600 });
	}
	return settings;
}

const INCOMPLETE = "Gemini configuration not fully updated: a file above could not be parsed and was left unchanged";

export async function installGemini(options: InstallOptions): Promise<void> {
	if (options.runtimes.length === 0) throw new Error("Neither agy nor gemini is on PATH; nothing installed");
	let complete = true;
	for (const runtime of options.runtimes) complete = await apply(options.geminiHome, runtime, options.programPath, options) && complete;
	const skill = await readFile(new URL(`../skills/${APP_NAME}/SKILL.md`, import.meta.url), "utf8");
	const { skill: skillPath } = paths(options.geminiHome);
	if (options.dryRun) options.writeOutput(`would write ${skillPath}`);
	else {
		await mkdir(dirname(skillPath), { recursive: true, mode: 0o700 });
		await writeFile(skillPath, skill, { mode: 0o600 });
		if (complete) options.writeOutput(`Sno memory for Gemini installed (${options.runtimes.join(", ")})`);
	}
	if (!complete) throw new Error(INCOMPLETE);
}

/** Removes our entries from both runtimes, whichever is still installed. */
export async function uninstallGemini(options: Omit<InstallOptions, "programPath" | "runtimes">): Promise<void> {
	let complete = true;
	for (const runtime of ["agy", "gemini"] as const) complete = await apply(options.geminiHome, runtime, undefined, options) && complete;
	if (!complete) throw new Error(INCOMPLETE);
	const { skill } = paths(options.geminiHome);
	if (options.dryRun) options.writeOutput(`would remove ${dirname(skill)}`);
	else {
		await rm(dirname(skill), { recursive: true, force: true });
		options.writeOutput("Sno memory for Gemini removed");
	}
}
