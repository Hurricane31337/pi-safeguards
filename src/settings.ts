/**
 * User-configurable policy for the bash emulator, read from safeguards.json.
 *
 * There is no pi-core API for extension settings (see pi-improved and
 * pi-label_intern for the same non-pattern); this is a hand-rolled file this
 * extension owns entirely, mirroring how the IDE already treats models.json.
 *
 * Location: PI_SAFEGUARDS_JSON_PATH when set, else <getAgentDir()>/safeguards.json.
 * The env var exists because getAgentDir() is *not* aware of patch
 * 0003-flat-config-layout (pi-IDE-Extensions Label/RepoChat branches): that
 * patch moves models.json/auth.json/settings.json to a flat directory but
 * leaves getAgentDir() itself returning the old nested .../agent/ path (see
 * that patch's config.ts diff — getModelsPath()/getAuthPath() bypass
 * getAgentDir() entirely, but nothing else does). Deriving the same
 * branch-specific split independently here previously landed on the wrong
 * directory on those two branches, silently no-opping every setting. The
 * IDE host sets the env var to AgentPaths.SafeguardsJsonPath, which is
 * already correct per branch; a terminal session has no host to set it and
 * falls back to getAgentDir(), which is correct there since unpatched pi
 * never runs under a branded config layout.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

/**
 * "deny": refused outright, no prompt, ever.
 * "ask": prompted via confirm-guard.ts's dialog; runs (via argv, no shell for
 *   an external command) only on approval.
 * "allow": runs immediately, no prompt.
 */
export type CommandState = "deny" | "ask" | "allow";

export interface SafeguardsSettings {
	/**
	 * Explicit per-command override, keyed by program name (e.g. "rm", "npm",
	 * "python") — the single place to make one specific command possible or
	 * not, and if possible, ask or always allow. Applies to a built-in
	 * emulated command exactly the same as an external one: naming "rm" here
	 * with "deny" refuses it even though it is normally always available, and
	 * naming "npm" with "allow" runs it (via argv, no shell) without asking,
	 * even though it is not built in.
	 *
	 * A name absent from this map falls back to "allow" for a built-in
	 * emulated command, or to defaultPolicy for anything else — there is
	 * deliberately no separate hardcoded interpreter blocklist: defaultPolicy
	 * governs python/node/curl/etc., and a specific one of them can be
	 * allowed or asked about individually here without having to loosen the
	 * policy for everything else.
	 */
	commands: Record<string, CommandState>;
	/** Governs any command that is neither a built-in emulated one nor named in `commands`. */
	defaultPolicy: CommandState;
}

/**
 * The shipped baseline: every built-in emulated command explicit (even the
 * ones that would resolve to "allow" anyway, since that is only true as long
 * as it stays a built-in - see commandState()), `git`/`mv`/`rm` requiring
 * confirmation as the destructive/networked ones, and defaultPolicy "ask" so
 * an unlisted command (python, npm, curl, …) is confirmed rather than
 * silently refused or silently run. This is what a fresh install starts
 * from - loadSafeguardsSettings() falls back to it verbatim when
 * safeguards.json is missing or malformed, and /safeguards edits it from
 * there.
 */
export const DEFAULT_SAFEGUARDS_SETTINGS: SafeguardsSettings = {
	commands: {
		awk: "allow",
		cat: "allow",
		cd: "allow",
		cp: "ask",
		cut: "allow",
		date: "allow",
		diff: "allow",
		echo: "allow",
		find: "allow",
		git: "ask",
		grep: "allow",
		head: "allow",
		ls: "allow",
		mcp: "ask",
		mkdir: "allow",
		mv: "ask",
		printf: "allow",
		pwd: "allow",
		"read-outside": "deny",
		rm: "ask",
		sed: "allow",
		sort: "allow",
		tail: "allow",
		time: "allow",
		uniq: "allow",
		wc: "allow",
		which: "allow",
	},
	defaultPolicy: "ask",
};

/**
 * "Program" names commandState() accepts that are not something a model
 * would ever type as argv[0] - they name an emulator *behaviour* instead,
 * gated by the exact same deny/ask/allow machinery as a real command so it
 * doesn't become an ungoverned special case. "redirect" is the only one
 * today: a `>`/`>>` write (execute.ts's applyRedirect(), confirm-guard.ts's
 * programsIn()). Listed here, not just used as a string literal at each call
 * site, so /safeguards' no-args listing (command.ts's describePolicy) can
 * surface it even with no override set - otherwise a pseudo-command with no
 * entry in `commands` is invisible to a user who has no way to guess it
 * exists.
 */
export const REDIRECT_COMMAND = "redirect";
/**
 * Reading a path outside the project with the native read-only tools (read,
 * read_image, grep, find, ls) - path-guard.ts. Shipped "deny", which is what it
 * always was; "ask" confirms each such call, "allow" lets them through. Writing
 * outside the project (write, edit) stays refused whatever this says.
 */
export const READ_OUTSIDE_COMMAND = "read-outside";
/**
 * Calls of MCP tools (pi's built-in MCP: servers from the agent directory's
 * mcp.json), direct or from codemode scripts - confirm-guard.ts. Shipped "ask":
 * an MCP server is an external program or service the path sandbox cannot see
 * into. A per-server entry `mcp__<server>` (mcpPolicyKey) overrides it.
 */
export const MCP_COMMAND = "mcp";
export const PSEUDO_COMMANDS = [REDIRECT_COMMAND, READ_OUTSIDE_COMMAND, MCP_COMMAND] as const;

/** pi's MCP resource tools, which reach every server with resources (core/mcp-servers.ts). */
const MCP_RESOURCE_TOOLS = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

/** Whether a tool comes from MCP: `mcp__<server>__<tool>` or a resource tool (pi's isMcpToolName). */
export function isMcpTool(name: string): boolean {
	return name.startsWith("mcp__") || MCP_RESOURCE_TOOLS.has(name);
}

/**
 * The safeguards.json key for one server's policy: pi's namespace for it
 * (pi-mcp naming.ts mcpNamespace), so `dev-radius` -> `mcp__dev_radius`, the
 * prefix of every tool name of that server.
 */
export function mcpPolicyKey(server: string): string {
	return `mcp__${server.replace(/-/g, "_")}`;
}

/**
 * The effective state of one MCP tool call: the entry of the server whose
 * namespace prefixes the tool name (longest match, so `mcp__a_b` wins over
 * `mcp__a` for `mcp__a_b__x`), else the `mcp` entry, else its shipped "ask".
 * Resource tools reach every server, so only `mcp` applies to them.
 */
export function mcpToolState(toolName: string, settings: SafeguardsSettings): CommandState {
	let best: string | null = null;
	for (const key of Object.keys(settings.commands)) {
		if (!key.startsWith("mcp__") || !toolName.startsWith(`${key}__`)) continue;
		if (best === null || key.length > best.length) best = key;
	}
	if (best !== null) return settings.commands[best];
	return settings.commands[MCP_COMMAND] ?? DEFAULT_SAFEGUARDS_SETTINGS.commands[MCP_COMMAND] ?? "ask";
}

export function getSafeguardsJsonPath(): string {
	return process.env.PI_SAFEGUARDS_JSON_PATH || join(getAgentDir(), "safeguards.json");
}

function isCommandState(value: unknown): value is CommandState {
	return value === "deny" || value === "ask" || value === "allow";
}

/**
 * Re-read on every call rather than cached: settings can change while a
 * session is running (edited through the IDE's settings panel), and the
 * file is small enough that a sync read costs nothing next to spawning a
 * process. A missing or malformed file quietly falls back to the shipped
 * defaults — this is a convenience knob, not something that should be able
 * to break the tool by being absent or briefly invalid mid-edit.
 */
export function loadSafeguardsSettings(path: string = getSafeguardsJsonPath()): SafeguardsSettings {
	try {
		const raw = readFileSync(path, "utf8");
		const parsed = JSON.parse(raw) as Partial<Record<keyof SafeguardsSettings, unknown>>;

		const commands: Record<string, CommandState> = {};
		if (parsed.commands && typeof parsed.commands === "object") {
			for (const [name, state] of Object.entries(parsed.commands as Record<string, unknown>)) {
				const trimmed = name.trim();
				if (trimmed && isCommandState(state)) commands[trimmed] = state;
			}
		}

		return {
			commands,
			defaultPolicy: isCommandState(parsed.defaultPolicy)
				? parsed.defaultPolicy
				: DEFAULT_SAFEGUARDS_SETTINGS.defaultPolicy,
		};
	} catch {
		// A fresh copy, not the DEFAULT_SAFEGUARDS_SETTINGS singleton itself:
		// the /safeguards command mutates the settings it gets back before
		// saving, and callers comparing against DEFAULT_SAFEGUARDS_SETTINGS
		// (toEqual, not toBe) must not be able to corrupt it by reference.
		return {
			commands: { ...DEFAULT_SAFEGUARDS_SETTINGS.commands },
			defaultPolicy: DEFAULT_SAFEGUARDS_SETTINGS.defaultPolicy,
		};
	}
}

/**
 * Persists settings to disk, creating the config directory if it does not
 * exist yet (a fresh install has no safeguards.json until something writes
 * one). The only caller today is the `/safeguards` command; nothing else in
 * this extension mutates settings, and loadSafeguardsSettings() keeps
 * re-reading the file rather than caching it, so a save here is visible to
 * the very next tool_call.
 */
export function saveSafeguardsSettings(settings: SafeguardsSettings, path: string = getSafeguardsJsonPath()): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(settings, null, "\t")}\n`, "utf8");
}

/**
 * Brings an existing safeguards.json up to date with the shipped table: every
 * command in DEFAULT_SAFEGUARDS_SETTINGS that the file has no entry for is
 * added with its shipped state. Run on every start, so a command added in a
 * later release (cp, mkdir) shows up in the file, the IDE panel and
 * /safeguards without anyone reading release notes.
 *
 * Only adds, never changes: an entry the user set - including one set to
 * the opposite of the shipped state - is left as it is, and so is every
 * other field in the file. commandState() already resolves a missing entry
 * to the same shipped state, so adding it changes nothing about what runs.
 * A missing file stays missing (the shipped defaults apply as they are) and
 * a malformed one is left alone for the user to fix. Returns the names added.
 */
export function migrateSafeguardsSettings(path: string = getSafeguardsJsonPath()): string[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return [];
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
	const file = parsed as Record<string, unknown>;
	const existing = file.commands;
	if (existing !== undefined && (typeof existing !== "object" || existing === null || Array.isArray(existing)))
		return [];
	const commands = (existing ?? {}) as Record<string, unknown>;
	const present = new Set(Object.keys(commands).map((name) => name.trim()));

	const added: string[] = [];
	for (const [name, state] of Object.entries(DEFAULT_SAFEGUARDS_SETTINGS.commands)) {
		if (present.has(name)) continue;
		commands[name] = state;
		added.push(name);
	}
	if (added.length === 0) return [];
	file.commands = commands;
	try {
		writeFileSync(path, `${JSON.stringify(file, null, "\t")}\n`, "utf8");
	} catch {
		return [];
	}
	return added;
}

/**
 * Resolves the effective state for one command name. `builtins` is passed in
 * (rather than imported from shell/execute.ts) to avoid a circular import -
 * execute.ts already imports this module for SafeguardsSettings itself.
 */
export function commandState(program: string, settings: SafeguardsSettings, builtins: readonly string[]): CommandState {
	return settings.commands[program] ?? shippedCommandState(program, settings, builtins);
}

/**
 * What a command resolves to with no entry in safeguards.json: its shipped
 * default when it has one, "allow" for any other built-in, else
 * defaultPolicy. The shipped table matters for a file written before a
 * command existed - cp added later must still ask on a machine whose
 * safeguards.json predates it, not fall through to a built-in's "allow".
 */
export function shippedCommandState(
	program: string,
	settings: SafeguardsSettings,
	builtins: readonly string[],
): CommandState {
	const shipped = DEFAULT_SAFEGUARDS_SETTINGS.commands[program];
	if (shipped) return shipped;
	// Shell no-ops with no effect to govern; `a && true`, `cmd || true` are everywhere.
	if (program === "true" || program === "false") return "allow";
	return builtins.includes(program) ? "allow" : settings.defaultPolicy;
}
