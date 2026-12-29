import { type Config, expandHome } from "./config";
import { oneLine } from "./board";
import { writeProblem } from "./paths";
import { isReadOnlyCommand, matchesAllowed, plainCommands } from "./shell";

/** hard: it would reach other people, a server, or files outside the task. soft: usually there's another way. */
export type Decision = { ok: true } | { ok: false; hard: boolean; what: string; why: string };
export interface Facts {
	/** Where the tool comes from: "builtin", "extension", "mcp"… Undefined when omp doesn't list it. */
	source?: string;
	/** The server's own readOnlyHint. */
	mcpReadOnly?: boolean;
	server?: string;
	/** Every file an edit call writes, from omp's own edit tool. Undefined when it can't be asked. */
	editTargets?: readonly string[];
	onPath?: (name: string) => boolean;
}
export interface Rules {
	allow: Config["allow"];
	denyMcp: string[];
	/** Folders this agent may write in. */
	roots: string[];
	/** The plugin's own tools this agent has. */
	own: ReadonlySet<string>;
	/** Sweeps read MCP servers and nothing else. */
	sweep?: boolean;
}

const OK: Decision = { ok: true };
const READ_TOOLS = new Set(["read", "grep", "glob", "find", "ast_grep"]);
const QUIET_TOOLS = new Set(["wait", "todo", "yield", "think", "recall", "reflect"]);
/** omp's own addresses that only show what this session already has. */
const READ_SCHEMES = new Set(["local", "agent", "history", "artifact", "skill", "rule", "help", "omp", "memory", "attachment", "conflict", "session", "proc", "mcp"]);
const WRITE_VERBS = /(^|_)(create|add|update|edit|set|put|patch|post|delete|remove|send|reply|comment|merge|approve|close|assign|move|run|exec|execute|trigger|deploy|publish|upload|write|start|stop|cancel|invite|share|archive)(_|$)/;
const SERIOUS = /\b(push|merge|rebase|reset|rm|sudo|curl|wget|ssh|scp|gh|glab|kubectl|terraform|docker|publish|deploy|mail)\b/;

const glob = (rule: string, name: string) => new RegExp(`^${rule.split("*").map(s => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(name);
const str = (v: unknown) => (typeof v === "string" ? v : "");

function readProblem(input: Record<string, unknown>, web: string): Decision {
	const targets = [input.path, input.paths, input.file, input.url].flat().filter(v => typeof v === "string") as string[];
	for (const part of targets.flatMap(t => t.split(/[;,\s]+/))) {
		const scheme = /^[^A-Za-z/.~]*([A-Za-z][A-Za-z0-9+.-]+):\//.exec(part)?.[1]?.toLowerCase();
		if (!scheme || READ_SCHEMES.has(scheme)) continue;
		if (scheme === "http" || scheme === "https") {
			if (web !== "all") return { ok: false, hard: false, what: `open ${oneLine(part, 120)}`, why: "opening web addresses is off for task agents" };
		} else return { ok: false, hard: false, what: `read ${oneLine(part, 120)}`, why: `${scheme}:// is off for task agents` };
	}
	return OK;
}

function mcpProblem(name: string, input: Record<string, unknown>, facts: Facts, rules: Rules): Decision {
	const no = (why: string): Decision => ({ ok: false, hard: true, what: `use ${name} with ${oneLine(JSON.stringify(input), 300)}`, why });
	if (rules.denyMcp.some(r => glob(r, name))) return no("you listed it under deny.mcp");
	const own = facts.server && name.startsWith(`mcp__${facts.server}_`) ? name.slice(facts.server.length + 6) : name;
	const changes = WRITE_VERBS.test(own.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").toLowerCase());
	// Your list wins over what the server says about itself. A * doesn't reach tools that change something, and a sweep,
	// which has just read other people's text, never gets one of those.
	if (!(rules.sweep && changes) && rules.allow.mcp.some(r => (changes ? r === name : glob(r, name)))) return OK;
	if (facts.mcpReadOnly !== true) return no("its server doesn't mark it read-only");
	if (changes) return no("its server marks it read-only, but its name says it changes something");
	return OK;
}

function bashProblem(input: Record<string, unknown>, facts: Facts, rules: Rules): Decision {
	const line = str(input.command);
	const what = `run ${oneLine(line, 300)}`;
	const odd = Object.entries(input).find(([k, v]) => !["command", "timeout", "i", "intent"].includes(k) && !k.startsWith("_") && v !== undefined && v !== null && v !== "" && v !== false);
	if (odd) return { ok: false, hard: false, what: `${what} (${odd[0]}: ${oneLine(JSON.stringify(odd[1]), 80)})`, why: `the "${odd[0]}" option is off for task agents` };
	const commands = plainCommands(line);
	if (!commands) return { ok: false, hard: SERIOUS.test(line), what, why: "only plain commands from the allowed list run without you" };
	for (const argv of commands) {
		const name = argv[0]!;
		// An MCP tool run as a shell command. omp sends the real call through this gate again, under its own name.
		if (/^mcp(__|-)[A-Za-z0-9_-]+$/.test(name) && !facts.onPath?.(name)) continue;
		if (!rules.sweep && isReadOnlyCommand(argv)) continue;
		if (!rules.sweep && matchesAllowed(argv, rules.allow.commands)) continue;
		return { ok: false, hard: SERIOUS.test(line), what, why: `"${oneLine(argv.slice(0, 2).join(" "), 40)}" isn't on the allowed list` };
	}
	return OK;
}

/** The one place that decides what a task agent may do without you. Whatever it doesn't know, it refuses. */
export function decide(tool: string, input: Record<string, unknown>, facts: Facts, rules: Rules, cwd: string): Decision {
	const off = (why: string): Decision => ({ ok: false, hard: false, what: `use ${tool} with ${oneLine(JSON.stringify(input), 300)}`, why });
	if (tool.startsWith("mcp__") || facts.source === "mcp") return mcpProblem(tool, input, facts, rules);
	if (rules.own.has(tool)) return OK;
	if (tool === "bash") return bashProblem(input, facts, rules);
	// A sweep has seen other people's text. It gets the MCP servers and its own tool, not your files.
	if (rules.sweep) return QUIET_TOOLS.has(tool) ? OK : off("a sweep only reads MCP servers");
	if (rules.allow.tools.includes(tool)) return OK;
	// A plugin can replace a built-in tool under the same name, and then the rules below would be wrong for it.
	if (facts.source !== undefined && facts.source !== "builtin") return off("it comes from a plugin and isn't listed under allow.tools");
	if (QUIET_TOOLS.has(tool)) return OK;
	if (READ_TOOLS.has(tool)) return readProblem(input, rules.allow.web);
	if (tool === "web_search") return rules.allow.web !== "off" ? OK : off("the web is off for task agents");
	if (tool === "task") {
		const isolated = [input, ...(Array.isArray(input.tasks) ? input.tasks : [])].some(t => (t as any)?.isolated === true);
		return isolated ? off("isolated copies are off, since edits must stay in the task's own folder. Leave isolated out") : OK;
	}
	if (tool === "write" || tool === "edit") {
		const target = str(input.path);
		// Messages between agents, and this session's own scratch space.
		if (tool === "write" && /^(agent|local):\/\/[^\s]+$/.test(target)) return OK;
		if (tool === "edit" && !facts.editTargets?.length) return off("omp couldn't say which files this edit changes");
		const targets = tool === "write" ? [target] : [...new Set([...facts.editTargets!, target, ...(Array.isArray(input.paths) ? input.paths : [])].filter(Boolean) as string[])];
		for (const one of targets) {
			const problem = writeProblem(one, cwd, rules.roots, rules.allow.writePaths.map(expandHome));
			if (problem) return { ok: false, hard: true, what: `edit ${oneLine(one, 200)}`, why: problem };
		}
		return OK;
	}
	return off("it's off for task agents");
}
