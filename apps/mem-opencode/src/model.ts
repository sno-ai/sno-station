import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { promisify } from "node:util";
import { connect, type MemoryClient, type ScopeCtx } from "@snoai/memory/client";
import {
	CODING_SKIN_CHILD_MAX_BUFFER_BYTES,
	HOST_MODEL_CALLBACK_HOST,
	HOST_MODEL_CALLBACK_PATH,
	HOST_MODEL_DEADLINE_HEADER,
} from "@snoai/memory/coding-skin";
import { z } from "zod";

const exec = promisify(execFile);
const model = "openai/gpt-6.1-sol";
const messagesSchema = z.object({ messages: z.array(z.object({ role: z.enum(["system", "user"]), content: z.string() })) });
const responseEvent = z.object({ type: z.literal("text"), part: z.object({ text: z.string() }) });

async function answer(request: IncomingMessage, response: ServerResponse, credential: string, cwd: string): Promise<void> {
	if (request.method !== "POST" || request.url !== HOST_MODEL_CALLBACK_PATH) { response.writeHead(404).end(); return; }
	if (request.headers.authorization !== `Bearer ${credential}`) { response.writeHead(401).end(); return; }
	const { messages } = messagesSchema.parse(JSON.parse(await text(request)));
	const deadline = Number(request.headers[HOST_MODEL_DEADLINE_HEADER]);
	const timeout = Number.isFinite(deadline) ? Math.min(60_000, deadline - Date.now()) : 60_000;
	if (timeout <= 0) { response.writeHead(504).end(); return; }
	const prompt = messages.map(message => `${message.role}: ${message.content}`).join("\n\n");
	const args = ["run", "--standalone", "-m", model, "--format", "json", `[sno-oneshot] ${prompt}`];
	const child = exec("opencode", args, { cwd, timeout, killSignal: "SIGKILL", maxBuffer: CODING_SKIN_CHILD_MAX_BUFFER_BYTES });
	// OpenCode appends non-terminal stdin to the prompt. This child receives its entire prompt in args.
	child.child.stdin?.end();
	const { stdout } = await child;
	const content = stdout.trim().split("\n").flatMap(line => {
		const result = responseEvent.safeParse(JSON.parse(line));
		return result.success ? [result.data.part.text] : [];
	}).join("\n");
	if (!content.trim()) throw new Error("OpenCode returned no model text");
	response.writeHead(200, { "content-type": "application/json" })
		.end(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }));
}

/** Like the Gemini worker, expose the agent model only while the sidecar needs it. */
export async function withOpenCodeModel<T>(scope: ScopeCtx, needsHost: boolean, run: (client: MemoryClient) => Promise<T>): Promise<T> {
	const client = await connect({ skinId: "opencode" });
	if (client.degraded) throw new Error(client.error ?? client.reason);
	if (!needsHost) return run(client);
	const cwd = await mkdtemp(join(tmpdir(), "sno-opencode-model-"));
	const credential = randomUUID();
	const server = createServer((request, response) => {
		void answer(request, response, credential, cwd).catch((error: unknown) => {
			// execFile errors carry the full prompt in the command line.
			console.error(`Sno memory for OpenCode: model callback failed (${error instanceof Error ? error.name : "unknown"})`);
			response.writeHead(503).end();
		});
	});
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, HOST_MODEL_CALLBACK_HOST, resolve);
		});
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("model callback could not listen");
		const baseUrl = `http://${HOST_MODEL_CALLBACK_HOST}:${address.port}/v1`;
		await client.init(scope, { skinId: "opencode", model: { baseUrl, credential, model } });
		return await run(client);
	} finally {
		server.close();
		server.closeAllConnections();
		await rm(cwd, { recursive: true, force: true });
	}
}
