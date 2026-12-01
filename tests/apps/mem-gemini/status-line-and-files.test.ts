/**
 * agy's status line through the built command (input fields from the agy status-line documentation), and the
 * GEMINI.md files a conversation starts with (Gemini CLI documentation: ~/.gemini/GEMINI.md, then the workspace and
 * its parent folders).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadedFilesAtStart } from "../../../packages/memory/config/loaded-files.ts";

const CLI = join(resolve(import.meta.dirname, "../../.."), "apps/mem-gemini/dist/cli.js");
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "mem-gemini-status-")); });
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

const run = (input: string) => spawnSync(process.execPath, [CLI, "status-line"], { input, encoding: "utf8", timeout: 20_000,
	env: { PATH: process.env.PATH ?? "", HOME: root, SNO_PROFILE_DIR: root, SNO_REACH_ROOT: join(root, "reach"), NO_COLOR: "1" } });

it("prints the Sno line and keeps the latest quota buckets with the conversation and time; input without quota keeps them", () => {
	const quota = [{ name: "gemini-4-hydrogen", remaining_fraction: 0.42, reset_time: "2026-12-01T09:00:00Z", reset_in_seconds: 3600 }];
	const first = run(JSON.stringify({ conversation_id: "e95035e6-14c4-4f62-8cae-b8788db752b6", transcript_path: "/x.jsonl", model: { id: "gemini-4-hydrogen-high" }, quota }));
	expect(first.status).toBe(0);
	expect(first.stdout).toMatch(/^\[sno\] /);
	const saved = JSON.parse(readFileSync(join(root, "gemini", "quota.json"), "utf8"));
	expect(saved).toEqual({ quota, at: expect.any(String), conversation_id: "e95035e6-14c4-4f62-8cae-b8788db752b6" });
	expect(run(JSON.stringify({ conversation_id: "other" })).status).toBe(0);
	expect(JSON.parse(readFileSync(join(root, "gemini", "quota.json"), "utf8"))).toEqual(saved);
	const broken = run("not json");
	expect([broken.status, broken.stdout]).toEqual([0, "\n"]);
});

it("lists ~/.gemini/GEMINI.md first, then GEMINI.md from the outermost folder down to the working folder", () => {
	const home = join(root, "home");
	const project = join(root, "work", "repo");
	const cwd = join(project, "service");
	mkdirSync(join(home, ".gemini"), { recursive: true });
	mkdirSync(cwd, { recursive: true });
	writeFileSync(join(home, ".gemini", "GEMINI.md"), "global rules");
	writeFileSync(join(root, "work", "GEMINI.md"), "parent rules");
	writeFileSync(join(cwd, "GEMINI.md"), "service rules");
	writeFileSync(join(project, "CLAUDE.md"), "not read by Gemini");
	vi.stubEnv("HOME", home);
	const files = loadedFilesAtStart("gemini", cwd, project);
	expect(files.map(file => file.path)).toEqual([join(home, ".gemini", "GEMINI.md"), join(root, "work", "GEMINI.md"), join(cwd, "GEMINI.md")]);
	expect(files[2]).toEqual({ path: join(cwd, "GEMINI.md"), bytes: 13, sha256: createHash("sha256").update("service rules").digest("hex") });
});
