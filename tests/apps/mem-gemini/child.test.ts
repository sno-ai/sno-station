/**
 * The memory child: print-mode output of each runtime mapped to a host-model answer, and the run itself with stand-in
 * `agy`/`gemini` programs on PATH that record their arguments, environment, folder and Gemini CLI home.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agyChildResult, geminiChildResult, runGeminiChild } from "../../../apps/mem-gemini/src/worker.ts";

describe("print-mode output to host-model answer", () => {
	it("agy: the response of a SUCCESS run", () => {
		const stdout = JSON.stringify({ conversation_id: "7d69e593-77ee-41f2-8a9f-4970f4320448", status: "SUCCESS", response: " PONG\n", error: "",
			duration_seconds: 2.1, num_turns: 1, usage: { input_tokens: 18026, output_tokens: 4 }, finished_reason: "stop" });
		expect(agyChildResult(0, stdout, "")).toEqual({ kind: "ok", text: "PONG" });
	});

	it("agy: the measured 403 is an account without model access, so the worker stops instead of retrying", () => {
		// agy 1.5.20 print-mode output, 2026-12-01 (exit 3 on a model error).
		const stdout = JSON.stringify({ conversation_id: "9408b825-65ba-48fc-831c-8ca61fb6dbb0", status: "ERROR", response: "",
			error: "Your current account is not eligible for Gemini Code Assist for individuals because it is not currently available in your location.",
			duration_seconds: 0.43, num_turns: 1, usage: { input_tokens: 0, output_tokens: 0 }, finished_reason: "error" });
		expect(agyChildResult(3, stdout, "")).toMatchObject({ kind: "error", category: "auth" });
	});

	it("agy: a used-up quota is exhausted, in JSON or text mode, so the worker defers instead of retrying", () => {
		// agy 1.5.21 print mode with the individual quota used up: exit 3.
		const message = "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 166h24m54s.";
		const stdout = JSON.stringify({ conversation_id: "0c6f0a43-54a1-4f0e-9d1c-2f6c2bba1d12", status: "ERROR", response: "", error: message,
			duration_seconds: 0.61, num_turns: 1, usage: { input_tokens: 0, output_tokens: 0 }, finished_reason: "error" });
		const stderr = `error: ${message}\nAGY_ERROR: ${JSON.stringify({ short_error: `RESOURCE_EXHAUSTED (code 429): ${message}`, status: "RESOURCE_EXHAUSTED",
			error_code: 429, code_kind: "http", retryable: true })}\n`;
		expect(agyChildResult(3, stdout, stderr)).toMatchObject({ kind: "error", category: "exhausted" });
		expect(agyChildResult(3, "", stderr)).toMatchObject({ kind: "error", category: "exhausted" });
		// A successful answer that talks about quota is still an answer.
		expect(agyChildResult(0, JSON.stringify({ status: "SUCCESS", response: `User: ${message}` }), "")).toEqual({ kind: "ok", text: `User: ${message}` });
	});

	it("agy: other failures are transport errors", () => {
		expect(agyChildResult(3, JSON.stringify({ status: "ERROR", response: "", error: "deadline exceeded" }), "")).toEqual({ kind: "error", category: "transport", message: "agy-error" });
		expect(agyChildResult(1, "", "panic")).toEqual({ kind: "error", category: "transport", message: "agy-exit-1" });
		expect(agyChildResult(0, JSON.stringify({ status: "SUCCESS", response: "  " }), "")).toEqual({ kind: "error", category: "transport", message: "empty-output" });
	});

	it("Gemini CLI: the response of a run; no login and a used-up quota keep the turn, other failures are transport errors", () => {
		const stdout = JSON.stringify({ session_id: "e8b10f87-7759-4db4-8378-761c251d2b92", response: "Recorded.\n", stats: { models: {} } });
		expect(geminiChildResult(0, stdout, "")).toEqual({ kind: "ok", text: "Recorded." });
		// Measured on Gemini CLI 0.71.1 with an empty home: exit 41, the error on stdout.
		const noLogin = JSON.stringify({ session_id: "0b649d5d-3463-437c-a4d7-05ba966aa6a0", error: { type: "Error", message: "Please set an Auth method in your settings.json", code: 41 } });
		expect(geminiChildResult(41, noLogin, "")).toMatchObject({ kind: "error", category: "auth" });
		const quota = JSON.stringify({ session_id: "0b649d5d-3463-437c-a4d7-05ba966aa6a0", error: { type: "TerminalQuotaError", message: "You exceeded your current quota", code: 1 } });
		expect(geminiChildResult(1, quota, "")).toMatchObject({ kind: "error", category: "exhausted" });
		expect(geminiChildResult(1, JSON.stringify({ error: { type: "Error", message: "socket hang up" } }), "")).toEqual({ kind: "error", category: "transport", message: "gemini-exit-1" });
		expect(geminiChildResult(0, "not json", "")).toEqual({ kind: "error", category: "transport", message: "invalid-json" });
	});
});

describe("child run", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "mem-gemini-child-"));
		const home = join(root, "home");
		mkdirSync(join(home, ".gemini"), { recursive: true });
		writeFileSync(join(home, ".gemini", "gemini-credentials.json"), '{"refresh_token":"r"}');
		// A Google login of Gemini CLI 0.71.1 is stored in oauth_creds.json (its storage.ts OAUTH_FILE).
		writeFileSync(join(home, ".gemini", "oauth_creds.json"), '{"refresh_token":"o"}');
		writeFileSync(join(home, ".gemini", "google_accounts.json"), '{"active":"dev@example.com"}');
		writeFileSync(join(home, ".gemini", "installation_id"), "5b0c");
		writeFileSync(join(home, ".gemini", ".env"), "GEMINI_API_KEY=test-key\n");
		writeFileSync(join(home, ".gemini", "settings.json"), JSON.stringify({ security: { auth: { selectedType: "oauth-personal" } },
			hooks: { AfterAgent: [{ hooks: [{ type: "command", command: "'/opt/sno' memory hook stop --harness gemini" }] }] } }));
		mkdirSync(join(root, "bin"));
		// Each stand-in copies what it was given into root/seen before answering like the real program.
		for (const [name, answer] of [["agy", '{"status":"SUCCESS","response":"agy answer"}'], ["gemini", '{"session_id":"s","response":"gemini answer"}']]) {
			writeFileSync(join(root, "bin", name), `#!/bin/bash
seen=${JSON.stringify(join(root, "seen"))}; mkdir -p "$seen"
printf '%s\\n' "$@" > "$seen/${name}.args"; pwd > "$seen/${name}.cwd"; env > "$seen/${name}.env"
[ -n "$GEMINI_CLI_HOME" ] && cp -r "$GEMINI_CLI_HOME/.gemini" "$seen/home"
echo '${answer}'
`);
			chmodSync(join(root, "bin", name), 0o755);
		}
		vi.stubEnv("HOME", home);
		vi.stubEnv("PATH", `${join(root, "bin")}:${process.env.PATH ?? ""}`);
		vi.stubEnv("SNO_REACH_ADDR", "seat.agy@local");
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});
	const seen = (name: string) => readFileSync(join(root, "seen", name), "utf8");

	it("agy: a [sno-oneshot] print run in an empty trusted folder, marked as our child, without the seat address", async () => {
		expect(await runGeminiChild("agy", "user: summarize")).toEqual({ kind: "ok", text: "agy answer" });
		const args = seen("agy.args").trim().split("\n");
		const cwd = seen("agy.cwd").trim();
		// The marker keeps agy's own record of this run out of capture and the nightly harvest.
		expect(args).toEqual(["-p", "[sno-oneshot] user: summarize", "--output-format", "json", "--dangerously-skip-permissions", "--settings", JSON.stringify({ trustedWorkspaces: [cwd] })]);
		expect(seen("agy.env")).toContain("SNO_MEMORY_CHILD=1");
		expect(seen("agy.env")).not.toContain("SNO_REACH_ADDR");
		expect(existsSync(cwd)).toBe(false);
	});

	it("Gemini CLI: its own home holding the login and settings without hooks", async () => {
		expect(await runGeminiChild("gemini", "user: summarize")).toEqual({ kind: "ok", text: "gemini answer" });
		expect(seen("gemini.args").trim().split("\n")).toEqual(["-p", "user: summarize", "-o", "json", "--skip-trust"]);
		expect(seen("gemini.env")).toContain("SNO_MEMORY_CHILD=1");
		// An API-key login lives in .env; the child needs it even when the worker's own environment has no key.
		expect(readdirSync(join(root, "seen", "home")).sort()).toEqual([".env", "gemini-credentials.json", "google_accounts.json", "installation_id", "oauth_creds.json", "settings.json"]);
		expect(seen("home/.env")).toBe("GEMINI_API_KEY=test-key\n");
		expect(JSON.parse(seen("home/settings.json"))).toEqual({ security: { auth: { selectedType: "oauth-personal" } } });
		expect(seen("home/gemini-credentials.json")).toBe('{"refresh_token":"r"}');
		expect(seen("home/oauth_creds.json")).toBe('{"refresh_token":"o"}');
	});

	it("a child that outlives the deadline is cancelled", async () => {
		writeFileSync(join(root, "bin", "agy"), "#!/bin/bash\nsleep 30\n");
		expect(await runGeminiChild("agy", "x", 300)).toEqual({ kind: "cancelled", reason: "deadline" });
	});
});
