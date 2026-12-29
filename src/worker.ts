import * as fs from "node:fs";
import * as path from "node:path";
import type { Board, Level, Need, Plan, Task } from "./board";
import { oneLine, RESEARCH } from "./board";
import type { Config } from "./config";
import { typeOf } from "./stages";
import { commitAll, git, openWorktree, repoRoot } from "./git";
import { firstMessage, apartMessage, CHECK_RULES, checkMessage, compareMessage, notesMessage, talkMessage, NUDGE, nextMessage, passMessage, sweepPrompt, WORKER_RULES } from "./prompts";

/** Providers whose tool calls all go through omp. Others run some tools on their own, where no gate can see them. */
const TRUSTED_APIS = new Set([
	"openai-completions", "openai-responses", "openrouter", "openai-codex-responses", "azure-openai-responses", "anthropic-messages", "bedrock-converse-stream",
	"google-generative-ai", "google-vertex", "google-interactions", "ollama-chat", "apple-foundation-models",
]);
export const SELF = path.join(import.meta.dir, "index.ts");
export const SWEEP_ID = "Sweep";
export const AGENT_TOOLS = ["board_stage", "board_ask", "board_drop", "board_notes", "board_result", "board_learn", "board_facts"];
export const SWEEP_TOOLS = ["board_add", "board_learn"];

/** What the agent said when it called board_result. Kept in the database, so it doesn't matter which copy of the plugin heard it. */
export interface Result {
	status: "ready" | "blocked";
	summary: string;
	waiting_on?: string;
	source?: string;
	doubts?: string;
}
/** What the second look at finished work said. `own` is written before it has seen that work, and can't be changed after. */
export interface Check {
	own?: { answer: string; source?: string };
	verdict?: { agrees: "yes" | "partly" | "no"; gaps?: string; source?: string };
}
export interface Note {
	question: number;
	option?: number;
	answer?: string;
	source?: string;
	doubts?: string;
}
/**
 * Two agents on the same questions. While "apart" neither sees the other's notes or can message the other; the first
 * notes each one files are final. "compare" opens once both are done.
 */
export interface Pair {
	phase: "apart" | "compare";
	T?: Note[];
	C?: Note[];
	/** Questions the second agent says are answered, after the talk. */
	confirmed: number[];
	added: number;
}
export const planOf = (config: Config, after: Plan["after"], head: string | null = null): Plan => ({
	after, head, waits: config.refine.on ? config.refine.waitMinutes : [], perDay: config.refine.maxPerTaskPerDay, maxTried: config.refine.maxWithoutYou,
	check: { work: config.confidence.checkFinishedWork, passes: config.confidence.passes },
});
/** The parts of the omp session a worker uses. */
interface Host {
	pi: any;
	ctx: any;
	board: Board;
	config: Config;
	log: (text: string) => void;
}
export interface Run {
	task: Task;
	startedAt: number;
	readonly deadline: number;
	steer: (text: string) => Promise<void>;
	stop: (why: string) => void;
	done: Promise<void>;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function pickModel(host: Host, own = ""): any {
	const { ctx, config } = host;
	const name = own || config.work.model;
	const model = name ? ctx.models.resolve(name) : (ctx.models.current() ?? ctx.model);
	if (!model) throw new Error(name ? `The model "${name}" isn't available` : "No model is selected");
	if (!TRUSTED_APIS.has(model.api) && !config.allow.modelApis.includes(model.api)) {
		throw new Error(`${model.name ?? model.id} uses the API "${model.api}", which may run tools outside omp's checks. If you know it doesn't, add it to allow.modelApis.`);
	}
	return model;
}

/** A session of its own for one agent, saved in its own file, with this plugin's gate in it. Refuses to run without the gate. */
async function openSession(host: Host, o: { id: string; name: string; cwd: string; file: string | null; dir: string; rules: string; tools: string[]; model?: string }): Promise<any> {
	const { pi, ctx } = host;
	const P = pi.pi;
	const model = pickModel(host, o.model);
	// @ts-ignore omp resolves this to itself
	const { lookup } = (await import("@oh-my-pi/pi-coding-agent/config/registry")) as any;
	const settings = await (await P.Settings.init({ cwd: o.cwd })).cloneForCwd(o.cwd);
	// omp runs its own subagents without tier prompts too, since nobody is there to answer. The gate is the boundary here.
	// Your own tools.approval rules still count. Language servers stay quiet: some run code from the files just edited.
	for (const [key, value] of Object.entries({
		"tools.approvalMode": "yolo", "task.isolation.enabled": false, "task.workerThreads": 0, "advisor.enabled": false,
		"lsp.diagnosticsOnWrite": false, "lsp.diagnosticsOnEdit": false, "lsp.formatOnWrite": false,
		// An agent starts working at once, so its MCP servers have to be there from the start.
		"mcp.startupTimeoutMs": 10_000,
	})) {
		const setting = lookup(key);
		if (!setting) throw new Error(`This omp has no setting "${key}", so the plugin can't tell what its agents may do. It needs an update.`);
		setting.override(settings, value);
	}
	// The same extensions as your own session, as omp does for its subagents. All sessions share one model list, and one
	// with fewer extensions would take a provider that comes from an extension away from the rest.
	const yours = P.AgentRegistry?.global?.()?.get?.(ctx.agent?.id)?.session?.extensionRunner?.getExtensionPaths?.() ?? [];
	const real = (p: string) => (fs.existsSync(p) ? fs.realpathSync(p) : p);
	const extensions = [...yours.filter((p: string) => real(p) !== real(SELF)), SELF];
	fs.mkdirSync(o.dir, { recursive: true, mode: 0o700 });
	const sessionManager = o.file && fs.existsSync(o.file) ? await P.SessionManager.open(o.file) : P.SessionManager.create(o.cwd, o.dir);
	const made = await P.createAgentSession({
		cwd: o.cwd, agentId: o.id, agentDisplayName: o.name, agentName: "board", parentAgentId: "Main", parentTaskPrefix: o.id, taskDepth: 0, spawns: "*",
		sessionManager, model, modelRegistry: ctx.modelRegistry, settings, enableIrc: true, preloadedExtensionPaths: extensions, appendSystemPrompt: o.rules,
	});
	const { session } = made;
	try {
		if (!pi.supportsFinalToolCall || !session.extensionRunner?.hasHandlers?.("tool_call_final")) throw new Error("The plugin's own checks didn't load for this agent, so it wasn't started.");
		// @ts-ignore omp resolves this to itself
		const { initializeExtensions } = (await import("@oh-my-pi/pi-coding-agent/modes/runtime-init")) as any;
		await initializeExtensions(session, {
			reportSendError: (_: string, e: Error) => host.log(`${o.id}: ${e.message}`),
			reportRuntimeError: (e: any) => host.log(`${o.id}: ${e?.error ?? e}`),
			mode: "print",
		});
		await session.setActiveToolsByName([...session.getEnabledToolNames().filter((n: string) => !n.startsWith("board_")), ...o.tools]);
		if (!o.tools.every(t => session.getActiveToolNames().includes(t))) throw new Error("The plugin's own tools didn't load for this agent, so it wasn't started.");
	} catch (error) {
		await session.dispose().catch(() => {});
		throw error;
	}
	return session;
}

function lastAssistant(session: any): { text: string; error?: string } {
	const m = [...session.messages].reverse().find((x: any) => x.role === "assistant");
	if (!m) return { text: "" };
	return {
		text: m.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n").trim(),
		error: m.stopReason === "error" ? m.errorMessage || "the model call failed" : undefined,
	};
}
/** Until the agent and everything it started is idle, or it's told to stop. */
async function settle(session: any, stopped: () => boolean): Promise<void> {
	for (let quiet = 0; quiet < 4; ) {
		// Looks after the wait, never before it: your answer can come in the last one, and then the agent isn't done.
		await sleep(250);
		if (stopped()) return;
		const busy = session.isStreaming || session.isCompacting || session.queuedMessageCount > 0 || (session.getAsyncJobSnapshot?.()?.running?.length ?? 0) > 0;
		quiet = busy ? 0 : quiet + 1;
	}
}
async function halt(session: any): Promise<void> {
	for (const job of session.getAsyncJobSnapshot?.()?.running ?? []) session.cancelAsyncJob?.(job.id);
	await Promise.race([session.abort().catch(() => {}), sleep(10_000)]);
}

/** What the code looks like now, so a task can tell that something changed. */
export const headOf = (dir: string): string | null => {
	const r = git(dir, "rev-parse", "HEAD");
	return r.ok ? r.out : null;
};
/** With `pass`, the task stays blocked on you while its agent tries again. */
export function startTask(host: Host, task: Task, others: Task[], pass?: { why: string }): Run {
	const { board, config } = host;
	const startedAt = Date.now();
	let session: any;
	let second: any;
	let heard = false;
	let stopWhy: string | undefined;
	const run: Run = {
		task,
		startedAt,
		get deadline() {
			return startedAt + (board.get(task.id)?.passing ? config.refine.maxMinutesPerPass : config.work.maxMinutesPerRun) * 60_000;
		},
		async steer(text) {
			if (!session) throw new Error("not started yet");
			// Whatever it was about to report came before this message.
			board.setMeta(`result:${task.id}`, undefined);
			heard = true;
			await session.steer(text);
		},
		stop(why) {
			stopWhy ??= why;
			for (const s of [second, session]) if (s) void halt(s);
		},
		done: Promise.resolve(),
	};
	run.done = (async () => {
		const files = path.join(board.home, "files", `T${task.id}`);
		const resultKey = `result:${task.id}`;
		try {
			fs.mkdirSync(files, { recursive: true });
			let cwd = task.dir;
			if (typeOf(task.kind).branch) {
				const repo = repoRoot(task.dir);
				if (!repo) throw new Error(`${task.dir} isn't a git repo, so there's nowhere to make the change. Tell me which repo it is.`);
				const tree = openWorktree(repo, path.join(board.home, "worktrees", `T${task.id}`), task.id, task.title, task.branch);
				board.set(task.id, { ...tree });
				cwd = tree.workdir;
			} else board.set(task.id, { workdir: files });
			if (!fs.existsSync(cwd)) throw new Error(`${cwd} is gone`);
			board.setMeta(resultKey, undefined);
			const resumed = !!task.session_file && fs.existsSync(task.session_file);
			session = await openSession(host, {
				id: `T${task.id}`, name: `T-${task.id} ${oneLine(task.title, 60)}`, cwd, file: task.session_file, dir: path.join(board.home, "logs", `T${task.id}`), rules: WORKER_RULES, tools: AGENT_TOOLS,
			});
			board.set(task.id, { session_file: session.sessionFile ?? null });
			const inbox = board.takeInbox(task.id);
			const fresh = board.must(task.id);
			const facts = pass ? board.factsFor(task.id, task.last_try) : [];
			const message = pass ? [...(resumed ? [] : [firstMessage(fresh, files, others)]), passMessage(fresh, pass.why, [...board.needs(task.id), ...board.research(task.id)], facts, inbox)].join("\n\n") : resumed ? nextMessage(fresh, inbox) : [firstMessage(fresh, files, others), ...inbox].join("\n\n");
			const say = async (text: string) => {
				if (stopWhy) return;
				await Promise.race([session.prompt(text, { expandPromptTemplates: false, attribution: "agent" }), (async () => { while (!stopWhy) await sleep(250); })()]);
				await settle(session, () => !!stopWhy);
			};
			const questions = pass && config.refine.twoAgents ? [...board.needs(task.id), ...board.research(task.id)].filter(n => n.kind === "question") : [];
			if (questions.length) {
				// Two agents, one question list. Apart first, then they talk.
				const pairKey = `pair:${task.id}`;
				board.setMeta(pairKey, { phase: "apart", confirmed: [], added: 0 } satisfies Pair);
				second = await openSession(host, {
					id: `C${task.id}`, name: `T-${task.id} second agent`, cwd: task.dir, file: null, dir: path.join(board.home, "logs", `T${task.id}`), rules: CHECK_RULES, tools: ["board_notes"], model: config.confidence.model,
				});
				let failed = "";
				const tell = async (text: string) => {
					if (stopWhy) return;
					await Promise.race([second.prompt(text, { expandPromptTemplates: false, attribution: "agent" }), (async () => { while (!stopWhy) await sleep(250); })()]);
					await settle(second, () => !!stopWhy);
					failed ||= lastAssistant(second).error ?? "";
				};
				await Promise.all([say(`${message}\n\n${apartMessage}`), tell(notesMessage(task, questions))]);
				const still = [...board.needs(task.id), ...board.research(task.id)].filter(n => questions.some(q => q.id === n.id));
				if (!stopWhy && still.length) {
					const pair = board.tx(() => {
						const p = { ...board.meta<Pair>(pairKey)!, phase: "compare" as const };
						board.setMeta(pairKey, p);
						return p;
					});
					const { level, note } = rateNotes(still, pair, config.confidence.highNeedsSources);
					board.checked(task.id, level, note);
					if (failed) board.event(task.id, `The second agent failed: ${failed}`);
					const talk = tell(talkMessage(task.id, "C", note, config.refine.newQuestionsPerPass));
					await say(talkMessage(task.id, "T", note, config.refine.newQuestionsPerPass));
					void talk.catch(() => {});
				}
			} else await say(message);
			let result = board.meta<Result>(resultKey);
			let last = lastAssistant(session);
			if (!result && !stopWhy && !last.error && !board.needs(task.id).length && !board.must(task.id).passing) {
				await say(NUDGE);
				result = board.meta<Result>(resultKey);
				last = lastAssistant(session);
			}
			finish(host, task.id, { result, last, stopWhy, heard });
		} catch (error) {
			const now = board.get(task.id);
			if (now?.status === "in progress") board.block(task.id, "you", "problem", (error as Error).message);
			else if (now?.passing) board.event(task.id, `The pass failed: ${(error as Error).message}`);
			host.log(`T-${task.id}: ${(error as Error).message}`);
		} finally {
			board.setMeta(resultKey, undefined);
			board.setMeta(`pair:${task.id}`, undefined);
			for (const s of [second, session].filter(Boolean)) {
				await halt(s);
				await Promise.race([s.dispose().catch(() => {}), sleep(10_000)]);
			}
			const t = board.get(task.id);
			if (t?.workdir && t.branch) {
				const { commit, error } = commitAll(t.workdir, t.branch, `T-${t.id}: ${t.title}`);
				if (commit) board.event(t.id, `Committed ${commit} on ${t.branch}`);
				if (error) board.event(t.id, error);
			}
			// Still blocked: say when it tries again. Finished or queued by now: nothing to plan.
			if (t?.status === "blocked") board.plan(t.id, planOf(config, t.passing ? "pass" : "run", headOf(t.dir)));
		}
	})();
	return run;
}

/** Turns the end of a run into the task's next state. */
function finish(host: Host, id: number, end: { result?: Result; last: { text: string; error?: string }; stopWhy?: string; heard?: boolean }) {
	const { board, config } = host;
	board.tx(() => {
		// Merged, finished or requeued by you while it ran: what you did stands.
		const { result, last, stopWhy } = end;
		const at = board.must(id);
		if (at.passing) {
			// A pass that left something open changes nothing about who it waits on.
			if (result) board.set(id, { report: result.summary, result_source: result.source ?? null, doubts: result.doubts ?? null });
			if (last.error) board.setMeta("pause", { until: Date.now() + 5 * 60_000, why: last.error });
			const needs = board.needs(id);
			if (needs.length) board.set(id, { waiting_on: "you", wait_kind: needs.some(n => n.kind === "approval") ? "approval" : "question" });
			else if (result?.status !== "ready" && board.research(id).length) board.set(id, { waiting_on: RESEARCH, wait_kind: "other" });
			else if (result?.status === "ready") board.block(id, "you", "review");
			else if (result) {
				const who = oneLine(result.waiting_on || "you", 60).replace(/^(the )?user$/i, "you");
				board.set(id, { waiting_on: who, wait_kind: who === "you" ? "problem" : "other" });
			}
			return;
		}
		if (at.status !== "in progress") return;
		if (result) {
			board.set(id, { report: result.summary, result_source: result.source ?? null, doubts: result.doubts ?? null });
			const needs = board.needs(id);
			if (needs.some(n => n.kind === "approval")) board.block(id, "you", "approval");
			else if (needs.length) board.block(id, "you", "question");
			else if (result.status === "blocked" && !result.waiting_on && board.research(id).length) board.block(id, RESEARCH, "other");
			// You answered while it was writing that it waits for you.
			else if (result.status === "blocked" && !result.waiting_on && end.heard) board.requeue(id, false);
			else if (result.status === "blocked") {
				const who = oneLine(result.waiting_on || "you", 60).replace(/^(the )?user$/i, "you");
				board.block(id, who, who === "you" ? "problem" : "other");
			}
			else {
				board.block(id, "you", "review");
				board.learn({ text: `T-${id} "${at.title}" is done: ${result.summary}`, source: `the result of T-${id}`, by: `T${id}`, task: id });
			}
			// Something you wrote while it was finishing hasn't been read yet, so it goes round again.
			if (!needs.length && board.db.query("SELECT 1 FROM inbox WHERE task = ? AND delivered IS NULL").get(id)) board.requeue(id);
			return;
		}
		if (stopWhy === "time") return board.block(id, "you", "problem", `It ran for ${config.work.maxMinutesPerRun} minutes without finishing. Last words: ${last.text || "none"}`);
		if (stopWhy?.startsWith("refusals")) return board.block(id, "you", "problem", `It kept running into things it may not do. ${last.text}`.trim());
		if (stopWhy) return board.requeue(id, false);
		// It asked you something and stopped there. That's a normal way to wait.
		if (board.needs(id).length && !last.error) return board.block(id, "you", board.needs(id).some(n => n.kind === "approval") ? "approval" : "question");
		if (last.error) {
			board.event(id, `The model call failed: ${last.error}`);
			board.setMeta("pause", { until: Date.now() + 5 * 60_000, why: last.error });
			return board.requeue(id, false);
		}
		board.block(id, "you", "problem", `It stopped without a result. Last words: ${last.text || "none"}`);
	});
}

const RANK: Level[] = ["low", "medium", "high"];
const src = (a?: string | null) => (a?.trim() ? ` (${oneLine(a, 160)})` : " (no source)");
const grade = (agree: boolean, sources: boolean, doubts?: string | null): Level => (!agree ? "low" : doubts?.trim() || !sources ? "medium" : "high");
/** Both found the same answer on their own, or the second one confirmed it after they talked. */
export const bothFound = (q: Need, pair: Pair | undefined) => {
	if (pair?.confirmed.includes(q.id)) return true;
	const [a, b] = [pair?.T, pair?.C].map(notes => notes?.find(n => n.question === q.id));
	return !!a?.option && a.option === b?.option && !!a.source?.trim() && !!b.source?.trim();
};
/** The level follows from the notes both made apart. Neither agent gets to name it. */
export function rateNotes(questions: Need[], pair: Pair, needSources: boolean): { level: Level; note: string } {
	let level: Level = "high";
	const notes = questions.map(q => {
		const [a, b] = [pair.T, pair.C].map(list => list?.find(n => n.question === q.id));
		const pick = (n?: Note) => (n?.option ? q.options[n.option - 1]?.label : undefined);
		const said = (n?: Note) => (pick(n) ?? n?.answer ? oneLine(pick(n) ?? n?.answer, 300) + src(n?.source) : "couldn't tell");
		// Without a pick on both sides there's nothing to compare, which is a gap and not a disagreement.
		const one: Level = !pick(a) || !pick(b) ? "medium" : grade(pick(a) === pick(b), !needSources || (!!a!.source?.trim() && !!b!.source?.trim()), a!.doubts || b!.doubts);
		if (RANK.indexOf(one) < RANK.indexOf(level)) level = one;
		const doubts = [a?.doubts, b?.doubts].filter(x => x?.trim()).map(x => oneLine(x, 200)).join(" / ");
		return `${questions.length > 1 ? `${oneLine(q.question, 100)} ` : ""}First agent: ${said(a)}. Second agent: ${said(b)}.${doubts ? ` Doubts: ${doubts}` : ""}`;
	});
	return { level, note: notes.join("\n") };
}
/** The same for finished work. */
export function rateWork(t: Task, check: Check | undefined, needSources: boolean): { level: Level; note: string } {
	const v = check?.verdict;
	if (!v) return { level: "medium", note: "The second agent didn't finish." };
	const doubts = [v.agrees === "partly" ? v.gaps || "it agrees only in part" : v.gaps, t.doubts].filter(x => x?.trim()).join(" / ");
	return {
		level: grade(v.agrees !== "no", !needSources || (!!t.result_source?.trim() && !!(v.source ?? check.own?.source)?.trim()), doubts),
		note: `Second agent, before it saw the work: ${oneLine(check.own?.answer ?? "nothing", 500)}${src(check.own?.source)}. After: ${v.agrees === "yes" ? "agrees" : v.agrees === "no" ? "disagrees" : "agrees in part"}.${doubts ? ` Gaps: ${oneLine(doubts, 700)}` : ""}`,
	};
}

/** A second look at finished work. It works out its own answer before it sees the work. Read-only, and it can't talk to the others. */
export function startCheck(host: Host, task: Task): Run {
	const { board, config } = host;
	const startedAt = Date.now();
	let session: any;
	let stopWhy: string | undefined;
	const key = `check:${task.id}`;
	const run: Run = {
		task, startedAt, deadline: startedAt + config.refine.maxMinutesPerPass * 60_000,
		async steer() {
			throw new Error("the second agent works alone");
		},
		stop(why) {
			stopWhy ??= why;
			if (session) void halt(session);
		},
		done: Promise.resolve(),
	};
	run.done = (async () => {
		try {
			board.setMeta(key, undefined);
			if (!fs.existsSync(task.dir)) throw new Error(`${task.dir} is gone`);
			session = await openSession(host, {
				id: `C${task.id}`, name: `T-${task.id} second look`, cwd: task.dir, file: null, dir: path.join(board.home, "logs", `T${task.id}`), rules: CHECK_RULES, tools: ["board_check"], model: config.confidence.model,
			});
			const say = async (text: string) => {
				if (stopWhy) return;
				await Promise.race([session.prompt(text, { expandPromptTemplates: false, attribution: "agent" }), (async () => { while (!stopWhy) await sleep(250); })()]);
				await settle(session, () => !!stopWhy);
				const { error } = lastAssistant(session);
				if (error) throw new Error(error);
			};
			await say(checkMessage(task));
			if (board.meta<Check>(key)?.own) await say(compareMessage(board.must(task.id)));
			if (stopWhy && stopWhy !== "time") return void board.set(task.id, board.must(task.id).checking === 2 ? { checking: 1 } : {});
			const { level, note } = rateWork(board.must(task.id), board.meta<Check>(key), config.confidence.highNeedsSources);
			board.checked(task.id, level, note);
		} catch (error) {
			board.event(task.id, `The second look failed: ${(error as Error).message}`);
			board.set(task.id, { checks: 2 });
			host.log(`T-${task.id}, second look: ${(error as Error).message}`);
		} finally {
			board.setMeta(key, undefined);
			if (session) {
				await halt(session);
				await Promise.race([session.dispose().catch(() => {}), sleep(10_000)]);
			}
			const t = board.get(task.id);
			if (t?.checking === 2) {
				board.plan(t.id, planOf(config, "check"));
				// The pass that follows aims at the gap.
				const now = board.must(t.id);
				if (now.next_try && now.conf && now.conf !== "high" && !now.try_why) board.set(t.id, { try_why: now.conf === "low" ? "a second agent disagrees, see below" : "a second agent sees a gap, see below" });
			}
		}
	})();
	return run;
}

/** Reads every connected MCP server once and files what waits on you. */
export async function sweep(host: Host, dir: string, since: string, stopped: () => boolean): Promise<string> {
	const { board, config } = host;
	const session = await openSession(host, { id: SWEEP_ID, name: "Sweep", cwd: dir, file: null, dir: path.join(board.home, "logs", "sweeps"), rules: "You read the user's MCP servers and file tasks with board_add and facts with board_learn. You can't do anything else.", tools: SWEEP_TOOLS });
	const before = board.newestId();
	const deadline = Date.now() + 15 * 60_000;
	try {
		board.setMeta("sweep-log", session.sessionFile);
		const over = () => stopped() || Date.now() > deadline;
		await Promise.race([session.prompt(sweepPrompt(since, config.sweep.notes, config.repos.map(r => path.basename(r)), board.list(false), board.openQuestions(), board.droppedTasks()), { expandPromptTemplates: false, attribution: "agent" }), (async () => { while (!over()) await sleep(250); })()]);
		await settle(session, over);
		const last = lastAssistant(session);
		if (last.error) throw new Error(last.error);
		if (over()) throw new Error(stopped() ? "it was stopped" : "it took longer than 15 minutes");
		const n = board.list().filter(t => t.id > before && t.source === "sweep").length;
		const waits = config.sweep.startByItself ? "" : `, ${n === 1 ? "it waits" : "they wait"} for you in /${config.commands.next}`;
		return `${n === 0 ? "nothing new" : `${n} new task${n === 1 ? "" : "s"}${waits}`}. ${oneLine(last.text, 200)}`;
	} finally {
		await halt(session);
		await Promise.race([session.dispose().catch(() => {}), sleep(10_000)]);
	}
}
