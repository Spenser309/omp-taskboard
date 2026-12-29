import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/** Hooks are off for the plugin's own git calls: a hook in the working tree could be a file an agent just wrote. */
const SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgsign=false"];
export function git(cwd: string, ...args: string[]): { ok: boolean; out: string; err: string } {
	const r = spawnSync("git", [...SAFE, ...args], { cwd, encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
	return { ok: r.status === 0, out: (r.stdout ?? "").trimEnd(), err: (r.stderr || r.error?.message || "").trim() };
}
export function repoRoot(dir: string): string | undefined {
	const top = git(dir, "rev-parse", "--show-toplevel");
	return top.ok ? fs.realpathSync(top.out) : undefined;
}
const slug = (title: string) => title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "task";

/** A second checkout of the repo on its own branch, so an agent never touches the files you have open. */
export function openWorktree(repo: string, dir: string, id: number, title: string, branch?: string | null): { workdir: string; branch: string } {
	if (branch && fs.existsSync(path.join(dir, ".git"))) return { workdir: dir, branch };
	if (!git(repo, "rev-parse", "HEAD").ok) throw new Error(`${repo} has no commits yet, so there's nothing to branch from`);
	const name = branch ?? `board/t${id}-${slug(title)}`;
	fs.mkdirSync(path.dirname(dir), { recursive: true });
	git(repo, "worktree", "prune");
	const made = git(repo, "rev-parse", "--verify", "-q", `refs/heads/${name}`).ok ? git(repo, "worktree", "add", dir, name) : git(repo, "worktree", "add", "-b", name, dir, "HEAD");
	if (!made.ok) throw new Error(`Couldn't make a worktree for T${id}: ${made.err}`);
	return { workdir: dir, branch: name };
}
/** Commits what the agent changed, on the task's own branch only. Never pushes. */
export function commitAll(dir: string, branch: string, message: string): { commit?: string; error?: string } {
	const on = git(dir, "symbolic-ref", "--short", "-q", "HEAD");
	if (on.out !== branch) return { error: `${dir} isn't on ${branch} any more, so nothing was committed` };
	if (!git(dir, "status", "--porcelain").out) return {};
	const add = git(dir, "add", "-A");
	const done = add.ok ? git(dir, "commit", "-q", "-m", message) : add;
	return done.ok ? { commit: git(dir, "rev-parse", "--short", "HEAD").out } : { error: `The commit failed: ${done.err}` };
}
