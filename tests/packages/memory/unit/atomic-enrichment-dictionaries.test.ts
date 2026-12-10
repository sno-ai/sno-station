import { describe, expect, it } from "vitest";
import attributeDictionary from "../../../../packages/memory/config/attribute-dictionary.json" with { type: "json" };
import relationDictionary from "../../../../packages/memory/config/relation-dictionary.json" with { type: "json" };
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

function lineJson(prompt: string, prefix: string): unknown {
	const line = prompt.split("\n").find((entry) => entry.startsWith(prefix));
	expect(line, `missing ${prefix}`).toBeDefined();
	return JSON.parse((line ?? "").slice(prefix.length));
}

describe("compact enrichment dictionaries", () => {
	it("omits internal ratified flags and empty inverse_synonyms while keeping all relation definitions", () => {
		const prompt = buildAtomicEnrichmentPrompt(enrichmentInput(), [makeFact(0, "named_entity")]);
		const relLine = prompt.split("\n").find((entry) => entry.startsWith("relation_dictionary: ")) ?? "";
		expect(relLine).not.toContain('"ratified"');
		expect(relLine).not.toContain('"inverse_synonyms":[]');

		const parsed = lineJson(prompt, "relation_dictionary: ") as Array<{
			type: string;
			covers: string;
			synonyms: string[];
			inverse_synonyms?: string[];
		}>;
		expect(parsed).toHaveLength(relationDictionary.relations.length);
		for (const expected of relationDictionary.relations) {
			const actual = parsed.find((item) => item.type === expected.type);
			expect(actual).toBeDefined();
			expect(actual?.covers).toBe(expected.covers);
			expect(actual?.synonyms).toEqual(expected.synonyms);
			if (expected.inverse_synonyms.length > 0) {
				expect(actual?.inverse_synonyms).toEqual(expected.inverse_synonyms);
			} else {
				expect(actual).not.toHaveProperty("inverse_synonyms");
			}
		}
		expect(Buffer.byteLength(relLine, "utf8")).toBeLessThan(
			Buffer.byteLength(`relation_dictionary: ${JSON.stringify(relationDictionary.relations)}`, "utf8") - 1_000,
		);
	});

	it("sends attribute slug lists only when a fact in the batch can use them", () => {
		const allPersonSlugs = attributeDictionary.slugs.map(({ slug }) => slug);
		const allThingSlugs = stateVocabulary.slugs.map(({ slug }) => slug);

		const thingOnly = buildAtomicEnrichmentPrompt(enrichmentInput(), [makeFact(0, "named_entity")]);
		expect(lineJson(thingOnly, "person_attribute_slugs: ")).toEqual([]);
		expect(lineJson(thingOnly, "thing_attribute_slugs: ")).toEqual(allThingSlugs);

		const userOnly = buildAtomicEnrichmentPrompt(enrichmentInput(), [makeFact(0, "user")]);
		expect(lineJson(userOnly, "person_attribute_slugs: ")).toEqual(allPersonSlugs);
		expect(lineJson(userOnly, "thing_attribute_slugs: ")).toEqual([]);

		const agentOnly = buildAtomicEnrichmentPrompt(enrichmentInput(), [makeFact(0, "agent")]);
		expect(lineJson(agentOnly, "person_attribute_slugs: ")).toEqual([]);
		expect(lineJson(agentOnly, "thing_attribute_slugs: ")).toEqual([]);

		const mixed = buildAtomicEnrichmentPrompt(enrichmentInput(), [
			makeFact(0, "user"),
			makeFact(1, "unresolved"),
		]);
		expect(lineJson(mixed, "person_attribute_slugs: ")).toEqual(allPersonSlugs);
		expect(lineJson(mixed, "thing_attribute_slugs: ")).toEqual(allThingSlugs);
		expect(Buffer.byteLength(thingOnly, "utf8")).toBeLessThan(Buffer.byteLength(mixed, "utf8") - 2_500);
	});
});
