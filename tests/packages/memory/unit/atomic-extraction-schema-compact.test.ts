import { describe, expect, it } from "vitest";
import {
	ATOMIC_CAPTURE_RESPONSE_JSON_SCHEMA,
	ATOMIC_ENRICHMENT_RESPONSE_JSON_SCHEMA,
	ATOMIC_WORK_CAPTURE_RESPONSE_JSON_SCHEMA,
} from "../../../../packages/memory/src/engine/extraction/atomic-extraction-reply";

describe("compact atomic extraction JSON schemas", () => {
	it("deduplicates calendar and timezone definitions in the enrichment schema without losing constraints", () => {
		const serialized = JSON.stringify(ATOMIC_ENRICHMENT_RESPONSE_JSON_SCHEMA);
		expect(Buffer.byteLength(serialized, "utf8")).toBeLessThan(3_600);
		expect(serialized).not.toContain("9007199254740991");

		const timezoneDescription = "A valid IANA time zone identifier or fixed UTC offset";
		expect(serialized.split(timezoneDescription).length - 1).toBe(1);

		const schema = ATOMIC_ENRICHMENT_RESPONSE_JSON_SCHEMA as {
			properties: { enrichments: { items: { properties: Record<string, { $ref?: string }> } } };
			$defs?: Record<string, unknown>;
		};
		const itemProps = schema.properties.enrichments.items.properties;
		expect(itemProps.time?.$ref).toBeDefined();
		expect(itemProps.ended_time?.$ref).toBe(itemProps.time?.$ref);

		const defKey = itemProps.time?.$ref?.replace("#/$defs/", "") ?? "";
		const calendarDef = schema.$defs?.[defKey] as { oneOf?: Array<{ properties?: { kind?: { const?: string } } }> };
		expect(calendarDef?.oneOf?.map((variant) => variant.properties?.kind?.const)).toEqual([
			"none",
			"unresolved",
			"absolute",
			"relative",
			"weekday",
		]);
	});

	it("strips safe-integer boilerplate from capture schemas", () => {
		for (const schema of [ATOMIC_CAPTURE_RESPONSE_JSON_SCHEMA, ATOMIC_WORK_CAPTURE_RESPONSE_JSON_SCHEMA]) {
			const serialized = JSON.stringify(schema);
			expect(serialized).not.toContain("9007199254740991");
			expect(serialized).not.toContain('"$schema"');
			expect(Buffer.byteLength(serialized, "utf8")).toBeLessThan(1_250);
		}
	});
});
