import { readFileSync, realpathSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { createSnoObserve } from "@snoai/observability";
import { getSettingsPath } from "../src/contract/profile";
export { detectProjectId, getSnoProfileDir } from "@snoai/observability";
export { loadedFilesAtStart } from "./loaded-files";

export { observeAgentEvent, readAgentView, compactAgentView, statusLines, markAgentResultSeen, agentProcessIdentity,
	type AgentHarness, type AgentObservation, type AgentOperationError, type AgentRow, type AgentView,
	type AgentViewOptions, type AgentIdentity } from "./agent-state";
export { composeAgentStatusLine, renderAgentStatusLine } from "./agent-statusline";
export { composeContinuityContext, continuityBriefPath, refreshContinuityBrief } from "./work-continuity";

export { appendObserveLedgerRows, type ObserveLedgerRow }
	from "../src/engine/telemetry/observe-ledger";
export { SKILL_CATEGORIES, skillVersionFor } from "./skill-categories";
export { HOST_MODEL_CALLBACK_HOST, HOST_MODEL_CALLBACK_PATH, HOST_MODEL_DEADLINE_HEADER } from "./skin-defaults";
export {
	activityCursorSchema,
	EMPTY_ACTIVITY_CURSOR,
	foldActivity,
	isAgentText,
	readNewLines,
	type ActivityCursor,
	type ActivityRecord,
	type SessionActivityPayload,
} from "./session-activity";

export const HOST_MODEL_CONCURRENCY = 12;
export const CODING_SKIN_CHILD_DEADLINE_MS = 110_000;
export const CODING_SKIN_WORKER_LIFETIME_MS: number = 9 * 60_000;
export const CODING_SKIN_RETRY_DELAYS_MS = [2_000, 10_000] as const;
export const CODING_SKIN_MAX_ATTEMPTS = 3;
export const CODING_SKIN_MAX_PENDING_CAPTURES = 1000;
/** A session's turns wait in the spool until the session ends or has had no new turn for this long, then go together. */
export const CODING_SKIN_CAPTURE_QUIET_MS: number = 30 * 60_000;
/**
 * Input per capture, estimated as UTF-8 bytes / 3 (at or above the sidecar's CJK-aware count). It keeps one capture to
 * about one 4,096-token extraction window, so a capture ends well inside its route deadline and a failed one retries
 * a small part; the rest is room for the window's JSON framing.
 */
export const CODING_SKIN_CAPTURE_MAX_INPUT_TOKENS = 3_500;
export const CODING_SKIN_IMPORT_INTERVAL_MS = 2_010;
export const CODING_SKIN_CHILD_MAX_BUFFER_BYTES: number = 8 * 1024 * 1024;
export const CODING_SKIN_MANUAL_SESSION_ID = "manual";

export const CODING_SKIN_SESSION_QUERY =
	"standing decisions, open tasks, conventions and known pitfalls for this repository";
export const CODING_SKIN_LEDGER_MAX_CHARS = 12_000;
export const CODING_SKIN_RECALL_SENTENCE_MAX_CHARS = 200;
export const CODING_SKIN_RECALL_ITEM_MAX_CHARS = 240;

export const CODING_SKIN_HOOKS = {
	SessionStart: { eventName: "session_start", subcommand: "session-start", timeout: 15 },
	UserPromptSubmit: { eventName: "user_prompt_submit", subcommand: "user-prompt-submit", timeout: 30 },
	Stop: { eventName: "stop", subcommand: "stop", timeout: 5 },
	SessionEnd: { eventName: "session_end", subcommand: "session-end", timeout: 8 },
	PreToolUse: { eventName: "pre_tool_use", subcommand: "pre-tool-use", timeout: 5 },
	PostToolUse: { eventName: "post_tool_use", subcommand: "post-tool-use", timeout: 30 },
} as const;

export type CodingSkinHookName = keyof typeof CODING_SKIN_HOOKS;

/** Cursor's hook events (`hooks.json` names); timeouts match the Claude/Codex event each one stands in for. */
export const CODING_SKIN_CURSOR_HOOKS = {
	sessionStart: { subcommand: "session-start", timeout: 15 },
	beforeSubmitPrompt: { subcommand: "user-prompt-submit", timeout: 30 },
	afterAgentResponse: { subcommand: "after-agent-response", timeout: 5 },
	stop: { subcommand: "stop", timeout: 5 },
	preCompact: { subcommand: "pre-compact", timeout: 5 },
	sessionEnd: { subcommand: "session-end", timeout: 8 },
} as const;

export type CodingSkinCursorHookName = keyof typeof CODING_SKIN_CURSOR_HOOKS;

/** Antigravity CLI (`agy`) events in `~/.gemini/config/hooks.json`; timeouts in seconds. */
export const CODING_SKIN_AGY_HOOKS = {
	SessionStart: { subcommand: "session-start", timeout: 15 },
	PreInvocation: { subcommand: "user-prompt-submit", timeout: 8 },
	Stop: { subcommand: "stop", timeout: 5 },
} as const;

/** Gemini CLI events in `~/.gemini/settings.json`; timeouts in milliseconds. */
export const CODING_SKIN_GEMINI_CLI_HOOKS = {
	SessionStart: { subcommand: "session-start", timeout: 15_000 },
	BeforeAgent: { subcommand: "user-prompt-submit", timeout: 8_000 },
	AfterAgent: { subcommand: "stop", timeout: 5_000 },
	SessionEnd: { subcommand: "session-end", timeout: 8_000 },
} as const;

export const CODING_SKIN_MODEL_COMMANDS = ["recall", "get", "remember", "correct"] as const;

export type CodingSkinHarness = "claude" | "codex" | "cursor" | "gemini" | "grok" | "opencode";

/** A session under the system temporary directory is a throwaway run (a script's or test's agent call); it is never memory. */
export function isTemporaryDirectory(dir: string): boolean {
	const real = (path: string): string => {
		try { return realpathSync(path); } catch { return resolve(path); }
	};
	const target = real(dir);
	return [tmpdir(), "/tmp", "/var/tmp"].some((root) => {
		const base = real(root);
		return target === base || target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
	});
}

export async function writeHostWorkerRecord(profile: string, args?: string[]): Promise<void> {
	const directory = join(profile, "station");
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const path = join(directory, "host-worker.json");
	const temporary = `${path}.${process.pid}.tmp`;
	await writeFile(temporary, JSON.stringify({ node: process.execPath, entry: process.argv[1], args }), { mode: 0o600 });
	await rename(temporary, path);
}

export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Linux reports a running binary that was replaced on disk as "<path> (deleted)"; the path itself is still the right one. */
export function snoProgramPath(path: string): string {
	return path.endsWith(" (deleted)") ? path.slice(0, -" (deleted)".length) : path;
}

/** The command an agent hook runs: the `sno` binary that ran setup, then `memory hook <event> --harness <name>`. */
export function codingSkinHookCommand(snoPath: string, subcommand: string, harness: CodingSkinHarness): string {
	return `${shellQuote(snoPath)} memory hook ${subcommand} --harness ${harness}`;
}

/** True for a hook command of that shape, whatever program runs it, as `sno doctor` counts it: a hook left by a renamed sno is replaced, not kept beside the new one. */
export function isCodingSkinHookCommand(command: string, subcommand: string, harness: CodingSkinHarness): boolean {
	const suffix = ` memory hook ${subcommand} --harness ${harness}`;
	const trimmed = command.trim();
	return trimmed.endsWith(suffix) && trimmed.length > suffix.length;
}

/** Hashes text after applying the profile's redaction rules, matching the sidecar's PluginObservability.hashText. */
export function createObserveHasher(): (input: string) => string {
	let redactionRules: readonly string[] = [];
	try {
		const raw = JSON.parse(readFileSync(getSettingsPath(), "utf8")) as { telemetry?: { redactionRules?: unknown } };
		const rules = raw?.telemetry?.redactionRules;
		if (Array.isArray(rules) && rules.every((rule): rule is string => typeof rule === "string")) redactionRules = rules;
	} catch {
		// Fall back to default redaction rules when settings cannot be read.
	}
	const runtime = createSnoObserve(redactionRules.length ? { redactionRules } : undefined);
	return (input: string) => runtime.hashRedactedText(input);
}

export { formatPrecisionDoctor } from "./precision-doctor";
