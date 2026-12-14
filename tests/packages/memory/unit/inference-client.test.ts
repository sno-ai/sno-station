/** Exercise child failure and replacement without loading either model. */
import { fork } from "node:child_process";
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { InferenceClient } from "../../../../packages/memory/src/sidecar/inference-client";

vi.mock("node:child_process", async importOriginal => ({
	...await importOriginal<typeof import("node:child_process")>(),
	fork: vi.fn(),
}));

it("rejects both outstanding calls on exit and ignores late messages from the retired process", async () => {
	const child = () => Object.assign(new EventEmitter(), { send: vi.fn(), kill: vi.fn() });
	const old = child();
	const fresh = child();
	vi.mocked(fork).mockReturnValueOnce(old as unknown as ReturnType<typeof fork>)
		.mockReturnValueOnce(fresh as unknown as ReturnType<typeof fork>);
	const inference = new InferenceClient({}, { cacheDir: "." });
	const calls = Promise.allSettled([inference.score("first", ["one"]), inference.score("second", ["two"])]);
	old.emit("exit", 1, null);
	expect(await calls).toMatchObject([
		{ status: "rejected", reason: new Error("Inference process exited: 1") },
		{ status: "rejected", reason: new Error("Inference process exited: 1") },
	]);
	vi.useFakeTimers();
	const next = inference.score("third", ["three"]);
	const id = fresh.send.mock.calls.at(-1)?.[0].id;
	old.emit("message", { id, result: [-1] });
	fresh.emit("message", { id, result: [1] });
	expect(await next).toEqual([1]);
	vi.advanceTimersByTime(599_999);
	expect(fresh.kill).not.toHaveBeenCalled();
	vi.advanceTimersByTime(1);
	expect(fresh.kill).toHaveBeenCalledOnce();
	vi.useRealTimers();
	await inference.close();
	expect(fresh.kill).toHaveBeenCalledOnce();
});
