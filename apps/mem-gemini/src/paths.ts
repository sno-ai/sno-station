import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { APP_NAME } from "./constants.js";

export function profileRoot(): string {
	return resolve(process.env["SNO_PROFILE_DIR"] ?? join(homedir(), ".sno"));
}

export function appStateRoot(): string {
	return join(profileRoot(), APP_NAME);
}

function checkedId(id: string): string {
	if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("invalid-conversation-id");
	return id;
}

export function sessionPath(conversationId: string): string {
	return join(appStateRoot(), "sessions", `${checkedId(conversationId)}.json`);
}

/** The shared records under <profile>/gemini, read by rem-reflect, Reach, heartbeat and the quota check. */
export function sharedRoot(): string {
	return join(profileRoot(), "gemini");
}

export function conversationPath(conversationId: string): string {
	return join(sharedRoot(), "conversations", `${checkedId(conversationId)}.json`);
}

export function pidRecordPath(agentPid: number): string {
	return join(sharedRoot(), "pids", `${agentPid}.json`);
}

export function quotaPath(): string {
	return join(sharedRoot(), "quota.json");
}

export function spoolDirectory(): string {
	return join(appStateRoot(), "spool");
}

/** One empty file per ended session, named by the session id's hash; the worker then captures that session at once. */
export function endedSessionsDirectory(): string {
	return join(appStateRoot(), "ended");
}

export function endedSessionPath(sessionId: string): string {
	return join(endedSessionsDirectory(), createHash("sha256").update(sessionId).digest("hex"));
}

export function workerLockPath(): string {
	return join(appStateRoot(), "worker.lock");
}

export function workerLogPath(): string {
	return join(appStateRoot(), "worker.log");
}

export function sidecarDiscoveryPath(): string {
	return join(profileRoot(), "station", "sidecar.json");
}
