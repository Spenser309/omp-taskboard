import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { keepAwake } from "./awake";
import { type Board, type Need, oneLine, PRIORITIES } from "./board";
import { hhmm, nextClock, stamp } from "./clock";
import { judge } from "./easy";
import type { Host, Scheduler } from "./scheduler";
import { stageLabel, typeOf } from "./stages";

const short = (file: string) => (file.startsWith(`${os.homedir()}/`) ? `~${file.slice(os.homedir().length)}` : file);
interface State {
	startedAt: number;
	stopAt: number;
	tick: number;
	awake: boolean;
}
/**
 * Stands in for you overnight: goes through what's blocked on you, answers the easy questions, and leaves every approval.
 * It has no way to approve: the database refuses an approval that isn't yours.
 */
export class Night {
	#awake: ReturnType<typeof keepAwake> | undefined;
	#quiet = 0;
	#started = "";
	constructor(
		private readonly host: Host,
		private readonly scheduler: Scheduler,
	) {}
	get #board(): Board {
		return this.host.board;
	}
	get #state() {
		return this.#board.meta<State>("night");
	}
	get on() {
		return !!this.#state;
	}
	start(stopAt: number): string {
		const { config } = this.host;
		const now = Date.now();
		if (config.night.keepAwake) this.#awake = keepAwake();
		this.#quiet = 0;
		this.#board.setMeta("pause", undefined);
		this.#board.setMeta("night", { startedAt: now, stopAt, tick: now, awake: !!this.#awake?.on } satisfies State);
		this.#board.event(null, `Night shift started, until ${hhmm(stopAt)}`);
		this.scheduler.poke();
		return `The night shift is on until ${hhmm(stopAt)} at the latest. It ${config.night.answerEasyQuestions ? "answers easy questions" : "answers nothing"} and approves nothing. ${this.#awake?.on ? "It keeps this computer awake; leave the lid open and the charger in." : "It can't keep this computer awake, so set that yourself."}`;
	}
	async round() {
		const { config } = this.host;
		const board = this.#board;
		const s = this.#state;
		if (!s) {
			// By itself at your start time, once a day.
			if (!config.night.startAt) return;
			const before = new Date(nextClock(config.night.startAt).getTime() - 86_400_000);
			const day = stamp(before);
			if (Date.now() - before.getTime() < 10 * 60_000 && board.meta("night-auto") !== day && this.#started !== day) {
				this.#started = day;
				board.setMeta("night-auto", day);
				this.start(nextClock(config.night.stopAt).getTime());
			}
			return;
		}
		const now = Date.now();
		// Another window or an earlier omp started this night and is gone: end it properly rather than run without the lamp on.
		if (!this.#awake && s.awake && now - s.tick > 60_000) return void this.end("omp was closed");
		board.setMeta("night", { ...s, tick: now });
		if (now >= s.stopAt) return void this.end("the stop time came");
		if (config.night.maxTokens && board.spentSince(s.startedAt) >= config.night.maxTokens) {
			// The limit is for the whole night, so nothing goes on in its shadow either.
			this.scheduler.halt("the night's token limit");
			board.setMeta("pause", { until: s.stopAt, why: "the night used its tokens" });
			return void this.end(`it used its ${config.night.maxTokens.toLocaleString("en-US")} tokens`);
		}
		if (config.night.answerEasyQuestions) this.#answer(s);
		const left = !this.scheduler.idle || board.hasWork(s.stopAt);
		this.#quiet = left ? 0 : this.#quiet + 1;
		if (this.#quiet >= 3) this.end("nothing was left to do without you");
	}
	#answer(s: State) {
		const board = this.#board;
		for (const t of board.waitingOnYou()) {
			if (board.held(t.id)) continue;
			for (const n of board.needs(t.id)) {
				if (n.kind !== "question") continue;
				const verdict = this.verdict(n, t.conf, board.nightAnswers(t.id, s.startedAt));
				if (!verdict.easy) {
					board.setMeta(`parked:${n.id}`, verdict.why);
					continue;
				}
				board.resolve(n.id, verdict.answer, "night", "answered", verdict.why);
				board.setMeta(`parked:${n.id}`, undefined);
			}
		}
	}
	verdict(n: Need, conf: string | null, soFar: number) {
		const { config } = this.host;
		if (n.kept) return { easy: false as const, why: "you brought it back to answer it yourself" };
		if (conf === "low") return { easy: false as const, why: "two agents disagree on it" };
		if (soFar >= config.night.maxAnswersPerTask) return { easy: false as const, why: `the night answers at most ${config.night.maxAnswersPerTask} questions per task` };
		return judge({ question: n.question, context: [n.why, n.source, n.draft].filter(Boolean).join("\n"), options: n.options }, config.night.extraHardWords);
	}
	end(why: string): string {
		const s = this.#state;
		if (!s) return "The night shift isn't on.";
		const failed = this.#awake?.failed() ?? false;
		this.#awake?.release();
		this.#awake = undefined;
		const board = this.#board;
		const file = path.join(board.home, "reports", `${stamp(s.startedAt)}.md`);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const text = report(board, s.startedAt, Date.now(), why, { awake: s.awake && !failed, wanted: this.host.config.night.keepAwake });
		fs.writeFileSync(file, text, { mode: 0o600 });
		fs.writeFileSync(path.join(board.home, "reports", "latest.md"), text, { mode: 0o600 });
		board.setMeta("night", undefined);
		board.event(null, `Night shift ended: ${why}`);
		return `The night shift is over: ${why}. The report is in ${short(file)}`;
	}
	lastReport(): string {
		const file = path.join(this.#board.home, "reports", "latest.md");
		return fs.existsSync(file) ? `${fs.readFileSync(file, "utf8").replace(/^#+ /gm, "").replaceAll("**", "")}\nThe file: ${short(file)}` : "There's no report yet.";
	}
	/** What the night would do right now, without doing any of it. */
	check(cwd: string): string {
		const { config, pi } = this.host;
		const board = this.#board;
		const mcp = (pi.getAllTools?.() ?? []).filter((t: any) => t.mcpServerName);
		const reads = mcp.filter((t: any) => t.mcpReadOnlyHint === true).length;
		const found = board.fromSweeps().length;
		const waiting = board.waitingOnYou().filter(t => t.wait_kind !== "start").flatMap(t => board.needs(t.id).filter(n => n.kind !== "start").map(n => ({ t, n })));
		const lines = [
			`Nothing was started. In ${cwd}, tonight until ${config.night.stopAt}:`,
			`- ${board.list(false).filter(t => t.status === "queued").length} queued tasks would run, ${config.work.maxAtOnce} at once.`,
			`- MCP tools: ${mcp.length} connected, ${reads} say they only read, ${config.allow.mcp.length} allowed by you, ${config.deny.mcp.length} blocked by you.`,
			`- Shell: pwd, ls, read-only git${config.allow.commands.length ? `, and ${config.allow.commands.join("; ")}` : ""}. Tests: ${config.work.tests.join("; ") || "none set"}.`,
			`- Limit: ${config.night.maxTokens ? `${config.night.maxTokens.toLocaleString("en-US")} tokens` : "no token limit"}.`,
			...(found ? [`- ${found} found by sweeps would stay as they are. Only you start those.`] : []),
			...waiting.map(({ t, n }) => {
				const v = n.kind === "question" && config.night.answerEasyQuestions ? this.verdict(n, t.conf, 0) : { easy: false as const, why: n.kind === "question" ? "answering is off" : "only you can approve or merge" };
				return `- T-${t.id} "${oneLine(n.question, 100)}": ${v.easy ? `would answer "${v.answer}"` : `would leave it, ${v.why}`}`;
			}),
		];
		return lines.join("\n");
	}
}

export function report(board: Board, from: number, to: number, why: string, o: { awake: boolean; wanted: boolean }): string {
	const all = board.list();
	const touched = all.filter(t => t.updated >= from || board.eventsBetween(t.id, from, to).length);
	const done = touched.filter(t => t.status === "complete" || (t.status === "blocked" && t.wait_kind === "review"));
	const parked = board.waitingOnYou().filter(t => t.wait_kind !== "review" && t.wait_kind !== "start");
	const found = board.fromSweeps();
	const answered = board.answeredBetween(from, to);
	const removed = board.droppedBetween(from, to);
	const refused = board.allRefusals(from).filter(r => r.hard);
	const rest = all.filter(t => t.status === "queued" || t.status === "in progress" || (t.status === "blocked" && t.waiting_on !== "you"));
	const list = (rows: string[], none: string) => (rows.length ? rows.join("\n") : none);
	return `# Night of ${stamp(from).slice(0, 10)}

${done.length} ready for your review, ${parked.length} waiting on you, ${found.length ? `${found.length} new from sweeps, ` : ""}${answered.length} easy question${answered.length === 1 ? "" : "s"} answered, nothing approved. ${hhmm(from)} to ${hhmm(to)}, ended because ${why}. ${board.spentSince(from).toLocaleString("en-US")} tokens.${o.wanted && !o.awake ? "\n\nIt couldn't keep the computer awake." : ""}

## Got done
${list(done.map(t => `- **T-${t.id} ${t.title}** (${typeOf(t.kind).name}${t.conf ? `, ${t.conf} confidence` : ""}): ${oneLine(t.report ?? "no summary", 500)}${t.branch ? ` Branch ${t.branch}.` : ""}`), "Nothing finished.")}

## Waiting on you
${list(parked.map(t => {
		const needs = board.needs(t.id).filter(n => n.kind !== "start");
		return needs.length
			? needs.map(n => `- **T-${t.id} ${t.title}**, ${PRIORITIES[t.priority]}: ${oneLine(n.question, 400)}\n  Left for you because ${n.kind === "approval" ? "only you approve" : n.kind === "match" ? "only you say if two tasks are the same" : (board.meta<string>(`parked:${n.id}`) ?? "it came in at the end")}.`).join("\n")
			: `- **T-${t.id} ${t.title}**, ${PRIORITIES[t.priority]}: it got stuck. ${oneLine(t.report ?? "", 400)}`;
	}), "Nothing.")}
${found.length ? `\n## New from sweeps, for you to start or drop\n${found.map(t => `- **T-${t.id} ${t.title}** (${typeOf(t.kind).name}, ${PRIORITIES[t.priority]})${board.needs(t.id).find(n => n.kind === "start")?.why ? `: ${oneLine(board.needs(t.id).find(n => n.kind === "start")!.why, 300)}` : ""}`).join("\n")}\n` : ""}
## Questions answered for you
${list(answered.map(n => `- T-${n.task}: ${oneLine(n.question, 400)}\n  Answer: **${n.answer}**. Why it counted as easy: ${n.why}.`), "None.")}

## Questions the agents settled themselves
${list(removed.map(n => `- T-${n.task}: ${oneLine(n.question, 300)}\n  ${oneLine(n.answer, 400)}`), "None.")}

## Refused
${list(refused.map(r => `- ${r.task ? `T-${r.task}` : r.agent}: ${oneLine(r.what, 300)}, ${r.why}.`), "Nothing that would have reached further than the task.")}

## Still going
${list(rest.map(t => `- T-${t.id} ${t.title}: ${t.status}${t.waiting_on ? ` on ${t.waiting_on}` : ""}${t.stage ? `, ${stageLabel(t)}` : ""}`), "Nothing.")}
`;
}
