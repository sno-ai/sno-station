import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import DatabaseConstructor from "better-sqlite3";
import { openSqlite } from "../../../../packages/utils/src/sqlite";

function loader(message: string, code = "ERR_DLOPEN_FAILED") {
	const seen: Array<string | undefined> = [];
	class Database {
		constructor(_path: string, options?: { nativeBinding?: string }) {
			seen.push(options?.nativeBinding);
			if (!options?.nativeBinding) throw Object.assign(new Error(message), { code });
		}
	}
	return { seen, Database: Database as unknown as typeof DatabaseConstructor };
}

describe.runIf(process.platform === "linux")("openSqlite", () => {
	it("opens a real database without a file of ours on a current system", () => {
		const db = openSqlite(DatabaseConstructor, ":memory:");
		expect(db.prepare("select 1 as one").get()).toEqual({ one: 1 });
		db.close();
	});

	it("uses the shipped file for this processor when the C library is too old", () => {
		const { seen, Database } = loader("/lib64/libm.so.6: version `GLIBC_2.29' not found (required by linux-x64.node)");
		openSqlite(Database, ":memory:");
		expect(seen).toHaveLength(2);
		expect(seen[1]).toMatch(new RegExp(`sqlite-bindings/linux-${process.arch}\\.node$`));
		expect(existsSync(seen[1] as string)).toBe(true);
		// The file itself opens a database here too.
		const db = new DatabaseConstructor(":memory:", { nativeBinding: seen[1] });
		expect(db.prepare("select 1 as one").get()).toEqual({ one: 1 });
		db.close();
	});

	it("keeps every other error", () => {
		const { seen, Database } = loader("cannot open shared object file: No such file or directory");
		expect(() => openSqlite(Database, ":memory:")).toThrow("cannot open shared object file");
		expect(seen).toHaveLength(1);
	});
});
