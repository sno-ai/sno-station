import { execFile } from "node:child_process";
import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const logPath = join(process.env.SNO_REACH_ROOT || join(homedir(), ".local/state/sno-reach"), "reach.log");
const seenKey = Symbol.for("sno.reach.opencode.executions");
const seen = globalThis[seenKey] ??= new Map();

function log(operation, error) {
  const line = `reach opencode: ${operation} failed (${error.code || error.name})\n`;
  try { appendFileSync(logPath, line); }
  catch { process.stderr.write(line); }
}

async function reach(operation, session, env) {
  const options = { env: { ...env, OPENCODE_SESSION_ID: session }, timeout: 6000, killSignal: "SIGKILL" };
  let address;
  try {
    address = (await exec("sno", ["reach", "whoami"], options)).stdout.trim();
  } catch (error) {
    if (error.code === 1 && !error.stderr) return "";
    throw error;
  }
  if (!address) return "";
  if (operation === "pickup") options.env.SNO_REACH_ADDR = address;
  const args = operation === "pickup" ? [] : ["--as", address];
  return (await exec("sno", ["reach", operation, ...args], options)).stdout;
}

export default {
  id: "sno-reach-server",
  setup(ctx) {
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => key !== "SNO_REACH_ADDR" && !key.startsWith("TMUX") && !key.startsWith("ORCA_")));
    const reminders = new Map();
    const controller = new AbortController();
    try {
      ctx.session.hook("prompt", async ({ sessionID }) => {
        reminders.delete(sessionID);
        try {
          const text = await reach("remind", sessionID, env);
          if (text.trim()) reminders.set(sessionID, text);
        } catch (error) { log("remind", error); }
      });
      ctx.session.hook("context", (event) => {
        const text = reminders.get(event.sessionID);
        try {
          if (text) event.system.push({ type: "text", text });
        } catch (error) { log("add reminder to context", error); }
      });
    } catch (error) { log("register session hooks", error); }

    (async () => {
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
        const session = event.data?.sessionID;
        if (!session) continue;
        if (["session.execution.failed", "session.execution.interrupted"].includes(event.type)) {
          reminders.delete(session);
        }
        if (event.type !== "session.execution.succeeded") continue;
        reminders.delete(session);
        const sequence = event.durable.seq;
        if (sequence <= (seen.get(session) ?? -1)) continue;
        seen.set(session, sequence);
        try {
          const text = await reach("pickup", session, env);
          if (/^Card: /m.test(text)) {
            await exec("opencode", ["api", "POST", `/api/session/${session}/prompt`, "-d", JSON.stringify({ text })],
              { env, timeout: 10000, killSignal: "SIGKILL" });
          }
        } catch (error) { log("deliver pickup offers", error); }
      }
    })().catch((error) => { if (!controller.signal.aborted) log("subscribe to turn completion", error); });
    return () => controller.abort();
  },
};
