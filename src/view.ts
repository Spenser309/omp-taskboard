import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Board, type Need, PRIORITIES, type Task } from "./board";
import { hhmm } from "./clock";
import { clean, readLog } from "./log";
import { kinds, readDraft, stageLabel, typeOf } from "./stages";

const C = { red: 31, green: 32, yellow: 33, blue: 34, magenta: 35, cyan: 36, gray: 90, bold: 1, inverse: 7 } as const;
const paint = (code: number, s: string) => `\x1b[${code}m${s}\x1b[0m`;
const width = (s: string) => Bun.stringWidth(s);
const fit = (s: string, w: number) => {
	if (width(s) <= w) return s + " ".repeat(Math.max(0, w - width(s)));
	let out = "";
	for (const ch of s) {
		if (width(out + ch) > w - 1) break;
		out += ch;
	}
	return `${out}…${" ".repeat(Math.max(0, w - width(out) - 1))}`;
};
export function wrap(text: string, w: number): string[] {
	const out: string[] = [];
	for (const para of text.split("\n")) {
		let line = "";
		for (let word of para.split(/( +)/)) {
			while (width(word) > w) {
				if (line) out.push(line);
				line = "";
				let head = "";
				for (const ch of word) {
					if (width(head + ch) > w) break;
					head += ch;
				}
				out.push(head);
				word = word.slice(head.length);
			}
			if (width(line + word) > w) {
				out.push(line.trimEnd());
				line = word.trim() ? word : "";
			} else line += word;
		}
		out.push(line.trimEnd());
	}
	return out;
}
const mark = (t: Task) => paint([C.gray, C.yellow, C.red][t.priority]!, "LMH"[t.priority]!);
const CONF = { high: C.green, medium: C.yellow, low: C.red } as const;
/** What the board does about a waiting task in the meantime. */
function meanwhile(board: Board, t: Task): string {
	if (t.passing) {
		const phase = board.meta<{ phase: string }>(`pair:${t.id}`)?.phase;
		return phase === "apart" ? "two agents on it, apart" : phase === "compare" ? "two agents compare notes" : "refining now";
	}
	if (t.checking === 2) return "a second look runs";
	if (t.next_try) return `tries again ${hhmm(t.next_try)}`;
	return "";
}
const joined = (...parts: (string | undefined | null | false)[]) => parts.filter(Boolean).join(", ");
const ago = (t: number) => {
	const m = Math.max(0, Math.round((Date.now() - t) / 60_000));
	return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
};
export const waitWord: Record<string, string> = { question: "a question", approval: "your approval", review: "your review", match: "same task or not?", problem: "it got stuck", other: "" };

export interface ViewHost {
	board: Board;
	/** Closes the view. Undefined in the sidebar's own pane until you quit it. */
	close: (said?: string) => void;
	/** Rows to fill. 0 = as many as the content needs. */
	height: () => number;
	/** Opens on one task's card and closes after you've dealt with it: that's /next. */
	next?: boolean;
	openFile?: (file: string) => void;
	dir: string;
}
type Input = { label: string; value: string; done: (text: string) => void };

/** The board, drawn as text rows. The sidebar pane, /board and /next all use this one view. Only keys pressed here approve anything. */
export class BoardView {
	#selected: number | undefined;
	#screen: "list" | "card" | "log" = "list";
	#back: "list" | "card" = "list";
	#scroll = 0;
	/** Lines below the visible part on the last draw. An approval opens only once you've seen the whole call. */
	#below = 0;
	#input: Input | undefined;
	/** The question on the screen. A key only ever answers that one. */
	#shown: number | undefined;
	#note = "";
	readonly #skipped = new Set<number>();
	constructor(private readonly host: ViewHost) {
		if (host.next) {
			this.#selected = host.board.waitingOnYou()[0]?.id;
			this.#screen = "card";
		}
	}

	#task(): Task | undefined {
		return this.#selected === undefined ? undefined : this.host.board.get(this.#selected);
	}
	#rows(): Task[] {
		const { board } = this.host;
		const mine = board.waitingOnYou();
		const ids = new Set(mine.map(t => t.id));
		return [...mine, ...board.list().filter(t => !ids.has(t.id))];
	}

	render(w: number): string[] {
		const h = this.host.height();
		w = Math.max(24, w);
		const body = this.#screen === "list" ? this.#list(w) : this.#screen === "card" ? this.#card(w) : this.#log(w);
		if (!h) {
			const all = this.#window(body, 40);
			return [...all, "", ...this.#foot(w)];
		}
		// The keys depend on whether there's more below, and the room depends on the keys.
		let foot = this.#foot(w);
		let room = 0;
		let shown: string[] = [];
		for (let i = 0; i < 3; i++) {
			room = Math.max(3, h - foot.length - 1);
			shown = this.#window(body, room);
			const next = this.#foot(w);
			const same = next.length === foot.length;
			foot = next;
			if (same) break;
		}
		return [...shown, ...Array(Math.max(0, room - shown.length)).fill(""), "", ...foot].slice(0, h);
	}
	#window(body: string[], room: number): string[] {
		const max = Math.max(0, body.length - room);
		this.#scroll = Math.min(Math.max(0, this.#scroll), max);
		this.#below = max - this.#scroll;
		return body.slice(this.#scroll, this.#scroll + room);
	}

	#list(w: number): string[] {
		const { board } = this.host;
		const mine = board.waitingOnYou();
		const ids = new Set(mine.map(t => t.id));
		const rest = board.list().filter(t => !ids.has(t.id));
		const today = new Date().setHours(0, 0, 0, 0);
		const complete = rest.filter(t => t.status === "complete" && t.updated >= today);
		const rows = this.#rows();
		if (!rows.some(t => t.id === this.#selected)) this.#selected = rows[0]?.id;
		const open = mine.length + rest.filter(t => t.status !== "complete").length;
		const out = [`${paint(C.bold, "TASKS")}${`${open} open`.padStart(Math.max(1, w - 5))}`];
		let at = 0;
		const section = (name: string, color: number, tasks: Task[], extra?: (t: Task) => string | undefined, max = 1000) => {
			if (!tasks.length) return;
			out.push("", `${paint(color, paint(C.bold, name))}${paint(color, "")}  ${paint(C.gray, String(tasks.length))}`);
			for (const t of tasks.slice(0, max)) {
				const chosen = t.id === this.#selected;
				if (chosen) at = out.length;
				const id = `T-${t.id}`;
				const text = `${fit(id, Math.max(5, id.length + 1))}${fit(typeOf(t.kind).short, 8)}`;
				const title = fit(clean(t.title), Math.max(4, w - 2 - width(text)));
				out.push(chosen ? paint(C.inverse, `${"LMH"[t.priority]} ${text}${title}`.replace(/ +$/, s => "\u00a0".repeat(s.length))) : `${mark(t)} ${paint(C.blue, text.slice(0, 5))}${paint(C.gray, text.slice(5))}${title}`);
				const more = extra?.(t);
				if (more) out.push(paint(C.gray, fit(`       ${more}`, w)));
			}
			if (tasks.length > max) out.push(paint(C.gray, `  and ${tasks.length - max} more`));
		};
		section("BLOCKED ON YOU", C.red, mine, t =>
			joined(t.status === "in progress" ? `asks you, still at ${stageLabel(t)}` : waitWord[t.wait_kind ?? ""], t.conf && `${t.conf} confidence`, meanwhile(board, t)));
		section("IN PROGRESS", C.yellow, rest.filter(t => t.status === "in progress"), t => `${stageLabel(t)}, ${ago(board.meta<number>(`since:${t.id}`) ?? t.updated)}`);
		section("BLOCKED ON OTHERS", C.magenta, rest.filter(t => t.status === "blocked"), t => joined(`waits on ${clean(t.waiting_on ?? "")}`, meanwhile(board, t)));
		section("QUEUED", C.blue, rest.filter(t => t.status === "queued"), t => (t.stage ? `picks up at ${stageLabel(t)}` : undefined));
		section("COMPLETE TODAY", C.green, complete, undefined, 5);
		if (!rows.length) out.push("", paint(C.gray, "Nothing yet. Tell omp what you"), paint(C.gray, "need, or press n to add a task."));
		// Keep the chosen row in sight.
		const room = (this.host.height() || 44) - 5;
		if (at < this.#scroll) this.#scroll = Math.max(0, at - 2);
		else if (at >= this.#scroll + room) this.#scroll = at - room + 2;
		return out;
	}

	#need(t: Task): Need | undefined {
		return this.host.board.needs(t.id)[0];
	}
	#card(w: number): string[] {
		const { board } = this.host;
		const t = this.#task();
		if (!t) return [this.host.next ? "Nothing is waiting on you." : "That task is gone."];
		const waiting = board.waitingOnYou();
		const place = waiting.findIndex(x => x.id === t.id);
		const state = place >= 0 ? `blocked on you, ${this.host.next ? Math.min(this.#skipped.size + 1, waiting.length) : place + 1} of ${waiting.length}` : t.merged_into ? `merged into T-${t.merged_into}` : t.status === "blocked" ? `blocked on ${clean(t.waiting_on ?? "")}` : t.status;
		const out = [
			`${paint(C.blue, `T-${t.id}`)}  ${paint(C.gray, typeOf(t.kind).name)}  ${paint([C.gray, C.yellow, C.red][t.priority]!, PRIORITIES[t.priority]!)}   ${paint(C.gray, state)}`,
			...wrap(clean(t.title), w).map(l => paint(C.bold, l)),
			...(t.status === "complete" ? [] : wrap(joined(`Stage ${stageLabel(t)}`, meanwhile(board, t)), w).map(l => paint(C.gray, l))),
			"",
		];
		const need = this.#need(t);
		this.#shown = need?.id;
		if (t.report) out.push(...wrap(clean(t.report), w), "");
		if (need) {
			const more = board.needs(t.id).length - 1;
			if (need.kind === "approval") {
				out.push(...wrap("The agent wants to do this once, exactly as shown:", w), "", paint(C.yellow, clean(need.tool ?? "")));
				out.push(...wrap(clean(JSON.stringify(JSON.parse(need.input ?? "{}"), null, 2).replace(/\\n/g, "\n")), w));
			} else out.push(...wrap(clean(need.question), w).map(l => paint(C.bold, l)));
			for (let q = need.parent ? board.question(need.parent) : undefined, i = 0; q && i < 3; q = q.parent ? board.question(q.parent) : undefined, i++) out.push(...wrap(`Came from: ${clean(q.question)}`, w).map(l => paint(C.gray, l)));
			if (need.version > 1) out.push(paint(C.gray, `Version ${need.version}, the earlier ones are in the log`));
			if (need.why) out.push("", ...wrap(clean(need.why), w).map(l => paint(C.gray, l)));
			out.push("");
			need.options.forEach((o, i) => {
				const lines = [...wrap(clean(o.label) + (o.recommended ? "  (agent's pick)" : ""), w - 5), ...(o.detail ? wrap(clean(o.detail), w - 5) : [])];
				out.push(`  ${paint(C.yellow, String(i + 1))}  ${lines[0]}`, ...lines.slice(1).map(l => `     ${l}`));
			});
			if (need.draft) out.push("", ...wrap(`Draft on the agent's pick: ${clean(need.draft)}`, w).map(l => paint(C.gray, l)));
			if (more > 0) out.push("", paint(C.gray, `${more} more after this one`));
		} else if (t.wait_kind === "review") out.push(...wrap("Ready for your review.", w).map(l => paint(C.bold, l)));
		if (t.conf) out.push("", paint(CONF[t.conf], `Confidence: ${t.conf}`), ...wrap(clean(t.conf_note ?? ""), w).map(l => paint(C.gray, l)));
		const research = board.research(t.id);
		if (research.length) out.push("", paint(C.gray, "The agents also chase:"), ...research.flatMap(q => wrap(`- ${clean(q.question)}`, w)).map(l => paint(C.gray, l)));
		const gone = board.dropped(t.id)[0];
		if (gone) out.push("", ...wrap(`Removed by the agents: ${clean(gone.question)} ${clean(gone.answer ?? "")}`, w).map(l => paint(C.gray, l)));
		if (t.branch) out.push("", ...wrap(`Branch: ${t.branch}`, w).map(l => paint(C.gray, l)));
		if (t.source_ref) out.push(...wrap(`From: ${clean(t.source_ref)}`, w).map(l => paint(C.gray, l)));
		const merged = board.mergedInto(t.id);
		if (merged.length) out.push(...wrap(`Merged in, with their logs: ${merged.map(m => `T-${m.id}`).join(", ")}`, w).map(l => paint(C.gray, l)));
		const card = out.filter((l, i) => l || out[i - 1]);
		const draft = !need && t.wait_kind === "review" ? readDraft(t.kind, path.join(board.home, "files", `T${t.id}`)) : undefined;
		if (draft) {
			const rule = (s: string) => paint(C.gray, `── ${s} `.padEnd(w, "─"));
			card.push("", rule(fit(clean(draft.name), Math.min(w - 5, width(clean(draft.name))))), ...wrap(clean(draft.text.replace(/\r\n?/g, "\n")).trim(), w), rule(draft.cut ? "cut here, o opens it" : "end"));
		}
		return card;
	}
	#log(w: number): string[] {
		const { board } = this.host;
		const t = this.#task();
		if (!t) return ["That task is gone."];
		const out: string[] = [];
		const color = { agent: 0, tool: C.cyan, result: C.gray, error: C.red, "to agent": C.magenta } as const;
		for (const one of [...board.mergedInto(t.id), t]) {
			out.push(paint(C.bold, fit(`Log of T-${one.id} ${clean(one.title)}`, w)));
			for (const e of board.events(one.id)) out.push(...wrap(`${hhmm(e.t)} ${clean(e.text)}`, w).map(l => paint(C.gray, l)));
			out.push("");
			for (const line of readLog(one.session_file)) {
				const label = line.who === "agent" ? "" : `${line.who}: `;
				out.push(...wrap(label + line.text, w).map(l => (color[line.who] ? paint(color[line.who], l) : l)), "");
			}
		}
		return out;
	}

	#foot(w: number): string[] {
		const keys = (list: string) =>
			// A key and its word stay together.
			wrap(list.trim().split(/ {2,}/).map(k => k.replaceAll(" ", "\u00a0")).join("  "), w).map(l => l.replaceAll("\u00a0", " ").replace(/(^| {2})(\S+)/g, (_, a, k) => `${a}${paint(C.yellow, k)}`));
		if (this.#input) return [...wrap(`${this.#input.label}`, w).map(l => paint(C.bold, l)), ...wrap(`> ${clean(this.#input.value)}█`, w), paint(C.gray, "enter sends, esc cancels")];
		const out = this.#note ? wrap(this.#note, w).map(l => paint(C.green, l)) : [];
		const more = this.#below > 0 ? [paint(C.gray, `↓ ${this.#below} more line${this.#below === 1 ? "" : "s"}, space for the next page`)] : [];
		if (this.#screen === "log") return [...out, ...more, ...keys("↑↓ scroll  g top  d direct  esc back")];
		if (this.#screen === "list") {
			const night = this.host.board.meta<{ stopAt: number }>("night");
			const swept = this.host.board.meta<number>("sweep-next");
			const status = [swept ? `sweep ${hhmm(swept)}` : "", night ? `night shift until ${hhmm(night.stopAt)}` : ""].filter(Boolean).join(" | ");
			return [...out, ...more, ...keys("enter open  l log  d direct  p priority  x split  m merge  n new  c complete  q close"), ...(status ? [paint(C.magenta, fit(status, w))] : [])];
		}
		const t = this.#task();
		const need = t && this.#need(t);
		const act =
			!t ? "" : need?.kind === "approval" ? (this.#below > 0 ? "↓ read to the end to decide  n refuse  " : "y approve once  n refuse  ") : need ? `${need.options.length ? `1-${need.options.length} choose  ` : ""}${need.kind === "question" ? "t type an answer  " : ""}` : t.wait_kind === "review" ? "c complete  d send back  " : t.status === "blocked" ? "d direct  r run again  c complete  " : "d direct  ";
		return [...out, ...more, ...keys(`${act}o open files  l log  ${t && this.host.board.dropped(t.id).length ? "b bring back  " : ""}${this.host.next ? "s skip  " : ""}esc ${this.host.next ? "close" : "back"}`)];
	}

	#ask(label: string, done: (text: string) => void, value = "") {
		this.#input = { label, value, done };
	}
	/** After you've dealt with a task: /next closes, the board stays. */
	#dealt(said: string) {
		const left = this.host.board.waitingOnYou().length;
		if (this.host.next && !(this.#task() && this.#need(this.#task()!))) return this.host.close(`${said} ${left ? `${left} still wait${left === 1 ? "s" : ""} on you.` : "Nothing else waits on you."}`);
		this.#note = said;
		this.#scroll = 0;
	}
	#guard(fn: () => void) {
		try {
			fn();
		} catch (error) {
			this.#note = (error as Error).message;
		}
	}

	/** One key or paste, as the terminal sends it. */
	handleInput(data: string): void {
		this.#guard(() => (this.#input ? this.#type(data) : this.#key(data)));
	}
	#type(data: string) {
		const input = this.#input!;
		if (data === "\x1b") this.#input = undefined;
		else if (data === "\r" || data === "\n") {
			this.#input = undefined;
			if (input.value.trim()) input.done(input.value.trim());
		} else if (data === "\x7f" || data === "\b") input.value = [...input.value].slice(0, -1).join("");
		else if (data === "\x15") input.value = "";
		else input.value += clean(data.replace(/^\x1b\[200~|\x1b\[201~$/g, "").replace(/[\r\n]+/g, " "));
	}
	#key(key: string) {
		const { board } = this.host;
		this.#note = "";
		const t = this.#task();
		const step = key === "\x1b[A" || key === "k" ? -1 : key === "\x1b[B" || key === "j" ? 1 : key === "\x1b[5~" ? -15 : key === "\x1b[6~" || key === " " ? 15 : 0;
		if (key === "\x1b" || key === "q") {
			if (this.#screen === "log") this.#screen = this.#back;
			else if (this.#screen === "card" && !this.host.next && key !== "q") this.#screen = "list";
			else return this.host.close();
			this.#scroll = 0;
			return;
		}
		if (step) {
			if (this.#screen !== "list") this.#scroll += step;
			else {
				const rows = this.#visible();
				const i = rows.findIndex(r => r.id === this.#selected);
				this.#selected = rows[Math.min(rows.length - 1, Math.max(0, i + step))]?.id;
			}
			return;
		}
		if (key === "n" && this.#screen === "list") {
			return this.#ask(`New task. Start with its kind if you like (${kinds().join(", ")}) and low or high:`, text => {
				const added = board.add({ ...parseTask(text), dir: this.host.dir });
				this.#selected = added.id;
				this.#note = said(added);
			});
		}
		if (!t) return;
		if (key === "l") {
			this.#back = this.#screen === "log" ? this.#back : this.#screen;
			this.#screen = "log";
			this.#scroll = 1e9;
			return;
		}
		if (this.#screen === "log" && key === "g") return void (this.#scroll = 0);
		if (key === "d") {
			return this.#ask(`Tell T-${t.id}'s agent:`, text => {
				board.message(t.id, `From the user: ${text}`);
				this.#dealt(`Passed on to T-${t.id}.`);
			});
		}
		if (this.#screen === "log") return;
		if (key === "\r" && this.#screen === "list") {
			this.#screen = "card";
			this.#scroll = 0;
			return;
		}
		if (key === "p") {
			board.set(t.id, { priority: (t.priority + 1) % 3 });
			this.#note = `T-${t.id} is ${PRIORITIES[(t.priority + 1) % 3]} now.`;
			return;
		}
		if (key === "c" && t.status !== "complete") {
			board.complete(t.id);
			return this.#dealt(`T-${t.id} is complete.`);
		}
		if (key === "x") {
			return this.#ask(`Split T-${t.id}. Titles of the parts, with ; between them. The first stays with its agent:`, text => {
				const parts = text.split(";").map(p => p.trim()).filter(Boolean).map(p => ({ title: p }));
				const ids = board.split(t.id, parts);
				this.#note = `Split into ${ids.map(i => `T-${i}`).join(", ")}.`;
			}, `${t.title}; `);
		}
		if (key === "m") {
			return this.#ask(`Merge T-${t.id} into which task? Its number:`, text => {
				const into = Number(/^T?-?(\d+)$/i.exec(text)?.[1]);
				if (!into) throw new Error("That isn't a task number");
				board.merge(t.id, into);
				this.#selected = into;
				this.#dealt(`T-${t.id} is part of T-${into} now.`);
			});
		}
		if (key === "o") {
			const folder = path.join(board.home, "files", `T${t.id}`);
			const files = fs.existsSync(folder) ? fs.readdirSync(folder) : [];
			const target = files.length === 1 ? path.join(folder, files[0]!) : files.length ? folder : (t.workdir ?? "");
			if (!target || !fs.existsSync(target)) throw new Error("There are no files yet");
			this.host.openFile ? this.host.openFile(target) : openInOs(target);
			this.#note = `Opened ${target}`;
			return;
		}
		if (this.#screen !== "card") return;
		if (key === "s" && this.host.next) {
			board.db.query("UPDATE tasks SET snoozed = ? WHERE id = ?").run(Date.now(), t.id);
			// On to one you haven't seen in this round, also when it's of a lower priority.
			this.#skipped.add(t.id);
			this.#selected = board.waitingOnYou().find(x => !this.#skipped.has(x.id))?.id;
			this.#scroll = 0;
			if (this.#selected === undefined) this.host.close("That's everything that waits on you.");
			return;
		}
		if (key === "r" && t.status === "blocked" && !this.#need(t)) {
			board.requeue(t.id);
			return this.#dealt(`T-${t.id} is queued again.`);
		}
		if (key === "b") {
			const gone = board.dropped(t.id)[0];
			if (!gone) return;
			board.bringBack(gone.id);
			this.#note = "It's open again, and yours to answer.";
			return;
		}
		const need = this.#need(t);
		if (!need) return;
		if (need.id !== this.#shown) throw new Error("The question just changed. Have a look first.");
		if (need.kind === "approval") {
			if (key === "y") {
				if (this.#below > 0) throw new Error("Read to the end first");
				board.resolve(need.id, "approved", "you", "approved");
				return this.#dealt(`Approved once for T-${t.id}.`);
			}
			if (key === "n") {
				return this.#ask("Why not? The agent is told (one word is fine):", text => {
					board.resolve(need.id, text, "you", "denied");
					this.#dealt(`Refused for T-${t.id}.`);
				}, "no");
			}
			return;
		}
		const pick = /^[1-9]$/.test(key) ? need.options[Number(key) - 1] : undefined;
		if (need.kind === "match") {
			if (!pick) return;
			board.settleMatch(need.id, key === "1");
			if (key === "1") this.#selected = need.other ?? undefined;
			return this.#dealt(key === "1" ? `Merged into T-${need.other}.` : `Kept T-${t.id} as its own task.`);
		}
		if (pick) {
			board.resolve(need.id, pick.label, "you");
			return this.#dealt(`T-${t.id} has your answer.`);
		}
		if (key === "t") {
			return this.#ask("Your answer:", text => {
				board.resolve(need.id, text, "you");
				this.#dealt(`T-${t.id} has your answer.`);
			});
		}
	}
	/** Tasks in the order the list draws them. */
	#visible(): Task[] {
		const { board } = this.host;
		const mine = board.waitingOnYou();
		const ids = new Set(mine.map(t => t.id));
		const rest = board.list().filter(t => !ids.has(t.id));
		const today = new Date().setHours(0, 0, 0, 0);
		const of = (s: string) => rest.filter(t => t.status === s);
		return [...mine, ...of("in progress"), ...of("blocked"), ...of("queued"), ...of("complete").filter(t => t.updated >= today).slice(0, 5)];
	}
}

function openInOs(target: string) {
	const child = spawn(process.platform === "darwin" ? "/usr/bin/open" : "xdg-open", [target], { stdio: "ignore", detached: true });
	child.on("error", () => {});
	child.unref();
}
/** "high pr Fix the login bug" → kind, priority and title. Words that are neither start the title. */
export function parseTask(text: string): { title: string; kind: string; priority: string } {
	let kind = "other";
	let priority = "medium";
	let rest = text.trim();
	for (;;) {
		const m = /^(\S+)\s+(.+)$/s.exec(rest);
		if (!m) break;
		const word = m[1]!.toLowerCase().replace(/:$/, "");
		if ((PRIORITIES as readonly string[]).includes(word) && priority === "medium") priority = word;
		else if (kinds().includes(word) && kind === "other") kind = word;
		else break;
		rest = m[2]!;
	}
	return { title: rest, kind, priority };
}
export const said = (a: { added: string; id: number; match?: number }) =>
	a.added === "new" ? `Added T-${a.id}.` : a.added === "same" ? `That's T-${a.id} already, so I added it there.` : `Added T-${a.id}. It looks like T-${a.match}, so it waits for you to say if it's the same.`;
