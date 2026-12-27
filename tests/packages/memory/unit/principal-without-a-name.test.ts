/** OpenShift and other clouds run containers as a user id that has no name; memory has to work there too. */
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const nameless = ["-U", "--map-user=12345", process.execPath];
const possible = spawnSync("unshare", [...nameless, "-e", ""]).status === 0;

describe("the user of a computer", () => {
	it.skipIf(!possible)("is the number when the user id has no name", () => {
		const profile = fileURLToPath(new URL("../../../../packages/memory/src/contract/profile.ts", import.meta.url));
		const out = execFileSync("unshare", [...nameless, "--import", "tsx", "-e",
			`import(${JSON.stringify(profile)}).then(module => console.log(module.getPrincipal()))`], { encoding: "utf8" });
		expect(out.trim()).toBe("12345");
	});
});
