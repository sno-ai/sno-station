import { describe, expect, it } from "vitest";
import type { AtomicCapturedFact } from "../../../../packages/memory/src/engine/extraction/atomic-extraction-reply";
import {
	type AtomicGenericExtractionInput,
	buildAtomicCapturePrompt,
	buildAtomicEnrichmentPrompt,
} from "../../../../packages/memory/src/engine/extraction/atomic-generic-extractor";
import { atomicExtractionSkillReference } from "../../../../packages/memory/src/engine/extraction/atomic-extraction-skill";
import { ATOMIC_DATA_INSTRUCTION } from "../../../../packages/memory/src/engine/extraction/atomic-replacement-sanitizer";

function makeInput(overrides: Partial<AtomicGenericExtractionInput> = {}): AtomicGenericExtractionInput {
	return {
		captureMode: "work",
		turns: [
			{ role: "user", content: "Deploy after running lint." },
			{ role: "assistant", content: "Noted." },
		],
		runParameters: { maxInputTokens: 4_096, outputTokenBudget: 2_048, subchunkCount: 1 },
		sessionDateTime: "2026-12-10T05:00:00Z",
		...overrides,
	} as AtomicGenericExtractionInput;
}

const SAMPLE_FACT: AtomicCapturedFact = {
	id: 0,
	kind: "rule",
	fact: "Deploy after running lint.",
	subject: "project",
	subject_kind: "named_entity",
	temporal_phrase: null,
	ended_at_phrase: null,
	source_span: { turn_index: 0, quote: "Deploy after running lint." },
};

describe("atomic lane context trimming and data-instruction deduplication", () => {
	it("omits surrounding-context and empty context blocks when neither side has turns", () => {
		const surrounding = atomicExtractionSkillReference("surrounding-context");
		const capture = buildAtomicCapturePrompt(makeInput());
		const enrichment = buildAtomicEnrichmentPrompt(makeInput(), [SAMPLE_FACT]);

		for (const prompt of [capture, enrichment]) {
			expect(prompt).not.toContain(surrounding);
			expect(prompt).not.toContain("preceding_context:");
			expect(prompt).not.toContain("following_context:");
			expect(prompt.split(ATOMIC_DATA_INSTRUCTION).length - 1).toBe(1);
		}
	});

	it("keeps non-empty surrounding context while emitting the data instruction once per prompt", () => {
		const surrounding = atomicExtractionSkillReference("surrounding-context");
		const withBoth = makeInput({
			contextTurns: [{ role: "user", content: "Earlier turn." }],
			followingTurns: [{ role: "user", content: "Later turn." }],
		});
		const enrichment = buildAtomicEnrichmentPrompt(withBoth, [SAMPLE_FACT]);

		expect(enrichment).toContain(surrounding);
		expect(enrichment).toContain("preceding_context:");
		expect(enrichment).toContain("Earlier turn.");
		expect(enrichment).toContain("following_context:");
		expect(enrichment).toContain("Later turn.");
		expect(enrichment.split(ATOMIC_DATA_INSTRUCTION).length - 1).toBe(1);
		expect(enrichment.split("<take>\n").length - 1).toBe(4);
	});
});
