/**
 * Path containment.
 *
 * Everything the extension does is anchored to one root — the session's cwd,
 * which for the IDE is the open solution directory. The only paths outside it
 * that stay reachable are the temp files the shell tool spills truncated output
 * into: pi's own bash tells the model to read those back, so blocking them
 * would break a behaviour the TUI has.
 */

import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

const isWindows = process.platform === "win32";

/** Normalised comparison key for a path (case-insensitive on Windows). */
export function pathKey(path: string): string {
	const absolute = resolve(path);
	return isWindows ? absolute.toLowerCase() : absolute;
}

/** True when `target` resolves outside `base`. */
export function isOutside(target: string, base: string): boolean {
	let a: string;
	let b: string;
	try {
		a = pathKey(target);
		b = pathKey(base);
	} catch {
		return false;
	}
	const rel = relative(b, a);
	return rel.startsWith("..") || isAbsolute(rel);
}

/** Temp files this extension wrote; readable despite the sandbox. */
const spilled = new Set<string>();

export function markSpilled(path: string): void {
	spilled.add(pathKey(path));
}

export function isSpilled(path: string): boolean {
	try {
		return spilled.has(pathKey(path));
	} catch {
		return false;
	}
}

/**
 * Where `/tmp` lives. Models write scratch files to `/tmp/x` out of habit; on
 * Windows that resolves to `C:\tmp\x`, outside the project, and was refused. It
 * now means one directory under the OS temp dir, shared by the emulator, the file
 * tools and (as an argument) external programs, so `cat > /tmp/t.ps1` followed by
 * `powershell -File /tmp/t.ps1` reaches the same file. It is the one writable
 * place outside the project, and holds only what the agent itself put there.
 */
export const TMP_ROOT = join(tmpdir(), "pi-tmp");

/** `/tmp` or `/tmp/...` (either slash) mapped onto TMP_ROOT; any other path unchanged. */
export function mapVirtualPath(path: string): string {
	const match = /^[/\\]tmp(?:[/\\](.*))?$/s.exec(path);
	if (!match) return path;
	try {
		mkdirSync(TMP_ROOT, { recursive: true });
	} catch {
		// A failing write reports it later, with the path the model wrote.
	}
	return match[1] ? join(TMP_ROOT, match[1]) : TMP_ROOT;
}

/** `resolve(cwd, path)` with `/tmp` mapped (see TMP_ROOT). */
export function resolvePath(cwd: string, path: string): string {
	return resolve(cwd, mapVirtualPath(path));
}

/** True for TMP_ROOT and everything below it. */
export function isInTmp(target: string): boolean {
	return !isOutside(target, TMP_ROOT);
}

/** True when a path must not be touched: outside the root, not in TMP_ROOT and not one of ours. */
export function isBlocked(target: string, root: string): boolean {
	return !isSpilled(target) && !isInTmp(target) && isOutside(target, root);
}
