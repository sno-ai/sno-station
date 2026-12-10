import { spawn } from "node:child_process";

const sno = "sno";
const runtimeKey = Symbol.for("sno.memory.opencode");
globalThis[runtimeKey] ??= { sessions: new Map(), capture: Promise.resolve() };
const runtime = globalThis[runtimeKey];
const { sessions } = runtime;

function log(operation, error) {
	console.error(`Sno memory for OpenCode: ${operation} failed: ${error.message ?? error}`);
}

function runHook(env, operation, payload, timeout) {
	return new Promise((resolve, reject) => {
		const child = spawn(sno, ["memory", "hook", operation, "--harness", "opencode"], {
			env: { ...env, OPENCODE_SESSION_ID: payload.session_id },
			detached: true,
			stdio: ["pipe", "pipe", "inherit"],
		});
		const timer = setTimeout(() => {
			reject(new Error("deadline exceeded"));
			try { process.kill(-child.pid, "SIGKILL"); }
			catch (error) { if (error.code !== "ESRCH") log(operation, error); }
		}, timeout);
		let output = "";
		child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
		child.on("error", reject);
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			if (code === 0) resolve(output);
			else reject(new Error(`sno exited with ${code ?? signal}`));
		});
		child.stdin.on("error", reject);
		child.stdin.end(JSON.stringify(payload));
	}).then(output => JSON.parse(output).hookSpecificOutput?.additionalContext ?? "").catch(error => {
		log(operation, error);
		return "";
	});
}

function session(id) {
	let state = sessions.get(id);
	if (!state) {
		state = { seq: -1, inbox: new Map(), prompts: [], parts: new Map(), queued: new Map() };
		sessions.set(id, state);
	}
	return state;
}

function rememberEvent(event, env) {
	const { data, type, durable, location } = event;
	if (!data?.sessionID || !durable) return;
	const state = session(data.sessionID);
	if (durable.seq <= state.seq) return;
	state.seq = durable.seq;
	switch (type) {
		case "session.inbox.enqueued":
			if (data.item.type === "user" && !data.item.payload.text.startsWith("[sno-oneshot]")) {
				state.inbox.set(data.inboxID, data.item.payload.text);
			}
			break;
		case "session.inbox.delivered": {
			const prompt = state.inbox.get(data.inboxID);
			if (prompt === undefined) break;
			state.inbox.delete(data.inboxID);
			state.cwd = location?.directory;
			state.turn ??= data.inboxID;
			state.prompts.push(prompt);
			state.parts.clear();
			if (state.queued.has(data.inboxID)) {
				state.context = state.queued.get(data.inboxID);
				state.queued.delete(data.inboxID);
			}
			break;
		}
		case "session.text.ended":
			if (data.native?.phase && data.native.phase !== "final_answer") break;
			if (state.answer !== data.assistantMessageID) {
				state.answer = data.assistantMessageID;
				state.parts.clear();
			}
			state.parts.set(data.ordinal, data.text);
			break;
		case "session.execution.succeeded":
		case "session.execution.failed":
		case "session.execution.interrupted":
			finishTurn(state, data.sessionID, type === "session.execution.succeeded", env);
			break;
		case "session.deleted":
			sessions.delete(data.sessionID);
			break;
	}
}

function finishTurn(state, id, succeeded, env) {
	const prompt = state.prompts.join("\n\n");
	const answer = [...state.parts.entries()].sort(([left], [right]) => left - right).map(([, text]) => text).join("\n");
	if (succeeded && state.turn && state.cwd && prompt.trim() && answer.trim()) {
		const payload = { session_id: id, turn_id: state.turn, cwd: state.cwd, prompt, last_assistant_message: answer };
		runtime.capture = runtime.capture.then(() => runHook(env, "stop", payload, 110_000));
	}
	state.prompts = [];
	state.parts.clear();
	state.turn = undefined;
	state.context = undefined;
}

export default {
	id: "sno-memory-server",
	setup(ctx) {
		const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
			key !== "SNO_REACH_ADDR" && !key.startsWith("TMUX") && !key.startsWith("ORCA_")));
		const controller = new AbortController();
		try {
			ctx.session.hook("prompt", async ({ sessionID, messageID, prompt, delivery }) => {
				try {
					const text = prompt.text ?? "";
					if (text.startsWith("[sno-oneshot]")) return;
					const state = session(sessionID);
					const input = { session_id: sessionID, cwd: ctx.location.directory, prompt: text };
					const first = state.brief === undefined;
					state.brief ??= runHook(env, "session-start", input, 15_000);
					const brief = await state.brief;
					const recall = await runHook(env, "user-prompt-submit", input, 30_000);
					const context = [first ? brief : "", recall].filter(Boolean).join("\n\n");
					if (delivery === "queue") state.queued.set(messageID, context);
					else state.context = context;
				} catch (error) { log("prompt", error); }
			});
			ctx.session.hook("context", event => {
				try {
					const text = sessions.get(event.sessionID)?.context;
					if (text) event.system.push({ type: "text", text });
				} catch (error) { log("add memory to context", error); }
			});
		} catch (error) { log("register hooks", error); }

		(async () => {
			for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
				try { rememberEvent(event, env); }
				catch (error) { log(event.type, error); }
			}
		})().catch(error => { if (!controller.signal.aborted) log("subscribe to session events", error); });
		return () => controller.abort();
	},
};
