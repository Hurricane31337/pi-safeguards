/**
 * Path containment for pi's built-in file tools.
 *
 * The tools themselves are pi's and stay untouched — this only refuses calls
 * whose path argument points outside the session's working directory. That is
 * the whole mechanism: read/read_image/write/edit take `file_path` or `path`, grep/find take `path`,
 * and `ls` is covered because its listing is rooted at the same directory.
 *
 * Two exceptions, both decided here:
 *   - `/tmp/...` is rewritten to the extension's temp dir (paths.ts TMP_ROOT) in the
 *     tool's input, so the file tools and the bash emulator agree on where it is,
 *     and that directory is reachable by every file tool.
 *   - Reading outside the project with a read-only tool (read, read_image, grep,
 *     find, ls) follows the "read-outside" policy in safeguards.json: deny (the
 *     shipped default), ask, or allow. write and edit outside stay refused.
 */

import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isInTmp, isOutside, isSpilled, mapVirtualPath, normalizeLikePi } from "./paths.ts";
import { commandState, loadSafeguardsSettings, READ_OUTSIDE_COMMAND } from "./settings.ts";
import { SUPPORTED_COMMANDS } from "./shell/execute.ts";

// read_image is pi-improved's image reader; guarding a tool that is not loaded costs nothing.
const GUARDED_TOOLS = new Set(["read", "read_image", "write", "edit", "grep", "find", "ls"]);
const READ_ONLY_TOOLS = new Set(["read", "read_image", "grep", "find", "ls"]);

export function registerPathGuard(pi: ExtensionAPI, settingsPath?: string): void {
	pi.on("tool_call", async (event, ctx) => {
		if (!GUARDED_TOOLS.has(event.toolName)) return undefined;

		const input = event.input as { file_path?: string; path?: string } | undefined;
		if (!input) return undefined;
		const key: "file_path" | "path" | null =
			typeof input.file_path === "string" ? "file_path" : typeof input.path === "string" ? "path" : null;
		if (!key) return undefined;
		const requested = input[key] as string;
		if (!requested) return undefined;

		// pi's tool_call hook may mutate the input; the tool then sees the real path.
		const mapped = mapVirtualPath(requested);
		if (mapped !== requested) input[key] = mapped;
		// Judge the path pi will actually open (`~`, `@`, /c/..., file://), not the raw text.
		const opened = normalizeLikePi(mapped);

		const absolute = isAbsolute(opened) ? opened : resolve(ctx.cwd, opened);

		// Truncated shell output lives in the temp dir. pi's own bash points the
		// model at those files, so reading one back is expected behaviour, not
		// an escape attempt.
		if (event.toolName === "read" && isSpilled(absolute)) return undefined;
		if (isInTmp(absolute)) return undefined;
		if (!isOutside(absolute, ctx.cwd)) return undefined;

		const denied = {
			block: true as const,
			reason: `Access denied: "${requested}" is outside the project directory.`,
		};
		if (!READ_ONLY_TOOLS.has(event.toolName)) return denied;

		const state = commandState(READ_OUTSIDE_COMMAND, loadSafeguardsSettings(settingsPath), SUPPORTED_COMMANDS);
		if (state === "allow") return undefined;
		if (state === "deny") {
			return {
				block: true,
				reason: `${denied.reason} Reading outside the project is disabled (setting "${READ_OUTSIDE_COMMAND}").`,
			};
		}
		if (!ctx.hasUI) {
			return { block: true, reason: `${denied.reason} Confirmation required, but no UI is available.` };
		}
		const approved = await ctx.ui.confirm(
			"Lesen außerhalb des Projekts",
			`Der Agent möchte mit "${event.toolName}" außerhalb des Projektverzeichnisses lesen:\n\n${absolute}`,
		);
		return approved ? undefined : { block: true, reason: "Vom Benutzer abgelehnt." };
	});
}
