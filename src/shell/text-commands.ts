/**
 * `date`, `cut` and `diff` — pure Node, like every other emulated command, and
 * anchored to the sandbox root the same way (resolvePath + isBlocked).
 *
 * They were missing, and a missing command is not refused but handed to the real
 * program of that name (see the README's gotcha about `sort`): on Windows there
 * is none, so the model got "'diff' ist nicht installiert" and fell back to
 * guessing. Each one covers what models actually type, and says so when an
 * option is not implemented instead of ignoring it.
 */

import { readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { isBlocked, resolvePath } from "../paths.ts";
import { isBinaryFile, readFileSafe } from "./commands.ts";
import type { SegmentResult } from "./interpreter.ts";

// --- date ---------------------------------------------------------------------------------

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
];

interface DateParts {
	year: number;
	month: number; // 0-11
	day: number;
	hour: number;
	minute: number;
	second: number;
	ms: number;
	weekday: number; // 0 = Sunday
	/** Minutes east of UTC. */
	offset: number;
	epoch: number;
}

function partsOf(date: Date, utc: boolean): DateParts {
	return utc
		? {
				year: date.getUTCFullYear(),
				month: date.getUTCMonth(),
				day: date.getUTCDate(),
				hour: date.getUTCHours(),
				minute: date.getUTCMinutes(),
				second: date.getUTCSeconds(),
				ms: date.getUTCMilliseconds(),
				weekday: date.getUTCDay(),
				offset: 0,
				epoch: date.getTime(),
			}
		: {
				year: date.getFullYear(),
				month: date.getMonth(),
				day: date.getDate(),
				hour: date.getHours(),
				minute: date.getMinutes(),
				second: date.getSeconds(),
				ms: date.getMilliseconds(),
				weekday: date.getDay(),
				offset: -date.getTimezoneOffset(),
				epoch: date.getTime(),
			};
}

function dayOfYear(p: DateParts): number {
	return Math.round((Date.UTC(p.year, p.month, p.day) - Date.UTC(p.year, 0, 1)) / 86_400_000) + 1;
}

/** ISO 8601 week number and week-based year. */
function isoWeek(p: DateParts): { week: number; year: number } {
	const date = new Date(Date.UTC(p.year, p.month, p.day));
	const weekday = (p.weekday + 6) % 7; // Monday = 0
	date.setUTCDate(date.getUTCDate() - weekday + 3); // Thursday of this week
	const year = date.getUTCFullYear();
	const firstThursday = new Date(Date.UTC(year, 0, 4));
	const week =
		1 +
		Math.round(
			((date.getTime() - firstThursday.getTime()) / 86_400_000 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7,
		);
	return { week, year };
}

function zoneName(date: Date, utc: boolean): string {
	if (utc) return "UTC";
	try {
		const part = new Intl.DateTimeFormat("en-US", { timeZoneName: "short" })
			.formatToParts(date)
			.find((entry) => entry.type === "timeZoneName");
		if (part) return part.value;
	} catch {
		// fall through
	}
	return offsetText(-date.getTimezoneOffset(), false);
}

function offsetText(minutes: number, colon: boolean): string {
	const sign = minutes < 0 ? "-" : "+";
	const abs = Math.abs(minutes);
	const hh = String(Math.floor(abs / 60)).padStart(2, "0");
	const mm = String(abs % 60).padStart(2, "0");
	return `${sign}${hh}${colon ? ":" : ""}${mm}`;
}

/**
 * strftime as GNU `date +FORMAT` has it, including the `-` (no padding), `_`
 * (space padding), `0` and `^` (upper case) flags. Exported for awk's strftime().
 */
export function formatDate(format: string, date: Date, utc: boolean): string {
	const p = partsOf(date, utc);
	let out = "";
	for (let i = 0; i < format.length; i++) {
		const char = format[i];
		if (char !== "%" || i + 1 >= format.length) {
			out += char;
			continue;
		}
		let flag = "";
		let j = i + 1;
		while ("-_0^#".includes(format[j]) && j < format.length) flag += format[j++];
		let colons = "";
		while (format[j] === ":") colons += format[j++];
		const spec = format[j];
		i = j;

		const num = (value: number, width: number, pad = "0"): string => {
			if (flag.includes("-")) return String(value);
			const padChar = flag.includes("_") ? " " : flag.includes("0") ? "0" : pad;
			return String(value).padStart(width, padChar);
		};
		const hour12 = p.hour % 12 === 0 ? 12 : p.hour % 12;

		let piece: string;
		switch (spec) {
			case "Y":
				piece = String(p.year);
				break;
			case "C":
				piece = num(Math.floor(p.year / 100), 2);
				break;
			case "y":
				piece = num(p.year % 100, 2);
				break;
			case "m":
				piece = num(p.month + 1, 2);
				break;
			case "d":
				piece = num(p.day, 2);
				break;
			case "e":
				piece = num(p.day, 2, " ");
				break;
			case "H":
				piece = num(p.hour, 2);
				break;
			case "k":
				piece = num(p.hour, 2, " ");
				break;
			case "I":
				piece = num(hour12, 2);
				break;
			case "l":
				piece = num(hour12, 2, " ");
				break;
			case "M":
				piece = num(p.minute, 2);
				break;
			case "S":
				piece = num(p.second, 2);
				break;
			case "N":
				piece = String(p.ms * 1_000_000).padStart(9, "0");
				break;
			case "s":
				piece = String(Math.floor(p.epoch / 1000));
				break;
			case "j":
				piece = num(dayOfYear(p), 3);
				break;
			case "u":
				piece = String(p.weekday === 0 ? 7 : p.weekday);
				break;
			case "w":
				piece = String(p.weekday);
				break;
			case "a":
				piece = DAYS[p.weekday].slice(0, 3);
				break;
			case "A":
				piece = DAYS[p.weekday];
				break;
			case "b":
			case "h":
				piece = MONTHS[p.month].slice(0, 3);
				break;
			case "B":
				piece = MONTHS[p.month];
				break;
			case "p":
				piece = p.hour < 12 ? "AM" : "PM";
				break;
			case "P":
				piece = p.hour < 12 ? "am" : "pm";
				break;
			case "U":
				piece = num(Math.floor((dayOfYear(p) - 1 - p.weekday + 7) / 7), 2);
				break;
			case "W":
				piece = num(Math.floor((dayOfYear(p) - 1 - ((p.weekday + 6) % 7) + 7) / 7), 2);
				break;
			case "V":
				piece = num(isoWeek(p).week, 2);
				break;
			case "G":
				piece = String(isoWeek(p).year);
				break;
			case "g":
				piece = num(isoWeek(p).year % 100, 2);
				break;
			case "z":
				piece = offsetText(p.offset, colons.length > 0);
				break;
			case "Z":
				piece = zoneName(date, utc);
				break;
			case "F":
				piece = formatDate("%Y-%m-%d", date, utc);
				break;
			case "T":
				piece = formatDate("%H:%M:%S", date, utc);
				break;
			case "R":
				piece = formatDate("%H:%M", date, utc);
				break;
			case "r":
				piece = formatDate("%I:%M:%S %p", date, utc);
				break;
			case "D":
			case "x":
				piece = formatDate("%m/%d/%y", date, utc);
				break;
			case "X":
				piece = formatDate("%H:%M:%S", date, utc);
				break;
			case "c":
				piece = formatDate("%a %b %e %H:%M:%S %Y", date, utc);
				break;
			case "n":
				piece = "\n";
				break;
			case "t":
				piece = "\t";
				break;
			case "%":
				piece = "%";
				break;
			default:
				// Unknown: printed as written, like GNU date.
				piece = `%${flag}${colons}${spec ?? ""}`;
		}
		out += flag.includes("^") ? piece.toUpperCase() : piece;
	}
	return out;
}

const DATE_UNITS: Record<string, number> = {
	second: 1000,
	sec: 1000,
	minute: 60_000,
	min: 60_000,
	hour: 3_600_000,
	day: 86_400_000,
	week: 604_800_000,
	fortnight: 1_209_600_000,
};

/** The subset of GNU `date -d` that models use: @epoch, now/today/yesterday/tomorrow, "N unit(s) [ago]", ISO dates. */
function parseDateString(text: string, now: Date): Date | null {
	const trimmed = text.trim();
	if (/^@-?\d+(\.\d+)?$/.test(trimmed)) return new Date(Number.parseFloat(trimmed.slice(1)) * 1000);

	let rest = trimmed.toLowerCase();
	let base = new Date(now.getTime());
	const word = /^(now|today|yesterday|tomorrow)\b/.exec(rest);
	if (word) {
		if (word[1] === "yesterday") base.setDate(base.getDate() - 1);
		if (word[1] === "tomorrow") base.setDate(base.getDate() + 1);
		rest = rest.slice(word[0].length).trim();
	} else {
		// A leading absolute date/time, then optional relative items.
		const absolute = /^(\d{4})-(\d{2})-(\d{2})(?:[ t](\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(rest);
		if (absolute) {
			base = new Date(
				Number(absolute[1]),
				Number(absolute[2]) - 1,
				Number(absolute[3]),
				Number(absolute[4] ?? 0),
				Number(absolute[5] ?? 0),
				Number(absolute[6] ?? 0),
			);
			rest = rest.slice(absolute[0].length).trim();
		} else if (!/^[+-]?\d+\s*[a-z]/.test(rest) && !/^(next|last)\s/.test(rest)) {
			const parsed = Date.parse(trimmed);
			return Number.isNaN(parsed) ? null : new Date(parsed);
		}
	}

	const relative =
		/([+-]?\d+|next|last)?\s*(seconds?|secs?|minutes?|mins?|hours?|days?|weeks?|fortnights?|months?|years?)(\s+ago)?/g;
	let consumed = "";
	for (const match of rest.matchAll(relative)) {
		consumed += match[0];
		let amount = match[1] === undefined || match[1] === "next" ? 1 : match[1] === "last" ? -1 : Number(match[1]);
		if (match[3]) amount = -amount;
		const unit = match[2].replace(/s$/, "");
		if (unit === "month") base.setMonth(base.getMonth() + amount);
		else if (unit === "year") base.setFullYear(base.getFullYear() + amount);
		else base = new Date(base.getTime() + amount * DATE_UNITS[unit]);
	}
	if (rest.replace(/\s+/g, "") !== consumed.replace(/\s+/g, "")) return null;
	return base;
}

export function execDate(args: string[], cwd: string, root: string): SegmentResult {
	let utc = false;
	let format: string | null = null;
	let dateText: string | null = null;
	let reference: string | null = null;

	for (let i = 1; i < args.length; i++) {
		const arg = args[i];
		if (arg.startsWith("+")) {
			format = arg.slice(1);
		} else if (arg === "-u" || arg === "--utc" || arg === "--universal") {
			utc = true;
		} else if (arg === "-d" || arg === "--date") {
			dateText = args[++i] ?? "";
		} else if (arg.startsWith("--date=")) {
			dateText = arg.slice("--date=".length);
		} else if (/^-d./.test(arg)) {
			dateText = arg.slice(2);
		} else if (arg === "-r" || arg === "--reference") {
			reference = args[++i] ?? "";
		} else if (arg.startsWith("--reference=")) {
			reference = arg.slice("--reference=".length);
		} else if (
			arg === "-I" ||
			arg === "--iso-8601" ||
			/^(-I|--iso-8601=)(date|hours|minutes|seconds|ns)$/.test(arg)
		) {
			const spec = /(date|hours|minutes|seconds|ns)$/.exec(arg)?.[1] ?? "date";
			format = {
				date: "%Y-%m-%d",
				hours: "%Y-%m-%dT%H%:z",
				minutes: "%Y-%m-%dT%H:%M%:z",
				seconds: "%Y-%m-%dT%H:%M:%S%:z",
				ns: "%Y-%m-%dT%H:%M:%S,%N%:z",
			}[spec] as string;
		} else if (arg === "-R" || arg === "--rfc-email") {
			format = "%a, %d %b %Y %H:%M:%S %z";
		} else if (/^--rfc-3339=(date|seconds|ns)$/.test(arg)) {
			const spec = arg.slice("--rfc-3339=".length);
			format = spec === "date" ? "%Y-%m-%d" : spec === "ns" ? "%Y-%m-%d %H:%M:%S.%N%:z" : "%Y-%m-%d %H:%M:%S%:z";
		} else if (arg === "-s" || arg.startsWith("--set")) {
			return { output: "date: cannot set date: Operation not permitted", status: 1 };
		} else {
			return {
				output: `date: invalid option or operand '${arg}' (supported: +FORMAT, -u, -d, -r, -I, -R)`,
				status: 1,
			};
		}
	}

	let date = new Date();
	if (reference !== null) {
		const path = resolvePath(cwd, reference);
		if (isBlocked(path, root))
			return { output: `Access denied: "${reference}" is outside the project directory.`, status: 1 };
		try {
			date = statSync(path).mtime;
		} catch {
			return { output: `date: ${reference}: No such file or directory`, status: 1 };
		}
	} else if (dateText !== null) {
		const parsed = parseDateString(dateText, date);
		if (!parsed || Number.isNaN(parsed.getTime())) return { output: `date: invalid date '${dateText}'`, status: 1 };
		date = parsed;
	}
	return { output: formatDate(format ?? "%a %b %e %H:%M:%S %Z %Y", date, utc), status: 0 };
}

// --- shared: input files ------------------------------------------------------------------

/** Text of one operand (`-` is stdin), or an error line. */
function readOperand(
	program: string,
	operand: string,
	cwd: string,
	root: string,
	stdin: string | null,
): { text: string } | { error: string } {
	if (operand === "-") return { text: stdin ?? "" };
	const path = resolvePath(cwd, operand);
	if (isBlocked(path, root)) return { error: `Access denied: "${operand}" is outside the project directory.` };
	try {
		if (statSync(path).isDirectory()) return { error: `${program}: ${operand}: Is a directory` };
	} catch {
		return { error: `${program}: ${operand}: No such file or directory` };
	}
	const text = readFileSafe(path);
	return text === null ? { error: `${program}: ${operand}: No such file or directory` } : { text };
}

/** Lines of a text, a final newline ending the last line rather than starting another. */
function linesOf(text: string): string[] {
	if (text === "") return [];
	const lines = text.split("\n");
	if (lines[lines.length - 1] === "") lines.pop();
	return lines;
}

// --- cut ----------------------------------------------------------------------------------

/** `1,3-5,7-` -> a predicate on 1-based positions. */
function parseList(list: string): ((position: number) => boolean) | null {
	const ranges: Array<[number, number]> = [];
	for (const part of list.split(",")) {
		const match = /^(\d*)(-?)(\d*)$/.exec(part.trim());
		if (!match || (match[1] === "" && match[3] === "")) return null;
		const start = match[1] === "" ? 1 : Number(match[1]);
		const end = match[2] === "" ? start : match[3] === "" ? Number.POSITIVE_INFINITY : Number(match[3]);
		if (start < 1 || end < start) return null;
		ranges.push([start, end]);
	}
	return (position) => ranges.some(([start, end]) => position >= start && position <= end);
}

export function execCut(args: string[], cwd: string, root: string, stdin: string | null): SegmentResult {
	let mode: "fields" | "chars" | null = null;
	let list: string | null = null;
	let delimiter = "\t";
	let outputDelimiter: string | null = null;
	let onlyDelimited = false;
	let complement = false;
	const operands: string[] = [];

	for (let i = 1; i < args.length; i++) {
		const arg = args[i];
		const take = (short: string, long: string): string | null => {
			if (arg === short || arg === long) return args[++i] ?? "";
			if (arg.startsWith(`${long}=`)) return arg.slice(long.length + 1);
			if (arg.startsWith(short) && arg.length > short.length) return arg.slice(short.length);
			return null;
		};
		const fields = take("-f", "--fields");
		const chars = fields === null ? (take("-c", "--characters") ?? take("-b", "--bytes")) : null;
		const delimiterValue = fields === null && chars === null ? take("-d", "--delimiter") : null;
		if (fields !== null) {
			mode = "fields";
			list = fields;
		} else if (chars !== null) {
			mode = "chars";
			list = chars;
		} else if (delimiterValue !== null) {
			if ([...delimiterValue].length !== 1)
				return { output: "cut: the delimiter must be a single character", status: 1 };
			delimiter = delimiterValue;
		} else if (arg.startsWith("--output-delimiter=")) {
			outputDelimiter = arg.slice("--output-delimiter=".length);
		} else if (arg === "-s" || arg === "--only-delimited") {
			onlyDelimited = true;
		} else if (arg === "--complement") {
			complement = true;
		} else if (arg === "-n") {
			// accepted and ignored, as in GNU cut
		} else if (arg.startsWith("-") && arg !== "-") {
			return { output: `cut: invalid option -- '${arg}'`, status: 1 };
		} else {
			operands.push(arg);
		}
	}

	if (mode === null || list === null)
		return { output: "cut: you must specify a list of bytes, characters, or fields", status: 1 };
	const listed = parseList(list);
	if (!listed) return { output: `cut: invalid field range '${list}'`, status: 1 };
	const selected = complement ? (position: number) => !listed(position) : listed;

	const rows: string[] = [];
	let status = 0;
	const cutText = (text: string) => {
		for (const line of linesOf(text)) {
			if (mode === "chars") {
				const chars = [...line];
				rows.push(chars.filter((_, index) => selected(index + 1)).join(""));
				continue;
			}
			if (!line.includes(delimiter)) {
				if (!onlyDelimited) rows.push(line);
				continue;
			}
			const fields = line.split(delimiter);
			rows.push(fields.filter((_, index) => selected(index + 1)).join(outputDelimiter ?? delimiter));
		}
	};

	if (operands.length === 0) cutText(stdin ?? "");
	for (const operand of operands) {
		const read = readOperand("cut", operand, cwd, root, stdin);
		if ("error" in read) {
			rows.push(read.error);
			status = 1;
		} else {
			cutText(read.text);
		}
	}
	return { output: rows.join("\n"), status };
}

// --- diff ---------------------------------------------------------------------------------

interface DiffOptions {
	unified: number | null;
	brief: boolean;
	reportIdentical: boolean;
	ignoreCase: boolean;
	ignoreAllSpace: boolean;
	ignoreSpaceChange: boolean;
	stripTrailingCr: boolean;
	recursive: boolean;
	text: boolean;
}

/** One block of difference: lines a[aStart, aEnd) replaced by b[bStart, bEnd). */
interface Change {
	aStart: number;
	aEnd: number;
	bStart: number;
	bEnd: number;
}

/**
 * Beyond this many edit steps in one sub-range the search gives up on a minimal
 * diff and reports the sub-range as one replaced block - still a correct diff,
 * only a coarser one (GNU diff has a similar heuristic). Keeps a 35 000-line pair
 * of unrelated files from taking minutes.
 */
const MAX_EDIT_STEPS = 2000;

/**
 * Myers' middle snake (linear-space variant): a stretch of matching lines that
 * lies on some shortest edit path between a[aLo,aHi) and b[bLo,bHi). Returns
 * [x, y, u, v] - the snake runs from (x, y) to (u, v) - or null when the edit
 * distance exceeds MAX_EDIT_STEPS.
 */
function middleSnake(
	a: Int32Array,
	aLo: number,
	aHi: number,
	b: Int32Array,
	bLo: number,
	bHi: number,
): [number, number, number, number] | null {
	const n = aHi - aLo;
	const m = bHi - bLo;
	const delta = n - m;
	const odd = (delta & 1) !== 0;
	const max = Math.min(Math.ceil((n + m) / 2), MAX_EDIT_STEPS);
	const offset = max + 1;
	const forward = new Int32Array(2 * max + 3);
	const backward = new Int32Array(2 * max + 3);

	for (let d = 0; d <= max; d++) {
		for (let k = -d; k <= d; k += 2) {
			let x =
				k === -d || (k !== d && forward[offset + k - 1] < forward[offset + k + 1])
					? forward[offset + k + 1]
					: forward[offset + k - 1] + 1;
			let y = x - k;
			const x0 = x;
			const y0 = y;
			while (x < n && y < m && a[aLo + x] === b[bLo + y]) {
				x++;
				y++;
			}
			forward[offset + k] = x;
			if (odd && k >= delta - (d - 1) && k <= delta + (d - 1)) {
				if (x + backward[offset + delta - k] >= n) return [aLo + x0, bLo + y0, aLo + x, bLo + y];
			}
		}
		for (let k = -d; k <= d; k += 2) {
			let x =
				k === -d || (k !== d && backward[offset + k - 1] < backward[offset + k + 1])
					? backward[offset + k + 1]
					: backward[offset + k - 1] + 1;
			let y = x - k;
			const x0 = x;
			const y0 = y;
			while (x < n && y < m && a[aHi - 1 - x] === b[bHi - 1 - y]) {
				x++;
				y++;
			}
			backward[offset + k] = x;
			if (!odd && k >= delta - d && k <= delta + d) {
				if (x + forward[offset + delta - k] >= n) return [aLo + n - x, bLo + m - y, aLo + n - x0, bLo + m - y0];
			}
		}
	}
	return null;
}

/** Appends to `matched` every (i, j) pair of equal lines on a shortest edit path, in order. */
function collectMatches(
	a: Int32Array,
	aLo: number,
	aHi: number,
	b: Int32Array,
	bLo: number,
	bHi: number,
	matched: Array<[number, number]>,
): void {
	while (aLo < aHi && bLo < bHi && a[aLo] === b[bLo]) matched.push([aLo++, bLo++]);
	let aEnd = aHi;
	let bEnd = bHi;
	while (aEnd > aLo && bEnd > bLo && a[aEnd - 1] === b[bEnd - 1]) {
		aEnd--;
		bEnd--;
	}
	if (aLo < aEnd && bLo < bEnd) {
		const snake = middleSnake(a, aLo, aEnd, b, bLo, bEnd);
		if (snake) {
			const [x, y, u, v] = snake;
			collectMatches(a, aLo, x, b, bLo, y, matched);
			for (let i = 0; i < u - x; i++) matched.push([x + i, y + i]);
			collectMatches(a, u, aEnd, b, v, bEnd, matched);
		}
		// No snake: too far apart, the whole middle is one change.
	}
	for (let i = 0; i < aHi - aEnd; i++) matched.push([aEnd + i, bEnd + i]);
}

function compareKey(line: string, options: DiffOptions): string {
	let key = options.stripTrailingCr ? line.replace(/\r$/, "") : line;
	if (options.ignoreAllSpace) key = key.replace(/\s+/g, "");
	else if (options.ignoreSpaceChange) key = key.replace(/\s+/g, " ").replace(/ $/, "");
	if (options.ignoreCase) key = key.toLowerCase();
	return key;
}

export function computeChanges(aLines: string[], bLines: string[], options: DiffOptions): Change[] {
	const ids = new Map<string, number>();
	const encode = (lines: string[]) =>
		Int32Array.from(lines, (line) => {
			const key = compareKey(line, options);
			let id = ids.get(key);
			if (id === undefined) {
				id = ids.size;
				ids.set(key, id);
			}
			return id;
		});
	const a = encode(aLines);
	const b = encode(bLines);
	const matched: Array<[number, number]> = [];
	collectMatches(a, 0, a.length, b, 0, b.length, matched);

	const changes: Change[] = [];
	let i = 0;
	let j = 0;
	for (const [mi, mj] of [...matched, [a.length, b.length] as [number, number]]) {
		if (mi > i || mj > j) changes.push({ aStart: i, aEnd: mi, bStart: j, bEnd: mj });
		i = mi + 1;
		j = mj + 1;
	}
	return changes;
}

const NO_NEWLINE = "\\ No newline at end of file";

interface DiffSide {
	label: string;
	lines: string[];
	/** The last line has no newline after it. */
	noFinalNewline: boolean;
	mtime: Date | null;
}

function sideOf(label: string, text: string, mtime: Date | null): DiffSide {
	return { label, lines: linesOf(text), noFinalNewline: text !== "" && !text.endsWith("\n"), mtime };
}

/** A line as shown: a CR the file has is not printed (it would garble the terminal), the comparison saw it. */
function shown(line: string): string {
	return line.replace(/\r$/, "");
}

function emitLines(out: string[], prefix: string, side: DiffSide, start: number, end: number): void {
	for (let i = start; i < end; i++) {
		out.push(`${prefix}${shown(side.lines[i])}`);
		if (i === side.lines.length - 1 && side.noFinalNewline) out.push(NO_NEWLINE);
	}
}

function normalFormat(a: DiffSide, b: DiffSide, changes: Change[]): string[] {
	const range = (start: number, end: number) => (end - start <= 1 ? String(start + 1) : `${start + 1},${end}`);
	const out: string[] = [];
	for (const change of changes) {
		const deleted = change.aEnd > change.aStart;
		const added = change.bEnd > change.bStart;
		if (deleted && added) out.push(`${range(change.aStart, change.aEnd)}c${range(change.bStart, change.bEnd)}`);
		else if (deleted) out.push(`${range(change.aStart, change.aEnd)}d${change.bStart}`);
		else out.push(`${change.aStart}a${range(change.bStart, change.bEnd)}`);
		emitLines(out, "< ", a, change.aStart, change.aEnd);
		if (deleted && added) out.push("---");
		emitLines(out, "> ", b, change.bStart, change.bEnd);
	}
	return out;
}

function unifiedHeaderTime(date: Date | null): string {
	if (!date) return "";
	return `\t${formatDate("%Y-%m-%d %H:%M:%S", date, false)}.${String(date.getMilliseconds()).padStart(3, "0")}000000 ${formatDate("%z", date, false)}`;
}

function unifiedFormat(a: DiffSide, b: DiffSide, changes: Change[], context: number): string[] {
	const out = [`--- ${a.label}${unifiedHeaderTime(a.mtime)}`, `+++ ${b.label}${unifiedHeaderTime(b.mtime)}`];
	let index = 0;
	while (index < changes.length) {
		// Group changes whose context would overlap into one hunk.
		let last = index;
		while (last + 1 < changes.length && changes[last + 1].aStart - changes[last].aEnd <= 2 * context) last++;
		const first = changes[index];
		const final = changes[last];
		const aFrom = Math.max(0, first.aStart - context);
		const aTo = Math.min(a.lines.length, final.aEnd + context);
		const bFrom = Math.max(0, first.bStart - context);
		const bTo = Math.min(b.lines.length, final.bEnd + context);
		const header = (from: number, to: number) => {
			const length = to - from;
			if (length === 0) return `${from},0`;
			return length === 1 ? String(from + 1) : `${from + 1},${length}`;
		};
		out.push(`@@ -${header(aFrom, aTo)} +${header(bFrom, bTo)} @@`);

		let ai = aFrom;
		for (let c = index; c <= last; c++) {
			const change = changes[c];
			emitLines(out, " ", a, ai, change.aStart);
			emitLines(out, "-", a, change.aStart, change.aEnd);
			emitLines(out, "+", b, change.bStart, change.bEnd);
			ai = change.aEnd;
		}
		emitLines(out, " ", a, ai, aTo);
		index = last + 1;
	}
	return out;
}

interface DiffOutcome {
	lines: string[];
	/** 0 same, 1 different, 2 trouble. */
	status: number;
}

function diffFiles(
	aLabel: string,
	aPath: string | null,
	bLabel: string,
	bPath: string | null,
	stdin: string | null,
	options: DiffOptions,
	headerLine: string | null,
): DiffOutcome {
	const load = (label: string, path: string | null): { side: DiffSide; binary: boolean } | { error: string } => {
		if (path === null) return { side: sideOf(label, stdin ?? "", null), binary: false };
		const text = readFileSafe(path);
		if (text === null) return { error: `diff: ${label}: No such file or directory` };
		let mtime: Date | null = null;
		try {
			mtime = statSync(path).mtime;
		} catch {
			mtime = null;
		}
		return { side: sideOf(label, text, mtime), binary: !options.text && isBinaryFile(path) };
	};
	const a = load(aLabel, aPath);
	const b = load(bLabel, bPath);
	if ("error" in a || "error" in b) {
		return { lines: ["error" in a ? a.error : "", "error" in b ? b.error : ""].filter(Boolean), status: 2 };
	}

	if (a.binary || b.binary) {
		const same = a.side.lines.join("\n") === b.side.lines.join("\n");
		return same
			? { lines: options.reportIdentical ? [`Files ${aLabel} and ${bLabel} are identical`] : [], status: 0 }
			: { lines: [`Binary files ${aLabel} and ${bLabel} differ`], status: 1 };
	}

	const changes = computeChanges(a.side.lines, b.side.lines, options);
	// A missing final newline is a difference too, when the last lines are compared equal.
	const eolDiffers =
		changes.length === 0 &&
		a.side.lines.length > 0 &&
		b.side.lines.length > 0 &&
		a.side.noFinalNewline !== b.side.noFinalNewline;
	if (eolDiffers) {
		changes.push({
			aStart: a.side.lines.length - 1,
			aEnd: a.side.lines.length,
			bStart: b.side.lines.length - 1,
			bEnd: b.side.lines.length,
		});
	}
	if (changes.length === 0) {
		return { lines: options.reportIdentical ? [`Files ${aLabel} and ${bLabel} are identical`] : [], status: 0 };
	}
	if (options.brief) return { lines: [`Files ${aLabel} and ${bLabel} differ`], status: 1 };

	const body =
		options.unified !== null
			? unifiedFormat(a.side, b.side, changes, options.unified)
			: normalFormat(a.side, b.side, changes);
	return { lines: headerLine ? [headerLine, ...body] : body, status: 1 };
}

function diffDirectories(
	aLabel: string,
	aPath: string,
	bLabel: string,
	bPath: string,
	options: DiffOptions,
	flagsText: string,
): DiffOutcome {
	const lines: string[] = [];
	let status = 0;
	const list = (path: string) => {
		try {
			return readdirSync(path, { withFileTypes: true }).filter(
				(entry) => entry.name !== ".git" && entry.name !== "node_modules",
			);
		} catch {
			return [];
		}
	};
	const aEntries = new Map(list(aPath).map((entry) => [entry.name, entry]));
	const bEntries = new Map(list(bPath).map((entry) => [entry.name, entry]));
	const names = [...new Set([...aEntries.keys(), ...bEntries.keys()])].sort();

	for (const name of names) {
		const inA = aEntries.get(name);
		const inB = bEntries.get(name);
		const aChild = `${aLabel.replace(/\/$/, "")}/${name}`;
		const bChild = `${bLabel.replace(/\/$/, "")}/${name}`;
		if (!inA || !inB) {
			lines.push(`Only in ${inA ? aLabel : bLabel}: ${name}`);
			status = Math.max(status, 1);
			continue;
		}
		if (inA.isDirectory() && inB.isDirectory()) {
			if (options.recursive) {
				const inner = diffDirectories(aChild, join(aPath, name), bChild, join(bPath, name), options, flagsText);
				lines.push(...inner.lines);
				status = Math.max(status, inner.status);
			} else {
				lines.push(`Common subdirectories: ${aChild} and ${bChild}`);
			}
			continue;
		}
		if (inA.isDirectory() !== inB.isDirectory()) {
			lines.push(
				`File ${inA.isDirectory() ? bChild : aChild} is a regular file while file ${inA.isDirectory() ? aChild : bChild} is a directory`,
			);
			status = Math.max(status, 1);
			continue;
		}
		const outcome = diffFiles(
			aChild,
			join(aPath, name),
			bChild,
			join(bPath, name),
			null,
			options,
			`diff${flagsText} ${aChild} ${bChild}`,
		);
		lines.push(...outcome.lines);
		status = Math.max(status, outcome.status);
	}
	return { lines, status };
}

export function execDiff(args: string[], cwd: string, root: string, stdin: string | null): SegmentResult {
	const options: DiffOptions = {
		unified: null,
		brief: false,
		reportIdentical: false,
		ignoreCase: false,
		ignoreAllSpace: false,
		ignoreSpaceChange: false,
		stripTrailingCr: false,
		recursive: false,
		text: false,
	};
	const operands: string[] = [];
	const shownFlags: string[] = [];
	const unsupported = (option: string): SegmentResult => ({
		output: `diff: unsupported option: ${option} (supported: -u/-U N, -q, -s, -i, -w, -b, -r, -a, --strip-trailing-cr)`,
		status: 2,
	});

	for (let i = 1; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--") {
			operands.push(...args.slice(i + 1));
			break;
		}
		if (arg === "-" || !arg.startsWith("-")) {
			operands.push(arg);
			continue;
		}
		if (arg.startsWith("--")) {
			const [name, value] = arg.split("=", 2);
			if (name === "--unified") options.unified = value === undefined ? 3 : Number(value);
			else if (name === "--brief") options.brief = true;
			else if (name === "--report-identical-files") options.reportIdentical = true;
			else if (name === "--ignore-case") options.ignoreCase = true;
			else if (name === "--ignore-all-space") options.ignoreAllSpace = true;
			else if (name === "--ignore-space-change") options.ignoreSpaceChange = true;
			else if (name === "--strip-trailing-cr") options.stripTrailingCr = true;
			else if (name === "--recursive") options.recursive = true;
			else if (name === "--text") options.text = true;
			else if (name === "--color" || name === "--no-dereference") {
				// nothing to do
			} else return unsupported(name);
			shownFlags.push(arg);
			continue;
		}
		if (arg === "-U" && i + 1 < args.length) {
			options.unified = Number(args[++i]);
			shownFlags.push(`-U ${args[i]}`);
			continue;
		}
		if (/^-U\d+$/.test(arg)) {
			options.unified = Number(arg.slice(2));
			shownFlags.push(arg);
			continue;
		}
		for (const flag of arg.slice(1)) {
			if (flag === "u") options.unified = 3;
			else if (flag === "q") options.brief = true;
			else if (flag === "s") options.reportIdentical = true;
			else if (flag === "i") options.ignoreCase = true;
			else if (flag === "w") options.ignoreAllSpace = true;
			else if (flag === "b") options.ignoreSpaceChange = true;
			else if (flag === "r") options.recursive = true;
			else if (flag === "a") options.text = true;
			else if (flag === "N") {
				// accepted; a missing file still reports as missing
			} else return unsupported(`-${flag}`);
		}
		shownFlags.push(arg);
	}
	if (options.unified !== null && (!Number.isInteger(options.unified) || options.unified < 0)) {
		return { output: "diff: invalid context length", status: 2 };
	}
	if (operands.length !== 2) {
		return {
			output:
				operands.length < 2
					? `diff: missing operand after '${operands[0] ?? "diff"}'`
					: `diff: extra operand '${operands[2]}'`,
			status: 2,
		};
	}

	const [aLabel, bLabel] = operands;
	const locate = (label: string): { path: string | null; dir: boolean } | { error: string } => {
		if (label === "-") return { path: null, dir: false };
		const path = resolvePath(cwd, label);
		if (isBlocked(path, root)) return { error: `Access denied: "${label}" is outside the project directory.` };
		try {
			return { path, dir: statSync(path).isDirectory() };
		} catch {
			return { error: `diff: ${label}: No such file or directory` };
		}
	};
	const a = locate(aLabel);
	const b = locate(bLabel);
	if ("error" in a || "error" in b) {
		return {
			output: ["error" in a ? a.error : "", "error" in b ? b.error : ""].filter(Boolean).join("\n"),
			status: 2,
		};
	}

	const flagsText = shownFlags.length > 0 ? ` ${shownFlags.join(" ")}` : "";
	let outcome: DiffOutcome;
	if (a.dir && b.dir && a.path && b.path) {
		outcome = diffDirectories(aLabel, a.path, bLabel, b.path, options, flagsText);
	} else if (a.dir || b.dir) {
		// `diff dir file` compares dir/<file's name> with the file, like GNU diff.
		const fileLabel = a.dir ? bLabel : aLabel;
		const name = basename(fileLabel === "-" ? "-" : fileLabel);
		const dirLabel = `${(a.dir ? aLabel : bLabel).replace(/\/$/, "")}/${name}`;
		const inner = locate(dirLabel);
		if ("error" in inner) return { output: inner.error, status: 2 };
		outcome = a.dir
			? diffFiles(dirLabel, inner.path, bLabel, b.path, stdin, options, null)
			: diffFiles(aLabel, a.path, dirLabel, inner.path, stdin, options, null);
	} else {
		outcome = diffFiles(aLabel, a.path, bLabel, b.path, stdin, options, null);
	}
	return { output: outcome.lines.join("\n"), status: outcome.status };
}
