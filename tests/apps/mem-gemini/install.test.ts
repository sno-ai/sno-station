/**
 * Install, uninstall and doctor against a ~/.gemini laid out as measured on 2026-12-01: Orca's `orca-status` group in
 * agy's config/hooks.json, Orca handlers and other keys in Gemini CLI's settings.json, agy's own settings.json.
 */
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { doctor } from "../../../apps/mem-gemini/src/doctor.ts";
import { installGemini, uninstallGemini } from "../../../apps/mem-gemini/src/install.ts";

const SNO = "/opt/sno/bin/sno";
const skillRead = () => `read_file(${join(home, "skills", "sno-mem-gemini", "SKILL.md")})`;
const ours = (subcommand: string, path = SNO) => `'${path}' memory hook ${subcommand} --harness gemini`;
const ORCA_AGY = { "orca-status": { PreInvocation: [{ type: "command", command: "/bin/sh '/opt/orca/agent-hooks/antigravity-hook.sh'", timeout: 10 }],
	Stop: [{ type: "command", command: "/bin/sh '/opt/orca/agent-hooks/antigravity-hook.sh'", timeout: 10 }] } };
const ORCA_HANDLER = { type: "command", command: "/bin/sh '/opt/orca/agent-hooks/gemini-hook.sh'", timeout: 10000 };
const REACH_HANDLER = { type: "command", command: `env PATH='/usr/bin' '${SNO}' reach gemini-hook prompt`, timeout: 8000 };
const GEMINI_SETTINGS = {
	hooks: { BeforeAgent: [{ hooks: [ORCA_HANDLER] }, { hooks: [REACH_HANDLER] }], AfterTool: [{ matcher: "*", hooks: [ORCA_HANDLER] }] },
	security: { auth: { selectedType: "oauth-personal" } },
	ui: { theme: "GitHub" },
	context: { includeDirectories: ["/work/shared"] },
};

let home: string;
const output: string[] = [];
const install = (runtimes: Array<"agy" | "gemini"> = ["agy", "gemini"], programPath = SNO) =>
	installGemini({ geminiHome: home, programPath, runtimes, writeOutput: line => output.push(line) });
const uninstall = () => uninstallGemini({ geminiHome: home, writeOutput: line => output.push(line) });
const read = async (path: string) => JSON.parse(await readFile(join(home, path), "utf8"));
const text = (path: string) => readFile(join(home, path), "utf8");

beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "mem-gemini-install-"));
	vi.stubEnv("HOME", home);
	vi.stubEnv("SNO_REACH_ROOT", "");
	// An empty profile: doctor finds no memory service and never starts one.
	vi.stubEnv("SNO_PROFILE_DIR", join(home, "profile"));
	output.length = 0;
	await mkdir(join(home, "config"));
	await mkdir(join(home, "antigravity-cli"));
	await writeFile(join(home, "config", "hooks.json"), JSON.stringify(ORCA_AGY, null, 1));
	await writeFile(join(home, "antigravity-cli", "settings.json"), JSON.stringify({ model: "Gemini 4 Hydrogen (High)", trustedWorkspaces: ["/work"],
		permissions: { allow: ["command(git)"], ask: ["command(*)"] } }));
	await writeFile(join(home, "settings.json"), JSON.stringify(GEMINI_SETTINGS));
});
afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(home, { recursive: true, force: true });
});

describe("agy", () => {
	it("detects partial Agy permission grants, missing skill and bad event entries, then repairs them", async () => {
		vi.stubEnv("SNO_EXECUTABLE", SNO);
		await install(["agy"]);
		const settings = await read("antigravity-cli/settings.json");
		settings.permissions.allow = ["command(git)", "command(sno)", `command(${SNO})`];
		await writeFile(join(home, "antigravity-cli/settings.json"), JSON.stringify(settings));
		expect(await doctor(home, ["agy"])).toContain("permission rule: absent");
		settings.permissions.allow = ["command(git)", "command(sno)", skillRead()];
		settings.statusLine.command = settings.statusLine.command.replace(SNO, "/old/sno");
		await writeFile(join(home, "antigravity-cli/settings.json"), JSON.stringify(settings));
		const hooks = await read("config/hooks.json");
		const group = hooks["sno-memory"];
		delete group.Stop;
		group.PreInvocation.push(group.PreInvocation[0]);
		group.SessionStart[0].command = ours("session-start", "/old/sno");
		await writeFile(join(home, "config/hooks.json"), JSON.stringify(hooks));
		await rm(join(home, "skills/sno-mem-gemini/SKILL.md"));
		const errors = await doctor(home, ["agy"]);
		expect(errors).toContain("hooks: agy.SessionStart=stale-command agy.PreInvocation=stale-command agy.Stop=absent");
		expect(errors).toContain("permission rule: absent");
		expect(errors).toContain("hooks: agy.statusLine=stale-command");
		expect(errors).toContain("hooks: agy.skill=absent");
		delete settings.statusLine;
		await writeFile(join(home, "antigravity-cli/settings.json"), JSON.stringify(settings));
		expect(await doctor(home, ["agy"])).toContain("hooks: agy.statusLine=absent");
		await install(["agy"]);
		expect((await doctor(home, ["agy"])).filter(line => /^(hooks|permission rule):/.test(line))).toEqual([
			"hooks: agy.SessionStart=present agy.PreInvocation=present agy.Stop=present", "permission rule: present",
		]);
	});

	it("adds the sno-memory group beside Orca's, allows sno, sets the status line, and a second run changes nothing", async () => {
		await install(["agy"]);
		const hooks = await read("config/hooks.json");
		expect(Object.keys(hooks)).toEqual(["orca-status", "sno-memory"]);
		expect(hooks["orca-status"]).toEqual(ORCA_AGY["orca-status"]);
		expect(hooks["sno-memory"]).toEqual({
			SessionStart: [{ type: "command", command: ours("session-start"), timeout: 15 }],
			PreInvocation: [{ type: "command", command: ours("user-prompt-submit"), timeout: 8 }],
			Stop: [{ type: "command", command: ours("stop"), timeout: 5 }],
		});
		expect(await read("antigravity-cli/settings.json")).toEqual({ model: "Gemini 4 Hydrogen (High)", trustedWorkspaces: ["/work"],
			permissions: { allow: ["command(git)", `command(${SNO})`, "command(sno)", skillRead()], ask: ["command(*)"] },
			statusLine: { type: "command", command: `'${SNO}' memory status-line --harness gemini` } });
		expect(await text("skills/sno-mem-gemini/SKILL.md")).toContain("--harness gemini");
		const before = [await text("config/hooks.json"), await text("antigravity-cli/settings.json")];
		await install(["agy"]);
		expect([await text("config/hooks.json"), await text("antigravity-cli/settings.json")]).toEqual(before);
		// Gemini CLI is not installed: its settings are left alone.
		expect(await read("settings.json")).toEqual(GEMINI_SETTINGS);
	});

	it("moves to a new sno path without leaving the old rules, keeps a foreign status line, and uninstall restores the rest", async () => {
		await install(["agy"], "/old/bin/sno");
		const foreign = { type: "command", command: "~/.gemini/antigravity-cli/statusline.sh" };
		const settings = await read("antigravity-cli/settings.json");
		await writeFile(join(home, "antigravity-cli", "settings.json"), JSON.stringify({ ...settings, statusLine: foreign }));
		await install(["agy"]);
		expect(output).toContain("Antigravity CLI already has a status line from another tool; Sno's status line was not added");
		expect(await read("antigravity-cli/settings.json")).toMatchObject({ permissions: { allow: ["command(git)", `command(${SNO})`, "command(sno)", skillRead()] }, statusLine: foreign });
		expect((await read("config/hooks.json"))["sno-memory"].Stop[0].command).toBe(ours("stop"));
		await uninstall();
		expect(await read("config/hooks.json")).toEqual(ORCA_AGY);
		expect(await read("antigravity-cli/settings.json")).toEqual({ model: "Gemini 4 Hydrogen (High)", trustedWorkspaces: ["/work"],
			permissions: { allow: ["command(git)"], ask: ["command(*)"] }, statusLine: foreign });
		await expect(stat(join(home, "skills", "sno-mem-gemini"))).rejects.toThrow();
	});
});

describe("Gemini CLI", () => {
	it("places one handler per event beside Orca's and Reach's, lists the skills and Reach folders, writes the policy, and is idempotent", async () => {
		await install(["gemini"]);
		const settings = await read("settings.json");
		expect(settings.security).toEqual(GEMINI_SETTINGS.security);
		expect(settings.ui).toEqual(GEMINI_SETTINGS.ui);
		expect(settings.hooks.AfterTool).toEqual(GEMINI_SETTINGS.hooks.AfterTool);
		expect(settings.hooks.BeforeAgent).toEqual([{ hooks: [ORCA_HANDLER] }, { hooks: [REACH_HANDLER] },
			{ hooks: [{ type: "command", command: ours("user-prompt-submit"), timeout: 8000, name: "sno-memory-user-prompt-submit" }] }]);
		for (const [event, subcommand, timeout] of [["SessionStart", "session-start", 15000], ["AfterAgent", "stop", 5000], ["SessionEnd", "session-end", 8000]] as const) {
			expect(settings.hooks[event], event).toEqual([{ hooks: [{ type: "command", command: ours(subcommand), timeout, name: `sno-memory-${subcommand}` }] }]);
		}
		// Reach's cards and its guide, which a seat reads with shell commands, are readable too (default Reach folder here).
		expect(settings.context.includeDirectories).toEqual(["/work/shared", join(home, "skills"), join(home, ".local", "state", "sno-reach"),
			join(home, ".local", "lib", "sno-reach")]);
		for (const directory of settings.context.includeDirectories.slice(1)) {
			expect((await stat(directory)).isDirectory()).toBe(true);
		}
		const policy = await text("policies/sno.toml");
		expect(policy).toContain('toolName = "run_shell_command"');
		expect(policy).toContain(`commandPrefix = ["sno", "${SNO}"]`);
		expect(policy).toContain('decision = "allow"');
		const before = await text("settings.json");
		await install(["gemini"]);
		expect(await text("settings.json")).toBe(before);
		// agy is not installed: its files are left alone.
		expect(await read("config/hooks.json")).toEqual(ORCA_AGY);
	});

	it("replaces a handler in place inside a group it shares, and uninstall leaves exactly the foreign settings", async () => {
		const shared = { ...GEMINI_SETTINGS, hooks: { ...GEMINI_SETTINGS.hooks,
			AfterAgent: [{ hooks: [ORCA_HANDLER, { type: "command", command: ours("stop", "/old/sno"), timeout: 5000 }, REACH_HANDLER] }] } };
		await writeFile(join(home, "settings.json"), JSON.stringify(shared));
		const customReach = join(home, "custom reach");
		vi.stubEnv("SNO_REACH_ROOT", customReach);
		await install(["gemini"]);
		expect((await read("settings.json")).context.includeDirectories).toEqual(["/work/shared", join(home, "skills"), customReach, join(home, ".local", "lib", "sno-reach")]);
		expect((await stat(customReach)).isDirectory()).toBe(true);
		expect((await read("settings.json")).hooks.AfterAgent).toEqual([{ hooks: [ORCA_HANDLER,
			{ type: "command", command: ours("stop"), timeout: 5000, name: "sno-memory-stop" }, REACH_HANDLER] }]);
		await uninstall();
		expect(await read("settings.json")).toEqual({ ...GEMINI_SETTINGS, hooks: { ...GEMINI_SETTINGS.hooks, AfterAgent: [{ hooks: [ORCA_HANDLER, REACH_HANDLER] }] } });
		await expect(stat(join(home, "policies", "sno.toml"))).rejects.toThrow();
	});

	it("never rewrites a settings file that does not parse and says so", async () => {
		const commented = "{\n  // user comment\n  \"ui\": {}\n}\n";
		await writeFile(join(home, "settings.json"), commented);
		await expect(install(["gemini"])).rejects.toThrow("not fully updated");
		expect(await text("settings.json")).toBe(commented);
		expect(output).toContain(`settings.json parse error; left unchanged: ${join(home, "settings.json")}`);
	});
});

it("uninstall returns files that had no rules or listed folders to exactly their keys, in order", async () => {
	const agy = { model: "Gemini 4 Hydrogen (High)", trustedWorkspaces: ["/work"] };
	const gemini = { ui: { theme: "GitHub" }, hooks: { AfterTool: [{ matcher: "*", hooks: [ORCA_HANDLER] }] }, security: { auth: { selectedType: "oauth-personal" } } };
	await writeFile(join(home, "antigravity-cli", "settings.json"), JSON.stringify(agy));
	await writeFile(join(home, "settings.json"), JSON.stringify(gemini));
	await install();
	expect((await read("antigravity-cli/settings.json")).permissions.allow).toEqual([`command(${SNO})`, "command(sno)", skillRead()]);
	expect((await read("settings.json")).context.includeDirectories).toContain(join(home, "skills"));
	await uninstall();
	expect(JSON.stringify(await read("antigravity-cli/settings.json"))).toBe(JSON.stringify(agy));
	expect(JSON.stringify(await read("settings.json"))).toBe(JSON.stringify(gemini));
});

it("refuses to install when neither runtime is on PATH", async () => {
	await expect(install([])).rejects.toThrow("Neither agy nor gemini");
});

it("doctor reports each installed runtime's hooks and the permission rules", async () => {
	expect((await doctor(home, ["agy", "gemini"])).slice(1, 3)).toEqual([
		"hooks: agy.SessionStart=absent agy.PreInvocation=absent agy.Stop=absent gemini.SessionStart=absent gemini.BeforeAgent=absent gemini.AfterAgent=absent gemini.SessionEnd=absent",
		"permission rule: absent",
	]);
	await install();
	expect((await doctor(home, ["agy", "gemini"])).slice(1, 3)).toEqual([
		"hooks: agy.SessionStart=present agy.PreInvocation=present agy.Stop=present gemini.SessionStart=present gemini.BeforeAgent=present gemini.AfterAgent=present gemini.SessionEnd=present",
		"permission rule: present",
	]);
	await writeFile(join(home, "antigravity-cli", "settings.json"), "{");
	expect((await doctor(home, ["agy"])).slice(1, 3)).toEqual(["hooks: agy.SessionStart=present agy.PreInvocation=present agy.Stop=present", "permission rule: unparsable"]);
});
