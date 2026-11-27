import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { registerConfirmGuard } from "../src/confirm-guard.js";
import { registerPathGuard } from "../src/path-guard.js";
import { unattendedLog } from "../src/unattended.js";

type Result = { block?: boolean; reason?: string } | undefined;
type Handler = (event: { toolName: string; input: Record<string, unknown> }, ctx: unknown) => Promise<Result>;

let dir: string;
let settingsPath: string;
let log: string;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "safeguards-unattended-"));
	settingsPath = join(dir, "safeguards.json");
	log = join(dir, "run", "denied.jsonl");
	writeFileSync(
		settingsPath,
		JSON.stringify({
			commands: { rm: "ask", ls: "allow", "read-outside": "ask", mcp: "ask" },
			defaultPolicy: "deny",
		}),
	);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** An API double with the --unattended flag set (or not), capturing the tool_call handler. */
function guards(flag: string | undefined) {
	const handlers: Handler[] = [];
	const api = {
		on: (_event: string, fn: Handler) => handlers.push(fn),
		getFlag: (name: string) => (name === "unattended" ? flag : undefined),
	} as unknown as ExtensionAPI;
	registerPathGuard(api, settingsPath);
	registerConfirmGuard(api, settingsPath);
	const confirm = vi.fn(async () => true);
	const ctx = { cwd: dir, hasUI: true, ui: { confirm } };
	const call = async (toolName: string, input: Record<string, unknown>) => {
		for (const handler of handlers) {
			const result = await handler({ toolName, input }, ctx);
			if (result) return result;
		}
		return undefined;
	};
	return { call, confirm };
}

describe("unattended mode", () => {
	it("is off without the flag: ask still asks", async () => {
		const { call, confirm } = guards(undefined);
		expect(await call("bash", { command: "rm x" })).toBeUndefined();
		expect(confirm).toHaveBeenCalledOnce();
	});

	it("refuses every ask without opening a dialog, and logs each request", async () => {
		const { call, confirm } = guards(log);
		const outside = join(dir, "..", "elsewhere.txt");
		for (const [tool, input] of [
			["bash", { command: "rm x" }],
			["read", { path: outside }],
			["mcp__docs__search", { q: "x" }],
		] as const) {
			const result = await call(tool, input);
			expect(result?.block, tool).toBe(true);
			expect(result?.reason).toContain("unbeaufsichtigt");
		}
		expect(confirm).not.toHaveBeenCalled();
		const lines = readFileSync(log, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(lines.map((line) => line.tool)).toEqual(["bash", "read", "mcp__docs__search"]);
		expect(lines[0].question).toContain("rm x");
	});

	it("grants nothing: allow stays allowed, deny stays denied without a log entry", async () => {
		rmSync(log, { force: true });
		const { call } = guards(log);
		expect(await call("bash", { command: "ls" })).toBeUndefined();
		expect((await call("bash", { command: "python x.py" }))?.reason).toContain("deaktiviert");
		expect(existsSync(log)).toBe(false);
	});

	it("treats an empty flag as off", () => {
		const api = { getFlag: () => "  " } as unknown as ExtensionAPI;
		expect(unattendedLog(api)).toBeUndefined();
	});
});
