// The optional engine can fail to link before the command's own error handler runs.
export function handleLoadError(error: unknown, jsonHook = false): void {
	if (!(error instanceof Error)) throw error;
	// A missing dependency inside the engine names memory only in the importer's path.
	const [reason] = error.message.split(" imported from ");
	if (!reason?.includes("@snoai/memory")) throw error;
	const command = process.argv[process.argv[2] === "grok" ? 3 : 2] ?? "";
	const hooks = [
		"session-start", "user-prompt-submit", "stop", "session-end", "pre-tool-use", "post-tool-use",
		"pre-compact", "post-compact", "permission-request", "approval-response", "interrupt",
		"notification", "stop-failure", "agent-state-hook", "after-agent-response", "status-line",
	];
	if (hooks.includes(command)) {
		if (jsonHook && command !== "status-line") process.stdout.write("{}\n");
		return;
	}
	console.error("Sno memory engine is missing or outdated. Run sno setup.");
	process.exitCode = 1;
}
