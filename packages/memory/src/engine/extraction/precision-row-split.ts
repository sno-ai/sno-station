import { closeMemoryRow, readMemorySourceOrderOrOldest } from "../../store/memory-source-order";
import type { MemoryStore } from "../../store/store";
import type { MemoryEntry } from "../shared/types";

/** All id references move inside the caller's mutation transaction. */
export function moveReferences(store: MemoryStore, from: string, to: string, includeExceptions = true): void {
	const rows = store.sqlite.prepare(`SELECT id, metadata FROM nodix_memories WHERE
		json_extract(metadata, '$.overrides_shared') = ? OR json_extract(metadata, '$.superseded_by') = ?
		OR EXISTS (SELECT 1 FROM json_each(json_extract(metadata, '$.precision_recheck_with')) WHERE value = ?)`)
		.all(from, from, from) as Array<{ id: string; metadata: string }>;
	for (const row of rows) {
		const data: Record<string, unknown> = JSON.parse(row.metadata);
		if (includeExceptions && data.overrides_shared === from) data.overrides_shared = to;
		if (data.superseded_by === from) data.superseded_by = to;
		if (Array.isArray(data.precision_recheck_with)) data.precision_recheck_with = [...new Set(data.precision_recheck_with.map(id => id === from ? to : id))];
		store.sqlite.prepare("UPDATE nodix_memories SET metadata = ? WHERE id = ?").run(JSON.stringify(data), row.id);
	}
}

export async function writePrecisionSplit(store: MemoryStore, older: MemoryEntry, parts: { replaced: string; kept: string },
	now: number, onSplit: (replaced: MemoryEntry, kept: MemoryEntry) => void, beforeClose?: () => void): Promise<void> {
	const data: Record<string, unknown> = JSON.parse(older.metadata);
	const order = readMemorySourceOrderOrOldest(older.metadata);
	const sourceOrder = {
		...order,
		split_step: (order.split_step ?? 0) + 1,
	};
	const metadata = {
		asserted_by: data.asserted_by, precision_kind: data.precision_kind, source_span: data.source_span,
		precision_admission: data.precision_admission, writer_agent_id: data.writer_agent_id,
		section_name: data.section_name, start_label: data.start_label,
		source_order: sourceOrder, merge_lineage: [older.id],
	};
	await store.bulkStore([parts.replaced, parts.kept].map((text, index) => ({
		text, category: older.category, projectId: older.projectId, importance: older.importance,
		timestamp: older.timestamp, timezone: older.timezone, offlineFamily: true,
		metadata: JSON.stringify({ ...metadata, overrides_shared: index === 0 ? data.overrides_shared : undefined }),
	})), ([replaced, kept]) => {
		beforeClose?.();
		const current = store.getById(older.id);
		if (!current || current.contentHash !== older.contentHash || JSON.parse(current.metadata).superseded_by) {
			throw new Error("Memory changed before splitting it");
		}
		if (replaced?.storeWriteOutcome !== "created" || kept?.storeWriteOutcome !== "created") {
			throw new Error("Replacement split did not produce two new memories");
		}
		closeMemoryRow(store.sqlite, { targetRowId: older.id, closingRowId: replaced.id, closingOrder: sourceOrder,
			closingValidFrom: null, supersededAt: now, supersedeReason: "split" });
		moveReferences(store, older.id, replaced.id);
		onSplit(replaced, kept);
	});
}
