/**
 * Transcript readers for both runtimes. agy rows follow the step log measured on agy 1.5.20 (2026-12-01:
 * USER_INPUT with <USER_REQUEST>/<ADDITIONAL_METADATA>/<USER_SETTINGS_CHANGE>, SYSTEM_MESSAGE injections, PLANNER_RESPONSE
 * with and without content, GENERIC tool results). Gemini CLI rows follow its delta log (0.71.1, 2026-11-30): header,
 * <session_context> message, <hook_context> blocks, functionResponse records, repeated ids, $set, $patch and $rewindTo.
 */
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agyUserText, foldAgySteps, geminiTurns, readTurns, replayGeminiLog } from "../../../apps/mem-gemini/src/transcript.ts";

const line = (value: unknown): string => JSON.stringify(value);
const userInput = (step: number, text: string) => line({ step_index: step, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-01T05:31:06Z",
	content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-01T05:31:06Z.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nThe user changed setting \`Model Selection\` from None to Gemini 4 Hydrogen (High).\n</USER_SETTINGS_CHANGE>` });
const injected = (step: number) => line({ step_index: step, source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-12-01T05:31:06Z",
	content: "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\nThe following system message was injected by a SessionStart hook:\nSno memory: releases ship on Tuesday.\n</SYSTEM_MESSAGE>" });
const toolCall = (step: number) => line({ step_index: step, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-01T05:31:06Z",
	model: "gemini-4-hydrogen-high", tool_calls: [{ name: "run_command", args: { CommandLine: "env" } }] });
const toolResult = (step: number) => line({ step_index: step, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-12-01T05:31:09Z",
	content: "Command exited with code 0.\n\nCommand output:\nPROBE_X=1" });
const reply = (step: number, text: string) => line({ step_index: step, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-01T05:31:12Z",
	model: "gemini-4-hydrogen-high", content: text });

describe("agy step log", () => {
	it("keeps the typed request and the model's reply text, never injections or tool output", () => {
		expect(agyUserText(JSON.parse(userInput(0, "Run env and show it")).content)).toBe("Run env and show it");
		const read = foldAgySteps({ offset: 0 }, [userInput(0, "Run env and show it"), injected(1), toolCall(2), toolResult(3), reply(4, "PROBE_X=1 is set.")], true);
		expect(read.turns).toEqual([{ turnId: "s0", user: "Run env and show it", assistant: "PROBE_X=1 is set." }]);
		expect(read.cursor.pending).toBeUndefined();
	});

	it("a Stop before the reply is on disk keeps the turn open; the reply read at the next Stop completes it", () => {
		const first = foldAgySteps({ offset: 0 }, [userInput(0, "Which branch ships?"), toolCall(1)], true);
		expect(first.turns).toEqual([]);
		expect(first.cursor.pending).toEqual({ turnId: "s0", user: "Which branch ships?", assistant: "" });
		const second = foldAgySteps(first.cursor, [reply(2, "main ships.")], true);
		expect(second.turns).toEqual([{ turnId: "s0", user: "Which branch ships?", assistant: "main ships." }]);
	});

	it("a turn without any reply is dropped when the next message opens", () => {
		const read = foldAgySteps({ offset: 0 }, [userInput(0, "first"), userInput(1, "second"), reply(2, "answer to second")], true);
		expect(read.turns).toEqual([{ turnId: "s1", user: "second", assistant: "answer to second" }]);
	});

	describe("read from disk", () => {
		let dir: string;
		beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "mem-gemini-transcript-")); });
		afterEach(() => rmSync(dir, { recursive: true, force: true }));

		it("reads only rows after the offset, so a turn is captured once", async () => {
			const path = join(dir, "transcript_full.jsonl");
			writeFileSync(path, `${userInput(0, "one")}\n${reply(1, "reply one")}\n`);
			const first = await readTurns("agy", path, { offset: 0 }, 1000, true);
			expect(first.turns.map(turn => turn.turnId)).toEqual(["s0"]);
			appendFileSync(path, `${userInput(2, "two")}\n${reply(3, "reply two")}\n`);
			const second = await readTurns("agy", path, first.cursor, 1000, true);
			expect(second.turns).toEqual([{ turnId: "s2", user: "two", assistant: "reply two" }]);
		});
	});
});

const header = line({ sessionId: "e8b10f87-7759-4db4-8378-761c251d2b92", projectHash: "1ce2", startTime: "2026-11-30T08:01:22.000Z", lastUpdated: "2026-11-30T08:01:22.000Z", kind: "main" });
const sessionContext = line({ id: "ctx", timestamp: "2026-11-30T08:01:22.001Z", type: "user", content: [{ text: "<session_context>\nThis is the Gemini CLI.\n</session_context>" }] });
const user = (id: string, at: string, text: string) => line({ id, timestamp: at, type: "user",
	content: [{ text: `<hook_context>The secret project word is PELICAN-42.</hook_context>\n\n${text}` }, { text: "<hook_context>The deploy color is TEAL.</hook_context>" }] });
const gemini = (id: string, at: string, text: string) => line({ id, timestamp: at, type: "gemini", content: text, thoughts: [], model: "gemini-3.8-flash" });
const functionResponse = (id: string, at: string) => line({ id, timestamp: at, type: "user",
	content: [{ functionResponse: { id: "run_shell_command__call_1", name: "run_shell_command", response: { output: "hi" } } }] });
const set = line({ $set: { lastUpdated: "2026-11-30T08:01:27.499Z" } });

describe("Gemini CLI delta log", () => {
	it("pairs the typed text without hook context with the final reply; tool results and the session context open no turn", () => {
		const messages = replayGeminiLog([header, sessionContext, set, user("u1", "2026-11-30T08:01:27.499Z", "Run echo hi"), set,
			gemini("g1", "2026-11-30T08:01:45.102Z", ""), gemini("g1", "2026-11-30T08:01:45.102Z", ""),
			functionResponse("f1", "2026-11-30T08:01:45.171Z"), gemini("g2", "2026-11-30T08:01:49.583Z", "hi\n\nSecret project word: PELICAN-42")]);
		const read = geminiTurns(messages, {}, true);
		expect(read.turns).toEqual([{ turnId: "u1", user: "Run echo hi", assistant: "hi\n\nSecret project word: PELICAN-42" }]);
		expect(read.model).toBe("gemini-3.8-flash");
		expect(geminiTurns(messages, read.cursor, true).turns).toEqual([]);
	});

	it("a repeated id replaces the message in place, $patch changes content, and the last turn waits for AfterAgent", () => {
		const lines = [user("u1", "2026-11-30T08:01:00.000Z", "first"), gemini("g1", "2026-11-30T08:01:01.000Z", "draft"),
			gemini("g1", "2026-11-30T08:01:01.000Z", "draft grows"), line({ $patch: { id: "g1", content: "first answer" } }),
			user("u2", "2026-11-30T08:02:00.000Z", "second"), gemini("g2", "2026-11-30T08:02:01.000Z", "second answer")];
		const before = geminiTurns(replayGeminiLog(lines), {}, false);
		expect(before.turns).toEqual([{ turnId: "u1", user: "first", assistant: "first answer" }]);
		const after = geminiTurns(replayGeminiLog(lines), before.cursor, true);
		expect(after.turns).toEqual([{ turnId: "u2", user: "second", assistant: "second answer" }]);
	});

	it("a rewind drops the rewound turn; the turn typed after it is captured", () => {
		const read = geminiTurns(replayGeminiLog([user("u1", "2026-11-30T08:01:00.000Z", "keep"), gemini("g1", "2026-11-30T08:01:01.000Z", "kept"),
			user("u2", "2026-11-30T08:02:00.000Z", "regretted"), gemini("g2", "2026-11-30T08:02:01.000Z", "wrong"), line({ $rewindTo: "u2" }),
			user("u3", "2026-11-30T08:03:00.000Z", "instead"), gemini("g3", "2026-11-30T08:03:01.000Z", "right")]), {}, true);
		expect(read.turns.map(turn => [turn.user, turn.assistant])).toEqual([["keep", "kept"], ["instead", "right"]]);
	});
});
