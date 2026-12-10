import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { writeSettingsFixture } from "../../packages/memory/fixtures/settings-file-fixture";

const repo = resolve(import.meta.dirname, "../../..");

it.each(["user-prompt-submit", "post-tool-use"].flatMap(command => [
	{ command, stalled: true }, { command, stalled: false },
]))("$command finishes with stalled=$stalled", async ({ command, stalled }) => {
	const profile = mkdtempSync(join(tmpdir(), "codex-hook-exit-"));
	writeSettingsFixture(profile, stalled ? { recall: { prompt: { timeoutMs: 200 } } } : {});
	let received = false;
	let reply: ReturnType<typeof setTimeout> | undefined;
	const server = createServer((request, response) => {
		request.resume();
		if (request.url === "/healthz") response.end(JSON.stringify({ status: "ok" }));
		else if (request.url === (command === "user-prompt-submit" ? "/v1/get-recall" : "/v1/host-event")) {
			received = true;
			// A healthy response may take longer than the old four-second deadline.
			if (!stalled) reply = setTimeout(() => response.end(JSON.stringify(
				command === "user-prompt-submit"
					? { degraded: false, recallId: "recalled", contextText: "The release decision was recalled." }
					: { degraded: false, accepted: true },
			)), 4_500);
		} else {
			response.end(JSON.stringify({ degraded: false, accepted: true }));
		}
	});
	try {
		await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("missing listening port");
		mkdirSync(join(profile, "station"));
		writeFileSync(join(profile, "station", "sidecar.json"), JSON.stringify({
			pid: process.pid, port: address.port, token: "0".repeat(64),
		}));
		const result = await new Promise<{ code: number | string | null | undefined; output: string; error: string }>(done => {
			const child = execFile(process.execPath, [join(repo, "apps/mem-codex/dist/cli.js"), command], {
				timeout: stalled ? 2_000 : 8_000, env: { ...process.env, SNO_PROFILE_DIR: profile, SNO_CAPTURE_SCRIPTED: "1" },
			}, (error, output, stderr) => done({ code: error ? error.code : 0, output, error: stderr }));
			child.stdin?.end(JSON.stringify({ session_id: "timeout-regression", cwd: repo,
				turn_id: "turn", prompt: "Find the current release decision", tool_use_id: "read",
				tool_name: "Read", tool_input: {}, tool_response: "file contents" }));
		});
		expect(received, result.error).toBe(true);
		if (stalled) expect(result.error).toContain('"reason":"timeout"');
		else expect(result.error).not.toContain('"reason":"timeout"');
		expect(result.code, result.error).toBe(0);
		if (command === "user-prompt-submit") {
			expect(JSON.parse(result.output).hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
			if (!stalled) expect(result.output).toContain("The release decision was recalled.");
		}
	} finally {
		clearTimeout(reply);
		server.closeAllConnections();
		await new Promise<void>(done => server.close(() => done()));
		rmSync(profile, { recursive: true, force: true });
	}
}, 10_000);

it("checks /healthz only once when connecting to a running sidecar", async () => {
	const profile = mkdtempSync(join(tmpdir(), "codex-hook-healthz-"));
	writeSettingsFixture(profile, {});
	let healthChecks = 0;
	let hostEvents = 0;
	const server = createServer((request, response) => {
		request.resume();
		if (request.url === "/healthz") {
			healthChecks += 1;
			response.end(JSON.stringify({ status: "ok" }));
		} else {
			hostEvents += 1;
			response.end(JSON.stringify({ degraded: false, accepted: true }));
		}
	});
	try {
		await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("missing listening port");
		mkdirSync(join(profile, "station"));
		writeFileSync(join(profile, "station", "sidecar.json"), JSON.stringify({
			pid: process.pid, port: address.port, token: "0".repeat(64),
		}));
		const result = await new Promise<{ code: number | string | null | undefined; error: string }>(done => {
			const child = execFile(process.execPath, [join(repo, "apps/mem-codex/dist/cli.js"), "post-tool-use"], {
				timeout: 8_000, env: { ...process.env, SNO_PROFILE_DIR: profile, SNO_CAPTURE_SCRIPTED: "1" },
			}, (error, _output, stderr) => done({ code: error ? error.code : 0, error: stderr }));
			child.stdin?.end(JSON.stringify({ session_id: "single-healthz", cwd: repo,
				tool_use_id: "read", tool_name: "Read", tool_input: {}, tool_response: "ok" }));
		});
		expect(result.code, result.error).toBe(0);
		expect(hostEvents).toBe(1);
		expect(healthChecks).toBe(1);
	} finally {
		server.closeAllConnections();
		await new Promise<void>(done => server.close(() => done()));
		rmSync(profile, { recursive: true, force: true });
	}
}, 10_000);

it("sends user-prompt-submit prompt once via get-recall with observePrompt instead of duplicating host-event", async () => {
	const profile = mkdtempSync(join(tmpdir(), "codex-prompt-once-"));
	writeSettingsFixture(profile, {});
	const requests: Array<{ url: string; body: string }> = [];
	const server = createServer((request, response) => {
		let body = "";
		request.on("data", chunk => { body += chunk; });
		request.on("end", () => {
			if (request.url === "/healthz") {
				response.end(JSON.stringify({ status: "ok" }));
				return;
			}
			requests.push({ url: request.url ?? "", body });
			if (request.url === "/v1/get-recall") {
				response.end(JSON.stringify({ degraded: false, recallId: "recalled", contextText: "" }));
				return;
			}
			response.end(JSON.stringify({ degraded: false, accepted: true }));
		});
	});
	try {
		await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("missing listening port");
		mkdirSync(join(profile, "station"));
		writeFileSync(join(profile, "station", "sidecar.json"), JSON.stringify({
			pid: process.pid, port: address.port, token: "0".repeat(64),
		}));
		const prompt = "Explain how the release branch is tagged and verified";
		const result = await new Promise<{ code: number | string | null | undefined; error: string }>(done => {
			const child = execFile(process.execPath, [join(repo, "apps/mem-codex/dist/cli.js"), "user-prompt-submit"], {
				timeout: 8_000, env: { ...process.env, SNO_PROFILE_DIR: profile, SNO_CAPTURE_SCRIPTED: "1" },
			}, (error, _output, stderr) => done({ code: error ? error.code : 0, error: stderr }));
			child.stdin?.end(JSON.stringify({ session_id: "prompt-once", cwd: repo, turn_id: "turn-1", prompt }));
		});
		expect(result.code, result.error).toBe(0);
		expect(requests.map(req => req.url)).toEqual(["/v1/get-recall"]);
		const sent = JSON.parse(requests[0]?.body ?? "{}") as { query?: string; options?: { observePrompt?: boolean } };
		expect(sent.query).toBe(prompt);
		expect(sent.options?.observePrompt).toBe(true);
	} finally {
		server.closeAllConnections();
		await new Promise<void>(done => server.close(() => done()));
		rmSync(profile, { recursive: true, force: true });
	}
}, 10_000);
