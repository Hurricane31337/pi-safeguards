/**
 * Unattended mode: `--unattended <log-file>`.
 *
 * An autopilot run (pi-improved's --autopilot, driven by the IDE's detached runner)
 * works for hours with nobody watching. Every "ask" in the policy - a command,
 * a redirect, reading outside the project, an MCP tool - would then open a
 * confirm dialog that no one answers, and the run would hang on it forever.
 *
 * With the flag set, an "ask" becomes a refusal with a reason the model can act
 * on (work without it, or report the run as blocked), and the request is
 * appended to the log file as one JSON line, so the developer can review
 * afterwards what the agent wanted and decide whether to allow it next time.
 * "allow" and "deny" are unaffected: unattended never grants anything.
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const UNATTENDED_FLAG = "unattended";

export function registerUnattendedFlag(pi: ExtensionAPI): void {
	pi.registerFlag(UNATTENDED_FLAG, {
		description: "Run without anyone to ask: refuse every action that needs approval and log it to this file",
		type: "string",
	});
}

/** The log file when unattended mode is on, else undefined. Read in event hooks, never in a factory. */
export function unattendedLog(pi: ExtensionAPI): string | undefined {
	// Minimal hosts (and test doubles) may not offer flags at all: then it is not unattended.
	const value = typeof pi.getFlag === "function" ? pi.getFlag(UNATTENDED_FLAG) : undefined;
	return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** One refused request, as a line of the log. */
export interface UnattendedRefusal {
	time: string;
	tool: string;
	question: string;
}

function record(log: string, entry: UnattendedRefusal): void {
	try {
		mkdirSync(dirname(log), { recursive: true });
		appendFileSync(log, `${JSON.stringify(entry)}\n`, "utf8");
	} catch {
		// The refusal stands even if it cannot be logged.
	}
}

/**
 * Ask the user - or, unattended, refuse and log. Every approval the safeguards
 * need goes through here, so no prompt can slip past unattended mode. Fails
 * closed without a UI, as before.
 */
export async function confirmOrRefuse(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	tool: string,
	title: string,
	question: string,
): Promise<{ block: true; reason: string } | undefined> {
	const log = unattendedLog(pi);
	if (log) {
		record(log, { time: new Date().toISOString(), tool, question });
		return {
			block: true,
			reason:
				"Nicht ausgeführt: Diese Aktion braucht eine Freigabe, und dieser Lauf ist unbeaufsichtigt - " +
				"niemand kann sie erteilen. Die Anfrage wurde für den Entwickler protokolliert. Arbeite ohne sie " +
				"weiter, oder melde den Lauf als blockiert, wenn das Ziel ohne sie nicht erreichbar ist.",
		};
	}
	// No host to ask means no way to get a real answer - fail closed rather than
	// either hang or silently run something the user asked to be asked about
	// (the same fallback pi's own permission-gate.ts example uses).
	if (!ctx.hasUI) {
		return { block: true, reason: "Bestätigung erforderlich, aber keine UI verfügbar - Befehl abgelehnt." };
	}
	const approved = await ctx.ui.confirm(title, question);
	return approved ? undefined : { block: true, reason: "Vom Benutzer abgelehnt." };
}
