import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TMP_ROOT } from "../src/paths.js";
import type { SafeguardsSettings } from "../src/settings.js";
import { executeShellCommand } from "../src/shell/execute.js";
import { computeChanges } from "../src/shell/text-commands.js";

let root: string;

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "safeguards-new-"));
	mkdirSync(join(root, "src"));
	mkdirSync(join(root, "other"));
	writeFileSync(join(root, "src", "a.txt"), "alpha\nbeta\ngamma\n", "utf8");
	writeFileSync(join(root, "src", "b.txt"), "alpha\nBETA\ngamma\ndelta\n", "utf8");
	writeFileSync(join(root, "src", "same.txt"), "alpha\nbeta\ngamma\n", "utf8");
	writeFileSync(join(root, "src", "noeol.txt"), "alpha\nbeta\ngamma", "utf8");
	writeFileSync(join(root, "src", "table.txt"), "a:b:c\nd:e:f\nno delimiter\n", "utf8");
	writeFileSync(join(root, "src", "crlf.txt"), "x 1\r\ny 2\r\n", "utf8");
	writeFileSync(join(root, "other", "a.txt"), "alpha\nbeta\n", "utf8");
	const numbers = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n");
	writeFileSync(join(root, "src", "numbers.txt"), `${numbers}\n`, "utf8");
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

const SETTINGS: SafeguardsSettings = { commands: {}, defaultPolicy: "deny" };
const run = (command: string) => executeShellCommand(command, root, root, SETTINGS);
const runAllowingAll = (command: string) =>
	executeShellCommand(command, root, root, { commands: {}, defaultPolicy: "allow" });

describe("diff", () => {
	it("prints nothing for identical files and exits 0", () => {
		expect(run("diff src/a.txt src/same.txt && echo same")).toBe("same");
	});

	it("uses the normal format by default and exits 1", () => {
		expect(run("diff src/a.txt src/b.txt")).toBe("2c2\n< beta\n---\n> BETA\n3a4\n> delta");
		expect(run("diff src/a.txt src/b.txt || echo differ")).toContain("differ");
	});

	it("writes unified hunks with -u", () => {
		const output = run("diff -u src/a.txt src/b.txt").split("\n");
		expect(output[0]).toMatch(/^--- src\/a\.txt\t\d{4}-\d{2}-\d{2} /);
		expect(output[1]).toMatch(/^\+\+\+ src\/b\.txt\t/);
		expect(output.slice(2)).toEqual(["@@ -1,3 +1,4 @@", " alpha", "-beta", "+BETA", " gamma", "+delta"]);
	});

	it("honours -U, -q, -s and -i", () => {
		expect(run("diff -U0 src/a.txt src/b.txt").split("\n").slice(2)).toEqual([
			"@@ -2 +2 @@",
			"-beta",
			"+BETA",
			"@@ -3,0 +4 @@",
			"+delta",
		]);
		expect(run("diff -q src/a.txt src/b.txt")).toBe("Files src/a.txt and src/b.txt differ");
		expect(run("diff -s src/a.txt src/same.txt")).toBe("Files src/a.txt and src/same.txt are identical");
		expect(run("diff -i src/a.txt src/b.txt")).toBe("3a4\n> delta");
	});

	it("reports a missing final newline", () => {
		expect(run("diff src/a.txt src/noeol.txt")).toBe("3c3\n< gamma\n---\n> gamma\n\\ No newline at end of file");
	});

	it("reads stdin for -, and reports a missing file with status 2", () => {
		expect(run("printf 'alpha\\nbeta\\ngamma\\n' | diff - src/a.txt && echo ok")).toBe("ok");
		expect(run("diff src/a.txt nope.txt; echo $?")).toBe("diff: nope.txt: No such file or directory\n2");
	});

	it("compares directories, recursively with -r", () => {
		const output = run("diff -q src other");
		expect(output).toContain("Files src/a.txt and other/a.txt differ");
		expect(output).toContain("Only in src: b.txt");
	});

	it("stays inside the project", () => {
		expect(run("diff src/a.txt ../../outside.txt")).toContain("Access denied");
	});

	it("finds isolated changes in a long file", () => {
		const a = Array.from({ length: 3000 }, (_, i) => `line ${i}`);
		const b = [...a];
		b[100] = "changed";
		b[2000] = "changed too";
		b.splice(2500, 1);
		writeFileSync(join(root, "big-a.txt"), `${a.join("\n")}\n`);
		writeFileSync(join(root, "big-b.txt"), `${b.join("\n")}\n`);
		expect(run("diff big-a.txt big-b.txt")).toBe(
			"101c101\n< line 100\n---\n> changed\n2001c2001\n< line 2000\n---\n> changed too\n2501d2500\n< line 2500",
		);
	});

	it("produces a minimal, correct edit script (checked against an LCS table)", () => {
		let seed = 7;
		const random = () => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return seed / 0x7fffffff;
		};
		const options = {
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
		for (let round = 0; round < 300; round++) {
			const a = Array.from({ length: Math.floor(random() * 15) }, () => "abc"[Math.floor(random() * 3)]);
			const b = Array.from({ length: Math.floor(random() * 15) }, () => "abc"[Math.floor(random() * 3)]);
			const changes = computeChanges(a, b, options);

			// Applying the changes to a must give b.
			const rebuilt: string[] = [];
			let i = 0;
			for (const change of changes) {
				rebuilt.push(...a.slice(i, change.aStart), ...b.slice(change.bStart, change.bEnd));
				i = change.aEnd;
			}
			rebuilt.push(...a.slice(i));
			expect(rebuilt).toEqual(b);

			// Lines kept = LCS length.
			const table = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
			for (let x = 1; x <= a.length; x++)
				for (let y = 1; y <= b.length; y++)
					table[x][y] =
						a[x - 1] === b[y - 1] ? table[x - 1][y - 1] + 1 : Math.max(table[x - 1][y], table[x][y - 1]);
			const removed = changes.reduce((sum, change) => sum + change.aEnd - change.aStart, 0);
			expect(a.length - removed).toBe(table[a.length][b.length]);
		}
	});
});

describe("date", () => {
	it("formats the current date", () => {
		expect(run("date +%Y")).toBe(String(new Date().getFullYear()));
		expect(run("date +%d.%m.%Y")).toMatch(/^\d{2}\.\d{2}\.\d{4}$/);
	});

	it("takes -d and -u", () => {
		expect(run('date -u -d @0 "+%F %T %A %j %s"')).toBe("1970-01-01 00:00:00 Thursday 001 0");
		expect(run("date -d 2026-11-27 +%d.%m.%Y")).toBe("27.11.2026");
		expect(run('date -d "2026-01-31 +1 day" +%F')).toBe("2026-02-01");
		expect(run('date -d "2026-03-10 2 weeks ago" +%F')).toBe("2026-02-24");
		expect(run("date -u -d @0 -Iseconds")).toBe("1970-01-01T00:00:00+00:00");
		expect(run('date -u -d @0 "+%-d|%_m|%e|%^a|%V"')).toBe("1| 1| 1|THU|01");
	});

	it("reports what it cannot do", () => {
		expect(run('date -d "next blue moon"; echo $?')).toBe("date: invalid date 'next blue moon'\n1");
		expect(run("date -s 2020-01-01")).toContain("cannot set date");
	});

	it("has the default format", () => {
		expect(run("date")).toMatch(/^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} .+ \d{4}$/);
	});
});

describe("cut", () => {
	it("cuts fields", () => {
		expect(run("cut -d: -f2 src/table.txt")).toBe("b\ne\nno delimiter");
		expect(run("cut -d : -f1,3 -s src/table.txt")).toBe("a:c\nd:f");
		expect(run("cut -d: -f2- --output-delimiter=, src/table.txt")).toBe("b,c\ne,f\nno delimiter");
		expect(run("cut -d: --complement -f2 -s src/table.txt")).toBe("a:c\nd:f");
	});

	it("cuts characters, from stdin too", () => {
		expect(run("cut -c1-3 src/a.txt")).toBe("alp\nbet\ngam");
		expect(run("echo 'für alle' | cut -c1-3")).toBe("für");
		expect(run("grep -n beta src/a.txt | cut -c1-4")).toBe("2:be");
	});

	it("reports bad usage", () => {
		expect(run("cut src/a.txt")).toContain("you must specify a list");
		expect(run("cut -f1 nope.txt")).toBe("cut: nope.txt: No such file or directory");
	});
});

describe("awk", () => {
	it("selects a line range by NR", () => {
		expect(run("awk 'NR>=3 && NR<=5' src/numbers.txt")).toBe("line 3\nline 4\nline 5");
		expect(run("awk 'NR==2, NR==3 {print NR\": \"$0}' src/numbers.txt")).toBe("2: line 2\n3: line 3");
	});

	it("splits fields, with -F and NF", () => {
		expect(run("awk -F: '{print $2}' src/table.txt")).toBe("b\ne\n");
		expect(run("awk -F: 'NF > 1 {print $NF, NF}' src/table.txt")).toBe("c 3\nf 3");
		expect(run("printf 'a\\tb\\n' | awk -F'\\t' '{print $2}'")).toBe("b");
		expect(run("awk '{print $2}' src/crlf.txt")).toBe("1\n2");
	});

	it("sums, counts and formats", () => {
		expect(run("printf '1 2\\n3 4\\n' | awk '{s+=$2} END {print s, NR}'")).toBe("6 2");
		expect(run(`awk 'BEGIN { printf "%5.2f|%-4s|%03d|%x|%c|%e\\n", 3.14159, "ab", 7, 255, 65, 12345 }'`)).toBe(
			" 3.14|ab  |007|ff|A|1.234500e+04",
		);
		expect(run("awk 'BEGIN { print 1/3, 10/2, 2^10, 7%3 }'")).toBe("0.333333 5 1024 1");
		expect(
			run(`printf 'x\\ny\\nx\\n' | awk '{ n[$1]++ } END { for (k in n) print k, n[k] }'`).split("\n").sort(),
		).toEqual(["x 2", "y 1"]);
	});

	it("matches regexes and compares strnums numerically", () => {
		expect(run("awk '/beta|gamma/' src/a.txt")).toBe("beta\ngamma");
		expect(run("awk '$0 ~ \"lph\"' src/a.txt")).toBe("alpha");
		expect(run("printf '10\\n9\\n' | awk '$1 > 9'")).toBe("10");
		expect(run("awk 'length > 4' src/a.txt")).toBe("alpha\ngamma");
		expect(run(`awk 'BEGIN { if (x == 0 && x == "") print "ok" }'`)).toBe("ok");
	});

	it("has the string builtins", () => {
		expect(run(`echo 'a.b.c' | awk '{ n = gsub(/\\./, "-"); print n, $0 }'`)).toBe("2 a-b-c");
		expect(
			run(`echo 'Hello World' | awk '{ print substr($1, 2, 3), index($0, "W"), toupper($2), length($1) }'`),
		).toBe("ell 7 WORLD 5");
		expect(run(`awk 'BEGIN { n = split("a,b,c", parts, ","); print n, parts[3] }'`)).toBe("3 c");
		expect(run(`awk 'BEGIN { s = "foo bar"; sub(/o+/, "[&]", s); print s }'`)).toBe("f[oo] bar");
		expect(run(`awk 'BEGIN { print match("xxabc", /ab/), RSTART, RLENGTH }'`)).toBe("3 3 2");
		expect(run(`awk 'BEGIN { print sprintf("%s-%d", "n", 42) }'`)).toBe("n-42");
	});

	it("rebuilds $0 when a field is assigned", () => {
		expect(run(`echo 'a b c' | awk '{ $2 = "X"; print }'`)).toBe("a X c");
		expect(run(`echo 'a b c' | awk 'BEGIN { OFS = "," } { $1 = $1; print }'`)).toBe("a,b,c");
		expect(run(`echo 'a b c' | awk '{ NF = 2; print }'`)).toBe("a b");
	});

	it("has control flow: if/else, loops, next, exit, ternary", () => {
		expect(run(`awk 'BEGIN { for (i = 1; i <= 3; i++) { if (i == 2) continue; s = s i } print s }'`)).toBe("13");
		expect(run(`awk 'BEGIN { i = 0; while (1) { if (++i > 4) break } print i }'`)).toBe("5");
		expect(run(`awk '/beta/ { next } { print }' src/a.txt`)).toBe("alpha\ngamma");
		expect(run(`awk 'BEGIN { x = 5; print (x > 3 ? "big" : "small") "!" }'`)).toBe("big!");
		expect(run("awk 'BEGIN { exit 3 }'; echo $?")).toBe("3");
		expect(run(`awk 'NR == 2 { exit } { print } END { print "end" }' src/a.txt`)).toBe("alpha\nend");
		expect(run("awk -v n=2 'BEGIN { print n * 3 }'")).toBe("6");
	});

	it("refuses what it does not run", () => {
		expect(run(`awk 'BEGIN { system("calc") }'`)).toContain("system() wird vom Emulator nicht ausgeführt");
		expect(run(`awk '{ print > "out.txt" }' src/a.txt`)).toContain("Ausgabeumleitung");
		expect(existsSync(join(root, "out.txt"))).toBe(false);
		expect(run(`awk '{ print | "sort" }' src/a.txt`)).toContain("Ausgabeumleitung");
		expect(run(`awk '{ getline line }' src/a.txt`)).toContain("getline");
		expect(run(`awk '{ print $1 }' ../../outside.txt`)).toContain("Access denied");
		expect(run("awk '{ print $1 ' src/a.txt; echo $?")).toMatch(/^awk: syntax error.*\n2$/s);
	});

	it("stops a runaway loop", () => {
		expect(run("awk 'BEGIN { while (1) {} }'")).toContain("Endlosschleife");
	});
});

describe("shell fixes", () => {
	it("sets $PWD and follows cd", () => {
		expect(run('echo "$PWD"')).toBe(root.replace(/\\/g, "/"));
		expect(run('cd src; D="$PWD"; cd ..; echo "$D"')).toBe(`${root.replace(/\\/g, "/")}/src`);
	});

	it("treats 2>&1 as a no-op", () => {
		expect(run("cat nope.txt 2>&1 | head -1")).toBe("cat: nope.txt: No such file or directory");
	});

	it("refuses an empty pipe stage instead of skipping it", () => {
		expect(run("ls src | | head")).toContain("Syntaxfehler");
	});

	it("lists several operands and the long format", () => {
		const output = run("ls src/a.txt nope.txt other");
		expect(output).toContain("ls: nope.txt: No such file or directory");
		expect(output).toContain("src/a.txt");
		expect(output).toContain("other:\na.txt");
		expect(run("ls -l src/a.txt")).toMatch(/^-rw-r--r-- 1 \S+ \S+ +17 [A-Z][a-z]{2} [ \d]\d [\d :]{5} src\/a\.txt$/);
		expect(run("ls -la other").split("\n")[0]).toMatch(/^total \d+$/);
		expect(run("ls -d src other")).toBe("other\nsrc");
	});
});

describe("/tmp", () => {
	const name = `safeguards-test-${process.pid}.txt`;
	afterAll(() => rmSync(join(TMP_ROOT, name), { force: true }));

	it("maps to the emulator's temp dir for writes, reads and globs", () => {
		const withRedirect = { commands: { redirect: "allow" as const }, defaultPolicy: "deny" as const };
		expect(executeShellCommand(`echo hi > /tmp/${name}; cat /tmp/${name}`, root, root, withRedirect)).toBe("hi\n");
		expect(readFileSync(join(TMP_ROOT, name), "utf8")).toBe("hi\n");
		expect(run(`ls /tmp/${name}`)).toBe(`/tmp/${name}`);
		expect(run("cd /tmp && pwd")).toBe(TMP_ROOT.replace(/\\/g, "/"));
	});

	it("hands external programs the real path", () => {
		writeFileSync(join(TMP_ROOT, name), "from tmp\n");
		const node = `"${process.execPath}"`;
		expect(
			runAllowingAll(
				`${node} -e "process.stdout.write(require('fs').readFileSync(process.argv[1],'utf8'))" /tmp/${name}`,
			),
		).toBe("from tmp");
	});

	it("keeps the rest of the temp dir out of reach", () => {
		expect(run(`cat ${join(tmpdir(), "elsewhere.txt").replace(/\\/g, "/")}`)).toContain("Access denied");
	});
});

describe("external programs", () => {
	it("stops a program at the time limit instead of freezing the agent", async () => {
		const { withExternalTimeout } = await import("../src/shell/external.js");
		const node = `"${process.execPath}"`;
		const started = Date.now();
		const output = withExternalTimeout(500, () => runAllowingAll(`${node} -e "setTimeout(() => {}, 20000)"`));
		expect(Date.now() - started).toBeLessThan(10_000);
		expect(output).toContain("abgebrochen (Zeitlimit)");
		expect(
			withExternalTimeout(500, () => runAllowingAll(`${node} -e "setTimeout(() => {}, 20000)"; echo $?`)),
		).toMatch(/124$/);
	});

	it("gives a program an empty stdin, so one that reads it ends", () => {
		const node = `"${process.execPath}"`;
		expect(runAllowingAll(`${node} -e "process.stdin.on('end', () => console.log('eof')).resume()"`)).toBe("eof");
	});
});
