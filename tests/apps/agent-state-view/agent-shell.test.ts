import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Gemini CLI and agy run shell commands in a terminal, so `sno squad` opened its full-screen view there
// and the agent's conversation hung until the agent's own five-minute limit (seen in a real Gemini onboarding).
let profile: string;
beforeEach(async () => { profile = await mkdtemp(join(tmpdir(), "squad-agent-shell-")); });
afterEach(async () => { await rm(profile, { recursive: true, force: true }); });

function squadInTerminal(agentEnv: Record<string, string>) {
	const command = `${process.execPath} --import tsx packages/memory/config/agent-state-cli.ts`;
	return spawnSync("script", ["-qec", command, "/dev/null"], {
		encoding: "utf8",
		timeout: 20_000,
		env: { ...process.env, SNO_PROFILE_DIR: profile, GEMINI_CLI: "", ANTIGRAVITY_CONVERSATION_ID: "", ...agentEnv },
	});
}

describe("sno squad inside an agent's shell", () => {
	for (const [agent, env] of [
		["Gemini CLI", { GEMINI_CLI: "1" }],
		["agy", { ANTIGRAVITY_CONVERSATION_ID: "0b6c2f3e-agy-conversation" }],
	] as const) {
		it(`prints the view once and exits in a ${agent} terminal instead of opening the full-screen view`, () => {
			const result = squadInTerminal(env);
			expect(result.error, "squad did not exit: it opened the full-screen view").toBeUndefined();
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout).toContain("squad");
			expect(result.stdout).not.toContain("q exit");
		});
	}
});
