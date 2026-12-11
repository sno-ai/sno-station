import { describe, expect, it } from "vitest";
import attributeDictionary from "../../../../packages/memory/config/attribute-dictionary.json" with { type: "json" };
import stateVocabulary from "../../../../packages/memory/config/state-vocabulary.json" with { type: "json" };
import type { AtomicCapturedFact } from "../../../../packages/memory/src/engine/extraction/atomic-extraction-reply";
import {
	type AtomicGenericExtractionInput,
	buildAtomicEnrichmentPrompt,
} from "../../../../packages/memory/src/engine/extraction/atomic-generic-extractor";

function enrichmentInput(): AtomicGenericExtractionInput {
	return {
		captureMode: "work",
		turns: [
			{ role: "user", content: "Use strict mode in this repo." },
			{ role: "assistant", content: "Understood." },
		],
		runParameters: { maxInputTokens: 4_096, outputTokenBudget: 2_048, subchunkCount: 1 },
		sessionDateTime: "2026-12-10T05:00:00Z",
	} as AtomicGenericExtractionInput;
}

function makeFact(id: number, subjectKind: AtomicCapturedFact["subject_kind"]): AtomicCapturedFact {
	return {
		id,
		kind: "rule",
		fact: `Fact ${id}`,
		subject: subjectKind === "user" ? "the user" : subjectKind === "agent" ? "agent" : "project",
		subject_kind: subjectKind,
		temporal_phrase: null,
		ended_at_phrase: null,
		source_span: { turn_index: 0, quote: "Use strict mode in this repo." },
	};
}

function lineSlugs(prompt: string, prefix: string): string[] {
	const line = prompt.split("\n").find((entry) => entry.startsWith(prefix));
	expect(line, `missing ${prefix}`).toBeDefined();
	const value = (line ?? "").slice(prefix.length);
	return value === "[]" ? [] : value.split(",");
}

describe("compact enrichment dictionaries", () => {
	it("sends attribute slug lists only when a fact in the batch can use them", () => {
		const allPersonSlugs = attributeDictionary.slugs.map(({ slug }) => slug);
		const allThingSlugs = stateVocabulary.slugs.map(({ slug }) => slug);

		const thingOnly = buildAtomicEnrichmentPrompt(enrichmentInput(), [makeFact(0, "named_entity")]);
		expect(lineSlugs(thingOnly, "person_attribute_slugs: ")).toEqual([]);
		expect(lineSlugs(thingOnly, "thing_attribute_slugs: ")).toEqual(allThingSlugs);

		const userOnly = buildAtomicEnrichmentPrompt(enrichmentInput(), [makeFact(0, "user")]);
		expect(lineSlugs(userOnly, "person_attribute_slugs: ")).toEqual(allPersonSlugs);
		expect(lineSlugs(userOnly, "thing_attribute_slugs: ")).toEqual([]);

		const agentOnly = buildAtomicEnrichmentPrompt(enrichmentInput(), [makeFact(0, "agent")]);
		expect(lineSlugs(agentOnly, "person_attribute_slugs: ")).toEqual([]);
		expect(lineSlugs(agentOnly, "thing_attribute_slugs: ")).toEqual([]);

		const mixed = buildAtomicEnrichmentPrompt(enrichmentInput(), [
			makeFact(0, "user"),
			makeFact(1, "unresolved"),
		]);
		expect(lineSlugs(mixed, "person_attribute_slugs: ")).toEqual(allPersonSlugs);
		expect(lineSlugs(mixed, "thing_attribute_slugs: ")).toEqual(allThingSlugs);
		expect(Buffer.byteLength(thingOnly, "utf8")).toBeLessThan(Buffer.byteLength(mixed, "utf8") - 2_500);
	});
});
