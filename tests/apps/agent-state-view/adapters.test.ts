import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { observeAgentEvent, readAgentView } from "../../../packages/memory/config/agent-state.ts";
import { stubReach } from "./reach-test-env.js";

it("preserves Cursor final response through its textless Stop and shows the observed task/project", async () => {
	const home = await mkdtemp(join(tmpdir(), "sno-cursor-observation-"));
	vi.stubEnv("SNO_PROFILE_DIR", home);
	try {
		await stubReach(home);
		const input = { conversation_id: "cursor-session", workspace_roots: [home] };
		await observeAgentEvent("cursor", "user-prompt-submit", { ...input, prompt: "Inspect the requested module" });
		await observeAgentEvent("cursor", "after-agent-response", { ...input, text: "Would you like to proceed？" });
		await observeAgentEvent("cursor", "stop", { ...input, status: "completed" });
		const view = await readAgentView({ profileDir: home, reachRoot: join(home, "reach"), reachProgram: resolve("apps/reach/lib/reach-agent-view") });
		expect(view.agents[0]).toMatchObject({ harness: "cursor", sessionId: "cursor-session", cwd: home,
			description: "Inspect the requested module", finalReply: "Would you like to proceed？", group: "Needs you", waitingReason: "asked a question" });
		await observeAgentEvent("cursor", "user-prompt-submit", { ...input, prompt: "Yes" });
		const answered = await readAgentView({ profileDir: home, reachRoot: join(home, "reach"), reachProgram: resolve("apps/reach/lib/reach-agent-view") });
		expect(answered.agents[0]).toMatchObject({ finalReply: "unknown", waitingForHuman: "no", group: "Working" });
	} finally {
		vi.unstubAllEnvs();
		await rm(home, { recursive: true, force: true });
	}
});

it("stores only bounded observation fields in owner-only files while the state still resolves", async () => {
	const home = await mkdtemp(join(tmpdir(), "sno-observation-fields-"));
	vi.stubEnv("SNO_PROFILE_DIR", home);
	try {
		await stubReach(home);
		const secret = "SECRET-FILE-CONTENT ".repeat(500);
		const input = { session_id: "bounded", cwd: home };
		await observeAgentEvent("claude", "user-prompt-submit", { ...input, prompt: `Fix the parser ${"x".repeat(5000)}` });
		await observeAgentEvent("claude", "pre-tool-use", { ...input, tool_name: "AskUserQuestion", tool_use_id: "q", tool_input: { secret } });
		await observeAgentEvent("claude", "post-tool-use", { ...input, tool_name: "AskUserQuestion", tool_use_id: "q", tool_response: { answers: { q: secret } } });
		await observeAgentEvent("claude", "stop", { ...input, last_assistant_message: `${secret}Should I continue?` });
		const file = join(home, "station/agents/claude--bounded.jsonl");
		const stored = await readFile(file, "utf8");
		expect(stored).not.toContain("answers");
		expect(stored).not.toContain("tool_input");
		expect(stored.length).toBeLessThan(3000);
		expect((await stat(file)).mode & 0o777).toBe(0o600);
		expect((await stat(join(home, "station/agents"))).mode & 0o777).toBe(0o700);
		const view = await readAgentView({ profileDir: home, reachRoot: join(home, "reach"), reachProgram: resolve("apps/reach/lib/reach-agent-view") });
		expect(view.agents[0]).toMatchObject({ description: expect.stringMatching(/^Fix the parser x+$/), group: "Needs you", waitingReason: "asked a question" });
		expect(view.agents[0]?.finalReply).toMatch(/Should I continue\?$/);
	} finally {
		vi.unstubAllEnvs();
		await rm(home, { recursive: true, force: true });
	}
});

it("keeps a Claude subagent's stop and question out of its working parent's state", async () => {
	const home = await mkdtemp(join(tmpdir(), "sno-subagent-observation-"));
	vi.stubEnv("SNO_PROFILE_DIR", home);
	vi.stubEnv("SNO_REACH_ADDR", "executor.parent@localhost");
	try {
		await stubReach(home);
		const parent = { session_id: "parent-session", cwd: home };
		await observeAgentEvent("claude", "user-prompt-submit", { ...parent, prompt: "Delegate the check" });
		await observeAgentEvent("claude", "pre-tool-use", { ...parent, agent_id: "child-agent", tool_name: "AskUserQuestion" });
		await observeAgentEvent("claude", "stop", { ...parent, agent_id: "child-agent", last_assistant_message: "Child finished?" });
		const view = await readAgentView({ profileDir: home, reachRoot: join(home, "reach"), reachProgram: resolve("apps/reach/lib/reach-agent-view") });
		expect(view.agents.find(row => row.sessionId === "parent-session")).toMatchObject({ doing: "working", group: "Working", waitingForHuman: "no" });
		expect(view.agents.find(row => row.sessionId === "child-agent")).toMatchObject({ finalReply: "Child finished?", reachAddress: "unknown" });
		expect(view.agents.find(row => row.sessionId === "parent-session")?.reachAddress).toBe("executor.parent@localhost");
	} finally {
		vi.unstubAllEnvs();
		await rm(home, { recursive: true, force: true });
	}
});

it("reads an agy conversation by its conversationId and names agy and Gemini CLI Reach seats Gemini", async () => {
	const home = await mkdtemp(join(tmpdir(), "sno-gemini-observation-"));
	vi.stubEnv("SNO_PROFILE_DIR", home);
	try {
		await stubReach(home);
		const input = { conversationId: "agy-conversation", cwd: home, hookEventName: "PreInvocation", invocationNum: 0 };
		await observeAgentEvent("gemini", "user-prompt-submit", { ...input, prompt: "Inspect the requested module" });
		await observeAgentEvent("gemini", "stop", { ...input, hookEventName: "Stop", last_assistant_message: "Would you like to proceed?" });
		await mkdir(join(home, "reach/agy-seat"));
		await writeFile(join(home, "reach/agy-seat/seat.json"), JSON.stringify({ runtime: "agy", session_id: "other-conversation" }));
		await mkdir(join(home, "reach/gemini-seat"));
		await writeFile(join(home, "reach/gemini-seat/seat.json"), JSON.stringify({ runtime: "gemini", session_id: "cli-session" }));
		const view = await readAgentView({ profileDir: home, reachRoot: join(home, "reach"), reachProgram: resolve("apps/reach/lib/reach-agent-view") });
		expect(view.agents.find(row => row.sessionId === "agy-conversation")).toMatchObject({ harness: "gemini", cwd: home,
			description: "Inspect the requested module", group: "Needs you", waitingReason: "asked a question" });
		expect(view.agents.find(row => row.reachAddress === "agy-seat")?.harness).toBe("gemini");
		expect(view.agents.find(row => row.reachAddress === "gemini-seat")?.harness).toBe("gemini");
	} finally {
		vi.unstubAllEnvs();
		await rm(home, { recursive: true, force: true });
	}
});

it("joins an OpenCode seat only to the session the window currently holds", async () => {
	const home = await mkdtemp(join(tmpdir(), "sno-opencode-observation-"));
	vi.stubEnv("SNO_PROFILE_DIR", home);
	vi.stubEnv("SNO_REACH_ADDR", "executor.launcher@localhost");
	try {
		const reach = await stubReach(home);
		const seat = join(reach, "executor.code@localhost");
		await mkdir(seat);
		await writeFile(join(seat, "seat.json"), JSON.stringify({ address: "executor.code@localhost", name: "OpenCode", role: "executor" }));
		await writeFile(join(seat, "reachable.json"), JSON.stringify({
			address: "executor.code@localhost", by: "executor.code@localhost", channel: "tmux",
			claimed_at: "2026-12-10T06:10:00Z", refreshed_at: "2026-12-10T06:11:00Z",
			handle: "tmux-example:opencode", identity: { kind: "tmux-pane", value: "%2" },
			harness: "opencode", opencode_session: "ses_current",
		}));
		await observeAgentEvent("opencode", "user-prompt-submit", { session_id: "ses_previous", cwd: home, prompt: "Inspect the older task" });
		const current = { session_id: "ses_current", cwd: home };
		await observeAgentEvent("opencode", "user-prompt-submit", { ...current, prompt: "Check the new task" });
		await observeAgentEvent("opencode", "stop", { ...current, last_assistant_message: "The new task is finished." });
		for (const recent of [false, true]) {
			const view = await readAgentView({ profileDir: home, reachRoot: reach, recent, reachProgram: resolve("apps/reach/lib/reach-agent-view") });
			expect(view.agents.map(({ harness, sessionId, reachAddress, finalReply, process }) =>
				({ harness, sessionId, reachAddress, finalReply, process }))).toEqual([
				{ harness: "opencode", sessionId: "ses_previous", reachAddress: "unknown", finalReply: "unknown", process: "unknown" },
				{ harness: "opencode", sessionId: "ses_current", reachAddress: "executor.code@localhost", finalReply: "The new task is finished.", process: "unknown" },
			]);
		}
	} finally {
		vi.unstubAllEnvs();
		await rm(home, { recursive: true, force: true });
	}
});
