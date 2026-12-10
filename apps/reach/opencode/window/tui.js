import { execFile } from "node:child_process";
import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export default {
  id: "sno-reach-window",
  setup(ctx) {
    const terminal = process.env.TMUX_PANE || (process.env.ORCA_TAB_ID && process.env.ORCA_TERMINAL_HANDLE);
    if (!terminal) return;
    let previous;
    let logged;
    let running = false;
    const timer = setInterval(async () => {
      if (running) return;
      running = true;
      let session;
      try {
        const route = ctx.ui.router.current();
        session = route.type === "session" ? route.sessionID : undefined;
        if (session !== previous) {
          // Remember the session only once the seat holds it, so a failed move is tried again.
          if (session) {
            await exec("sno", ["reach", "register", "--opencode-session", session],
              { timeout: 10000, killSignal: "SIGKILL" });
          }
          previous = session;
        }
      } catch (error) {
        if (logged === session) return;
        logged = session;
        const root = process.env.SNO_REACH_ROOT || join(homedir(), ".local/state/sno-reach");
        const line = `reach opencode: update the session in terminal ${terminal} failed (${error.code || error.name})\n`;
        try { appendFileSync(join(root, "reach.log"), line); }
        catch { process.stderr.write(line); }
      } finally {
        running = false;
      }
    }, 500);
    return () => clearInterval(timer);
  },
};
