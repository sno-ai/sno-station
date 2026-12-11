import { describe, expect, it } from "vitest";
import attributeDictionary from "../../../../packages/memory/config/attribute-dictionary.json" with { type: "json" };
import relationDictionary from "../../../../packages/memory/config/relation-dictionary.json" with { type: "json" };
import stateVocabulary from "../../../../packages/memory/config/state-vocabulary.json" with { type: "json" };
import type { AtomicCapturedFact } from "../../../../packages/memory/src/engine/extraction/atomic-extraction-reply";
import {
	type AtomicGenericExtractionInput,
	buildAtomicEnrichmentPrompt,
} from "../../../../packages/memory/src/engine/extraction/atomic-generic-extractor";

const INPUT = {
	captureMode: "work",
	turns: [
		{ role: "user", content: "Keep PRs small and signed off." },
		{ role: "assistant", content: "Understood." },
	],
	runParameters: { maxInputTokens: 4_096, outputTokenBudget: 2_048, subchunkCount: 1 },
	sessionDateTime: "2026-12-10T05:00:00Z",
} as AtomicGenericExtractionInput;

const FACT: AtomicCapturedFact = {
	id: 0,
	kind: "rule",
	fact: "Keep PRs small and signed off.",
	subject: "project",
	subject_kind: "named_entity",
	temporal_phrase: null,
	ended_at_phrase: null,
	source_span: { turn_index: 0, quote: "Keep PRs small and signed off." },
};

describe("plain-text enrichment dictionaries without JSON double-escaping", () => {
	it("renders slugs and relations without JSON quotes or repeated keys while preserving every entry", () => {
		// One user fact and one thing fact, so both attribute slug lists are sent.
		const prompt = buildAtomicEnrichmentPrompt(INPUT, [FACT, { ...FACT, id: 1, subject: "the user", subject_kind: "user" }]);
		const personLine = prompt.split("\n").find((line) => line.startsWith("person_attribute_slugs: ")) ?? "";
		const thingLine = prompt.split("\n").find((line) => line.startsWith("thing_attribute_slugs: ")) ?? "";
		const relSection = prompt.split("relation_dictionary:\n")[1]?.split("\n\nresponse_schema:")[0] ?? "";

		expect(personLine).not.toContain('"');
		expect(thingLine).not.toContain('"');
		expect(personLine.slice("person_attribute_slugs: ".length).split(",")).toEqual(
			attributeDictionary.slugs.map(({ slug }) => slug),
		);
		expect(thingLine.slice("thing_attribute_slugs: ".length).split(",")).toEqual(
			stateVocabulary.slugs.map(({ slug }) => slug),
		);

		const relLines = relSection.split("\n");
		expect(relLines).toHaveLength(relationDictionary.relations.length);
		for (const relation of relationDictionary.relations) {
			const line = relLines.find((entry) => entry.startsWith(`${relation.type}: `));
			expect(line, `missing ${relation.type}`).toBeDefined();
			expect(line).toContain(relation.covers);
			for (const synonym of relation.synonyms) expect(line).toContain(synonym);
			if (relation.inverse_synonyms.length > 0) {
				for (const inv of relation.inverse_synonyms) expect(line).toContain(inv);
			} else {
				expect(line).not.toContain("inverse_synonyms:");
			}
		}

		// Plain formatting saves >3,000 bytes after JSON HTTP wire encoding compared to JSON.stringify.
		const oldWireBytes = Buffer.byteLength(
			JSON.stringify(
				[
					`person_attribute_slugs: ${JSON.stringify(attributeDictionary.slugs.map(({ slug }) => slug))}`,
					`thing_attribute_slugs: ${JSON.stringify(stateVocabulary.slugs.map(({ slug }) => slug))}`,
					`relation_dictionary: ${JSON.stringify(relationDictionary.relations)}`,
				].join("\n\n"),
			),
			"utf8",
		);
		const newWireBytes = Buffer.byteLength(
			JSON.stringify([personLine, thingLine, `relation_dictionary:\n${relSection}`].join("\n\n")),
			"utf8",
		);
		expect(oldWireBytes - newWireBytes).toBeGreaterThan(3_000);
	});
});
