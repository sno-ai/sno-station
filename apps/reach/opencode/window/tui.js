import { execFile } from "node:child_process";
import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export default {
  id: "sno-reach-window",
  setup(ctx) {
    if (!process.env.TMUX_PANE) return;
    let previous;
    let running = false;
    const timer = setInterval(async () => {
      if (running) return;
      running = true;
      try {
        const route = ctx.ui.router.current();
        const session = route.type === "session" ? route.sessionID : undefined;
        if (session !== previous) {
          previous = session;
          if (session) {
            await exec("sno", ["reach", "register", "--opencode-session", session],
              { timeout: 10000, killSignal: "SIGKILL" });
          }
        }
      } catch (error) {
        const root = process.env.SNO_REACH_ROOT || join(homedir(), ".local/state/sno-reach");
        const line = `reach opencode: update the session in pane ${process.env.TMUX_PANE} failed (${error.code || error.name})\n`;
        try { appendFileSync(join(root, "reach.log"), line); }
        catch { process.stderr.write(line); }
      } finally {
        running = false;
      }
    }, 500);
    return () => clearInterval(timer);
  },
};
