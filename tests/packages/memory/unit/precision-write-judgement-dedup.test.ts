import { describe, expect, it } from "vitest";
import {
	judgePrecisionRelations,
	precisionRelations,
	type PrecisionComplete,
} from "../../../../packages/memory/src/engine/extraction/precision-write-judgement";
import type { MemoryEntry } from "../../../../packages/memory/src/engine/shared/types";

function makeRow(id: string, text: string, projectId = "proj-1", assistant = false): MemoryEntry {
	return {
		id,
		text,
		projectId,
		metadata: JSON.stringify(assistant ? { asserted_by: "assistant" } : {}),
	} as MemoryEntry;
}

describe("write judgement candidate row deduplication", () => {
	it("sends each overlapping candidate row's full text, speaker, and scope once per E21 request", async () => {
		const sharedA = makeRow("row-a", "Sign off every commit with git commit -s and keep pull requests focused on one change.");
		const sharedB = makeRow("row-b", "Run npm run build, typecheck, and lint before handing off a branch.", "global", true);
		const uniqueC = makeRow("row-c", "Never force push to main or skip pre-push hooks.");

		let capturedPrompt = "";
		const complete: PrecisionComplete = async ({ prompt }) => {
			capturedPrompt = prompt;
			const data = JSON.parse(prompt.trimEnd().split("\n").at(-1) ?? "null") as {
				facts: Array<{ index: number; rows: Array<{ id: string }> }>;
			};
			return {
				text: JSON.stringify({
					facts: data.facts.map((fact) => ({
						index: fact.index,
						rows: fact.rows.map((row) => ({ id: row.id, relation: "unrelated" })),
					})),
				}),
				truncated: false,
			};
		};

		const batch = [
			{ fact: { index: 0, text: "Fact zero", by: "owner" as const, scope: "proj-1" }, rows: [sharedA, sharedB] },
			{ fact: { index: 1, text: "Fact one", by: "owner" as const, scope: "proj-1" }, rows: [sharedA, sharedB, uniqueC] },
			{ fact: { index: 2, text: "Fact two", by: "owner" as const, scope: "proj-1" }, rows: [sharedB, uniqueC] },
		];

		const reply = await judgePrecisionRelations(complete, batch);
		expect(capturedPrompt.split(sharedA.text).length - 1).toBe(1);
		expect(capturedPrompt.split(sharedB.text).length - 1).toBe(1);
		expect(capturedPrompt.split(uniqueC.text).length - 1).toBe(1);

		const payload = JSON.parse(capturedPrompt.trimEnd().split("\n").at(-1) ?? "null") as {
			facts: Array<{ index: number; rows: Array<Record<string, unknown>> }>;
		};
		expect(payload.facts[0]?.rows).toEqual([
			{ id: "row-a", text: sharedA.text, by: "owner", scope: "proj-1" },
			{ id: "row-b", text: sharedB.text, by: "assistant", scope: "global" },
		]);
		expect(payload.facts[1]?.rows).toEqual([
			{ id: "row-a" },
			{ id: "row-b" },
			{ id: "row-c", text: uniqueC.text, by: "owner", scope: "proj-1" },
		]);
		expect(payload.facts[2]?.rows).toEqual([{ id: "row-b" }, { id: "row-c" }]);

		// Reply validation still checks every fact against all of its candidate rows.
		for (const item of batch) {
			const relations = precisionRelations(reply.facts, item.fact.index, item.rows);
			expect(relations.map((r) => r.id)).toEqual(item.rows.map((r) => r.id));
		}
	});
});
