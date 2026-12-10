import { z } from "zod";
import { AGGREGATION_OPERATIONS, MEMORY_CATEGORIES, type MemoryCategory } from "../engine/shared/types";

export type JsonValue = z.infer<ReturnType<typeof z.json>>;
export type HostContext = {
	observeSessionUuid?: string;
	agentId?: string;
	sessionKey?: string;
	sessionId?: string;
	sessionTimezone?: string;
	workspace?: string;
	sessionFile?: string;
	surface?: string;
	boundary?: "new" | "reset" | "session-end";
	systemCaller?: boolean;
	at?: number;
};
/** Every call reads `project` plus the shared global memory; writes land on `project`. */
export type ScopeCtx = { principal: string; project: string; session: string; host?: HostContext };
export type Message = {
	role: "system" | "developer" | "user" | "assistant" | "tool";
	content: JsonValue;
	at: number;
};
export type Turn = { turnId: string; rewindEpoch: number; messages: Message[] };
export type AgentModelRegistration = { baseUrl: string; credential: string; model: string };
export type Registration = {
	skinId: string;
	model?: AgentModelRegistration;
};
export type InitRegistration = Registration;
export type RecallOptions = {
	corpus?: "memory" | "wiki" | "all" | "sessions";
	source?: "auto" | "manual" | "native";
	injectionPhase?: "session-start" | "prompt" | "first-prompt";
	loadedFiles?: Array<{ path: string; sha256: string; bytes: number }>;
	observePrompt?: boolean;
	maxChars?: number;
	limit?: number;
	minScore?: number;
	category?: MemoryCategory;
	includeMetadata?: boolean;
	includeHistory?: boolean;
	includeRefused?: boolean;
	tokenBudget?: number;
	externalReference?: string;
	externalReferenceVisibility?: "public" | "private";
	aggregation?: { operation: (typeof AGGREGATION_OPERATIONS)[number]; terms: string[] };
};
export type Mutation =
	| { op: "undo"; id: string }
	| { op: "correct"; id: string; content: string }
	| { op: "store"; content: string; category?: MemoryCategory; importance?: number; metadata?: Record<string, JsonValue> }
	| { op: "forget"; id?: string; query?: string; suppressKey?: { subject: string; attribute: string }; suppressContent?: string; minScore?: number; maxDelete?: number; confirm?: boolean }
	| { op: "update"; id: string; text?: string; category?: MemoryCategory; importance?: number; metadata?: Record<string, JsonValue>; timestamp?: number }
	| { op: "clear"; confirm: boolean; all?: boolean }
	| { op: "resolveReflection"; memoryId?: string; query?: string; dryRun?: boolean; note?: string; limit?: number };
export type Inspection =
	| { op: "precision" }
	| { op: "storage" }
	| { op: "stats"; scope?: string }
	| { op: "list"; category?: MemoryCategory; limit?: number; offset?: number; importanceMin?: number }
	| { op: "get"; id?: string; path?: string; from?: number; lines?: number }
	| { op: "listReflection"; limit?: number; unresolvedOnly?: boolean }
	| { op: "projects" }
	| { op: "currentProject"; workspace: string };
export type UsageSignal = {
	event: "inject" | "used" | "rejected" | "tool-error";
	memoryIds: string[];
	toolName?: string;
	text?: string;
	error?: JsonValue;
	result?: JsonValue;
	at: number;
};
/** What the host agent did, for the skin's observe session: a prompt, a host model call, a tool call, or a permission decision. */
export type HostDecision = "allow" | "deny";
export type HostEvent =
	| { kind: "prompt"; prompt: string }
	| { kind: "llm"; model: string; promptTokens: number; completionTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; latencyMs: number }
	| { kind: "tool"; toolName: string; decision: HostDecision; inputHash?: string; outputHash?: string; input?: string; output?: string; latencyMs: number }
	| { kind: "permission"; permissionKind: string; decision: HostDecision; target: string };
export interface ContractInputs {
	init: { scope: ScopeCtx; registration: InitRegistration };
	hostEvent: { scope: ScopeCtx; event: HostEvent };
	getRecall: { query: string; scope: ScopeCtx; options: RecallOptions };
	capture: { turn: Turn; scope: ScopeCtx };
	mutate: { op: Mutation; scope: ScopeCtx };
	inspect: { op: Inspection; scope: ScopeCtx };
	recordUsage: { recallId: string; signal: UsageSignal; scope: ScopeCtx };
	onSessionEnd: { messages: Message[]; scope: ScopeCtx };
	staticBlock: { scope: ScopeCtx };
}

const nonempty = z.string().min(1).refine((value) => value.trim().length > 0);
const timestamp = z.number().finite().nonnegative();
const category = z.enum(MEMORY_CATEGORIES);
const metadata = z.record(z.string(), z.json());
export const scopeSchema: z.ZodType<ScopeCtx, unknown> = z.object({
	principal: nonempty, project: nonempty, session: nonempty,
	host: z.object({
		observeSessionUuid: z.uuid().optional(),
		agentId: z.string().optional(), sessionKey: z.string().optional(),
		sessionId: z.string().optional(), sessionTimezone: z.string().optional(),
		workspace: z.string().optional(), sessionFile: z.string().optional(),
		surface: z.string().optional(),
		boundary: z.enum(["new", "reset", "session-end"]).optional(), at: timestamp.optional(),
		systemCaller: z.boolean().optional(),
	}).optional(),
});
export const messageSchema: z.ZodType<Message, unknown> = z.object({
	role: z.enum(["system", "developer", "user", "assistant", "tool"]),
	content: z.json(), at: timestamp,
});
export const turnSchema: z.ZodType<Turn, unknown> = z.object({
	turnId: nonempty, rewindEpoch: z.number().int().nonnegative(), messages: z.array(messageSchema),
});
export const registrationSchema: z.ZodType<Registration, unknown> = z.strictObject({
	skinId: nonempty,
	model: z.object({
		baseUrl: z.url({ protocol: /^https?$/ }), credential: z.string(), model: nonempty,
	}).optional(),
});
export const initRegistrationSchema: z.ZodType<InitRegistration, unknown> = registrationSchema;
export const recallOptionsSchema: z.ZodType<RecallOptions, unknown> = z.object({
	corpus: z.enum(["memory", "wiki", "all", "sessions"]).default("memory"),
	source: z.enum(["auto", "manual", "native"]).optional(),
	injectionPhase: z.enum(["session-start", "prompt", "first-prompt"]).optional(),
	loadedFiles: z.array(z.object({
		path: z.string(), sha256: z.string(), bytes: z.number().int().nonnegative(),
	})).optional(),
	observePrompt: z.boolean().optional(),
	maxChars: z.number().int().nonnegative().optional(),
	limit: z.number().int().optional(), minScore: z.number().finite().optional(),
	category: category.optional(), includeMetadata: z.boolean().optional(),
	includeHistory: z.boolean().optional(), includeRefused: z.boolean().optional(),
	tokenBudget: z.number().int().optional(), externalReference: z.string().optional(),
	externalReferenceVisibility: z.enum(["public", "private"]).optional(),
	aggregation: z.object({
		operation: z.enum(AGGREGATION_OPERATIONS),
		terms: z.array(z.string().trim().min(1).max(128)).min(1).max(8),
	}).optional(),
});
export const mutationSchema: z.ZodType<Mutation, unknown> = z.discriminatedUnion("op", [
	z.strictObject({ op: z.literal("correct"), id: nonempty, content: nonempty }),
	z.object({ op: z.literal("store"), content: nonempty,
		category: category.optional(),
		importance: z.number().finite().optional(), metadata: metadata.optional() }),
	z.object({ op: z.literal("forget"), id: nonempty.optional(), query: nonempty.optional(),
		suppressKey: z.object({ subject: nonempty, attribute: nonempty }).optional(),
		suppressContent: nonempty.optional(), minScore: z.number().finite().optional(),
		maxDelete: z.number().int().positive().optional(), confirm: z.boolean().optional(),
	}).refine((value) => [value.id, value.query, value.suppressKey, value.suppressContent]
		.filter((item) => item !== undefined).length === 1),
	z.object({ op: z.literal("update"), id: nonempty,
		text: nonempty.optional(), category: category.optional(),
		importance: z.number().finite().optional(), metadata: metadata.optional(),
		timestamp: z.number().int().nonnegative().optional(),
	}).refine((value) => value.text !== undefined || value.category !== undefined
		|| value.importance !== undefined || value.metadata !== undefined || value.timestamp !== undefined),
	z.object({ op: z.literal("clear"), confirm: z.boolean(), all: z.boolean().optional() }),
	z.object({ op: z.literal("resolveReflection"), memoryId: nonempty.optional(),
		query: nonempty.optional(), dryRun: z.boolean().optional(), note: z.string().optional(),
		limit: z.number().int().optional(),
	}).refine((value) => (value.memoryId !== undefined) !== (value.query !== undefined)),
	z.strictObject({ op: z.literal("undo"), id: nonempty }),
]);
export const inspectionSchema: z.ZodType<Inspection, unknown> = z.discriminatedUnion("op", [
	z.object({ op: z.literal("storage") }),
	z.object({ op: z.literal("stats"), scope: nonempty.optional() }),
	z.object({ op: z.literal("list"), category: category.optional(),
		limit: z.number().int().optional(), offset: z.number().int().optional(),
		importanceMin: z.number().finite().optional() }),
	z.object({ op: z.literal("get"), id: nonempty.optional(), path: nonempty.optional(),
		from: z.number().int().positive().optional(), lines: z.number().int().positive().optional(),
	}).refine((value) => (value.id !== undefined) !== (value.path !== undefined)),
	z.object({ op: z.literal("listReflection"), limit: z.number().int().optional(),
		unresolvedOnly: z.boolean().optional() }),
	z.object({ op: z.literal("projects") }),
	z.object({ op: z.literal("currentProject"), workspace: nonempty }),
	z.object({ op: z.literal("precision") }),
]);
export const usageSignalSchema: z.ZodType<UsageSignal, unknown> = z.object({
	event: z.enum(["inject", "used", "rejected", "tool-error"]), memoryIds: z.array(nonempty),
	toolName: nonempty.optional(), text: z.string().optional(), error: z.json().optional(), result: z.json().optional(), at: timestamp,
});
const count = z.number().int().nonnegative();
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
export const hostEventSchema: z.ZodType<HostEvent, unknown> = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("prompt"), prompt: z.string() }),
	z.object({ kind: z.literal("llm"), model: nonempty, promptTokens: count, completionTokens: count,
		cacheReadTokens: count.optional(), cacheWriteTokens: count.optional(), latencyMs: timestamp }),
	z.object({ kind: z.literal("tool"), toolName: nonempty, decision: z.enum(["allow", "deny"]),
		inputHash: sha256Hex.optional(), outputHash: sha256Hex.optional(), input: z.string().optional(), output: z.string().optional(), latencyMs: timestamp }),
	z.object({ kind: z.literal("permission"), permissionKind: nonempty, decision: z.enum(["allow", "deny"]), target: z.string() }),
]);
export const inputSchemas: { [K in keyof ContractInputs]: z.ZodType<ContractInputs[K], unknown> } = {
	init: z.object({ scope: scopeSchema, registration: initRegistrationSchema }),
	hostEvent: z.object({ scope: scopeSchema, event: hostEventSchema }),
	getRecall: z.object({ query: nonempty, scope: scopeSchema, options: recallOptionsSchema }),
	capture: z.object({ turn: turnSchema, scope: scopeSchema }),
	mutate: z.object({ op: mutationSchema, scope: scopeSchema }),
	inspect: z.object({ op: inspectionSchema, scope: scopeSchema }),
	recordUsage: z.object({ recallId: nonempty, signal: usageSignalSchema, scope: scopeSchema }),
	onSessionEnd: z.object({ messages: z.array(messageSchema), scope: scopeSchema }),
	staticBlock: z.object({ scope: scopeSchema }),
};
