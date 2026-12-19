import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readAgentView } from "@snoai/memory/coding-skin";
import { writeSettingsFixture } from "../../packages/memory/fixtures/settings-file-fixture";

const workspace = resolve(import.meta.dirname, "../../..");
const cli = join(workspace, "apps/mem-cursor/dist/cli.js");
let home: string;
let profile: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "sno-grok-"));
	profile = join(home, "profile");
	writeSettingsFixture(profile, { recall: { auto: false }, memoryPackage: { path: join(home, "no-memory-package") } });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function run(args: string[], input?: unknown, env: Record<string, string> = {}) {
	const result = spawnSync(process.execPath, [cli, "grok", ...args], {
		input: input === undefined ? "" : JSON.stringify(input),
		encoding: "utf8", timeout: 8_000,
		env: {
			HOME: home, TMPDIR: tmpdir(), SNO_PROFILE_DIR: profile, SNO_REACH_ROOT: join(home, "reach"),
			PATH: `${home}:${process.env.PATH}`, SNO_EXECUTABLE: join(home, "sno"), ...env,
		},
	});
	expect(result.status, result.stderr).toBe(0);
	return result.stdout.trim();
}

it("installs Grok hooks beside a foreign file and removes only its own file", () => {
	const grok = join(home, ".grok");
	const hooks = join(grok, "hooks");
	mkdirSync(hooks, { recursive: true });
	const foreign = join(hooks, "foreign.json");
	const original = '{ "hooks": { "Stop": [{"hooks":[{"type":"command","command":"true"}]}] } }\n';
	writeFileSync(foreign, original);
	run(["install", "--grok-home", grok]);
	const sno = join(hooks, "sno.json");
	const installed = readFileSync(sno, "utf8");
	expect(JSON.parse(installed).hooks.Stop[0].hooks[0].command).toContain("memory hook stop --harness grok");
	expect(JSON.parse(installed).hooks.PermissionRequest).toBeUndefined();
	expect(installed).not.toContain("rem-reflect");
	const diagnose = () => run(["doctor", "--grok-home", grok]);
	expect(diagnose()).toBe("hooks: grok=present");
	const partial = JSON.parse(installed);
	delete partial.hooks.SessionStart;
	writeFileSync(sno, JSON.stringify(partial));
	expect(diagnose()).toBe("hooks: grok=absent");
	writeFileSync(sno, installed.slice(0, 20));
	expect(diagnose()).toBe("hooks: grok=unparsable");
	run(["install", "--grok-home", grok]);
	expect(readFileSync(sno, "utf8")).toBe(installed);
	expect(readFileSync(foreign, "utf8")).toBe(original);
	run(["uninstall", "--grok-home", grok]);
	expect(existsSync(sno)).toBe(false);
	expect(readFileSync(foreign, "utf8")).toBe(original);
});

function writeTranscript(): string {
	const transcript = join(home, "transcript.jsonl");
	const row = (role: string, value: string) => JSON.stringify({ role, message: { content: [{ type: "text", text: value }] } });
	writeFileSync(transcript, [
		row("user", "<timestamp>2026-12-10T05:00:00Z</timestamp>\n<user_query>\nKeep invoices in cents.\n</user_query>"),
		row("assistant", "Invoices now use cents."),
		"",
	].join("\n"));
	return transcript;
}

it("captures a Grok transcript once, resolves the window seat, and never picks up for headless Grok", () => {
	const transcript = writeTranscript();
	writeFileSync(join(home, "sno"), `#!/bin/sh
case "$2" in
  whoami) printf '%s\\n' 'grok.window@local';;
  pickup) [ "$SNO_REACH_ADDR" = 'grok.window@local' ] && printf '%s\\n' 'Card: /reach/grok/new/card';;
esac
`, { mode: 0o700 });
	const base = { sessionId: "a8a849d2-d7ae-4ced-8727-b2e54868efdf", cwd: workspace };
	const stop = { ...base, transcriptPath: transcript, lastAssistantMessage: "Invoices now use cents.", reason: "end_turn" };
	expect(run(["stop"], stop, {
		GROK_AGENT_HOST_RUN_KIND: "interactive",
	})).toBe('{"decision":"block","reason":"Card: /reach/grok/new/card"}');
	expect(run(["stop"], { ...stop, sessionId: "headless" }, {
		GROK_AGENT_HOST_RUN_KIND: "headless", SNO_REACH_ADDR: "grok.window@local",
	})).toBe("");
	const observations = join(profile, "station", "agents");
	expect(JSON.parse(readFileSync(join(observations, "grok--a8a849d2-d7ae-4ced-8727-b2e54868efdf.jsonl"), "utf8"))).toMatchObject({
		harness: "grok", reachAddress: "grok.window@local", event: "stop",
	});
	expect(JSON.parse(readFileSync(join(observations, "grok--headless.jsonl"), "utf8")).reachAddress).toBeUndefined();
	const spool = join(profile, "sno-mem-grok", "spool");
	const turns = readdirSync(spool).map(file => JSON.parse(readFileSync(join(spool, file), "utf8")));
	expect(turns).toHaveLength(2);
	expect(turns).toEqual(expect.arrayContaining([
		expect.objectContaining({ sessionId: "a8a849d2-d7ae-4ced-8727-b2e54868efdf", user: "Keep invoices in cents.", assistant: "Invoices now use cents." }),
		expect.objectContaining({ sessionId: "headless", user: "Keep invoices in cents.", assistant: "Invoices now use cents." }),
	]));
	rmSync(join(profile, "settings.json"));
	expect(run(["stop"], { ...stop, sessionId: "no-settings" }, {
		GROK_AGENT_HOST_RUN_KIND: "interactive",
	})).toBe('{"decision":"block","reason":"Card: /reach/grok/new/card"}');
});

it.each(["channel_closed", "shutdown", "end_turn"])("picks up Reach offers on Grok Stop with %s only at turn end", reason => {
	writeFileSync(join(home, "sno"), "#!/bin/sh\n[ \"$2\" = pickup ] && printf 'Card: /reach/grok/new/card\\n'\n", { mode: 0o700 });
	const result = run(["stop"], { session_id: "grok-stop", cwd: workspace, reason }, {
		GROK_AGENT_HOST_RUN_KIND: "interactive", SNO_REACH_ADDR: "grok.window@local",
	});
	expect(result).toBe(reason === "end_turn" ? '{"decision":"block","reason":"Card: /reach/grok/new/card"}' : "");
});

it("shows quota exhausted for the Grok session after a rate limit", async () => {
	run(["stop-failure"], { session_id: "grok-rate-limit", cwd: workspace, error: "rate_limit" });
	const view = await readAgentView({ profileDir: profile, reachRoot: join(home, "reach"), recent: true });
	expect(view.agents).toEqual([expect.objectContaining({
		harness: "grok", sessionId: "grok-rate-limit", waitingForHuman: "yes", waitingReason: "quota exhausted",
	})]);
});

it("records a Grok subagent Stop without picking up for the parent seat", () => {
	writeFileSync(join(home, "sno"), "#!/bin/sh\n[ \"$2\" = pickup ] && printf 'Card: /reach/grok/new/card\\n'\n", { mode: 0o700 });
	const result = run(["stop"], { session_id: "grok-parent", agent_id: "grok-child", cwd: workspace, reason: "end_turn" }, {
		GROK_AGENT_HOST_RUN_KIND: "interactive", SNO_REACH_ADDR: "grok.window@local",
	});
	expect(result).toBe("");
	const observations = join(profile, "station", "agents");
	expect(readdirSync(observations)).toEqual(["grok--grok-child.jsonl"]);
	expect(JSON.parse(readFileSync(join(observations, "grok--grok-child.jsonl"), "utf8"))).toMatchObject({
		harness: "grok", sessionId: "grok-child", event: "stop",
	});
});

it("does not spool Grok turns in a temporary workspace", () => {
	run(["stop"], {
		session_id: "grok-temporary", cwd: home, transcript_path: writeTranscript(), reason: "end_turn",
	}, { GROK_AGENT_HOST_RUN_KIND: "headless" });
	expect(existsSync(join(profile, "sno-mem-grok", "spool"))).toBe(false);
});
