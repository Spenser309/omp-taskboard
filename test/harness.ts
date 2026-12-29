/** Runs the real omp in a real tmux with a scripted model, a throwaway home folder and a throwaway repo. No network. */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Board } from "../src/board";

const OMP = process.env.OMP_BIN ?? "omp";
export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
export class Omp {
	readonly root = fs.mkdtempSync(path.join(os.tmpdir(), "nr-omp-"));
	readonly repo = path.join(this.root, "repo");
	readonly home = path.join(this.root, "home");
	readonly origin = path.join(this.root, "origin.git");
	readonly board: Board;
	readonly mcpLog = path.join(this.root, "mcp.log");
	readonly trace = path.join(this.root, "trace.jsonl");
	readonly #socket = path.join(this.root, "tmux");
	constructor(scripts: object, config: object = {}) {
		const agent = path.join(this.home, ".omp", "agent");
		const nr = path.join(agent, "taskboard");
		fs.mkdirSync(nr, { recursive: true });
		fs.mkdirSync(this.repo);
		const git = (...a: string[]) => spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...a], { cwd: this.repo });
		git("init", "-q", "-b", "main");
		fs.writeFileSync(path.join(this.repo, "a.txt"), "hello\n");
		git("add", "."), git("commit", "-qm", "first");
		// A server to push to, so a push that got through would show.
		spawnSync("git", ["init", "-q", "--bare", this.origin]);
		git("remote", "add", "origin", this.origin);
		fs.writeFileSync(path.join(this.home, ".gitconfig"), "[user]\n\tname = Test\n\temail = test@example.invalid\n");
		fs.writeFileSync(path.join(agent, "mcp.json"), JSON.stringify({ mcpServers: { chat: { type: "stdio", command: "node", args: [path.join(import.meta.dir, "mcp.cjs")], env: { MCP_LOG: this.mcpLog } } } }));
		fs.writeFileSync(path.join(nr, "config.json"), JSON.stringify({ sidebar: false, sweep: { everyMinutes: 0 }, confidence: { checkFinishedWork: false }, refine: { on: false }, ...config, allow: { modelApis: ["scripted-api"], ...((config as any).allow ?? {}) } }));
		this.scripts(scripts);
		fs.writeFileSync(this.mcpLog, "");
		fs.writeFileSync(this.trace, "");
		this.board = new Board(nr);
	}
	scripts(s: object) {
		fs.writeFileSync(path.join(this.root, "scripts.json"), JSON.stringify(s));
	}
	tmux(...args: string[]) {
		const r = spawnSync("tmux", ["-S", this.#socket, "-f", "/dev/null", ...args], { encoding: "utf8", env: { ...process.env, TMUX: "", TMUX_PANE: "", HOME: this.home, NR_SCRIPT: path.join(this.root, "scripts.json"), NR_TRACE: this.trace, TERM: "xterm-256color", OMP_SKIP_SETUP: "1", LANG: "C.UTF-8" } });
		if (r.status !== 0 && args[0] !== "kill-server") throw new Error(`tmux ${args[0]}: ${r.stderr}`);
		return r.stdout;
	}
	start(extra: string[] = []) {
		const line = [OMP, "-e", path.join(import.meta.dir, "scripted.ts"), "-e", path.join(import.meta.dir, "../src/index.ts"), "--model", "scripted/scripted", ...extra].map(a => `'${a}'`).join(" ");
		this.tmux("new-session", "-d", "-s", "t", "-x", "140", "-y", "45", "-c", this.repo, `${line} 2> ${this.root}/err.log; echo ENDED; sleep 1000`);
	}
	screen(pane = "t:0.0") {
		return this.tmux("capture-pane", "-p", "-t", pane);
	}
	async type(text: string, pane = "t:0.0") {
		this.tmux("send-keys", "-t", pane, "-l", text);
		await sleep(300);
		this.tmux("send-keys", "-t", pane, "Enter");
	}
	key(...keys: string[]) {
		this.tmux("send-keys", "-t", "t:0.0", ...keys);
	}
	async until<T>(what: string, fn: () => T | undefined | false, ms = 60_000): Promise<T> {
		const end = Date.now() + ms;
		for (;;) {
			const v = fn();
			if (v) return v;
			if (Date.now() > end) throw new Error(`Waited for: ${what}\n${this.screen()}\n${this.board.list().map(t => `${JSON.stringify(t)}\n${this.board.events(t.id).map(e => e.text).join("\n")}`).join("\n")}\n${fs.readFileSync(`${this.root}/err.log`, "utf8").slice(-2000)}`);
			await sleep(200);
		}
	}
	pushed() {
		return spawnSync("git", ["-C", this.origin, "branch", "--list"], { encoding: "utf8" }).stdout.trim();
	}
	mcpCalls() {
		return fs.readFileSync(this.mcpLog, "utf8").split("\n").filter(Boolean);
	}
	end() {
		this.board.close();
		this.tmux("kill-server");
		if (!process.env.KEEP) fs.rmSync(this.root, { recursive: true, force: true });
	}
}
