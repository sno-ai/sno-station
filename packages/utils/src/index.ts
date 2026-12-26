import http from "node:http";

export { addLogFileTarget, closeLogger, configureLogger, createLogger, effectiveLogLevel,
	emitDiagnostic, loggerFileStatus } from "./logger.js";
export type { Logger, LoggerConfiguration, LogLevel, LogResource, LogSource, LogSiteCatalog } from "./logger.js";
export { currentLogContext, externalLogReference, privateLogReference, withLogContext } from "./log-context.js";
export type { LogContext, LogContextInput, LogReference } from "./log-context.js";
export { encodeDiagnostic, sanitizeLogAttributes } from "./log-encoder.js";

export function useEnvProxy(env: NodeJS.ProcessEnv): (() => void) | undefined {
	if (!(env["http_proxy"] || env["https_proxy"] || env["HTTP_PROXY"] || env["HTTPS_PROXY"])) return;
	const bypass = env["no_proxy"] || env["NO_PROXY"];
	// The model downloader builds its own agents from this environment, also in the inference child.
	if (bypass !== "*") env["no_proxy"] = [bypass, "localhost", "127.0.0.1", "::1", "[::1]"].filter(Boolean).join(",");
	if ("setGlobalProxyFromEnv" in http && typeof http.setGlobalProxyFromEnv === "function") {
		return http.setGlobalProxyFromEnv(env);
	}
}
