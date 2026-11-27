# pi-safeguards

The containment layer that the IDE extensions impose on a pi session, as one pi extension.

Three things, all **policy** rather than behaviour:

| Change | Why | How |
|---|---|---|
| pi's built-in file tools (`read`, `write`, `edit`, `grep`, `find`, `ls`) refuse paths outside the session's working directory | The IDE hands the agent one solution directory. Nothing above it is part of the task, and a model that wanders out of it is a support case at best. | `tool_call` hook returning `{ block: true, reason }`; reading outside follows the `read-outside` policy (see "Reading outside the project and /tmp") |
| `bash` is a pure-Node emulator over a fixed command whitelist instead of a real shell | Windows has no `grep`/`sed`/`wc`, and a real shell would make every other guard here decorative: one `sh -c` and the path sandbox is gone. The whitelist gives the model no path to arbitrary code execution. | `pi.registerTool` under the name `bash`, replacing the built-in |
| `grep` searches UTF-8 and Windows-1252 files alike, with count/files modes and totals | pi's grep hands rg the pattern as-is: on a legacy tree every non-ASCII pattern is a silent false negative and legacy lines print as `J?rg`. A model that gets "No matches found" for `Einträge` concludes the text is not there. | `pi.registerTool` under the name `grep` (`src/grep/`), see "The grep tool" below |

### The grep tool

Same name and original parameters as pi's (`pattern`, `path`, `glob`, `ignoreCase`, `literal`,
`context`, `limit`), pi's renderers and truncation, plus: `mode` (`content` / `count` /
`filesWithMatches`), `before` / `after`, `maxCount` (per file), `includeIgnored`, and `encoding`
(`auto` / `utf-8` / `windows-1252`). Output is `path:line:text` (context `path-line-text`, `--`
between groups), paths relative to the project root with `/`, CRLF normalised. Every result ends
with a bracketed summary: total matching lines and files, and `truncated=true/false`. `limit` counts
matches (content) or files (other modes); context never uses it up. A malformed path (`C:/:/x`) is
an error, not a silent search. A search is capped at 60 s and says so when it is stopped.

**Encoding, `src/grep/search.ts`.** rg decodes as UTF-8 unless a BOM says otherwise, and
`--encoding windows-1252` breaks every UTF-8 file instead (including UTF-8 *with* BOM: the explicit
encoding wins over it). So `auto` runs both passes and takes each file from exactly one: a BOM or
valid UTF-8 content from the default pass, anything else from the windows-1252 pass
(`classifyFile`, run only for files that produced a hit). The second pass is skipped when the pattern
cannot tell the decodings apart (`needsLegacyPass`: ASCII, and nothing like `.`/`[…]`/`\w` that could
consume a non-ASCII character); legacy lines are then decoded from rg's base64 `lines.bytes`.

**Speed.** rg runs with neither `--sort=path` (single-threaded; 6× slower on a 14k-file repo) nor
`--binary` (reads every walked binary; 30 s+ with transcoding). Order is made deterministic in JS
instead: a path-ordered text budget keeps line text only for the first `limit` matches, every
other file just a count, and match events that can no longer contribute text are counted
without `JSON.parse`. Typical searches take 0.1–1.5 s on that repo. A search for `e` (7.4M matching
lines) takes about 11 s, and most of that is rg's own JSON output. As in rg, a binary found while
walking is skipped; a named one (or one whose NUL comes after a match) is reported, never printed.
Look-around and backreferences are retried with `--pcre2`.

**Threads.** rg defaults to min(logical cores, 12). On a 64-core dev machine that measured
209 ms per pass; 24 threads 174 ms, 32 171 ms, 64 184 ms (SMT siblings only contend). So
`ripgrepThreads()` passes half the logical cores, capped at 32, and never fewer than rg's own default.

`grep -r` in the emulator runs on the same engine (`src/shell/ripgrep.ts`). It used to read
`lines.text`, which rg leaves out for a non-UTF-8 line (it sends `lines.bytes`). Any CP1252 umlaut
in a matched line crashed it with `Cannot read properties of undefined (reading 'replace')`.

Supported commands: `grep [-rnilvcowqhH] [-e PATTERN]... [-m N] [--include=GLOB] [--exclude-dir=GLOB]`
(`-c` with an empty pattern counts every line, like real `grep -c ""`; `\(` `\)` `\{` `\}` `\|` `\+`
`\?` act as the special ERE form even without `-E`, like real BRE grep; repeating `-e` ORs the
patterns together; `-m`/`--max-count` stops after N matching lines per file, `-c` then reporting the
counted rather than the actual total; `-A`/`-B`/`-C` context lines are not implemented and fail with
`grep: unsupported option: -A (…use the grep tool's before/after/context…)` rather than being silently
ignored; a glob operand (`src/*.vb`) is expanded; file content is decoded per file as UTF-8
(BOM-sniffed, BOM stripped so `^` still anchors) or Windows-1252, on both the JS walk and the
ripgrep path; a binary file named directly reports `grep: <path>: binary file matches` instead of dumping raw
bytes, while `-l`/`-c` still answer normally for it; one met while walking a directory is skipped in every
mode, as rg and the grep tool skip it; binary stdin reports `grep: (standard input): binary file matches`;
`--version` says it is the emulator), `sed -n 'X,Yp'`, `wc -l`,
`uniq [-c] [-d] [-u]`, `sort [-r] [-u] [-n]`, `printf 'fmt' [args...]` (`\n`/`\t` escapes and
`%s`/`%d`/`%f`/`%o`/`%x`/`%X` substitution, repeating the format over extra args like real `printf`),
`head -n`, `tail -n` (both accept one or more file arguments, or stdin, with an `==> name <==` header
per file when given more than one), `find [-name] [-type f/d] [-maxdepth]` (root-relative paths, like
`./src/x.ts`), `cat` (reads stdin when given no file, like real `cat` in a `x | cat` pass-through),
`ls [-l] [-d] [-h] [-t] [-S] [-r] [PATH...]` (several operands like GNU ls: files first, then each directory
under a `name:` header; `-l` prints GNU's columns, mode links user group size date name), `rm [-rf]`, `mv`, `cp [-r] [-n]` (a byte-for-byte copy, so a Windows-1252 file stays
Windows-1252; a directory needs `-r`, like real `cp`), `mkdir [-p]`, `echo`, `pwd`, `diff [-u|-U N] [-q] [-s] [-i] [-w] [-b] [-r] [--strip-trailing-cr] A B` (normal
format by default; linear-space Myers, which gives up on a minimal diff past 2000 edit steps in one region and reports
that region as one block; `-` is stdin; exit status 0/1/2), `date [-u] [-d STRING] [-r FILE] [+FORMAT]` (GNU strftime
with the `-_0^` flags; `-d` takes `@epoch`, now/yesterday/tomorrow, `YYYY-MM-DD [HH:MM[:SS]]` and relative items like
`3 days ago`; `-I`, `-R`, `--rfc-3339`), `cut -f/-c LIST [-d C] [-s] [--complement] [--output-delimiter=S]`, `awk`
(see below), `git`, `time [-p]` (a keyword in front of a statement, as in bash: times the
whole pipeline and prints `real` after the output; user/sys are not measured, since they would cover this Node
process and not the rg/git children), `|` chaining, `>`/`>>` output redirection, and a `<<'EOF' ... EOF`
heredoc as a command's stdin.
`git` is the one real program: it is spawned as an argv array, never through a shell.
Anything else — interpreters and shells (`python`, `node`, `npm`, `curl`, `bash`, `powershell`, …)
included — goes through `defaultPolicy` (see "Configuring the command policy" below): the shipped
default is `ask`, so the model is not silently refused and not silently allowed to spawn a process,
it is asked about by name every time. Set `defaultPolicy` to `deny` (or override a specific one of
them) for the old refuse-outright behaviour.

### awk (`src/shell/awk.ts`)

A POSIX awk subset interpreted in-process: BEGIN/END, `pattern { action }`, `/regex/`, range patterns, fields with
`$0` rebuilt on assignment, NR NF FNR FS OFS ORS RS FILENAME SUBSEP RSTART RLENGTH, associative arrays (`a[i,j]`, `in`,
`delete`), if/else, while, do, for, for-in, break, continue, next, nextfile, exit, print, printf, and length substr
index split sub gsub match sprintf tolower toupper int sqrt exp log sin cos atan2 rand srand systime strftime.
Options `-F`, `-v`, `-f`. Containment is what is left out: no `system()`, no `getline`, no user-defined functions,
no `print > file` or `print | "cmd"` (only `/dev/stdout` and `/dev/stderr`); input files go through the sandbox like
every other command, and a program is stopped after 5 million steps. A CR before a newline is dropped from each
record, so a CRLF file's last field does not end in `\r`.

### Variables, loops and exit status (`src/shell/interpreter.ts`)

One small interpreter sits under the commands, and it is the **only** place a command string is
read: `executeShellCommand` runs it with real hooks, `confirm-guard.ts` walks the very same code in
plan mode (`src/shell/plan.ts`, `programsIn`) where nothing executes and every program that would run is
recorded. Two parsers for one language eventually disagree, and the gap is where a deny/ask policy leaks.

Supported:

- `$PWD` is the current directory, forward slashes, and follows `cd`.
- `2>&1` is accepted as a no-op (stdout and stderr already come back as one stream), and an empty pipe stage
  (`a | | b`) is a syntax error rather than silently skipped.
- `NAME=value` (and `export NAME=value`), then `$NAME`, `${NAME}`, `${NAME:-default}` and `$?` in words and
  double quotes. An unquoted expansion splits into words, a quoted one stays whole, single quotes expand
  nothing. `F=src/x.vb; grep -n foo $F` works.
- `for NAME in WORD...; do ...; done`, nestable, on one line or several; the list may use globs
  (`*.py`, `src/*/*.vb`, kept inside the sandbox; no match leaves the pattern as it is, like bash) and
  variables. At most 2000 iterations per loop and 5000 statements per call.
- `&&` and `||` by exit status, left to right. A real program's own exit code counts; for the emulated
  commands the status is read from their output the way a script's author would: 1 for a grep without a
  match, for an error line led by the command's name (`cat: x: No such file…`) and for a failing `cd`.
  `;` and newlines stay unconditional. `true` and `false` exist and are never asked about.
- `which [-a] NAME` - the path a program is found at on `PATH` (with `PATHEXT` on Windows); an emulated
  command is reported as built in. It has a policy of its own like every command.

What keeps this from being an escape route:

- A value is data. Statements, pipes and redirects are found in the script text *before* anything is
  expanded, so `X="a; rm -rf ."; echo $X` prints text. A `$` in a command name is expanded and the
  *expanded* name is what the policy is asked about (`C=python; $C x` is python).
- Variables are not exported. A child process gets the Node process's own environment, so `PATH=…`
  cannot change which program a name resolves to; a `NAME=value cmd` prefix sets the variable and runs `cmd`
  without it.
- A command name (or, behind a wrapper like `env`, any word) that came out of a glob is refused when
  running - `for f in *; do $f; done` would otherwise run whatever file happens to be called `rm` - and counts
  as an unknown program when planning, so the guard judges it by `defaultPolicy`.

Not supported, and said so instead of failing as a missing program: `if`/`while`/`case`, functions,
`$(...)`, backticks, subshells, `&` and `2>file`.

### Redirection and heredocs

`>`/`>>` writes stay inside the sandbox root exactly like every other command (`isBlocked` on the
resolved target), and are gated by `commandState()` under the pseudo-program name `"redirect"` -
`confirm-guard.ts` asks/denies a redirect the same way it does `rm` or any other command, so
`/safeguards redirect ask` (or `deny`) controls it. `/dev/null` and Windows' `nul` are recognised as
"discard the output" and never need asking, matching how a real shell treats them. Only stdout
redirection is implemented - a stderr redirect (`2>somefile`) is left as a literal token, same as
before this existed; `2>/dev/null` keeps being stripped as a no-op.

A heredoc (`<<'EOF' ... EOF`) supplies a command's stdin, e.g. `python - <<'PY' ... PY`. It must be
the last thing on that line and needs a line containing only the delimiter (whitespace trimmed) to
close it - unlike real bash, an *indented* closing delimiter is fine (only `<<-` gets that leniency
in a real shell, and only for tabs); models routinely indent an entire heredoc block for readability,
and requiring column 0 just meant that common, reasonable style broke instead of working. When the
delimiter is indented, its own leading whitespace is stripped from every body line that starts with
it, same idea as `<<-` generalised from tabs to whatever the model actually indented with; a body
line indented less than the delimiter is left alone rather than over-stripped. `extractHeredocs()`
(`src/shell/parse.ts`) unwraps the whole thing into an opaque marker *before* statement splitting
even sees the command, so a multi-line body is never shredded into bogus separate statements (each
line used to get dispatched - and refused - as its own "command"). Writes made this
way are plain UTF-8; for a file that must keep its original encoding, use the `write`/`edit` tools
instead, same as for `>`.

## Reading outside the project and /tmp

**`read-outside`** is a pseudo-command in `safeguards.json` (`READ_OUTSIDE_COMMAND`, `src/settings.ts`) that decides
what happens when a *read-only* native tool (`read`, `read_image`, `grep`, `find`, `ls`) names a path outside the
working directory: `deny` (the shipped default, and the old behaviour), `ask` (a confirm dialog per call, failing
closed without a UI) or `allow`. `write` and `edit` outside the project stay refused whatever it says, and the
bash emulator's own commands keep to the project as before.

**`/tmp`** means `TMP_ROOT` = `<os temp dir>/pi-tmp` (`src/paths.ts`). On Windows `/tmp/x` used to resolve to
`C:\tmp\x`, outside the project, so `cat > /tmp/test.ps1` was refused. Now `/tmp` and `/tmp/...` are mapped in
one place (`mapVirtualPath`): by every emulated command (`resolvePath`), by the path guard, which rewrites the
tool's input so pi's `read`/`write`/`edit` see the real path, and for external programs, whose arguments
`/tmp/...` (or `--opt=/tmp/...`) are rewritten before spawning. TMP_ROOT is the one writable place outside the
project (`isBlocked` exempts it); the rest of the temp dir stays out of reach.

## Unattended mode (`--unattended <log-file>`, `src/unattended.ts`)

For runs nobody watches (pi-improved's autopilot, started by the IDE's detached runner):
every "ask" - a command, a redirect, reading outside the project, an MCP tool, the powershell
tool - is refused without opening a dialog, with a reason that tells the model to work without
it or report the run as blocked, and the request is appended to the log file as one JSON line
(`{ time, tool, question }`) for the developer to review. "allow" and "deny" are unchanged:
unattended mode never grants anything. Every approval goes through `confirmOrRefuse`, so no
prompt path can bypass it.

## MCP tools

pi 1.x connects the MCP servers of the agent directory's `mcp.json` itself (its built-in MCP
extension; the Visual Studio settings window edits that file). Their tools (`mcp__<server>__<tool>`,
plus the resource tools `list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`)
are external programs or services, out of reach of the path sandbox, so every call is judged by
`confirm-guard.ts`:

- a per-server entry `mcp__<server>` (`mcpPolicyKey`: pi's namespace, `-` becomes `_`) when one
  prefixes the tool name - the longest one, so `mcp__dev_radius` beats `mcp__dev`;
- else the `mcp` entry, shipped `ask`.

Resource tools reach every server, so only `mcp` applies to them. Calls a codemode script makes
pass the same hook (with `parentToolCallId`), so codemode cannot reach a tool the policy denies.

## Why this is not in pi-improved

`pi-improved` is installed globally (`pi install ./pi-improved`) and is therefore loaded by every
terminal session a developer starts. These safeguards are only wanted where a host imposes them, so
they live in their own extension that the Visual Studio package passes explicitly:

```
--extension <path>/pi-safeguards/src/index.ts
```

Loading it in a TUI session is still useful for exactly one thing — reproducing what the IDE does:

```bash
pi -e ../pi-safeguards/src/index.ts
```

## Configuring the command policy

Each command's state (`deny` / `ask` / `allow`, see `src/settings.ts`) lives in `safeguards.json` and
can be edited three ways: the Visual Studio Model Settings panel, hand-editing the file, or the
`/safeguards` slash command — the only option a terminal-only session has, since it has no IDE panel
and pi-safeguards is explicitly meant to also run standalone in the TUI.

```
/safeguards                    show the current policy (defaultPolicy + every override)
/safeguards rm                 show one command's effective state
/safeguards rm deny            set an override (state: deny / ask / allow)
/safeguards rm clear           reset to the shipped default for rm ("ask"), or remove the
                                override entirely for a command with no shipped default
/safeguards default ask        set defaultPolicy itself
```

Settings are re-read from disk on every `tool_call` (`loadSafeguardsSettings` never caches), so a
change made through `/safeguards` takes effect on the very next `bash`/`grep`/`find`/`ls` call in the
same session — no restart needed.

`/safeguards` with no arguments also lists every **pseudo-command** (`PSEUDO_COMMANDS` in
`src/settings.ts` — `"redirect"`, `"read-outside"` and `"mcp"`, see below) that has no explicit override yet, under
"Also configurable", precisely so it doesn't have to be discovered by reading source: a pseudo-command
names an emulator *behaviour*, not a program, so there is no other way to learn it is even settable.

### Shipped default (`DEFAULT_SAFEGUARDS_SETTINGS` in `src/settings.ts`)

What a fresh install starts from, and what `loadSafeguardsSettings()` falls back to whenever
`safeguards.json` is missing or malformed:

| defaultPolicy | `ask` — an unlisted command (`python`, `npm`, `curl`, …) is confirmed, not silently run or silently refused |
|---|---|

| Command | State |
|---|---|
| `awk`, `cat`, `cd`, `cut`, `date`, `diff`, `echo`, `find`, `grep`, `head`, `ls`, `mkdir`, `printf`, `pwd`, `sed`, `sort`, `tail`, `time`, `uniq`, `wc`, `which` | `allow` |
| `true`, `false` | always `allow` (shell no-ops; overridable like any command) |
| `cp`, `git`, `mv`, `rm` | `ask` |
| `read-outside` (pseudo-command, see above) | `deny` |
| `mcp` (pseudo-command, see "MCP tools") | `ask` |

**Every program in a chain is checked, not just the first.** Each pipe stage and statement is
checked separately, and so is what a wrapper runs: `time` has its own entry and the command it times
is checked too, and the same applies to external wrappers whose job is to start another program
(`env`, `nice`, `nohup`, `timeout`, `xargs`, `command`, `exec`, `sudo`, `stdbuf`; `commandChain()`
in `parse.ts` skips their options, so `env FOO=1 nice -n 5 python x` is env, nice and python). Any deny
blocks the whole command; any ask prompts once for it. Before this, allowing `env` allowed a denied
`python` behind it.

A command with no entry in `safeguards.json` resolves to this table, then `allow` for any other
built-in, then `defaultPolicy` (`shippedCommandState()`). A file written before a command existed therefore
gets the shipped state for it: `cp` asks rather than being allowed as a built-in. `/safeguards` lists
those built-ins under "without an override", so they are visible too.

The file itself is also kept current: on every start (IDE and TUI) `migrateSafeguardsSettings()` adds
every shipped command the file has no entry for, with its shipped state. It only ever adds: entries the user
set, `defaultPolicy` and any other field stay as they are, a missing file stays missing, and a
malformed one is left alone. A new command in a later release therefore appears in the file, the IDE
panel and `/safeguards` without anyone editing it by hand. Tests point `PI_SAFEGUARDS_JSON_PATH` at a
nonexistent file (`vitest.config.ts`) so they never touch the developer's real one.

`/safeguards <command> clear` on one of these resets it back to this table's value rather than to
the raw built-in default (which would otherwise be `allow` for all of them, since every command here
is one of the emulator's built-ins — see `commandState()`).

`"redirect"` (a `>`/`>>` write) is not a built-in and has no entry in this table, so it defaults to
`defaultPolicy` ("ask") until you set `/safeguards redirect <state>` explicitly.

## Design note: the two deliberate reimplementations

The house rule (`pi-improved/README.md`) is *never reimplement a pi behaviour we only want to
adjust*. The `grep` tool breaks it because pi's only seam, `GrepOperations`, covers reading context
lines, not the search, and the fix is in how rg is invoked; it keeps pi's name, parameters,
renderers, truncation helpers and `details` fields. The emulated `bash` breaks it knowingly: pi's bash spawns a real shell, and the entire point
here is that no real shell exists. Everything that is *not* the execution mechanism still tracks pi:

- **Truncation is pi's.** `truncateShellOutput` calls pi's own `truncateTail` with pi's
  `DEFAULT_MAX_LINES` / `DEFAULT_MAX_BYTES`, spills the full output to a `pi-bash-*.log` temp file
  and prints pi's `[Showing lines X-Y of Z (50.0KB limit). Full output: …]` notice. A truncated
  command therefore looks and measures identically in the IDE and in the TUI.
- **The tool contract is pi's.** Same tool name, same `command` / `timeout` parameters, same result
  shape, same `(no output)` placeholder.

Those spill files are the one exception to the path sandbox: pi's bash tells the model to read them
back, so `read` may reach a log this extension wrote — and only those (see `src/paths.ts`).

## Gotchas

- **The guard judges the path pi opens, not the raw argument.** pi's file tools strip a leading
  `@`, expand `~`, convert Git-Bash drive paths (`/c/Users/...`) and decode `file://` URLs before
  opening (`normalizePath` in pi's `utils/paths.ts`). The guard used to resolve the raw text, so
  `read ~/.ssh/id_rsa` and `read @C:/Windows/win.ini` were judged as `<project>/~/...` - inside - while
  pi read the real file outside. `normalizeLikePi` (`src/paths.ts`) mirrors pi's normalisation, which
  is not publicly exported; re-check it against `utils/paths.ts` on every pi upgrade.
- **pi's `powershell` tool is a real shell.** It is opt-in in pi 1.x (`defaultTools: ["+powershell"]`
  or `--tools +powershell`) and would bypass the emulator and the path sandbox. `confirm-guard.ts`
  judges it like `powershell ...` typed into the emulated bash: the `powershell` entry, else
  `defaultPolicy` (shipped `ask`).
- **codemode calls are guarded too.** pi 1.x's built-in codemode runs model-written JavaScript that
  calls tools through `ctx.executeTool()`; those nested calls go through the same `tool_call` hooks
  (with `parentToolCallId`), so the path guard and the policy apply to them unchanged. MCP tools
  (pi's built-in MCP, servers from the user's `mcp.json`) are not file tools and are not confined.
- **The whitelist is the boundary, not the path check.** The path check exists because commands take
  paths; the reason it holds is that nothing in `src/shell/` can execute anything it did not resolve
  itself. Adding a command that shells out, evaluates a script or follows a config file removes that
  property.
- **Emulated, not equivalent.** `sed` supports only the `'X,Yp'` line-range form, `grep` a subset of
  flags, `>`/`>>` write plain UTF-8 with no forced trailing newline (the content is written exactly
  as the pipeline produced it), and there is no globbing beyond `*`/`?` or subshell. Commands go
  through the `grep` tool (ours) and pi's `find` / `ls` tools where possible; the emulator is the fallback.
- **`git` needs git on PATH.** Without it, `git` returns a plain German notice rather than failing
  the tool call.
- **`cd` used to accept any in-bounds path with no existence check.** A typo'd or already-deleted
  directory silently "succeeded" - `workingDir` became a path that does not exist on disk, `pwd`
  happily printed it, and every relative path in every later command failed with a confusing
  "No such file or directory" that named an unrelated command, not the `cd` that actually caused it.
  Fixed with a `statSync().isDirectory()` check before moving; a bad target now reports
  `cd: no such file or directory: <target>` and leaves `workingDir` untouched. `cd` to a path
  *outside* the sandbox is unrelated and stays a deliberate silent no-op (see the comment in
  `execute.ts` - a refusal message there would have to quote the walked path).
- **A JS `RegExp` and real (BRE) `grep` disagree about which form of `|`/`(`/`)`/`{`/`}`/`+`/`?` is
  special.** Real grep without `-E` treats the *escaped* forms (`\|`, `\(`, …) as the special one and
  the bare forms as literal; a JS `RegExp` is the other way around. `grep "A\|B"` therefore matched
  nothing until `bareGrepEscapesToRegex()` (`commands.ts`) unescaped those six sequences before
  building the pattern. `-e PATTERN` had a related but separate bug: it was never recognised as a
  value-taking flag, so `-e`'s value silently became the positional pattern (or, on a second `-e`, a
  search target) instead of being OR'd in.
- **A common Unix command missing from `SUPPORTED_COMMANDS` doesn't get refused - it silently spawns
  the real program of that name via `execExternal`, once approved.** This bit us for real: `sort`
  wasn't emulated, so `sort` resolved to Windows' own `sort.exe` (cmd.exe's, not GNU's), which
  mangled UTF-8 through the OEM codepage and rejected GNU-style flags like `-u` — looking exactly
  like a broken emulator rather than a missing one. Before assuming a command is "emulated but
  buggy," check `SUPPORTED_COMMANDS` first; it may just not exist yet.
- **`parseArgs` used to drop an empty quoted argument (`''`) entirely**, because it only pushed a
  token when `current` was truthy and `""` is falsy - `grep '' file` silently lost its pattern
  argument and matched `file` as the pattern instead, with nothing left to search. Fixed by tracking
  whether a token was *started* (a `hasToken` flag) rather than checking the accumulated text for
  truthiness. Worth remembering when touching any of the tokenisers in `parse.ts`: an empty string is
  a legitimate value here, not an absent one.
- **A trailing newline is not an extra empty line.** Every command that splits file/stdin content on
  `\n` (`uniq`, `sort`, `head`, `tail`, `grep`) pops a resulting empty final element before using the
  lines - otherwise a pattern that can match an empty string (an empty pattern, or e.g. `.*`) reports
  one bogus extra match per file, and dedup/sort logic gets a phantom blank line to work with.
- **Relative imports must use `.ts`** — extensions load from source through jiti.

## Tests

```bash
npm install && npm test && npm run check
```

The tests import pi's real `truncateTail`, resolved through the same alias mechanism `pi-improved`
uses: a `vendor/pi` or sibling `../pi` source checkout when one exists, otherwise the installed
`@earendil-works/pi-coding-agent` peer dependency. Either way the truncation numbers under test are
pi's own, not a copy.
