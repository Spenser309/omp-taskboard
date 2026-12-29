import type { Board } from "./board";
import type { Config } from "./config";
import { hhmm, nextClock, stamp } from "./clock";
import { Night } from "./night";
import { type Run, startCheck, startTask, sweep } from "./worker";

export interface Host {
	pi: any;
	ctx: any;
	board: Board;
	config: Config;
	log: (text: string) => void;
}
const TICK = 1500;

/** Starts and stops agents. Runs in your omp window; with several windows open, one of them holds the job. */
export class Scheduler {
	readonly #running = new Map<number, Run>();
	#timer: any;
	#sweep: { stop: boolean; done: Promise<void> } | undefined;
	#busy = false;
	#closed = false;
	readonly night: Night;
	constructor(
		readonly host: Host,
		private readonly tell: () => void,
	) {
		this.night = new Night(host, this);
		host.board.setMeta("refine-gap", host.config.refine.minGapMinutes);
	}
	get board() {
		return this.host.board;
	}
	get idle() {
		return !this.#running.size && !this.#sweep;
	}
	startedAt(id: number) {
		return this.#running.get(id)?.startedAt;
	}
	stop(id: number, why: string) {
		this.#running.get(id)?.stop(why);
	}
	halt(why: string) {
		for (const run of this.#running.values()) run.stop(why);
		if (this.#sweep) this.#sweep.stop = true;
	}
	start() {
		const { ctx } = this.host;
		this.#timer = (ctx.setInterval ?? setInterval).call(ctx, () => this.poke(), TICK);
		this.poke();
	}
	/** One round, now. Never two at once. */
	poke() {
		if (this.#busy || this.#closed) return;
		this.#busy = true;
		void (async () => {
			try {
				await this.#round();
			} catch (error) {
				this.host.log((error as Error).message);
			} finally {
				this.#busy = false;
			}
		})();
	}
	async #round() {
		const { board, host } = this;
		const { config } = host;
		this.tell();
		if (!board.lease()) return;
		board.recover(new Set(this.#running.keys()));
		await this.#watch();
		await this.night.round();
		const paused = board.meta<{ until: number }>("pause");
		if (paused && paused.until > Date.now()) return;
		if (paused) board.setMeta("pause", undefined);
		this.#maybeSweep();
		if (!config.work.autoStart && !this.night.on) return;
		while (this.#running.size < config.work.maxAtOnce) {
			if (!this.#startOne()) break;
		}
	}
	/** Running agents hear what you said, and stop when their task moved on without them or their time is up. */
	async #watch() {
		const { board } = this;
		for (const [id, run] of this.#running) {
			const t = board.get(id);
			const live = t && (t.status === "in progress" || t.passing || t.checking === 2);
			if (!live) run.stop("moved on");
			else if (Date.now() > run.deadline) run.stop("time");
			else if (t.checking !== 2 && board.db.query("SELECT 1 FROM inbox WHERE task = ? AND delivered IS NULL").get(id)) {
				const texts = board.takeInbox(id);
				try {
					await run.steer(texts.join("\n\n"));
				} catch {
					// Not up yet, or just gone: put it back for the next round or the next run.
					board.untake(id, texts);
				}
			}
		}
	}
	#startOne(): boolean {
		const { board, host } = this;
		const { config } = host;
		const others = [...this.#running.values()].map(r => r.task);
		// Highest priority first. At the same priority new work comes before another look at something that waits.
		const top = board.topQueued();
		let run: Run | undefined;
		const floor = top === undefined ? 0 : top + 1;
		const check = board.claimCheck(floor);
		const pass = check ? undefined : board.claimPass(config.refine.maxPerTaskPerDay, config.refine.maxWithoutYou, floor);
		if (check) run = startCheck(host, check);
		else if (pass) run = startTask(host, pass.task, others, { why: pass.why });
		else {
			const task = board.claim(config.work.maxRunsInARow);
			if (task) run = startTask(host, task, others);
		}
		if (!run) return false;
		const it = run;
		board.setMeta(`since:${it.task.id}`, it.startedAt);
		this.#running.set(it.task.id, it);
		void it.done
			.catch(error => host.log(`T-${it.task.id}: ${error.message}`))
			.finally(() => {
				if (this.#running.get(it.task.id) === it) this.#running.delete(it.task.id);
				board.setMeta(`since:${it.task.id}`, undefined);
				this.poke();
			});
		return true;
	}

	/** Due an hour after the last one, by the clock and not by a count, so a long break is made up with a single sweep. */
	#maybeSweep() {
		const { board, host } = this;
		const { config } = host;
		const every = config.sweep.everyMinutes * 60_000;
		const last = board.meta<number>("sweep-last") ?? 0;
		const asked = board.meta<{ dir: string; t: number }>("sweep-now");
		// The first one ever is yours to start, once you've seen what it may read.
		const due = every > 0 && last > 0 && Date.now() >= last + every;
		board.setMeta("sweep-next", every > 0 && last > 0 ? Math.max(Date.now(), last + every) : undefined);
		if (this.#sweep || (!asked && !due)) return;
		const state = { stop: false, done: Promise.resolve() };
		this.#sweep = state;
		const began = Date.now();
		board.setMeta("sweep-now", undefined);
		// Written first: a sweep that fails is tried again in an hour, not every second.
		board.setMeta("sweep-last", began);
		board.setMeta("sweep-running", began);
		const since = last ? new Date(last - 10 * 60_000).toLocaleString() : "three days ago";
		state.done = (async () => {
			let said: string;
			try {
				said = await sweep(host, asked?.dir ?? host.ctx.cwd, since, () => state.stop);
			} catch (error) {
				said = `didn't finish: ${(error as Error).message}`;
				// What it would have seen is still unseen.
				board.setMeta("sweep-gap", board.meta("sweep-gap") ?? last);
			}
			board.event(null, `Sweep ${said}`);
			board.setMeta("sweep-said", { t: began, said });
			board.setMeta("sweep-running", undefined);
			if (asked) host.ctx.ui?.notify?.(`Sweep: ${said}`, "info");
			this.#sweep = undefined;
		})();
	}

	async nightCommand(args: string, cwd: string): Promise<string> {
		const [word, ...rest] = args.split(/\s+/).filter(Boolean);
		if (!word || word === "start" || word === "until") {
			const at = /(\d{1,2}:\d{2})/.exec(args)?.[1] ?? this.host.config.night.stopAt;
			if (this.night.on) return `The night shift is on until ${hhmm(this.board.meta<{ stopAt: number }>("night")!.stopAt)}.`;
			if (!this.board.lease()) return "Another omp window runs the board. Start the night there, or close that one.";
			return this.night.start(nextClock(at).getTime());
		}
		if (word === "stop") return this.night.on ? this.night.end("you stopped it") : "The night shift isn't on.";
		if (word === "report") return this.night.lastReport();
		if (word === "check") return this.night.check(cwd);
		throw new Error(`I don't know "${[word, ...rest].join(" ")}". Use start, start until 06:30, stop, report or check.`);
	}
	/** omp gives a closing plugin two seconds. Whatever doesn't make it is picked up from the database next time. */
	async close() {
		this.#closed = true;
		clearInterval(this.#timer);
		const { board } = this;
		if (this.night.on) this.night.end("omp was closed");
		if (this.#sweep) this.#sweep.stop = true;
		for (const run of this.#running.values()) run.stop("closing");
		await Promise.race([Promise.allSettled([...this.#running.values()].map(r => r.done)), new Promise(r => setTimeout(r, 1500))]);
		if (board.lease()) {
			board.recover(new Set());
			board.setMeta("sweep-running", undefined);
			board.release();
		}
	}
}
export { stamp };
