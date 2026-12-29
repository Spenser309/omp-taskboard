import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { git } from "./git";

/** What code can check before a task leaves a stage. File names are in the task folder. */
export interface Checks {
	/** Each must exist and not be empty. */
	files?: string[];
	/** Patterns (regular expressions) that must be in those files. */
	has?: string[];
	/** Patterns that must not be. */
	lacks?: string[];
	/** Every line with a figure in it needs a "[source: …]" on it. Slide titles and list numbers don't count. */
	sources?: boolean;
	/** The branch must have changes. */
	changed?: boolean;
	/** Runs your own test command for the repo, from "tests" in config.json. */
	tests?: boolean;
}
export interface Stage {
	name: string;
	/** What the agent does in it. */
	do: string;
	/** When it may move on, in words. The agent has to show how it met this. */
	done: string;
	check?: Checks;
}
export interface Type {
	name: string;
	/** For the narrow list. */
	short: string;
	deliverable: string;
	/** Works in its own checkout of the repo, on its own branch. */
	branch?: boolean;
	/** The last stage hands it to you. */
	stages: Stage[];
}
export type Types = Record<string, Type>;

const READY: Stage = { name: "ready", do: "Hand it over with board_result.", done: "" };
const TODO = "\\bTODO\\b|\\bTBD\\b|\\bXXX\\b";
export const DEFAULT_TYPES: Types = {
	pr: {
		name: "PR", short: "PR", branch: true,
		deliverable: "A pull request that is ready to open. Work in the checkout, on its branch. Don't commit: the board does that when you stop. The PR's title and description go in pr.md.",
		stages: [
			{ name: "scope", do: "Reproduce the bug, or pin down what changes and what doesn't. Write it in scope.md.", done: "scope.md says what's wrong or wanted, which files change, and how you'll know it works.", check: { files: ["scope.md"] } },
			{ name: "write", do: "Make the change. Keep it to the scope.", done: "The change is complete and nothing outside the scope changed.", check: { changed: true } },
			{ name: "test", do: "Add or update tests. The board runs your tests when a command for them is set.", done: "The tests cover the change, and they pass, or you say plainly that they weren't run.", check: { tests: true } },
			{ name: "self-review", do: "Read the whole diff as a strict reviewer. Fix what you find. Write pr.md.", done: "You read every changed line, and pr.md says what changed, why, what was tested and what wasn't.", check: { files: ["pr.md"], lacks: [TODO] } },
			READY,
		],
	},
	deck: {
		name: "Slide deck", short: "deck",
		deliverable: "A slide deck in deck.md: slides split by a line with ---, each with a title, at most five short lines, and speaker notes.",
		stages: [
			{ name: "message", do: "Write in message.md who it's for, what they should do or think after, and the one main point.", done: "One main point in one sentence.", check: { files: ["message.md"] } },
			{ name: "outline", do: "Write outline.md: one line per slide, each a full claim.", done: "The titles alone tell the story.", check: { files: ["outline.md"] } },
			{ name: "gather data", do: "Collect the figures and facts into data.md, each line with [source: …].", done: "Every slide has what it needs.", check: { files: ["data.md"], sources: true } },
			{ name: "draft slides", do: "Write deck.md.", done: "Every slide in the outline is there.", check: { files: ["deck.md"], has: ["^---\\s*$"] } },
			{ name: "check numbers", do: "Check every number in deck.md at its source again.", done: "Every line with a number carries its [source: …], and you opened each one.", check: { files: ["deck.md"], sources: true, lacks: [TODO] } },
			READY,
		],
	},
	email: {
		name: "Email", short: "email",
		deliverable: "An email draft in email.md: To, Subject, then the body. Never send it.",
		stages: [
			{ name: "read the thread", do: "Read the whole thread and what it links to. Put what they ask and what was promised in thread.md.", done: "You know what the reply has to settle.", check: { files: ["thread.md"] } },
			{ name: "draft", do: "Write email.md.", done: "It answers everything they asked, and no more.", check: { files: ["email.md"], has: ["^To:", "^Subject:"] } },
			{ name: "check facts and tone", do: "Check each fact, name and date at its source. Read it as the person who gets it.", done: "Each fact is checked, and it doesn't promise anything the user didn't.", check: { files: ["email.md"], lacks: [TODO] } },
			READY,
		],
	},
	message: {
		name: "Message", short: "message",
		deliverable: "A chat message draft in message.md: a first line \"To:\" with the person or channel, then the text. Never send it.",
		stages: [
			{ name: "read the thread", do: "Read the whole thread and what it links to.", done: "You know what the message has to settle." },
			{ name: "draft", do: "Write message.md.", done: "It's short and answers what was asked.", check: { files: ["message.md"], has: ["^To:"] } },
			{ name: "check facts and tone", do: "Check each fact, name and date at its source. Read it as the person who gets it.", done: "Each fact is checked, and it doesn't promise anything the user didn't.", check: { files: ["message.md"], lacks: [TODO] } },
			READY,
		],
	},
	plan: {
		name: "Action plan", short: "plan",
		deliverable: "An action plan in plan.md.",
		stages: [
			{ name: "goal", do: "Write in plan.md what's true when this is done, and by when.", done: "Anyone could tell whether the goal was met.", check: { files: ["plan.md"] } },
			{ name: "gather constraints", do: "Collect deadlines, people, dependencies and limits, each with its source.", done: "Each one has a source.", check: { files: ["plan.md"] } },
			{ name: "steps", do: "Write the steps in order, each with an owner and a date.", done: "Every step has an owner and a date, or says that it's open.", check: { files: ["plan.md"], has: ["[Oo]wner"] } },
			{ name: "find the holes", do: "Attack the plan: what could stop each step, what's missing, what depends on one person. Fix it or list it.", done: "The biggest risks are in the plan with what to do about them.", check: { files: ["plan.md"], has: ["[Rr]isk"], lacks: [TODO] } },
			READY,
		],
	},
	investigation: {
		name: "Investigation", short: "invest.",
		deliverable: "An investigation in investigation.md: the answer first, then the evidence, then what you couldn't find out.",
		stages: [
			{ name: "question", do: "Write the exact question in notes.md, and what would answer it.", done: "It has an answer that could be wrong.", check: { files: ["notes.md"] } },
			{ name: "gather evidence", do: "Collect what you see, each with [source: …], in notes.md. Facts only.", done: "The evidence has sources.", check: { files: ["notes.md"], has: ["\\[source:"] } },
			{ name: "theories", do: "List at least two explanations, and what each one predicts.", done: "There are at least two, and they predict different things.", check: { files: ["notes.md"] } },
			{ name: "test them", do: "Look for what would prove each one wrong.", done: "Each theory is ruled out, supported or open, with why.", check: { files: ["notes.md"] } },
			{ name: "write up", do: "Write investigation.md.", done: "The answer is first, each claim has its source, and it says how sure you are.", check: { files: ["investigation.md"], has: ["\\[source:"], lacks: [TODO] } },
			READY,
		],
	},
	questions: {
		name: "Open questions", short: "quest.",
		deliverable: "A list of open questions in questions.md: each question, its answer with [source: …] or who can answer it, and what waits on it.",
		stages: [
			{ name: "research apart", do: "Write the questions down in questions.md and file each with board_ask: who = agents, unless only the user can decide it. Research what you can. Then end the run as blocked: in the pass that follows, a second agent researches the same questions apart from you.", done: "Each question is filed, and you've looked for its answer.", check: { files: ["questions.md"] } },
			{ name: "compare", do: "Compare notes with the second agent. Each question ends up answered with its source, or sent to the user.", done: "Every question in questions.md has an answer with [source: …], or says that it's with the user.", check: { files: ["questions.md"], lacks: [TODO] } },
			READY,
		],
	},
	doc: {
		name: "Document", short: "doc", deliverable: "A document in doc.md.",
		stages: [
			{ name: "outline", do: "Write outline.md: who it's for, what they need from it, and the sections.", done: "The outline covers what the reader needs.", check: { files: ["outline.md"] } },
			{ name: "draft", do: "Write doc.md.", done: "Every section is there.", check: { files: ["doc.md"] } },
			{ name: "check facts", do: "Check each claim at its source.", done: "Each claim is checked.", check: { files: ["doc.md"], lacks: [TODO] } },
			READY,
		],
	},
	other: {
		name: "Other", short: "other", deliverable: "Whatever the title says, as a file in the task folder.",
		stages: [
			{ name: "do it", do: "Do what the title says.", done: "It does what the title and brief ask." },
			{ name: "check it", do: "Check it as someone who wants to find a mistake.", done: "You looked for mistakes and fixed what you found." },
			READY,
		],
	},
};

/** The types in use. Yours come from stages.json, which starts as a copy of the ones above. */
export const types: Types = structuredClone(DEFAULT_TYPES);
export const kinds = () => Object.keys(types);
export const typeOf = (kind: string): Type => types[kind] ?? types.other ?? DEFAULT_TYPES.other!;

export function parseTypes(input: unknown): Types {
	const errors: string[] = [];
	const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
	const text = (v: unknown) => typeof v === "string" && !!v.trim();
	const known = (o: Record<string, any>, keys: string[], at: string) => Object.keys(o).forEach(k => keys.includes(k) || errors.push(`unknown "${at}.${k}"`));
	if (!isObj(input) || !Object.keys(input).length) throw new Error("stages.json must be an object with at least one type");
	for (const [kind, t] of Object.entries(input)) {
		if (!/^[a-z][a-z0-9-]*$/.test(kind) || ["low", "medium", "high"].includes(kind)) errors.push(`"${kind}" must be one lower-case word, and not a priority`);
		if (!isObj(t) || !text(t.name) || !text(t.deliverable) || !Array.isArray(t.stages) || t.stages.length < 2) {
			errors.push(`"${kind}" needs a name, a deliverable and at least two stages, the last one being the hand-over to you`);
			continue;
		}
		known(t, ["name", "short", "deliverable", "branch", "stages"], kind);
		t.short ??= t.name;
		const names = new Set<string>();
		for (const s of t.stages) {
			if (!isObj(s) || !text(s.name) || !text(s.do)) {
				errors.push(`"${kind}" has a stage without a name or a "do"`);
				continue;
			}
			const at = `${kind}.${s.name}`;
			known(s, ["name", "do", "done", "check"], at);
			if (names.has(s.name)) errors.push(`"${at}" is there twice`);
			names.add(s.name);
			s.done ??= "";
			if (s.check === undefined) continue;
			if (!isObj(s.check)) errors.push(`"${at}.check" must be an object`);
			else {
				known(s.check, ["files", "has", "lacks", "sources", "changed", "tests"], `${at}.check`);
				for (const k of ["files", "has", "lacks"]) {
					const list = s.check[k];
					if (list === undefined) continue;
					if (!Array.isArray(list) || !list.every(text)) errors.push(`"${at}.check.${k}" must be a list of text`);
					else if (k === "files" ? list.some((f: string) => f.includes("/") || f.startsWith(".")) : list.some((x: string) => { try { new RegExp(x, "m"); return false; } catch { return true; } })) errors.push(`"${at}.check.${k}" has ${k === "files" ? "a path; give plain file names" : "a pattern that isn't valid"}`);
				}
				for (const k of ["sources", "changed", "tests"]) if (s.check[k] !== undefined && typeof s.check[k] !== "boolean") errors.push(`"${at}.check.${k}" must be true or false`);
			}
		}
	}
	if (errors.length) throw new Error(`stages.json: ${errors.join("; ")}`);
	return input as Types;
}
/** Reads your stages, and writes the file the first time so there's something to edit. */
export function loadTypes(file: string): Types {
	let next: Types;
	if (!fs.existsSync(file)) {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, `${JSON.stringify(DEFAULT_TYPES, null, "\t")}\n`, { flag: "wx" });
		next = structuredClone(DEFAULT_TYPES);
	} else {
		let raw: unknown;
		try {
			raw = JSON.parse(fs.readFileSync(file, "utf8"));
		} catch (error) {
			throw new Error(`Can't read ${file}: ${(error as Error).message}`);
		}
		next = parseTypes(raw);
	}
	for (const k of Object.keys(types)) delete types[k];
	Object.assign(types, next);
	return types;
}

/** Where a task is. A stage you've renamed or removed since counts as the first one. */
export function stageOf(t: { kind: string; stage: string | null }): { stage: Stage; n: number; of: number; stages: Stage[] } {
	const { stages } = typeOf(t.kind);
	const n = Math.max(0, stages.findIndex(s => s.name === t.stage));
	return { stage: stages[n]!, n, of: stages.length, stages };
}
export const stageLabel = (t: { kind: string; stage: string | null }) => {
	const { stage, n, of } = stageOf(t);
	return `${stage.name} ${n + 1}/${of}`;
};

const MOST = 64 * 1024;
/** The finished work itself: the last file its stages check for, or the only file there is. Undefined when there's nothing to show. */
export function readDraft(kind: string, folder: string): { name: string; text: string; cut: boolean } | undefined {
	let name = typeOf(kind).stages.flatMap(s => s.check?.files ?? []).at(-1);
	try {
		if (!name) {
			const all = fs.readdirSync(folder);
			if (all.length !== 1) return undefined;
			name = all[0]!;
		}
		// An agent made it: only a plain file, never a link to something else or a pipe that hangs.
		const fd = fs.openSync(path.join(folder, name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		try {
			const stat = fs.fstatSync(fd);
			if (!stat.isFile()) return undefined;
			const buf = Buffer.alloc(Math.min(stat.size, MOST));
			const body = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0));
			return body.includes(0) || !body.length ? undefined : { name, text: new TextDecoder().decode(body), cut: stat.size > MOST };
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return undefined;
	}
}

const FIGURE = /\d/;
/** Lines with a figure but no source. */
export function unsourced(text: string): string[] {
	let fenced = false;
	return text.split("\n").filter(raw => {
		if (/^\s*```/.test(raw)) fenced = !fenced;
		const line = raw.replace(/^\s*(\d+[.)]|[-*+])\s+/, "");
		return !fenced && !/^\s*(#|---|\|?[\s:|-]+$)/.test(raw) && FIGURE.test(line.replace(/\[source:[^\]]*\]/gi, "")) && !/\[source:\s*[^\]\s][^\]]*\]/i.test(raw);
	});
}
function runTests(command: string, cwd: string): Promise<{ status?: number; tail: string }> {
	return new Promise(resolve => {
		const child = spawn("/bin/sh", ["-c", command], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
		let tail = "";
		const add = (d: Buffer) => (tail = (tail + d.toString("utf8")).slice(-1500));
		child.stdout.on("data", add);
		child.stderr.on("data", add);
		const stop = () => {
			try {
				process.kill(-child.pid!, "SIGKILL");
			} catch {}
		};
		const timer = setTimeout(() => {
			stop();
			resolve({ tail });
		}, 10 * 60_000);
		child.on("error", error => {
			clearTimeout(timer);
			resolve({ status: 127, tail: error.message });
		});
		// "exit", not "close": a server the tests left running must not hold the task up.
		child.on("exit", (code, signal) => {
			clearTimeout(timer);
			setTimeout(() => {
				stop();
				resolve({ status: code ?? (signal ? 128 : 1), tail: tail.trim() });
			}, 100);
		});
	});
}
/** The checks code can run. `problems` keep the task in its stage; `notes` say what was and wasn't run. */
export async function runChecks(stage: Stage, o: { files: string; workdir: string | null; tests?: string }): Promise<{ problems: string[]; notes: string[] }> {
	const problems: string[] = [];
	const notes: string[] = [];
	const c = stage.check ?? {};
	const texts: string[] = [];
	for (const f of c.files ?? []) {
		const full = path.join(o.files, f);
		const stat = fs.existsSync(full) ? fs.lstatSync(full) : undefined;
		const body = stat?.isFile() ? fs.readFileSync(full, "utf8") : "";
		if (!body.trim()) problems.push(`${f} isn't in the task folder, or it's empty`);
		texts.push(body);
	}
	const all = texts.join("\n");
	if (all.trim()) {
		for (const p of c.has ?? []) if (!new RegExp(p, "m").test(all)) problems.push(`${c.files!.join(", ")} should have something that matches ${p}`);
		for (const p of c.lacks ?? []) {
			const m = new RegExp(p, "m").exec(all);
			if (m) problems.push(`${c.files!.join(", ")} still has "${m[0]}"`);
		}
		const bare = c.sources ? unsourced(all) : [];
		if (bare.length) problems.push(`${bare.length} line${bare.length === 1 ? " has a figure" : "s have figures"} without [source: …], for example "${bare[0]!.trim().slice(0, 100)}"`);
	}
	if (c.changed) {
		const dirty = o.workdir && git(o.workdir, "status", "--porcelain").out;
		const ahead = o.workdir && Number(git(o.workdir, "rev-list", "--count", "HEAD", "--not", "--exclude=refs/heads/board/*", "--branches", "--remotes").out) > 0;
		if (!dirty && !ahead) problems.push("nothing changed on the branch yet");
	}
	if (c.tests) {
		if (!o.tests) notes.push("no test command is set for this repo, so no tests were run");
		else if (!problems.length) {
			// Your command, from your config, word for word. It runs what's in the checkout, so also what the agent wrote.
			const r = await runTests(o.tests, o.workdir ?? o.files);
			if (r.status === 0) notes.push(`"${o.tests}" passed`);
			else problems.push(`"${o.tests}" ${r.status === undefined ? "was stopped after 10 minutes" : `failed with ${r.status}`}:\n${r.tail}`);
		}
	}
	return { problems, notes };
}
