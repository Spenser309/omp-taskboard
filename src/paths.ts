import * as fs from "node:fs";
import * as path from "node:path";

/** Folders and files that change what runs later. Never edited at night, in any letter case (Mac disks ignore case). */
const PROTECTED = new Set([".git", ".omp", ".pi", ".claude", ".agent", ".agents", ".opencode", ".husky", ".vscode", ".envrc", ".gitattributes", ".gitmodules", ".mcp.json"]);

/** Real path of the deepest part that exists, plus the rest. */
function realish(target: string): string {
	let head = target;
	const tail: string[] = [];
	for (;;) {
		try {
			return path.join(fs.realpathSync(head), ...tail);
		} catch {
			// A dangling link exists but can't be resolved: a write would follow it somewhere unknown.
			if (fs.lstatSync(head, { throwIfNoEntry: false })) throw new Error("it goes through a broken link");
			const up = path.dirname(head);
			if (up === head) return target;
			tail.unshift(path.basename(head));
			head = up;
		}
	}
}

const inside = (root: string, target: string) => target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/**
 * Why this path may not be written, or undefined when it may.
 * omp repairs odd spellings (a leading @ or :, quotes, file://, odd spaces), so anything but a plain path is refused
 * instead of guessing what omp would turn it into.
 */
export function writeProblem(target: unknown, cwd: string, roots: string[], extra: string[] = []): string | undefined {
	if (typeof target !== "string" || !target.trim()) return "it names no file";
	if (target !== target.trim() || /[^\x20-\x7e\p{L}\p{M}\p{N}]/u.test(target) || /^[@~[\]"'`#]|[:#\\"]/.test(target)) {
		return "the path isn't a plain file path";
	}
	let real: string;
	try {
		real = realish(path.resolve(cwd, target));
	} catch (error) {
		return (error as Error).message;
	}
	const realRoot = (p: string) => {
		try {
			return realish(p);
		} catch {
			return undefined;
		}
	};
	for (const allowed of extra) {
		const root = realRoot(allowed);
		if (root && inside(root, real)) return undefined;
	}
	for (const root of roots) {
		const base = realRoot(root);
		if (!base || !inside(base, real)) continue;
		const bad = path.relative(base, real).split(path.sep).find(part => PROTECTED.has(part.toLowerCase()));
		return bad ? `${bad} is protected` : undefined;
	}
	return "it's outside the task's own folder";
}
