import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { writeSettingsFixture } from "../../packages/memory/fixtures/settings-file-fixture.ts";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../../../apps/mem-opencode/src/cli.ts", import.meta.url));

async function stopTurn(temporary) {
	const profile = await mkdtemp(join(tmpdir(), "sno-opencode-stop-"));
	const argsPath = join(profile, "opencode-args.json");
	let model;
	let parked;
	let committed;
	let preparing = 2;
	const sidecar = createServer(async (request, response) => {
		const reply = body => response.end(JSON.stringify(body));
		try {
			if (request.url === "/healthz") return reply({ status: "ok" });
			const raw = await text(request);
			const body = JSON.parse(raw);
			if (request.url === "/v1/init") {
				model = body.registration.model;
				return reply({ degraded: false, principal: body.scope.principal, skinId: "opencode" });
			}
			if (request.url !== "/v1/capture") return response.writeHead(404).end();
			parked ??= raw;
			if (parked !== raw) throw new Error("Parked capture changed");
			const { turnId } = body.turn;
			if (preparing-- > 0) return reply({ degraded: false, turnId, accepted: true, committed: false });
			const extraction = await fetch(`${model.baseUrl}/chat/completions`, {
				method: "POST",
				headers: { Authorization: `Bearer ${model.credential}`, Connection: "close" },
				body: JSON.stringify({ messages: body.turn.messages.filter(message => message.role === "user") }),
			});
			if (!extraction.ok) throw new Error(`Model returned ${extraction.status}`);
			committed = { turnId, memory: (await extraction.json()).choices[0].message.content };
			return reply({ degraded: false, turnId, committed: true });
		} catch (error) {
			response.writeHead(500);
			return reply({ reason: "engine-failed", error: error.message });
		}
	});
	try {
		writeSettingsFixture(profile, {
			capture: { ambient: true }, mode: "agent-native", modelCalls: { E1: { "agent-native": "host" } },
			memoryPackage: { path: profile },
		});
		await writeFile(join(profile, "opencode"), `#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(argsPath)}, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ type: "text", part: { text: "Use UTC in logs." } }));
`, { mode: 0o700 });
		await new Promise(resolve => sidecar.listen(0, "127.0.0.1", resolve));
		await mkdir(join(profile, "station"));
		await writeFile(join(profile, "station", "sidecar.json"), JSON.stringify({
			pid: process.pid, port: sidecar.address().port, token: "0".repeat(64),
		}));
		const stop = exec(process.execPath, ["--import", "tsx", cli, "stop"], {
			timeout: 5_000,
			env: { PATH: profile + delimiter + process.env.PATH, HOME: profile, TMPDIR: profile, SNO_PROFILE_DIR: profile },
		});
		stop.child.stdin.end(JSON.stringify({
			session_id: "ses_stop_capture", cwd: temporary ? profile : process.cwd(), turn_id: "msg_stop_capture",
			prompt: "Use UTC in logs.", last_assistant_message: "I will use UTC.",
		}));
		const { stdout } = await stop;
		const args = committed ? JSON.parse(await readFile(argsPath, "utf8")) : [];
		return { stdout, committed, args, modelUrl: model?.baseUrl };
	} finally {
		sidecar.closeAllConnections();
		await new Promise(resolve => sidecar.close(resolve));
		await rm(profile, { recursive: true, force: true });
	}
}

it("commits a parked turn using the default OpenCode model in an archived session", async () => {
	const { stdout, committed, args, modelUrl } = await stopTurn(false);
	expect(stdout).toBe("{}\n");
	expect(committed).toEqual({ turnId: "msg_stop_capture", memory: "Use UTC in logs." });
	await expect(fetch(`${modelUrl}/chat/completions`)).rejects.toHaveProperty("cause.code", "ECONNREFUSED");
	expect({
		model: args.some(arg => arg === "-m" || arg === "--model" || arg.startsWith("--model=")),
		archived: args.includes("--archived"),
	}).toEqual({ model: false, archived: true });
}, 7_000);

it("stores no memory when an OpenCode turn ends in a temporary directory", async () => {
	const { stdout, committed } = await stopTurn(true);
	expect(stdout).toBe("{}\n");
	expect(committed).toBeUndefined();
}, 7_000);
