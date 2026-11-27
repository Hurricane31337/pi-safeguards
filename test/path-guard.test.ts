import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerPathGuard } from "../src/path-guard.js";
import { markSpilled, TMP_ROOT } from "../src/paths.js";

type BlockResult = { block?: boolean; reason?: string } | undefined;
type Handler = (
	event: { toolName: string; input: Record<string, unknown> },
	ctx: { cwd: string; hasUI?: boolean; ui?: { confirm: (title: string, message: string) => Promise<boolean> } },
) => Promise<BlockResult>;

/** Minimal stand-in for the extension API: captures the tool_call handler. */
function guard(cwd: string, settingsPath?: string, confirm?: boolean) {
	let handler: Handler | undefined;
	const api = {
		on: (_event: string, fn: Handler) => {
			handler = fn;
		},
	} as unknown as ExtensionAPI;
	registerPathGuard(api, settingsPath);
	if (!handler) throw new Error("registerPathGuard did not subscribe to tool_call");
	const call = handler;
	const ui = { confirm: async () => confirm === true };
	return (toolName: string, input: Record<string, unknown>) =>
		call({ toolName, input }, { cwd, hasUI: confirm !== undefined, ui });
}

let root: string;

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "safeguards-guard-"));
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("path guard", () => {
	it("allows paths inside the working directory", async () => {
		const call = guard(root);
		expect(await call("read", { file_path: "src/a.txt" })).toBeUndefined();
		expect(await call("read", { file_path: join(root, "src", "a.txt") })).toBeUndefined();
		expect(await call("grep", { path: "." })).toBeUndefined();
	});

	it("blocks paths outside it, for every path-bearing tool", async () => {
		const call = guard(root);
		const outside = resolve(root, "..", "elsewhere", "secret.txt");
		for (const tool of ["read", "write", "edit"]) {
			const result = await call(tool, { file_path: outside });
			expect(result?.block).toBe(true);
			expect(result?.reason).toContain("outside the project directory");
		}
		for (const tool of ["grep", "find", "ls", "read_image"]) {
			expect((await call(tool, { path: outside }))?.block).toBe(true);
		}
		expect((await call("read", { file_path: "../../etc/passwd" }))?.block).toBe(true);
	});

	it("ignores tools without a path argument", async () => {
		const call = guard(root);
		expect(await call("bash", { command: "ls" })).toBeUndefined();
		expect(await call("read", {})).toBeUndefined();
	});

	it("lets read reach a spilled output log, but nothing else in the temp dir", async () => {
		const call = guard(root);
		const log = join(tmpdir(), "pi-bash-deadbeefdeadbeef.log");
		markSpilled(log);

		expect(await call("read", { file_path: log })).toBeUndefined();
		expect((await call("write", { file_path: log }))?.block).toBe(true);
		expect((await call("read", { file_path: join(tmpdir(), "other.log") }))?.block).toBe(true);
	});

	it("maps /tmp onto the extension's temp dir, in the tool's own input", async () => {
		const call = guard(root);
		const input: Record<string, unknown> = { file_path: "/tmp/notes.md" };
		expect(await call("write", input)).toBeUndefined();
		expect(input.file_path).toBe(join(TMP_ROOT, "notes.md"));
		expect(await call("read", { file_path: join(TMP_ROOT, "x.txt") })).toBeUndefined();
	});

	describe("read-outside policy", () => {
		const outside = () => resolve(root, "..", "elsewhere", "secret.txt");
		const settingsWith = (state: string) => {
			const path = join(root, `safeguards-${state}.json`);
			writeFileSync(path, JSON.stringify({ commands: { "read-outside": state }, defaultPolicy: "ask" }));
			return path;
		};

		it("denies by default, and says which setting governs it", async () => {
			const result = await guard(root)("read", { file_path: outside() });
			expect(result?.block).toBe(true);
			expect(result?.reason).toContain('"read-outside"');
		});

		it("allows reading, never writing, when set to allow", async () => {
			const call = guard(root, settingsWith("allow"));
			expect(await call("read", { file_path: outside() })).toBeUndefined();
			expect(await call("grep", { path: outside() })).toBeUndefined();
			expect((await call("write", { file_path: outside() }))?.block).toBe(true);
			expect((await call("edit", { file_path: outside() }))?.block).toBe(true);
		});

		it("asks when set to ask, and fails closed without a UI", async () => {
			const path = settingsWith("ask");
			expect(await guard(root, path, true)("read", { file_path: outside() })).toBeUndefined();
			expect((await guard(root, path, false)("read", { file_path: outside() }))?.reason).toBe(
				"Vom Benutzer abgelehnt.",
			);
			expect((await guard(root, path)("read", { file_path: outside() }))?.block).toBe(true);
		});
	});

	it("judges the path pi will open: ~, @, MSYS drive paths and file:// URLs", async () => {
		const call = guard(root);
		for (const sneaky of [
			"~/.ssh/id_rsa",
			"~",
			"@C:/Windows/win.ini",
			"@../outside.txt",
			"file:///C:/Windows/win.ini",
		]) {
			expect((await call("read", { path: sneaky }))?.block, sneaky).toBe(true);
		}
		if (process.platform === "win32") expect((await call("read", { path: "/c/Windows/win.ini" }))?.block).toBe(true);
		expect(await call("read", { path: "@src/a.txt" })).toBeUndefined();
	});
});
