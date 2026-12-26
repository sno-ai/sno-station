import { join } from "node:path";
import type SqliteDatabase from "better-sqlite3";

// Both drivers accept the same Node-API binding. Keep their own prebuilds whenever they load.
export function openSqlite(
	Database: typeof SqliteDatabase,
	path: string,
	options?: SqliteDatabase.Options,
): SqliteDatabase.Database {
	try {
		return new Database(path, options);
	} catch (error) {
		if (
			process.platform !== "linux" ||
			(process.arch !== "x64" && process.arch !== "arm64") ||
			!(error instanceof Error && "code" in error && error.code === "ERR_DLOPEN_FAILED") ||
			!/version .GLIBC(?:XX)?_[\d.]+. not found/.test(error.message)
		) {
			throw error;
		}
		const nativeBinding = join(import.meta.dirname, "../sqlite-bindings", `linux-${process.arch}.node`);
		return new Database(path, { ...options, nativeBinding });
	}
}
