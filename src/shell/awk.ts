/**
 * `awk` — a POSIX awk subset, interpreted in-process.
 *
 * Models reach for awk constantly (`awk 'NR>=10 && NR<=20'`, `awk -F: '{print $1}'`,
 * `awk '{s+=$3} END {print s}'`), and Windows has none. This is a real language,
 * so containment is a property of what is *left out*: no `system()`, no
 * `getline`, no `print > file` / `print | "cmd"` (except /dev/stdout and
 * /dev/stderr), no user-defined functions. Input files go through the same
 * resolvePath + isBlocked as every other command. A runaway loop is stopped after
 * MAX_STEPS.
 *
 * Supported: BEGIN/END, pattern { action }, /regex/, range patterns (p1, p2),
 * fields ($0, $NF, $(i+1), assignment rebuilds $0 with OFS), NR NF FNR FS OFS ORS
 * RS FILENAME SUBSEP RSTART RLENGTH, associative arrays (incl. a[i,j], `in`,
 * delete), if/else, while, do-while, for, for (k in a), break, continue, next,
 * nextfile, exit, print, printf, and the builtins length substr index split sub
 * gsub match sprintf tolower toupper int sqrt exp log sin cos atan2 rand srand,
 * plus gawk's systime and strftime. Options: -F, -v, -f, --.
 */

import { isBlocked, resolvePath } from "../paths.ts";
import { readFileSafe } from "./commands.ts";
import type { SegmentResult } from "./interpreter.ts";
import { formatDate } from "./text-commands.ts";

const MAX_STEPS = 5_000_000;

class AwkError extends Error {}

// --- Values --------------------------------------------------------------------------------

/** A string that came from input (fields, split(), -v): compares as a number when it looks like one. */
class StrNum {
	readonly numeric: boolean;
	constructor(
		readonly s: string,
		uninitialised = false,
	) {
		this.numeric = uninitialised || looksNumeric(s);
	}
}

type Value = number | string | StrNum;

const UNINIT = new StrNum("", true);

function looksNumeric(text: string): boolean {
	return /^\s*[+-]?(\d+\.?\d*([eE][+-]?\d+)?|\.\d+([eE][+-]?\d+)?)\s*$/.test(text);
}

function toNum(value: Value): number {
	if (typeof value === "number") return value;
	const text = typeof value === "string" ? value : value.s;
	const match = /^\s*[+-]?(\d+\.?\d*([eE][+-]?\d+)?|\.\d+([eE][+-]?\d+)?)/.exec(text);
	return match ? Number.parseFloat(match[0]) : 0;
}

function numberToString(value: number): string {
	if (Number.isInteger(value)) {
		return Math.abs(value) < 1e16 ? String(value) : BigInt(value).toString();
	}
	if (Number.isNaN(value)) return "nan";
	if (!Number.isFinite(value)) return value > 0 ? "inf" : "-inf";
	return formatG(value, 6, false, false);
}

function toStr(value: Value): string {
	if (typeof value === "number") return numberToString(value);
	return typeof value === "string" ? value : value.s;
}

function isNumericValue(value: Value): boolean {
	return typeof value === "number" || (value instanceof StrNum && value.numeric);
}

function truthy(value: Value): boolean {
	if (typeof value === "number") return value !== 0;
	if (typeof value === "string") return value !== "";
	return value.numeric ? toNum(value) !== 0 : value.s !== "";
}

function compare(left: Value, right: Value): number {
	if (isNumericValue(left) && isNumericValue(right)) {
		const a = toNum(left);
		const b = toNum(right);
		return a < b ? -1 : a > b ? 1 : 0;
	}
	const a = toStr(left);
	const b = toStr(right);
	return a < b ? -1 : a > b ? 1 : 0;
}

// --- printf ------------------------------------------------------------------------------

function trimZeros(mantissa: string): string {
	return mantissa.includes(".") ? mantissa.replace(/\.?0+$/, "") : mantissa;
}

function fixExponent(text: string, upper: boolean): string {
	const result = text.replace(/e([+-])(\d)$/, "e$10$2");
	return upper ? result.toUpperCase() : result;
}

function formatG(value: number, precision: number, alternate: boolean, upper: boolean): string {
	const p = precision === 0 ? 1 : precision;
	if (value === 0) return alternate ? (0).toFixed(p - 1) : "0";
	const exponent = Number(
		Math.abs(value)
			.toExponential(p - 1)
			.split("e")[1],
	);
	if (exponent < -4 || exponent >= p) {
		let [mantissa, exp] = value.toExponential(p - 1).split("e");
		if (!alternate) mantissa = trimZeros(mantissa);
		return fixExponent(`${mantissa}e${exp}`, upper);
	}
	const fixed = value.toFixed(Math.max(0, p - 1 - exponent));
	return alternate ? fixed : trimZeros(fixed);
}

function formatPrintf(format: string, args: Value[]): string {
	let out = "";
	let next = 0;
	const arg = () => (next < args.length ? args[next++] : UNINIT);
	for (let i = 0; i < format.length; i++) {
		const char = format[i];
		if (char !== "%") {
			out += char;
			continue;
		}
		const spec = /^%([-+ #0]*)(\*|\d+)?(?:\.(\*|\d*))?([cdiouxXeEfFgGs%])/.exec(format.slice(i));
		if (!spec) {
			out += char;
			continue;
		}
		i += spec[0].length - 1;
		const flags = spec[1];
		const conversion = spec[4];
		if (conversion === "%") {
			out += "%";
			continue;
		}
		let width = spec[2] === "*" ? Math.trunc(toNum(arg())) : spec[2] ? Number(spec[2]) : 0;
		let left = flags.includes("-");
		if (width < 0) {
			left = true;
			width = -width;
		}
		const precision =
			spec[3] === undefined ? null : spec[3] === "*" ? Math.max(0, Math.trunc(toNum(arg()))) : Number(spec[3] || 0);
		const value = arg();

		let body: string;
		let sign = "";
		let numeric = true;
		switch (conversion) {
			case "c": {
				numeric = false;
				body = isNumericValue(value)
					? String.fromCodePoint(Math.trunc(toNum(value)) || 0)
					: (toStr(value)[0] ?? "");
				break;
			}
			case "s": {
				numeric = false;
				body = toStr(value);
				if (precision !== null) body = body.slice(0, precision);
				break;
			}
			case "d":
			case "i":
			case "o":
			case "u":
			case "x":
			case "X": {
				const n = Math.trunc(toNum(value));
				if (!Number.isFinite(n)) {
					body = Number.isNaN(n) ? "nan" : "inf";
					break;
				}
				const base = conversion === "o" ? 8 : conversion === "x" || conversion === "X" ? 16 : 10;
				body = Math.abs(n).toString(base);
				if (conversion === "X") body = body.toUpperCase();
				if (precision !== null) body = precision === 0 && n === 0 ? "" : body.padStart(precision, "0");
				if (flags.includes("#") && n !== 0) {
					if (conversion === "o") body = `0${body}`;
					else if (conversion === "x") body = `0x${body}`;
					else if (conversion === "X") body = `0X${body}`;
				}
				if (n < 0) sign = "-";
				else if (conversion === "d" || conversion === "i")
					sign = flags.includes("+") ? "+" : flags.includes(" ") ? " " : "";
				break;
			}
			default: {
				const n = toNum(value);
				const p = precision ?? 6;
				if (!Number.isFinite(n)) body = Number.isNaN(n) ? "nan" : "inf";
				else if (conversion === "f" || conversion === "F") body = Math.abs(n).toFixed(p);
				else if (conversion === "e" || conversion === "E")
					body = fixExponent(Math.abs(n).toExponential(p), conversion === "E");
				else body = formatG(Math.abs(n), p, flags.includes("#"), conversion === "G");
				if (n < 0 || Object.is(n, -0)) sign = "-";
				else sign = flags.includes("+") ? "+" : flags.includes(" ") ? " " : "";
			}
		}

		const length = sign.length + body.length;
		if (length >= width) out += sign + body;
		else if (left) out += sign + body + " ".repeat(width - length);
		else if (numeric && flags.includes("0") && (precision === null || !"diouxX".includes(conversion)))
			out += sign + "0".repeat(width - length) + body;
		else out += " ".repeat(width - length) + sign + body;
	}
	return out;
}

// --- Regular expressions -----------------------------------------------------------------

const POSIX_CLASSES: Record<string, string> = {
	alpha: "A-Za-z",
	digit: "0-9",
	alnum: "A-Za-z0-9",
	upper: "A-Z",
	lower: "a-z",
	space: " \\t\\n\\r\\f\\v",
	blank: " \\t",
	punct: "!-\\/:-@\\[-`{-~",
	xdigit: "0-9A-Fa-f",
	cntrl: "\\x00-\\x1f\\x7f",
	print: "\\x20-\\x7e",
	graph: "\\x21-\\x7e",
};

const regexCache = new Map<string, RegExp>();

/** An awk ERE as a JS RegExp: POSIX bracket classes translated, `\y` as a word boundary. */
function toRegex(source: string): RegExp {
	let cached = regexCache.get(source);
	if (cached) return cached;
	const translated = source
		.replace(/\[:([a-z]+):\]/g, (whole, name: string) => POSIX_CLASSES[name] ?? whole)
		.replace(/\\y/g, "\\b");
	try {
		cached = new RegExp(translated);
	} catch {
		throw new AwkError(`invalid regular expression: /${source}/`);
	}
	if (regexCache.size > 500) regexCache.clear();
	regexCache.set(source, cached);
	return cached;
}

/** awk string escapes; an unknown one keeps its backslash, so "\." still reaches a regex as \. */
function unescapeAwk(text: string): string {
	return text.replace(/\\([0-7]{1,3}|.)/gs, (whole, esc: string) => {
		if (/^[0-7]+$/.test(esc)) return String.fromCharCode(Number.parseInt(esc, 8));
		const map: Record<string, string> = {
			n: "\n",
			t: "\t",
			r: "\r",
			"\\": "\\",
			'"': '"',
			"/": "/",
			a: "\x07",
			b: "\b",
			f: "\f",
			v: "\v",
		};
		return map[esc] ?? whole;
	});
}

// --- Lexer -------------------------------------------------------------------------------

type TokenType = "number" | "string" | "regex" | "name" | "builtin" | "keyword" | "op" | "newline" | "eof";

interface Token {
	type: TokenType;
	value: string;
}

const KEYWORDS = new Set([
	"BEGIN",
	"END",
	"if",
	"else",
	"while",
	"for",
	"do",
	"break",
	"continue",
	"next",
	"nextfile",
	"exit",
	"return",
	"delete",
	"in",
	"getline",
	"print",
	"printf",
	"function",
	"func",
]);

const BUILTINS = new Set([
	"length",
	"substr",
	"index",
	"split",
	"sub",
	"gsub",
	"match",
	"sprintf",
	"tolower",
	"toupper",
	"int",
	"sqrt",
	"exp",
	"log",
	"sin",
	"cos",
	"atan2",
	"rand",
	"srand",
	"system",
	"close",
	"fflush",
	"systime",
	"strftime",
]);

const OPERATORS = [
	"**=",
	"+=",
	"-=",
	"*=",
	"/=",
	"%=",
	"^=",
	"==",
	"<=",
	">=",
	"!=",
	"++",
	"--",
	"&&",
	"||",
	"!~",
	">>",
	"**",
	"{",
	"}",
	"(",
	")",
	"[",
	"]",
	";",
	",",
	"+",
	"-",
	"*",
	"/",
	"%",
	"^",
	"!",
	">",
	"<",
	"|",
	"?",
	":",
	"~",
	"$",
	"=",
];

function regexAllowedAfter(previous: Token | undefined): boolean {
	if (!previous) return true;
	if (["number", "string", "regex", "name", "builtin"].includes(previous.type)) return false;
	if (previous.type === "op" && [")", "]", "++", "--", "$"].includes(previous.value)) return false;
	return true;
}

function tokenize(source: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	while (i < source.length) {
		const char = source[i];
		if (char === "\\" && (source[i + 1] === "\n" || (source[i + 1] === "\r" && source[i + 2] === "\n"))) {
			i += source[i + 1] === "\r" ? 3 : 2;
			continue;
		}
		if (char === " " || char === "\t" || char === "\r") {
			i++;
			continue;
		}
		if (char === "\n") {
			tokens.push({ type: "newline", value: "\n" });
			i++;
			continue;
		}
		if (char === "#") {
			while (i < source.length && source[i] !== "\n") i++;
			continue;
		}
		if (char === '"') {
			let j = i + 1;
			let raw = "";
			while (j < source.length && source[j] !== '"') {
				if (source[j] === "\\" && j + 1 < source.length) {
					raw += source[j] + source[j + 1];
					j += 2;
					continue;
				}
				if (source[j] === "\n") throw new AwkError("newline in string");
				raw += source[j++];
			}
			if (j >= source.length) throw new AwkError("unterminated string");
			tokens.push({ type: "string", value: unescapeAwk(raw) });
			i = j + 1;
			continue;
		}
		if (char === "/" && regexAllowedAfter(tokens[tokens.length - 1])) {
			let j = i + 1;
			let raw = "";
			let inBracket = false;
			while (j < source.length && (source[j] !== "/" || inBracket)) {
				if (source[j] === "\n") throw new AwkError("newline in regex");
				if (source[j] === "\\" && j + 1 < source.length) {
					raw += source[j + 1] === "/" ? "/" : source[j] + source[j + 1];
					j += 2;
					continue;
				}
				if (source[j] === "[" && !inBracket) {
					inBracket = true;
					raw += source[j++];
					if (source[j] === "^") raw += source[j++];
					if (source[j] === "]") raw += `\\${source[j++]}`;
					continue;
				}
				if (source[j] === "[" && source[j + 1] === ":") {
					const close = source.indexOf(":]", j + 2);
					if (close !== -1) {
						raw += source.slice(j, close + 2);
						j = close + 2;
						continue;
					}
				}
				if (source[j] === "]") inBracket = false;
				raw += source[j++];
			}
			if (j >= source.length) throw new AwkError("unterminated regex");
			tokens.push({ type: "regex", value: raw });
			i = j + 1;
			continue;
		}
		const number = /^(?:\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)/.exec(source.slice(i));
		if (number) {
			tokens.push({ type: "number", value: number[0] });
			i += number[0].length;
			continue;
		}
		const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(i));
		if (name) {
			const word = name[0];
			const type: TokenType = KEYWORDS.has(word) ? "keyword" : BUILTINS.has(word) ? "builtin" : "name";
			tokens.push({ type, value: word });
			i += word.length;
			continue;
		}
		const op = OPERATORS.find((candidate) => source.startsWith(candidate, i));
		if (!op) throw new AwkError(`unexpected character '${char}'`);
		tokens.push({ type: "op", value: op === "**" ? "^" : op === "**=" ? "^=" : op });
		i += op.length;
	}
	tokens.push({ type: "eof", value: "" });
	return tokens;
}

// --- AST ---------------------------------------------------------------------------------

type Expr =
	| { kind: "num"; value: number }
	| { kind: "str"; value: string }
	| { kind: "regex"; source: string }
	| { kind: "field"; index: Expr }
	| { kind: "var"; name: string }
	| { kind: "index"; name: string; subscripts: Expr[] }
	| { kind: "group"; items: Expr[] }
	| { kind: "assign"; op: string; target: Expr; value: Expr }
	| { kind: "cond"; test: Expr; yes: Expr; no: Expr }
	| { kind: "or" | "and"; left: Expr; right: Expr }
	| { kind: "in"; subscripts: Expr[]; name: string }
	| { kind: "match"; negate: boolean; left: Expr; right: Expr }
	| { kind: "binary"; op: string; left: Expr; right: Expr }
	| { kind: "concat"; left: Expr; right: Expr }
	| { kind: "unary"; op: string; operand: Expr }
	| { kind: "incdec"; op: "++" | "--"; prefix: boolean; target: Expr }
	| { kind: "call"; name: string; args: Expr[] };

type Stmt =
	| { kind: "print"; args: Expr[]; dest: Expr | null }
	| { kind: "printf"; args: Expr[]; dest: Expr | null }
	| { kind: "expr"; expr: Expr }
	| { kind: "if"; test: Expr; yes: Stmt; no: Stmt | null }
	| { kind: "while"; test: Expr; body: Stmt }
	| { kind: "do"; body: Stmt; test: Expr }
	| { kind: "for"; init: Expr | null; test: Expr | null; step: Expr | null; body: Stmt }
	| { kind: "forin"; variable: string; array: string; body: Stmt }
	| { kind: "block"; body: Stmt[] }
	| { kind: "next" | "nextfile" | "break" | "continue" | "empty" }
	| { kind: "exit"; code: Expr | null }
	| { kind: "delete"; name: string; subscripts: Expr[] | null };

interface Rule {
	pattern: Expr | null;
	rangeEnd: Expr | null;
	action: Stmt[] | null;
}

interface Program {
	begin: Stmt[][];
	end: Stmt[][];
	rules: Rule[];
}

// --- Parser ------------------------------------------------------------------------------

const UNSUPPORTED_OUTPUT =
	"Ausgabeumleitung in awk (print > Datei, print | Befehl) wird vom Emulator nicht unterstützt - leite stattdessen die Ausgabe des ganzen awk-Befehls mit > um.";

class Parser {
	private i = 0;
	constructor(private readonly tokens: Token[]) {}

	private peek(offset = 0): Token {
		return this.tokens[Math.min(this.i + offset, this.tokens.length - 1)];
	}

	private advance(): Token {
		return this.tokens[this.i++];
	}

	private isOp(value: string, offset = 0): boolean {
		const token = this.peek(offset);
		return token.type === "op" && token.value === value;
	}

	private isKeyword(value: string): boolean {
		const token = this.peek();
		return token.type === "keyword" && token.value === value;
	}

	private expectOp(value: string): void {
		if (!this.isOp(value)) throw this.error(`expected '${value}'`);
		this.i++;
	}

	private error(message: string): AwkError {
		const token = this.peek();
		const near = token.type === "eof" ? "end of program" : token.type === "newline" ? "newline" : `'${token.value}'`;
		return new AwkError(`syntax error: ${message} near ${near}`);
	}

	private skipNewlines(): void {
		while (this.peek().type === "newline") this.i++;
	}

	private skipTerminators(): void {
		while (this.peek().type === "newline" || this.isOp(";")) this.i++;
	}

	parseProgram(): Program {
		const program: Program = { begin: [], end: [], rules: [] };
		this.skipTerminators();
		while (this.peek().type !== "eof") {
			if (this.isKeyword("BEGIN") || this.isKeyword("END")) {
				const which = this.advance().value;
				this.skipNewlines();
				(which === "BEGIN" ? program.begin : program.end).push(this.parseBlock());
			} else if (this.isKeyword("function") || this.isKeyword("func")) {
				throw new AwkError("benutzerdefinierte Funktionen (function) werden vom Emulator nicht unterstützt");
			} else {
				let pattern: Expr | null = null;
				let rangeEnd: Expr | null = null;
				if (!this.isOp("{")) {
					pattern = this.parseExpr(false);
					if (this.isOp(",")) {
						this.i++;
						this.skipNewlines();
						rangeEnd = this.parseExpr(false);
					}
				}
				const action = this.isOp("{") ? this.parseBlock() : null;
				program.rules.push({ pattern, rangeEnd, action });
			}
			this.skipTerminators();
		}
		return program;
	}

	private parseBlock(): Stmt[] {
		this.expectOp("{");
		const body: Stmt[] = [];
		this.skipTerminators();
		while (!this.isOp("}")) {
			if (this.peek().type === "eof") throw this.error("missing '}'");
			body.push(this.parseStatement());
			this.skipTerminators();
		}
		this.i++;
		return body;
	}

	/** End of a simple statement: `;`, newline, or (not consumed) `}` / end. */
	private endSimple(): void {
		if (this.isOp(";") || this.peek().type === "newline") {
			this.i++;
			return;
		}
		if (this.isOp("}") || this.peek().type === "eof") return;
		throw this.error("unexpected token");
	}

	private parseBody(): Stmt {
		this.skipNewlines();
		if (this.isOp(";")) {
			this.i++;
			return { kind: "empty" };
		}
		return this.parseStatement();
	}

	private parseStatement(): Stmt {
		const token = this.peek();
		if (this.isOp("{")) return { kind: "block", body: this.parseBlock() };
		if (this.isOp(";")) {
			this.i++;
			return { kind: "empty" };
		}
		if (token.type === "keyword") {
			switch (token.value) {
				case "if": {
					this.i++;
					this.expectOp("(");
					const test = this.parseExpr(false);
					this.expectOp(")");
					const yes = this.parseBody();
					const save = this.i;
					this.skipTerminators();
					if (this.isKeyword("else")) {
						this.i++;
						return { kind: "if", test, yes, no: this.parseBody() };
					}
					this.i = save;
					return { kind: "if", test, yes, no: null };
				}
				case "while": {
					this.i++;
					this.expectOp("(");
					const test = this.parseExpr(false);
					this.expectOp(")");
					if (this.isOp(";")) {
						this.i++;
						return { kind: "while", test, body: { kind: "empty" } };
					}
					return { kind: "while", test, body: this.parseBody() };
				}
				case "do": {
					this.i++;
					const body = this.parseBody();
					this.skipTerminators();
					if (!this.isKeyword("while")) throw this.error("expected 'while' after 'do'");
					this.i++;
					this.expectOp("(");
					const test = this.parseExpr(false);
					this.expectOp(")");
					this.endSimple();
					return { kind: "do", body, test };
				}
				case "for": {
					this.i++;
					this.expectOp("(");
					const a = this.peek();
					const b = this.peek(1);
					const c = this.peek(2);
					if (
						a.type === "name" &&
						b.type === "keyword" &&
						b.value === "in" &&
						c.type === "name" &&
						this.isOp(")", 3)
					) {
						this.i += 4;
						return { kind: "forin", variable: a.value, array: c.value, body: this.parseBody() };
					}
					const init = this.isOp(";") ? null : this.parseExpr(false);
					this.expectOp(";");
					this.skipNewlines();
					const test = this.isOp(";") ? null : this.parseExpr(false);
					this.expectOp(";");
					this.skipNewlines();
					const step = this.isOp(")") ? null : this.parseExpr(false);
					this.expectOp(")");
					if (this.isOp(";")) {
						this.i++;
						return { kind: "for", init, test, step, body: { kind: "empty" } };
					}
					return { kind: "for", init, test, step, body: this.parseBody() };
				}
				case "next":
				case "nextfile":
				case "break":
				case "continue": {
					this.i++;
					this.endSimple();
					return { kind: token.value } as Stmt;
				}
				case "exit": {
					this.i++;
					const atEnd = this.isOp(";") || this.isOp("}") || ["newline", "eof"].includes(this.peek().type);
					const code = atEnd ? null : this.parseExpr(false);
					this.endSimple();
					return { kind: "exit", code };
				}
				case "return":
					throw new AwkError("'return' gibt es nur in Funktionen, und die unterstützt der Emulator nicht");
				case "delete": {
					this.i++;
					const name = this.advance();
					if (name.type !== "name") throw this.error("expected an array name after 'delete'");
					let subscripts: Expr[] | null = null;
					if (this.isOp("[")) {
						this.i++;
						subscripts = this.parseExprList("]");
						this.expectOp("]");
					}
					this.endSimple();
					return { kind: "delete", name: name.value, subscripts };
				}
				case "print":
				case "printf": {
					this.i++;
					let args: Expr[] = [];
					const atEnd = () =>
						this.isOp(";") ||
						this.isOp("}") ||
						this.isOp(">") ||
						this.isOp(">>") ||
						this.isOp("|") ||
						["newline", "eof"].includes(this.peek().type);
					if (!atEnd()) {
						args = this.parseExprList(null, true);
						if (args.length === 1 && args[0].kind === "group") args = args[0].items;
					}
					let dest: Expr | null = null;
					if (this.isOp("|")) throw new AwkError(UNSUPPORTED_OUTPUT);
					if (this.isOp(">") || this.isOp(">>")) {
						this.i++;
						dest = this.parseConcat();
					}
					if (token.value === "printf" && args.length === 0) throw this.error("printf needs a format");
					this.endSimple();
					return { kind: token.value, args, dest } as Stmt;
				}
				case "getline":
					throw new AwkError("getline wird vom Emulator nicht unterstützt");
				default:
					throw this.error(`unexpected '${token.value}'`);
			}
		}
		const expr = this.parseExpr(false);
		this.endSimple();
		return { kind: "expr", expr };
	}

	/** Comma-separated expressions; `close` names the token that ends the list (not consumed). */
	private parseExprList(close: string | null, noGt = false): Expr[] {
		const items: Expr[] = [];
		if (close && this.isOp(close)) return items;
		items.push(this.parseExpr(noGt));
		while (this.isOp(",")) {
			this.i++;
			this.skipNewlines();
			items.push(this.parseExpr(noGt));
		}
		return items;
	}

	parseExpr(noGt: boolean): Expr {
		const left = this.parseTernary(noGt);
		const token = this.peek();
		if (token.type === "op" && ["=", "+=", "-=", "*=", "/=", "%=", "^="].includes(token.value)) {
			if (left.kind !== "var" && left.kind !== "index" && left.kind !== "field")
				throw this.error("assignment to a non-variable");
			this.i++;
			this.skipNewlines();
			return { kind: "assign", op: token.value, target: left, value: this.parseExpr(noGt) };
		}
		return left;
	}

	private parseTernary(noGt: boolean): Expr {
		const test = this.parseOr(noGt);
		if (!this.isOp("?")) return test;
		this.i++;
		this.skipNewlines();
		const yes = this.parseExpr(noGt);
		this.skipNewlines();
		this.expectOp(":");
		this.skipNewlines();
		const no = this.parseExpr(noGt);
		return { kind: "cond", test, yes, no };
	}

	private parseOr(noGt: boolean): Expr {
		let left = this.parseAnd(noGt);
		while (this.isOp("||")) {
			this.i++;
			this.skipNewlines();
			left = { kind: "or", left, right: this.parseAnd(noGt) };
		}
		return left;
	}

	private parseAnd(noGt: boolean): Expr {
		let left = this.parseIn(noGt);
		while (this.isOp("&&")) {
			this.i++;
			this.skipNewlines();
			left = { kind: "and", left, right: this.parseIn(noGt) };
		}
		return left;
	}

	private parseIn(noGt: boolean): Expr {
		let left = this.parseMatch(noGt);
		while (this.isKeyword("in")) {
			this.i++;
			const name = this.advance();
			if (name.type !== "name") throw this.error("expected an array name after 'in'");
			left = { kind: "in", subscripts: left.kind === "group" ? left.items : [left], name: name.value };
		}
		return left;
	}

	private parseMatch(noGt: boolean): Expr {
		let left = this.parseComparison(noGt);
		while (this.isOp("~") || this.isOp("!~")) {
			const negate = this.advance().value === "!~";
			left = { kind: "match", negate, left, right: this.parseComparison(noGt) };
		}
		return left;
	}

	private parseComparison(noGt: boolean): Expr {
		const left = this.parseConcat();
		const token = this.peek();
		if (token.type === "op" && ["<", "<=", "==", "!=", ">=", ">"].includes(token.value)) {
			if (noGt && token.value === ">") return left;
			this.i++;
			return { kind: "binary", op: token.value, left, right: this.parseConcat() };
		}
		return left;
	}

	private startsConcatOperand(): boolean {
		const token = this.peek();
		if (["number", "string", "regex", "name", "builtin"].includes(token.type)) return true;
		// Not + - !: `a -1` is a subtraction, not "a" followed by -1.
		return token.type === "op" && (token.value === "$" || token.value === "(");
	}

	parseConcat(): Expr {
		let left = this.parseAdditive();
		while (this.startsConcatOperand()) {
			left = { kind: "concat", left, right: this.parseAdditive() };
		}
		return left;
	}

	private parseAdditive(): Expr {
		let left = this.parseMultiplicative();
		while (this.isOp("+") || this.isOp("-")) {
			const op = this.advance().value;
			left = { kind: "binary", op, left, right: this.parseMultiplicative() };
		}
		return left;
	}

	private parseMultiplicative(): Expr {
		let left = this.parseUnary();
		while (this.isOp("*") || this.isOp("/") || this.isOp("%")) {
			const op = this.advance().value;
			left = { kind: "binary", op, left, right: this.parseUnary() };
		}
		return left;
	}

	private parseUnary(): Expr {
		if (this.isOp("!") || this.isOp("-") || this.isOp("+")) {
			const op = this.advance().value;
			return { kind: "unary", op, operand: this.parseUnary() };
		}
		return this.parsePower();
	}

	private parsePower(): Expr {
		const base = this.parsePostfix();
		if (this.isOp("^")) {
			this.i++;
			// Right-associative, and the exponent may carry a sign: 2^-1.
			return { kind: "binary", op: "^", left: base, right: this.parseUnary() };
		}
		return base;
	}

	private parsePostfix(): Expr {
		if (this.isOp("++") || this.isOp("--")) {
			const op = this.advance().value as "++" | "--";
			const target = this.parsePrimary();
			this.requireLvalue(target);
			return { kind: "incdec", op, prefix: true, target };
		}
		const expr = this.parsePrimary();
		if (
			(this.isOp("++") || this.isOp("--")) &&
			(expr.kind === "var" || expr.kind === "index" || expr.kind === "field")
		) {
			const op = this.advance().value as "++" | "--";
			return { kind: "incdec", op, prefix: false, target: expr };
		}
		return expr;
	}

	private requireLvalue(expr: Expr): void {
		if (expr.kind !== "var" && expr.kind !== "index" && expr.kind !== "field")
			throw this.error("++/-- needs a variable");
	}

	private parsePrimary(): Expr {
		const token = this.advance();
		switch (token.type) {
			case "number":
				return { kind: "num", value: Number.parseFloat(token.value) };
			case "string":
				return { kind: "str", value: token.value };
			case "regex":
				return { kind: "regex", source: token.value };
			case "name": {
				if (this.isOp("("))
					throw new AwkError(`benutzerdefinierte Funktion '${token.value}()' wird nicht unterstützt`);
				if (this.isOp("[")) {
					this.i++;
					const subscripts = this.parseExprList("]");
					this.expectOp("]");
					return { kind: "index", name: token.value, subscripts };
				}
				return { kind: "var", name: token.value };
			}
			case "builtin": {
				if (!this.isOp("(")) {
					if (token.value === "length") return { kind: "call", name: "length", args: [] };
					throw this.error(`'${token.value}' needs parentheses`);
				}
				this.i++;
				this.skipNewlines();
				const args = this.parseExprList(")");
				this.skipNewlines();
				this.expectOp(")");
				return { kind: "call", name: token.value, args };
			}
			case "keyword":
				if (token.value === "getline") throw new AwkError("getline wird vom Emulator nicht unterstützt");
				this.i--;
				throw this.error(`unexpected '${token.value}'`);
			case "op": {
				if (token.value === "$") {
					if (this.isOp("++") || this.isOp("--")) {
						const op = this.advance().value as "++" | "--";
						const target = this.parsePrimary();
						this.requireLvalue(target);
						return { kind: "field", index: { kind: "incdec", op, prefix: true, target } };
					}
					if (this.isOp("-")) {
						this.i++;
						return { kind: "field", index: { kind: "unary", op: "-", operand: this.parsePrimary() } };
					}
					return { kind: "field", index: this.parsePrimary() };
				}
				if (token.value === "(") {
					this.skipNewlines();
					const items = this.parseExprList(")");
					this.skipNewlines();
					this.expectOp(")");
					if (items.length === 0) throw this.error("empty parentheses");
					return items.length === 1 ? items[0] : { kind: "group", items };
				}
				if (token.value === "-" || token.value === "+" || token.value === "!") {
					return { kind: "unary", op: token.value, operand: this.parseUnary() };
				}
				this.i--;
				throw this.error("unexpected token");
			}
			default:
				this.i--;
				throw this.error("unexpected token");
		}
	}
}

// --- Interpreter -------------------------------------------------------------------------

class NextSignal {}
class NextFileSignal {}
class BreakSignal {}
class ContinueSignal {}
class ExitSignal {
	constructor(readonly code: number) {}
}

type Cell = Value | Map<string, Value>;

class Machine {
	private readonly vars = new Map<string, Cell>();
	private record = "";
	private fields: string[] = [];
	private steps = 0;
	private seed = 0;
	private random = mulberry32(0);
	readonly out: string[] = [];

	constructor() {
		for (const [name, value] of Object.entries({
			FS: " ",
			OFS: " ",
			ORS: "\n",
			RS: "\n",
			SUBSEP: "\x1c",
			NR: 0,
			FNR: 0,
			FILENAME: "",
			RSTART: 0,
			RLENGTH: -1,
			CONVFMT: "%.6g",
			OFMT: "%.6g",
		})) {
			this.vars.set(name, value);
		}
		this.vars.set("ENVIRON", new Map());
	}

	tick(): void {
		if (++this.steps > MAX_STEPS) throw new AwkError(`mehr als ${MAX_STEPS} Schritte - Endlosschleife?`);
	}

	// Records and fields.

	setRecord(text: string): void {
		this.record = text;
		this.fields = this.split(text, null);
	}

	private split(text: string, separator: Expr | null | string): string[] {
		const fs = typeof separator === "string" ? separator : separator === null ? this.getString("FS") : null;
		if (fs === null) {
			const regex = this.regexOf(separator as Expr);
			return text === "" ? [] : text.split(new RegExp(regex.source, "g"));
		}
		if (fs === " ") {
			const trimmed = text.replace(/^[ \t\n]+|[ \t\n]+$/g, "");
			return trimmed === "" ? [] : trimmed.split(/[ \t\n]+/);
		}
		if (text === "") return [];
		if (fs === "") return [...text];
		if (fs.length === 1 && fs !== "\\") return text.split(fs);
		return text.split(new RegExp(toRegex(fs).source, "g"));
	}

	private rebuild(): void {
		this.record = this.fields.join(this.getString("OFS"));
	}

	getField(index: number): Value {
		if (index < 0) throw new AwkError(`trying to access out of range field ${index}`);
		if (index === 0) return new StrNum(this.record);
		const field = this.fields[index - 1];
		return field === undefined ? UNINIT : new StrNum(field);
	}

	setField(index: number, value: string): void {
		if (index < 0) throw new AwkError(`trying to access out of range field ${index}`);
		if (index === 0) {
			this.setRecord(value);
			return;
		}
		while (this.fields.length < index) this.fields.push("");
		this.fields[index - 1] = value;
		this.rebuild();
	}

	// Variables.

	getVar(name: string): Value {
		if (name === "NF") return this.fields.length;
		const cell = this.vars.get(name);
		if (cell instanceof Map) throw new AwkError(`attempt to use array '${name}' in a scalar context`);
		return cell ?? UNINIT;
	}

	setVar(name: string, value: Value): void {
		if (name === "NF") {
			const count = Math.max(0, Math.trunc(toNum(value)));
			this.fields.length = Math.min(this.fields.length, count);
			while (this.fields.length < count) this.fields.push("");
			this.rebuild();
			return;
		}
		if (this.vars.get(name) instanceof Map) throw new AwkError(`attempt to use array '${name}' in a scalar context`);
		this.vars.set(name, value);
	}

	getString(name: string): string {
		return toStr(this.getVar(name));
	}

	array(name: string): Map<string, Value> {
		const cell = this.vars.get(name);
		if (cell instanceof Map) return cell;
		if (cell !== undefined && cell !== UNINIT) throw new AwkError(`attempt to use scalar '${name}' as an array`);
		const created = new Map<string, Value>();
		this.vars.set(name, created);
		return created;
	}

	private key(subscripts: Expr[]): string {
		return subscripts.map((subscript) => toStr(this.eval(subscript))).join(this.getString("SUBSEP"));
	}

	private assignTo(target: Expr, value: Value): void {
		if (target.kind === "var") this.setVar(target.name, value);
		else if (target.kind === "index") this.array(target.name).set(this.key(target.subscripts), value);
		else if (target.kind === "field") this.setField(Math.trunc(toNum(this.eval(target.index))), toStr(value));
		else throw new AwkError("assignment to a non-variable");
	}

	private regexOf(expr: Expr): RegExp {
		return toRegex(expr.kind === "regex" ? expr.source : toStr(this.eval(expr)));
	}

	// Expressions.

	eval(expr: Expr): Value {
		switch (expr.kind) {
			case "num":
				return expr.value;
			case "str":
				return expr.value;
			case "regex":
				return toRegex(expr.source).test(this.record) ? 1 : 0;
			case "field":
				return this.getField(Math.trunc(toNum(this.eval(expr.index))));
			case "var":
				return this.getVar(expr.name);
			case "index": {
				const array = this.array(expr.name);
				const key = this.key(expr.subscripts);
				const existing = array.get(key);
				if (existing !== undefined) return existing;
				array.set(key, UNINIT);
				return UNINIT;
			}
			case "group":
				throw new AwkError("syntax error: a parenthesised list is only allowed with 'in' or print");
			case "assign": {
				let value = this.eval(expr.value);
				if (expr.op !== "=") value = arithmetic(expr.op.slice(0, -1), toNum(this.eval(expr.target)), toNum(value));
				this.assignTo(expr.target, value);
				return value;
			}
			case "cond":
				return truthy(this.eval(expr.test)) ? this.eval(expr.yes) : this.eval(expr.no);
			case "or":
				return truthy(this.eval(expr.left)) || truthy(this.eval(expr.right)) ? 1 : 0;
			case "and":
				return truthy(this.eval(expr.left)) && truthy(this.eval(expr.right)) ? 1 : 0;
			case "in":
				return this.array(expr.name).has(this.key(expr.subscripts)) ? 1 : 0;
			case "match": {
				const matched = this.regexOf(expr.right).test(toStr(this.eval(expr.left)));
				return matched !== expr.negate ? 1 : 0;
			}
			case "binary": {
				const left = this.eval(expr.left);
				const right = this.eval(expr.right);
				switch (expr.op) {
					case "<":
						return compare(left, right) < 0 ? 1 : 0;
					case "<=":
						return compare(left, right) <= 0 ? 1 : 0;
					case ">":
						return compare(left, right) > 0 ? 1 : 0;
					case ">=":
						return compare(left, right) >= 0 ? 1 : 0;
					case "==":
						return compare(left, right) === 0 ? 1 : 0;
					case "!=":
						return compare(left, right) !== 0 ? 1 : 0;
					default:
						return arithmetic(expr.op, toNum(left), toNum(right));
				}
			}
			case "concat":
				return toStr(this.eval(expr.left)) + toStr(this.eval(expr.right));
			case "unary": {
				const value = this.eval(expr.operand);
				if (expr.op === "!") return truthy(value) ? 0 : 1;
				return expr.op === "-" ? -toNum(value) : toNum(value);
			}
			case "incdec": {
				const before = toNum(this.eval(expr.target));
				const after = expr.op === "++" ? before + 1 : before - 1;
				this.assignTo(expr.target, after);
				return expr.prefix ? after : before;
			}
			case "call":
				return this.call(expr.name, expr.args);
		}
	}

	private call(name: string, args: Expr[]): Value {
		const num = (index: number) => toNum(this.eval(args[index]));
		const str = (index: number) => toStr(this.eval(args[index]));
		const need = (min: number, max: number) => {
			if (args.length < min || args.length > max) throw new AwkError(`${name}: wrong number of arguments`);
		};
		switch (name) {
			case "length": {
				need(0, 1);
				if (args.length === 0) return [...this.record].length;
				const arg = args[0];
				if (arg.kind === "var" && this.vars.get(arg.name) instanceof Map)
					return (this.vars.get(arg.name) as Map<string, Value>).size;
				return [...str(0)].length;
			}
			case "substr": {
				need(2, 3);
				const text = str(0);
				const chars = [...text];
				const start = Math.round(num(1));
				const end = args.length === 3 ? start + Math.round(num(2)) : Number.POSITIVE_INFINITY;
				const from = Math.max(1, start);
				const to = Math.min(chars.length + 1, end);
				return to > from ? chars.slice(from - 1, to - 1).join("") : "";
			}
			case "index":
				need(2, 2);
				return str(0).indexOf(str(1)) + 1;
			case "split": {
				need(2, 3);
				const target = args[1];
				if (target.kind !== "var") throw new AwkError("split: second argument must be an array name");
				const parts = this.split(str(0), args.length === 3 ? (args[2].kind === "regex" ? args[2] : str(2)) : null);
				const array = this.array(target.name);
				array.clear();
				parts.forEach((part, index) => {
					array.set(String(index + 1), new StrNum(part));
				});
				return parts.length;
			}
			case "sub":
			case "gsub": {
				need(2, 3);
				const regex = this.regexOf(args[0]);
				const replacement = str(1);
				const target: Expr = args.length === 3 ? args[2] : { kind: "field", index: { kind: "num", value: 0 } };
				const text = toStr(this.eval(target));
				let count = 0;
				const pattern = new RegExp(regex.source, name === "gsub" ? "g" : "");
				const result = text.replace(pattern, (matched) => {
					count++;
					return replacement.replace(/\\\\|\\&|&/g, (piece) =>
						piece === "&" ? matched : piece === "\\&" ? "&" : "\\",
					);
				});
				if (count > 0) this.assignTo(target, result);
				return count;
			}
			case "match": {
				need(2, 3);
				const text = str(0);
				const found = this.regexOf(args[1]).exec(text);
				const start = found ? [...text.slice(0, found.index)].length + 1 : 0;
				const length = found ? [...found[0]].length : -1;
				this.setVar("RSTART", start);
				this.setVar("RLENGTH", length);
				if (args.length === 3) {
					const target = args[2];
					if (target.kind !== "var") throw new AwkError("match: third argument must be an array name");
					const array = this.array(target.name);
					array.clear();
					if (found) {
						found.forEach((group, index) => {
							array.set(String(index), group ?? "");
						});
					}
				}
				return start;
			}
			case "sprintf":
				if (args.length === 0) throw new AwkError("sprintf: no format");
				return formatPrintf(
					str(0),
					args.slice(1).map((arg) => this.eval(arg)),
				);
			case "tolower":
				need(1, 1);
				return str(0).toLowerCase();
			case "toupper":
				need(1, 1);
				return str(0).toUpperCase();
			case "int":
				need(1, 1);
				return Math.trunc(num(0));
			case "sqrt":
				return Math.sqrt(num(0));
			case "exp":
				return Math.exp(num(0));
			case "log":
				return Math.log(num(0));
			case "sin":
				return Math.sin(num(0));
			case "cos":
				return Math.cos(num(0));
			case "atan2":
				need(2, 2);
				return Math.atan2(num(0), num(1));
			case "rand":
				return this.random();
			case "srand": {
				const previous = this.seed;
				this.seed = args.length > 0 ? num(0) : Math.floor(Date.now() / 1000);
				this.random = mulberry32(this.seed);
				return previous;
			}
			case "systime":
				return Math.floor(Date.now() / 1000);
			case "strftime": {
				const format = args.length > 0 ? str(0) : "%a %b %e %H:%M:%S %Z %Y";
				const seconds = args.length > 1 ? num(1) : Date.now() / 1000;
				const utc = args.length > 2 && truthy(this.eval(args[2]));
				return formatDate(format, new Date(seconds * 1000), utc);
			}
			case "close":
			case "fflush":
				return 0;
			case "system":
				throw new AwkError("system() wird vom Emulator nicht ausgeführt");
			default:
				throw new AwkError(`unknown function ${name}`);
		}
	}

	// Statements.

	run(statements: Stmt[]): void {
		for (const statement of statements) this.exec(statement);
	}

	private outputString(value: Value): string {
		return typeof value === "number" ? numberToString(value) : toStr(value);
	}

	private write(text: string, dest: Expr | null): void {
		if (dest) {
			const target = toStr(this.eval(dest));
			if (target !== "/dev/stdout" && target !== "/dev/stderr" && target !== "-")
				throw new AwkError(UNSUPPORTED_OUTPUT);
		}
		this.out.push(text);
	}

	private exec(statement: Stmt): void {
		this.tick();
		switch (statement.kind) {
			case "print": {
				const text =
					statement.args.length === 0
						? this.record
						: statement.args.map((arg) => this.outputString(this.eval(arg))).join(this.getString("OFS"));
				this.write(text + this.getString("ORS"), statement.dest);
				return;
			}
			case "printf": {
				const [format, ...rest] = statement.args.map((arg) => this.eval(arg));
				this.write(formatPrintf(toStr(format), rest), statement.dest);
				return;
			}
			case "expr":
				this.eval(statement.expr);
				return;
			case "if":
				if (truthy(this.eval(statement.test))) this.exec(statement.yes);
				else if (statement.no) this.exec(statement.no);
				return;
			case "while":
				while (truthy(this.eval(statement.test))) {
					if (this.loopBody(statement.body)) break;
				}
				return;
			case "do":
				do {
					if (this.loopBody(statement.body)) break;
				} while (truthy(this.eval(statement.test)));
				return;
			case "for":
				if (statement.init) this.eval(statement.init);
				while (!statement.test || truthy(this.eval(statement.test))) {
					if (this.loopBody(statement.body)) break;
					if (statement.step) this.eval(statement.step);
				}
				return;
			case "forin": {
				const keys = [...this.array(statement.array).keys()];
				for (const key of keys) {
					this.setVar(statement.variable, new StrNum(key));
					if (this.loopBody(statement.body)) break;
				}
				return;
			}
			case "block":
				this.run(statement.body);
				return;
			case "next":
				throw new NextSignal();
			case "nextfile":
				throw new NextFileSignal();
			case "break":
				throw new BreakSignal();
			case "continue":
				throw new ContinueSignal();
			case "exit":
				throw new ExitSignal(statement.code ? Math.trunc(toNum(this.eval(statement.code))) : 0);
			case "delete":
				if (statement.subscripts === null) this.array(statement.name).clear();
				else this.array(statement.name).delete(this.key(statement.subscripts));
				return;
			case "empty":
				return;
		}
	}

	/** Runs one iteration; true when the loop must stop (break). */
	private loopBody(body: Stmt): boolean {
		this.tick();
		try {
			this.exec(body);
		} catch (signal) {
			if (signal instanceof BreakSignal) return true;
			if (signal instanceof ContinueSignal) return false;
			throw signal;
		}
		return false;
	}
}

function arithmetic(op: string, a: number, b: number): number {
	switch (op) {
		case "+":
			return a + b;
		case "-":
			return a - b;
		case "*":
			return a * b;
		case "/":
			if (b === 0) throw new AwkError("division by zero");
			return a / b;
		case "%":
			if (b === 0) throw new AwkError("division by zero in %");
			return a % b;
		case "^":
			return a ** b;
		default:
			throw new AwkError(`unknown operator ${op}`);
	}
}

function mulberry32(seed: number): () => number {
	let state = Math.trunc(seed) >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Records of one input, split by RS; a CR before each newline is dropped. */
function recordsOf(text: string, rs: string): string[] {
	if (rs === "\n") {
		if (text === "") return [];
		const lines = text.split("\n");
		if (lines[lines.length - 1] === "") lines.pop();
		return lines.map((line) => line.replace(/\r$/, ""));
	}
	if (rs === "") {
		const trimmed = text.replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");
		return trimmed === "" ? [] : trimmed.split(/\n\n+/);
	}
	const parts = rs.length === 1 ? text.split(rs) : text.split(new RegExp(toRegex(rs).source, "g"));
	if (parts.length > 0 && parts[parts.length - 1].replace(/\r?\n$/, "") === "") parts.pop();
	return parts;
}

// --- Command -----------------------------------------------------------------------------

const ASSIGNMENT_OPERAND = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

export function execAwk(args: string[], cwd: string, root: string, stdin: string | null): SegmentResult {
	try {
		return runAwk(args, cwd, root, stdin);
	} catch (error) {
		if (error instanceof AwkError) return { output: `awk: ${error.message}`, status: 2 };
		throw error;
	}
}

function runAwk(args: string[], cwd: string, root: string, stdin: string | null): SegmentResult {
	const assignments: Array<[string, string]> = [];
	let programText: string | null = null;
	let fieldSeparator: string | null = null;
	let i = 1;
	for (; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--") {
			i++;
			break;
		}
		if (arg === "--version") {
			return {
				output: "awk (pi-safeguards bash emulator, POSIX subset: no system(), getline or output redirection)",
				status: 0,
			};
		}
		if (arg === "-F" || arg === "-v" || arg === "-f") {
			const value = args[++i];
			if (value === undefined) return { output: `awk: option requires an argument -- ${arg.slice(1)}`, status: 2 };
			if (arg === "-F") fieldSeparator = value;
			else if (arg === "-v") assignments.push(splitAssignment(value));
			else programText = (programText ?? "") + readProgramFile(value, cwd, root);
			continue;
		}
		if (arg.startsWith("-F")) {
			fieldSeparator = arg.slice(2);
			continue;
		}
		if (arg.startsWith("-v")) {
			assignments.push(splitAssignment(arg.slice(2)));
			continue;
		}
		if (arg.startsWith("-f") && arg.length > 2) {
			programText = (programText ?? "") + readProgramFile(arg.slice(2), cwd, root);
			continue;
		}
		if (arg.startsWith("-") && arg !== "-")
			return { output: `awk: unsupported option ${arg} (supported: -F, -v, -f)`, status: 2 };
		break;
	}
	if (programText === null) {
		if (i >= args.length) return { output: "awk: no program given", status: 2 };
		programText = args[i++];
	}
	const operands = args.slice(i);

	let program: Program;
	try {
		program = new Parser(tokenize(programText)).parseProgram();
	} catch (error) {
		if (error instanceof AwkError) return { output: `awk: ${error.message}`, status: 2 };
		throw error;
	}

	const machine = new Machine();
	if (fieldSeparator !== null) {
		machine.setVar("FS", fieldSeparator === "t" ? "\t" : unescapeAwk(fieldSeparator));
	}
	for (const [name, value] of assignments) machine.setVar(name, new StrNum(unescapeAwk(value)));

	const errors: string[] = [];
	let status = 0;
	const finish = (): SegmentResult => {
		const output = machine.out.join("") + (errors.length > 0 ? `${errors.join("\n")}\n` : "");
		// Line-oriented output behaves like every other command's (its final newline
		// is the shell's to re-add); output a printf left unterminated stays exact.
		return output.endsWith("\n") ? { output: output.slice(0, -1), status } : { output, status, exact: true };
	};

	let exiting = false;
	const guarded = (work: () => void): boolean => {
		try {
			work();
			return true;
		} catch (error) {
			if (error instanceof ExitSignal) {
				status = error.code;
				exiting = true;
				return false;
			}
			if (error instanceof AwkError) {
				errors.push(`awk: ${error.message}`);
				status = 2;
				exiting = true;
				return false;
			}
			if (error instanceof NextSignal || error instanceof NextFileSignal) {
				errors.push("awk: 'next' is not allowed in BEGIN or END");
				status = 2;
				exiting = true;
				return false;
			}
			throw error;
		}
	};

	for (const block of program.begin) {
		if (!guarded(() => machine.run(block))) break;
	}

	const readsInput = program.rules.length > 0 || program.end.length > 0;
	if (!exiting && readsInput) {
		const inRange = program.rules.map(() => false);
		const runRecord = (text: string): "ok" | "nextfile" | "stop" => {
			machine.setRecord(text);
			machine.setVar("NR", toNum(machine.getVar("NR")) + 1);
			machine.setVar("FNR", toNum(machine.getVar("FNR")) + 1);
			try {
				program.rules.forEach((rule, index) => {
					machine.tick();
					let matched: boolean;
					if (rule.rangeEnd) {
						if (inRange[index]) {
							matched = true;
							if (truthy(machine.eval(rule.rangeEnd))) inRange[index] = false;
						} else if (rule.pattern && truthy(machine.eval(rule.pattern))) {
							matched = true;
							inRange[index] = !truthy(machine.eval(rule.rangeEnd));
						} else {
							matched = false;
						}
					} else {
						matched = rule.pattern === null || truthy(machine.eval(rule.pattern));
					}
					if (!matched) return;
					if (rule.action) machine.run(rule.action);
					else machine.out.push(toStr(machine.getField(0)) + machine.getString("ORS"));
				});
			} catch (signal) {
				if (signal instanceof NextSignal) return "ok";
				if (signal instanceof NextFileSignal) return "nextfile";
				if (signal instanceof BreakSignal || signal instanceof ContinueSignal) {
					errors.push("awk: break/continue outside a loop");
					status = 2;
					return "stop";
				}
				throw signal;
			}
			return "ok";
		};
		const runInput = (name: string, text: string): boolean => {
			machine.setVar("FILENAME", name);
			machine.setVar("FNR", 0);
			for (const record of recordsOf(text, machine.getString("RS"))) {
				const result: { outcome: "ok" | "nextfile" | "stop" } = { outcome: "ok" };
				if (
					!guarded(() => {
						result.outcome = runRecord(record);
					})
				)
					return false;
				if (result.outcome === "stop") return false;
				if (result.outcome === "nextfile") break;
			}
			return true;
		};

		let sawFile = false;
		for (const operand of operands) {
			const assignment = ASSIGNMENT_OPERAND.exec(operand);
			if (assignment) {
				machine.setVar(assignment[1], new StrNum(unescapeAwk(assignment[2])));
				continue;
			}
			sawFile = true;
			let text: string | null;
			if (operand === "-") {
				text = stdin ?? "";
			} else {
				const path = resolvePath(cwd, operand);
				if (isBlocked(path, root)) {
					errors.push(`Access denied: "${operand}" is outside the project directory.`);
					status = 2;
					continue;
				}
				text = readFileSafe(path);
				if (text === null) {
					errors.push(`awk: cannot open "${operand}" (No such file or directory)`);
					status = 2;
					continue;
				}
			}
			if (!runInput(operand === "-" ? "" : operand, text)) break;
		}
		if (!sawFile && !exiting) runInput("", stdin ?? "");
	}

	// END runs after exit in BEGIN or a rule, as in awk; an exit inside END stops it.
	if (status !== 2 || errors.length === 0) {
		exiting = false;
		for (const block of program.end) {
			if (!guarded(() => machine.run(block))) break;
		}
	}
	return finish();
}

function splitAssignment(text: string): [string, string] {
	const match = ASSIGNMENT_OPERAND.exec(text);
	if (!match) throw new AwkError(`invalid -v argument '${text}'`);
	return [match[1], match[2]];
}

function readProgramFile(file: string, cwd: string, root: string): string {
	const path = resolvePath(cwd, file);
	if (isBlocked(path, root)) throw new AwkError(`Access denied: "${file}" is outside the project directory.`);
	const text = readFileSafe(path);
	if (text === null) throw new AwkError(`can't open source file '${file}'`);
	return `${text}\n`;
}
