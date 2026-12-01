import { compactAgentView, readAgentView } from "@snoai/memory/coding-skin";
import { z } from "zod";
import { writeJsonAtomic } from "./files.js";
import { quotaPath } from "./paths.js";

// agy's status-line input (from its documentation, not measured): conversation_id, transcript_path, model, context_window, quota.
const inputSchema = z.looseObject({ conversation_id: z.string().min(1), quota: z.unknown().optional() });

/**
 * agy's status line: keeps the latest quota buckets for the quota check, then returns the Sno line. A failure is
 * logged and leaves the line empty; it never breaks agy's own line.
 */
export async function statusLine(text: string): Promise<string> {
	try {
		const input = inputSchema.parse(JSON.parse(text));
		if (input.quota !== undefined) {
			await writeJsonAtomic(quotaPath(), { quota: input.quota, at: new Date().toISOString(), conversation_id: input.conversation_id })
				.catch(error => console.error(JSON.stringify({ operation: "write-quota", target: quotaPath(), error: String(error), impact: "quota check reads older buckets" })));
		}
		const row = compactAgentView(await readAgentView({ recent: true }), { harness: "gemini", sessionId: input.conversation_id });
		const color = /^\[sno\] \d+ agents? (?:is|are) waiting/.test(row) ? "\x1b[1;33m" : "\x1b[2m";
		return process.env["NO_COLOR"] === undefined ? `${color}${row}\x1b[0m` : row;
	} catch (error) {
		console.error(JSON.stringify({ operation: "agent-state-status-line", target: "gemini", error: String(error), impact: "Sno status line empty" }));
		return "";
	}
}
