import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { postEvent } from "../../../../packages/observability/dist/internal/http.js";

describe("postEvent", () => {
	it("uses a caller-supplied abort signal", async () => {
		const controller = new AbortController();
		let sentSignal;
		const fetchImpl = async (_url, init) => {
			sentSignal = init?.signal;
			return new Response("", { status: 202 });
		};

		await postEvent("https://sno.test", "{}", undefined, fetchImpl, controller.signal);

		assert.notEqual(sentSignal, undefined);
		assert.notEqual(sentSignal, controller.signal);
		assert.equal(sentSignal.aborted, false);
		controller.abort();
		assert.equal(sentSignal.aborted, true);
	});

	it("rejects plaintext non-localhost URLs before sending bearer credentials", async () => {
		let called = false;
		const fetchImpl = async () => {
			called = true;
			return new Response("", { status: 202 });
		};

		await assert.rejects(
			() => postEvent("http://example.com", "{}", "machine-secret", fetchImpl),
			/must use https:\/\//u,
		);

		assert.equal(called, false);
	});

	it("goes through the proxy of the environment, except to this computer", async () => {
		const seen = [];
		const proxy = http.createServer((request, response) => {
			seen.push(`${request.method} ${request.url}`);
			response.end();
		});
		// The proxy names the host it was asked for and then hangs up: no real server is needed.
		proxy.on("connect", (request, socket) => {
			seen.push(`CONNECT ${request.url}`);
			socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
		});
		const local = http.createServer((_request, response) => {
			response.statusCode = 202;
			response.end();
		});
		proxy.listen(0, "127.0.0.1");
		local.listen(0, "127.0.0.1");
		await Promise.all([once(proxy, "listening"), once(local, "listening")]);
		const { NO_PROXY, no_proxy, HTTP_PROXY, HTTPS_PROXY, ...env } = process.env;
		const address = `http://127.0.0.1:${proxy.address().port}`;
		const module = new URL("../../../../packages/observability/dist/internal/http.js", import.meta.url).href;
		try {
			const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
				const { postEvent } = await import(${JSON.stringify(module)});
				const local = await postEvent("http://127.0.0.1:${local.address().port}", "{}");
				const outside = await postEvent("https://outside.invalid", "{}").then(() => "sent", () => "refused");
				console.log(local.status, outside);
			`], { env: { ...env, http_proxy: address, https_proxy: address }, timeout: 30_000 });
			assert.equal(stdout.trim(), "202 refused");
			assert.deepEqual(seen, ["CONNECT outside.invalid:443"]);
		} finally {
			proxy.close();
			local.close();
		}
	});
});
