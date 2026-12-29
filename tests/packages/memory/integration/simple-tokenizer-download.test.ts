/** The memory package's install step, run as npm runs it, on lines where GitHub's file arrives complete but wrong. */

import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { afterEach, beforeAll, expect, it } from "vitest";

const ASSET = "github.com/wangfenjin/simple/releases/download/v0.7.1/libsimple-linux-ubuntu-22.04.zip";
const GITHUB = `https://${ASSET}`;
const MIRROR = `https://sno.ai/mirror/${ASSET}`;
const DAMAGED = Buffer.from("complete, status 200, and not the file");
let zip: Buffer;
const cleanups: Array<() => void> = [];

beforeAll(async () => {
	const answer = await fetch(MIRROR);
	zip = Buffer.from(await answer.arrayBuffer());
	expect(answer.status).toBe(200);
}, 60_000);
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

/** Runs the install step in a folder of its own; `answer` gives the body for an address, or undefined to refuse its host. */
async function install(answer: (url: string, count: number) => Buffer | undefined, hold: (url: string) => number = () => 0): Promise<{ code: number | null; output: string; asked: string[]; installed: boolean }> {
	const root = mkdtempSync(join(tmpdir(), "simple-tokenizer-download-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, "scripts"));
	copyFileSync("../../packages/memory/scripts/download-simple-tokenizer.mjs", join(root, "scripts/install.mjs"));
	const [key, cert] = [join(root, "key.pem"), join(root, "cert.pem")];
	execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2",
		"-subj", "/CN=sno-test", "-addext", "subjectAltName=DNS:github.com,DNS:sno.ai", "-keyout", key, "-out", cert], { stdio: "ignore" });
	const asked: string[] = [];
	const tls = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (socket) => {
		socket.on("error", () => {});
		socket.once("data", (request) => {
			const [path, host] = [/^GET (\S+)/.exec(String(request))?.[1], /^host: (\S+)/im.exec(String(request))?.[1]];
			const url = `https://${host}${path}`;
			asked.push(url);
			const body = answer(url, asked.filter((other) => other === url).length) ?? Buffer.alloc(0);
			const wait = setTimeout(() => socket.end(Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`), body])), hold(url) * 1000);
			cleanups.push(() => clearTimeout(wait));
		});
	});
	const proxy: Server = createServer();
	proxy.on("connect", (req, socket) => {
		socket.on("error", () => {});
		if (!answer(`https://${(req.url ?? "").replace(/:443$/, "")}/`, 0)) { socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); return; }
		socket.write("HTTP/1.1 200 Connection Established\r\n\r\n", () => tls.emit("connection", socket));
	});
	await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
	cleanups.push(() => { proxy.close(); proxy.closeAllConnections(); });
	const address = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
	const child = spawn(process.execPath, [join(root, "scripts/install.mjs"), "--platform", "linux-x64"], {
		env: { PATH: process.env.PATH, HTTPS_PROXY: address, https_proxy: address, NODE_EXTRA_CA_CERTS: cert }, stdio: ["ignore", "pipe", "pipe"] });
	let output = "";
	child.stdout.on("data", (text) => { output += text; });
	child.stderr.on("data", (text) => { output += text; });
	const code = await new Promise<number | null>((done) => child.on("close", done));
	const folder = join(root, "sqlite-extensions/linux-x64");
	return { code, output, asked, installed: existsSync(join(folder, "libsimple.so")) && readdirSync(join(folder, "dict")).length > 0 };
}

it("takes the file from the sno.ai mirror when GitHub sends a damaged one every time", async () => {
	const run = await install((url) => (url.startsWith("https://github.com/") ? DAMAGED : zip));
	expect(run.output).toContain("simple-tokenizer: done.");
	expect(run).toMatchObject({ code: 0, installed: true, asked: [GITHUB, MIRROR] });
}, 40_000);

it("installs nothing and names both sources when both files are damaged", async () => {
	const run = await install(() => DAMAGED);
	expect(run).toMatchObject({ code: 1, installed: false, asked: [GITHUB, MIRROR] });
	expect(run.output).toMatch(/GitHub: .*SHA-256 mismatch.*; sno\.ai mirror: .*SHA-256 mismatch/s);
}, 40_000);

it("asks GitHub again when its file was damaged once and the mirror cannot be reached", async () => {
	const run = await install((url, count) => (url.startsWith("https://sno.ai/") ? undefined : count === 1 ? DAMAGED : zip));
	expect(run.output).toContain("simple-tokenizer: done.");
	expect(run).toMatchObject({ code: 0, installed: true, asked: [GITHUB, GITHUB] });
}, 60_000);

it("waits for an office proxy that scans the whole file before it passes anything on", async () => {
	const started = performance.now();
	const run = await install(() => zip, (url) => (url === GITHUB || url === MIRROR ? 40 : 0));
	expect(run.output).toContain("simple-tokenizer: done.");
	expect(run).toMatchObject({ code: 0, installed: true, asked: [GITHUB, MIRROR, MIRROR] });
	expect(performance.now() - started).toBeLessThan(120_000);
}, 200_000);

it("leaves a silent GitHub after one short try", async () => {
	const started = performance.now();
	const run = await install(() => zip, (url) => (url === GITHUB ? 600 : 0));
	expect(run).toMatchObject({ code: 0, installed: true, asked: [GITHUB, MIRROR] });
	expect(performance.now() - started).toBeLessThan(30_000);
}, 60_000);
