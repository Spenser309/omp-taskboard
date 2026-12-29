import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Every setting with its default. Unknown keys are an error, so a typo can't quietly drop a rule. */
export const DEFAULTS = {
	/** Rename these if you already have commands with the same names. */
	commands: { next: "next", sweep: "sweep", board: "board", task: "task", night: "night" },
	/** In tmux: open the sidebar on the right when omp starts. */
	sidebar: true,
	/** Repos on this Mac that a sweep may file pull requests for, for example "~/src/website". */
	repos: [] as string[],
	work: {
		/** Queued tasks start by themselves while omp is open. */
		autoStart: true,
		maxAtOnce: 2,
		maxMinutesPerRun: 45,
		/** After this many runs without your input, a task waits for you. */
		maxRunsInARow: 4,
		/** Model for the task agents, as you'd give it to --model. "" = the model of your session. */
		model: "",
		maxRefusalsPerRun: 15,
		/**
		 * Your test command per repo, as "folder => command", for example "~/src/website => npm test". The test stage of a
		 * PR runs it. It runs code an agent just wrote, as you, so only set it where you'd do that without reading first.
		 */
		tests: [] as string[],
	},
	/**
	 * A task that's blocked on you gets passes. For open questions two agents research each one apart, compare notes, and
	 * then update the question, remove it when both found the answer, or add one the task can't finish without.
	 */
	refine: {
		/**
		 * How hard it tries. "off", "low": one agent, one pass. "medium": the numbers below. "high": more and longer.
		 * It sets every number here and confidence.checkFinishedWork. Any of them you also set yourself wins.
		 */
		effort: "medium",
		on: true,
		/** false: the task's own agent refines alone. */
		twoAgents: true,
		/** Questions may lead to more questions, up to here. A new one like an open one joins it. */
		newQuestionsPerPass: 3,
		/** Levels below the question it all came from. */
		maxDepth: 3,
		/** Per task. At the limit the weakest goes to the log: the deepest, agents' own before yours. */
		maxOpenQuestions: 10,
		/** Passes and checks in all until you do something on the task. */
		maxWithoutYou: 12,
		/** Wait before each pass when nothing new came in. After the last one it stops until something does. */
		waitMinutes: [5, 60, 240],
		/** With news it tries sooner, but never closer together than this. */
		minGapMinutes: 15,
		/** Passes and checks together. */
		maxPerTaskPerDay: 8,
		maxMinutesPerPass: 15,
	},
	/**
	 * How sure two agents are who didn't see each other's answer. It decides only whether another pass is worth it.
	 * high: both agree and each names a source. medium: they agree without one, or one has doubts. low: they disagree.
	 */
	confidence: {
		/** Give finished work a second look before it waits for your review. */
		checkFinishedWork: true,
		/** Model for the second agent. A different one is better at catching a shared mistake. "" = the same model. */
		model: "",
		/** More passes after each level, with nothing new. After that you see where both agents stand. */
		passes: { high: 0, medium: 1, low: 1 },
		highNeedsSources: true,
	},
	sweep: {
		/** While omp is open. After a break it catches up with one sweep. 0 = only when you run /sweep. */
		everyMinutes: 60,
		/** true: what a sweep finds starts by itself. false: each waits until you start or drop it in /next or on the board. */
		startByItself: false,
		/** Added to the sweep's instructions, for example which queues are yours. */
		notes: "",
	},
	night: {
		/** Start by itself at this time while omp is open. "" = only when you run /night start. */
		startAt: "",
		stopAt: "07:00",
		/** The night ends when its agents have used this many tokens: input, output and cache writes. 0 = no limit. */
		maxTokens: 3_000_000,
		answerEasyQuestions: true,
		maxAnswersPerTask: 3,
		/** Extra words that make a question not easy. */
		extraHardWords: [] as string[],
		keepAwake: true,
	},
	allow: {
		/**
		 * MCP tools allowed though their server doesn't mark them read-only. Exact name, or with *.
		 * A * never covers a tool whose name says it changes something (send, create, update…): name that one in full.
		 */
		mcp: [] as string[],
		/** Shell commands allowed besides pwd, ls and read-only git. Exact line, or end it with " *" for more arguments. */
		commands: [] as string[],
		/** Other omp or plugin tools, by exact name. */
		tools: [] as string[],
		/** Files or folders agents may edit besides their own task folder. */
		writePaths: [] as string[],
		/** "off", "search" for web search only, or "all" to open web addresses too. An address can carry text out, so "all" is your call. */
		web: "search",
		/** APIs of custom model providers you trust to run tools only through omp. */
		modelApis: [] as string[],
	},
	/** MCP tools never used, even when their server says they're read-only. This wins over allow. */
	deny: { mcp: [] as string[] },
};
export type Config = typeof DEFAULTS;
export const EFFORT: Record<string, { refine: Partial<Config["refine"]>; confidence: Partial<Config["confidence"]> }> = {
	off: { refine: { on: false }, confidence: { checkFinishedWork: false } },
	low: { refine: { twoAgents: false, waitMinutes: [15], newQuestionsPerPass: 1, maxDepth: 1, maxOpenQuestions: 5, maxPerTaskPerDay: 3, maxWithoutYou: 3 }, confidence: { checkFinishedWork: false } },
	medium: { refine: {}, confidence: {} },
	high: { refine: { waitMinutes: [5, 30, 60, 240], newQuestionsPerPass: 5, maxDepth: 4, maxOpenQuestions: 15, maxPerTaskPerDay: 16, maxWithoutYou: 24 }, confidence: {} },
};

export function mergeConfig(input: unknown): Config {
	const out = structuredClone(DEFAULTS) as any;
	const errors: string[] = [];
	const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
	const walk = (base: any, add: Record<string, unknown>, at: string) => {
		for (const [key, value] of Object.entries(add)) {
			const name = at + key;
			if (!Object.hasOwn(base, key)) errors.push(`unknown setting "${name}"`);
			else if (isObj(base[key])) isObj(value) ? walk(base[key], value, `${name}.`) : errors.push(`"${name}" must be an object`);
			else if (Array.isArray(base[key])) {
				const num = typeof base[key][0] === "number";
				if (Array.isArray(value) && value.every(v => (num ? typeof v === "number" && v > 0 : typeof v === "string" && v.trim()))) base[key] = value;
				else errors.push(`"${name}" must be a list of ${num ? "numbers above 0" : "text"}`);
			} else if (typeof value !== typeof base[key] || (typeof value === "number" && !(value >= 0))) {
				errors.push(`"${name}" must be a ${typeof base[key]}`);
			} else base[key] = value;
		}
	};
	if (!isObj(input)) throw new Error("The config must be a JSON object");
	const effort = isObj(input.refine) ? input.refine.effort : undefined;
	const preset = Object.hasOwn(EFFORT, String(effort ?? "medium")) ? EFFORT[String(effort ?? "medium")] : undefined;
	if (!preset) errors.push(`"refine.effort" must be one of ${Object.keys(EFFORT).join(", ")}`);
	Object.assign(out.refine, structuredClone(preset?.refine ?? {}));
	Object.assign(out.confidence, preset?.confidence ?? {});
	walk(out, input, "");
	for (const k of ["startAt", "stopAt"]) if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(out.night[k]) && !(k === "startAt" && !out.night[k])) errors.push(`"night.${k}" must be a time like 07:00`);
	for (const t of out.work.tests) if (!/^\S.*\S? => \S/.test(t)) errors.push(`"work.tests" needs "folder => command", not "${t}"`);
	if (!["off", "search", "all"].includes(out.allow.web)) errors.push('"allow.web" must be "off", "search" or "all"');
	for (const [k, v] of Object.entries(out.commands)) if (!/^[\w:-]+$/.test(v as string)) errors.push(`"commands.${k}" must be one word`);
	if (errors.length) throw new Error(`config.json: ${errors.join("; ")}`);
	return out;
}

export function loadConfig(file: string): Config {
	if (!fs.existsSync(file)) return mergeConfig({});
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (error) {
		throw new Error(`Can't read ${file}: ${(error as Error).message}`);
	}
	return mergeConfig(raw);
}

export const testsFor = (config: Config, repo: string) =>
	config.work.tests.map(t => t.split(" => ")).find(([dir]) => path.resolve(expandHome(dir!.trim())) === path.resolve(repo))?.slice(1).join(" => ").trim();
export const expandHome = (p: string) => (p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p);
