/**
 * The `bash` tool, registered under pi's own name so it replaces the built-in.
 *
 * This is the one place where the design rule ("never reimplement a pi
 * behaviour we only want to adjust") is deliberately broken: pi's bash spawns a
 * real shell, and the whole point here is that no real shell exists. What we do
 * keep is pi's *contract* — same tool name, same parameters, same truncation
 * and temp-file spill (see output.ts) — so a session behaves the same whether
 * or not this extension is loaded, right up to the moment a command outside the
 * whitelist is attempted.
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { commandState, loadSafeguardsSettings, PSEUDO_COMMANDS } from "../settings.ts";
import { executeShellCommand, SUPPORTED_COMMANDS } from "./execute.ts";
import { withExternalTimeout } from "./external.ts";
import { truncateShellOutput } from "./output.ts";

const bashSchema = Type.Object({
	command: Type.String({ description: "The shell command to execute." }),
	timeout: Type.Optional(
		Type.Number({
			description:
				"Time limit in ms for external programs this command starts (default 10 minutes, max 60). The agent waits while one runs.",
		}),
	),
});

export type SafeguardBashInput = Static<typeof bashSchema>;

interface BashDetails {
	command: string;
	error?: string;
}

/**
 * Describes exactly what this session's settings.json currently permits, read
 * once at tool registration (session start). If settings.json changes while
 * the session is running, enforcement (execute.ts) picks it up immediately,
 * but this description does not update until the next restart - the same
 * lag the IDE's model/thinking-level settings already have.
 */
function describeCommandPolicy(): string {
	const settings = loadSafeguardsSettings();
	// Effective states, not just the file's entries: a built-in the file
	// predates (cp) still asks per its shipped default.
	const builtins = SUPPORTED_COMMANDS as readonly string[];
	// Pseudo-commands are behaviours, not programs; "disabled: read-outside" would read as a command.
	const pseudo = PSEUDO_COMMANDS as readonly string[];
	const names = [...new Set([...builtins, ...Object.keys(settings.commands)])].filter(
		// Per-server MCP entries (mcp__<server>) are not shell commands either.
		(name) => !pseudo.includes(name) && !name.startsWith("mcp__"),
	);
	const withState = (state: string) =>
		names.filter((name) => commandState(name, settings, SUPPORTED_COMMANDS) === state);
	const denied = withState("deny");
	const asked = withState("ask");
	// An allowed built-in is the unremarkable case; only name the others.
	const allowed = withState("allow").filter((name) => !builtins.includes(name));

	const parts: string[] = [];
	if (denied.length > 0) parts.push(`disabled: ${denied.join(", ")}`);
	if (asked.length > 0) parts.push(`require approval: ${asked.join(", ")}`);
	if (allowed.length > 0) parts.push(`explicitly allowed: ${allowed.join(", ")}`);

	const defaultNote =
		settings.defaultPolicy === "allow"
			? "Any other command not built in is also allowed to run."
			: settings.defaultPolicy === "ask"
				? "Any other command not built in requires approval first."
				: "Any other command not built in is refused.";

	return parts.length > 0 ? `Command policy, per user settings: ${parts.join("; ")}. ${defaultNote}` : defaultNote;
}

export function createEmulatedBashTool(root: string): ToolDefinition<typeof bashSchema, BashDetails> {
	const policyNote = describeCommandPolicy();
	return {
		name: "bash",
		label: "bash",
		description:
			"Execute shell commands using a built-in emulator (no bash required on Windows). " +
			`Supported commands: ${SUPPORTED_COMMANDS.join(", ")} — ` +
			"prefer the grep tool over grep here: it has count/filesWithMatches modes, context lines, totals and " +
			"per-file encoding detection. grep [-rnilvcwoqhHE] [-e PATTERN]... [-m N] " +
			"[--include=GLOB] [--exclude-dir=GLOB] (-c with an empty pattern counts every line, like real grep " +
			'-c ""; real BRE dialect by default - ( ) { } | + ? are literal unless backslash-escaped, in which ' +
			"case they take the special ERE meaning (\\( \\) \\{ \\} \\| \\+ \\?); -E switches to ERE, where the " +
			"bare forms are special instead; -w (or --word-regexp) matches whole words only; -o prints only the matched text, one " +
			"line per match; -q suppresses all output; -h/-H force the filename prefix off/on regardless of " +
			"target count; repeating -e ORs the patterns together; -l wins over -c when both are given; -r " +
			"descends into dot-directories too (only .git and node_modules are skipped, not every hidden " +
			"entry, and .gitignore is not consulted, like real grep); -m N stops after N matching lines per file; " +
			"-A/-B/-C are not implemented and fail with an error naming the grep tool's context parameters; " +
			"files are decoded per file as UTF-8 or Windows-1252, and a binary file reports " +
			'"binary file matches" instead of its content; a glob operand like src/*.vb is expanded; ' +
			'a missing file reports "No such file or directory" and a directory operand ' +
			'without -r reports "Is a directory", both the same way cat/wc already report a missing file), ' +
			"sed -n 'X,Yp', wc -l, uniq [-c] [-d] [-u], sort [-r] [-u] [-n], printf 'fmt' [args...] " +
			"(\\n/\\t escapes and %s/%d/%f/%o/%x/%X substitution, repeating the format over extra args like " +
			"real printf), head -n, tail -n (accept one or more file arguments, or stdin, with an " +
			"==> name <== header per file when given more than one), find [-name] [-type f/d] [-maxdepth] " +
			"(paths are root-relative, like ./src/x; descends into dot-directories too, same as grep -r, " +
			"except .git and node_modules), cat (reads stdin when given no file, like real cat in " +
			"a `x | cat` pass-through), ls [-l] [-d] [-h] [-t] [-S] [-r] [PATH...] (several operands like GNU ls: files, then each " +
			"directory under a 'name:' header), cd, rm [-rf], mv, cp [-r] [-n] (copies bytes as they are, so a file keeps its encoding), mkdir [-p], echo, pwd, which [-a] NAME (where a program is found on PATH), true, false. " +
			"diff [-u|-U N] [-q] [-s] [-i] [-w] [-b] [-r] [--strip-trailing-cr] A B (normal format by default, unified with -u; " +
			"- is stdin; two directories are compared by name; exit status 0 same, 1 different, 2 trouble). " +
			"date [-u] [-d STRING] [-r FILE] [+FORMAT] (GNU strftime formats, -d takes @epoch, now/yesterday/tomorrow, " +
			"YYYY-MM-DD [HH:MM[:SS]] and '3 days ago' / '+1 week'; -I[seconds], -R). " +
			"cut -f LIST [-d C] [-s] [--output-delimiter=S] | -c LIST [--complement]. " +
			"awk [-F FS] [-v N=V] [-f FILE] 'PROGRAM' [FILE...]: a POSIX awk subset - BEGIN/END, patterns and ranges, fields " +
			"and NF/NR/FNR/FS/OFS/ORS/RS, arrays with in/delete, if/while/do/for/for-in, next, exit, print, printf, and " +
			"length substr index split sub gsub match sprintf tolower toupper int sqrt exp log sin cos atan2 rand srand " +
			"systime strftime. Not available: system(), getline, user-defined functions, and print > file / print | cmd " +
			"(redirect the whole awk command with > instead). " +
			"Glob patterns like *.py are expanded for wc, grep, ls, rm, mv and cp. " +
			"/tmp means a scratch directory under the system temp dir (it is not the drive's C:\\tmp): every " +
			"command, the file tools and external programs given /tmp/... as an argument all see the same files. " +
			"git is forwarded to the system-installed git executable (requires git on PATH). " +
			"time [-p] before a statement times all of it (pipes and redirect included) and prints the wall-clock " +
			"time after its output, as bash does (real only - user/sys are not measured). time has a policy of its " +
			"own, and the command it times is checked as well - the same for wrappers like env, nice, timeout, " +
			"xargs or sudo: every program they would run must be permitted. " +
			"Pipe chaining with | is supported, and ; / newlines separate statements " +
			"(cd changes the directory for statements after it in the same command). && and || go by the " +
			"exit status of the command before them: an external program's own exit code, 1 for a grep without a " +
			"match, a missing file or a failing cd, 0 otherwise; $? holds the last status. " +
			"cd, rm, mv, cp and mkdir can only reach the project directory and below; cd to a nonexistent path or a " +
			'file reports "cd: no such file or directory" and does not move, same as real cd. ' +
			"Shell variables work within one command: NAME=value (also export NAME=value), then $NAME, " +
			"$" +
			"{NAME} or $" +
			"{NAME:-default}, e.g. F=src/x.vb; grep -n foo $F. They are not passed on to programs. $PWD is " +
			"the current directory (it follows cd). " +
			"for NAME in WORD...; do ...; done loops work (nestable, globs like *.py expand, $LIST splits into " +
			"words). A value is only ever data, never re-read as commands. A command name cannot come from a glob " +
			"result. if/while/case, functions, $(...) and `...` are not supported. " +
			"Output redirection with > (overwrite) and >> (append) is supported and stays inside the " +
			"project directory like every other command; writes are UTF-8 — for a file that must keep " +
			"its original encoding, use the write/edit tools instead. Only stdout redirection is " +
			"recognised (not 2> to a real file); 2>&1 is accepted and changes nothing, since stdout and stderr " +
			"already come back as one stream. An empty stage in a pipe (a | | b) is a syntax error. " +
			"A heredoc (<<'EOF' ... EOF) is supported as a command's stdin, e.g. for piping a script " +
			"into python -; it must be the last thing on its line and needs a line containing only the " +
			"delimiter (whitespace trimmed) to close it - the whole block, including the closing " +
			"delimiter, may be indented for readability, and that indent is stripped from the body. " +
			"For writing a file's contents, prefer the write/edit tools. " +
			(policyNote ? `${policyNote} ` : "") +
			"Some commands may require user confirmation before running, per user settings - this " +
			'includes redirecting output to a file, governed the same way as any other command under the name "redirect". ' +
			"Output is truncated to the last 2000 lines or 50KB (whichever is hit first); when that " +
			"happens the full output is written to a temp file named in the result, which you can " +
			"inspect with read or sed -n 'X,Yp'.",
		parameters: bashSchema,

		execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
			const command = (params.command ?? "").trim();
			// The sandbox root follows the session cwd, so opening another
			// solution in the IDE re-anchors it without restarting the agent.
			const cwd = ctx?.cwd ?? root;
			try {
				// Pipe stages see the full stream; only the final result is capped.
				// The bash tool's timeout bounds every external program in this call (external.ts).
				const output = truncateShellOutput(
					withExternalTimeout(params.timeout, () => executeShellCommand(command, cwd, cwd)),
				);
				return {
					content: [{ type: "text", text: output || "(no output)" }],
					details: { command },
				};
			} catch (error) {
				const message = (error as Error).message;
				return {
					content: [{ type: "text", text: `Error: ${message}` }],
					details: { command, error: message },
				};
			}
		},
	};
}
