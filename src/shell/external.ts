/**
 * Runs a command outside the hand-implemented set, once settings.ts's
 * commandState() has resolved it to "ask" (already approved) or "allow".
 * Spawned as an argv array exactly like git.ts's execGit — no shell, so the
 * command string the model wrote is never re-parsed by anything but this
 * emulator's own parser. Pipes around it are handled by the emulator via
 * stdin/stdout; the external process never sees them.
 *
 * The emulator is synchronous, so while the program runs the whole pi process
 * waits: no RPC, no abort, no autopilot control. An unbounded program (a long
 * script, one waiting for input) therefore froze the agent for good - an
 * autopilot run sat 13 minutes in one python call. Every program now has a time
 * limit: the bash tool's `timeout` parameter, else DEFAULT_TIMEOUT_MS.
 */

import { spawnSync } from "node:child_process";

export interface ExternalResult {
	output: string;
	/** The program's exit code; 127 when it could not be found, 124 on timeout, 1 for any other failure to run it. */
	status: number;
}

export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
export const MAX_TIMEOUT_MS = 60 * 60 * 1000;

/** The limit for programs started during the current bash tool call (set by tool.ts around the call). */
let currentTimeoutMs = DEFAULT_TIMEOUT_MS;

/** Runs `work` with external programs limited to `timeoutMs` (clamped), then restores the default. */
export function withExternalTimeout<T>(timeoutMs: number | undefined, work: () => T): T {
	const previous = currentTimeoutMs;
	currentTimeoutMs =
		typeof timeoutMs === "number" && timeoutMs > 0 ? Math.min(timeoutMs, MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
	try {
		return work();
	} finally {
		currentTimeoutMs = previous;
	}
}

export function execExternalResult(args: string[], cwd: string, stdin: string | null): ExternalResult {
	const program = args[0];
	let result: ReturnType<typeof spawnSync>;
	try {
		result = spawnSync(program, args.slice(1), {
			cwd,
			encoding: "utf8",
			// Without input the child gets an empty, closed stdin: a program that reads
			// stdin ends instead of waiting forever.
			input: stdin !== null ? stdin : "",
			windowsHide: true,
			maxBuffer: 32 * 1024 * 1024,
			timeout: currentTimeoutMs,
			killSignal: "SIGKILL",
		});
	} catch (error) {
		return { output: `[bash-emulator] ${program}: ${(error as Error).message}`, status: 1 };
	}
	const stdout = String(result.stdout ?? "").replace(/\r\n/g, "\n");
	const stderr = String(result.stderr ?? "").replace(/\r\n/g, "\n");
	if (result.error) {
		const code = (result.error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") {
			return { output: `[bash-emulator] '${program}' ist nicht installiert oder nicht im PATH.`, status: 127 };
		}
		if (code === "ETIMEDOUT") {
			const seconds = Math.round(currentTimeoutMs / 1000);
			const partial = (stdout + stderr).replace(/\n+$/, "");
			return {
				output:
					`${partial ? `${partial}\n` : ""}[bash-emulator] '${program}' nach ${seconds} s abgebrochen (Zeitlimit). ` +
					"Solange ein Programm läuft, wartet der ganze Agent. Für längere Läufe den timeout-Parameter des " +
					"bash-Werkzeugs setzen (in Millisekunden, höchstens 60 Minuten), oder die Arbeit in kleinere Schritte teilen.",
				status: 124,
			};
		}
		return { output: `[bash-emulator] ${program}: ${result.error.message}`, status: 1 };
	}
	return { output: (stdout + stderr).replace(/\n+$/, ""), status: result.status ?? 1 };
}

export function execExternal(args: string[], cwd: string, stdin: string | null): string {
	return execExternalResult(args, cwd, stdin).output;
}
