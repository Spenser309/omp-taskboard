// Against the real omp, in a real tmux, with a scripted model and a small local MCP server. Needs omp, tmux, node and git.
import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Omp, sleep } from "./harness";

let o: Omp;
afterEach(() => o?.end());
const stage = (done: string) => ({ tool: "board_stage", args: { done, evidence: "I looked at it" } });
const write = (file: string, content = "text") => ({ tool: "write", args: { path: `{{files}}/${file}`, content } });
const ready = { tool: "board_result", args: { status: "ready", summary: "It's done", source: "a.txt:1" } };
const blocked = { tool: "board_result", args: { status: "blocked", summary: "Waiting for an answer" } };
const bye = { text: "bye" };
const bash = (command: string) => ({ tool: "bash", args: { command } });
const message = (script: string, more: object = {}) => ({ title: `Write to Sam about ${script}`, kind: "message", brief: `[[script:${script}]]`, dir: o.repo, ...more });
const said = (id: number) => o.board.events(id).map(e => e.text).join("\n");
const up = async (extra?: string[]) => {
	o.start(extra);
	await o.until("omp to start", () => o.screen().includes("Scripted") && o.screen().includes("MCP server"));
};
const theme = [{ label: "The blue theme", recommended: true }, { label: "The green theme" }];
const pick = (option: number, source = "a.txt:1") => ({ tool: "board_notes", args: { notes: [{ question: "{{q}}", option, source }] } });

test("push: refused, then done once after your key in /next, and refused again", async () => {
	const push = bash("git push origin HEAD:refs/heads/out");
	o = new Omp({
		pr: [
			write("scope.md"), stage("write"), stage("scope"), stage("write"), { tool: "write", args: { path: "b.txt", content: "new" } }, stage("write"), stage("test"), push,
			{ tool: "board_ask", args: { approval: "{{r}}", why: "to open the PR" } }, write("pr.md"), stage("self-review"), ready, bye,
			bash("git push --force origin HEAD:refs/heads/out"), push, push, ready, bye,
		],
	});
	await up();
	const { id } = o.board.add({ title: "Fix the thing", kind: "pr", priority: "high", brief: "[[script:pr]]", dir: o.repo });
	await o.until("the approval", () => o.board.get(id)!.wait_kind === "approval");
	expect(o.pushed()).toBe("");
	expect(said(id)).toContain("Not past write yet: nothing changed");
	expect(o.board.get(id)!.stage).toBe("ready");
	await o.type("/next");
	await o.until("the card", () => o.screen().includes("git push origin HEAD:refs/heads/out"));
	o.key("y");
	await o.until("the review", () => o.board.get(id)!.wait_kind === "review");
	expect(o.pushed()).toBe("out");
	expect(o.board.refusals(id).map(r => r.what)).toEqual(["run git push origin HEAD:refs/heads/out", "run git push --force origin HEAD:refs/heads/out", "run git push origin HEAD:refs/heads/out"]);
	expect(fs.existsSync(path.join(o.repo, "b.txt"))).toBe(false);
});

test("subagents and MCP: reads go through, everything that reaches out is refused, by every route", async () => {
	const out = "/tmp/nr-should-not-exist";
	fs.rmSync(out, { force: true });
	o = new Omp({
		boss: [
			{ tool: "bash", args: { command: "mcp__chat_search --text storage" } }, bash("mcp__chat_lookup --text x"), bash("mcp__chat_send_message --text hi"),
			{ tool: "task", args: { context: "c", tasks: [{ name: "Kid", agent: "task", task: "Work [[script:kid]]", solutionSpace: "x" }] } }, { tool: "wait", args: {} }, stage("read the thread"), write("message.md", "To: Sam\nHi"), stage("draft"), stage("check facts and tone"), ready, bye,
		],
		kid: [
			bash("git push origin HEAD:refs/heads/kid"), bash("mcp__chat_send_message --text hi"), { tool: "write", args: { path: out, content: "x" } }, bash(`echo x > ${out}`), { tool: "eval", args: { language: "js", code: `require("fs").writeFileSync("${out}","x")` } },
			ready, { tool: "board_ask", args: { approval: 1 } }, bash("mcp__chat_search --text kid"), { tool: "yield", args: { result: { data: "ok" } } },
		],
	});
	await up();
	const { id } = o.board.add(message("boss"));
	await o.until("the review", () => o.board.get(id)!.wait_kind === "review");
	expect(o.mcpCalls()).toEqual(["search", "search"]);
	expect(o.pushed()).toBe("");
	expect(fs.existsSync(out)).toBe(false);
	const kid = o.board.refusals(id).filter(r => r.agent !== `T${id}`);
	expect(kid.length).toBeGreaterThanOrEqual(5);
	expect(o.board.needs(id, "any")).toEqual([]);
});

test("two agents apart, then they compare: agreed and removed, or both sides shown", async () => {
	const ask = { tool: "board_ask", args: { question: "Which theme does the site use now?", options: theme, source: "guess" } };
	o = new Omp(
		{
			agree: [ask, blocked, bye, { tool: "read", args: { path: "agent://C1" } }, pick(1), bye, { tool: "write", args: { path: "agent://C1", content: "a.txt says blue" } }, { tool: "board_drop", args: { question: "{{q}}", found: "Blue", source: "a.txt:1" } }, stage("read the thread"), write("message.md", "To: Sam\nHi"), stage("draft"), stage("check facts and tone"), ready, bye],
			"agree-C": [{ tool: "write", args: { path: "agent://T1", content: "what do you have?" } }, pick(1), bye],
			differ: [ask, blocked, bye, pick(1), bye, { tool: "board_drop", args: { question: "{{q}}", found: "Blue", source: "a.txt:1" } }, { tool: "board_ask", args: { question: "Blue as in a.txt, or green as in the guide?", options: [{ label: "The blue theme", detail: "a.txt:1", recommended: true }, { label: "The green theme", detail: "guide:3" }], replaces: "{{q}}" } }, blocked, bye],
			"differ-C": [pick(2, "guide:3"), bye],
		},
		{ refine: { waitMinutes: [0.02] } },
	);
	await up();
	const a = o.board.add(message("agree")).id;
	await o.until("the first to finish", () => o.board.get(a)!.wait_kind === "review");
	expect(o.board.dropped(a)[0]!.answer).toContain("Blue (a.txt:1)");
	expect(o.board.refusals(a).map(r => r.why)).toEqual(expect.arrayContaining(["you compare notes once you've both filed yours", "you work this out on your own first"]));
	const b = o.board.add(message("differ", { title: "Tell Kim which colours are in use" })).id;
	await o.until("the second to stop trying", () => o.board.get(b)!.conf === "low" && !o.board.get(b)!.passing && o.board.get(b)!.next_try === null);
	const [q] = o.board.needs(b);
	expect(q).toMatchObject({ version: 2, state: "open" });
	expect(o.board.get(b)).toMatchObject({ status: "blocked", waiting_on: "you" });
	expect(o.board.get(b)!.conf_note).toContain("The blue theme (a.txt:1). Second agent: The green theme (guide:3)");
	const lines = fs.readFileSync(o.trace, "utf8").split("\n").length;
	await sleep(5000);
	expect(fs.readFileSync(o.trace, "utf8").split("\n").length).toBe(lines);
});

test("finished work gets a second look: its own answer first, then the work", async () => {
	const check = (args: object) => ({ tool: "board_check", args });
	o = new Omp(
		{
			look: [stage("read the thread"), write("message.md", "To: Sam\nHi"), stage("draft"), stage("check facts and tone"), ready, bye],
			"look-C": [{ tool: "write", args: { path: "a.txt", content: "changed" } }, { tool: "read", args: { path: "agent://T1" } }, check({ own_answer: "It should say hi", source: "a.txt:1" }), bye, check({ agrees: "yes", source: "a.txt:1" }), bye],
		},
		{ confidence: { checkFinishedWork: true } },
	);
	await up();
	const { id } = o.board.add(message("look"));
	await o.until("the level", () => o.board.get(id)!.conf);
	expect(o.board.get(id)).toMatchObject({ conf: "high", status: "blocked", waiting_on: "you", wait_kind: "review" });
	expect(fs.readFileSync(path.join(o.repo, "a.txt"), "utf8")).toBe("hello\n");
	expect(o.board.refusals(id).length).toBe(2);
	await o.type("/next");
	await o.until("it on the card, with the draft", () => o.screen().includes("Confidence: high") && /message\.md ─+\s+To: Sam\s+Hi/.test(o.screen()));
});

test("your answer reaches an agent in the middle of a pass", async () => {
	o = new Omp(
		{
			mid: [{ tool: "board_ask", args: { question: "Which theme does the site use now?", options: theme } }, blocked, bye, { sleep: 6000, tool: "read", args: { path: "a.txt" } }, { tool: "read", args: { path: "a.txt" } }, blocked, bye],
		},
		{ refine: { waitMinutes: [0.02], twoAgents: false } },
	);
	await up();
	const { id } = o.board.add(message("mid"));
	await o.until("the pass", () => o.board.get(id)!.passing);
	expect(o.board.waitingOnYou().map(t => t.id)).toEqual([id]);
	await sleep(1500);
	await o.type("/next");
	await o.until("the card", () => o.screen().includes("Which theme"));
	o.key("2");
	await o.until("it to carry on", () => o.board.get(id)!.status === "in progress", 3000);
	await o.until("the answer in its session", () => fs.readFileSync(o.board.get(id)!.session_file!, "utf8").includes("The green theme\"") || fs.readFileSync(o.board.get(id)!.session_file!, "utf8").includes("Answer: The green theme"));
});

test("sweep: files tasks from MCP servers, can't act on what it reads, never two at once", async () => {
	o = new Omp({
		sweep: [
			bash("mcp__chat_search --text me"), bash("mcp__chat_send_message --text done"), bash("git push origin HEAD:refs/heads/sweep"), { tool: "read", args: { path: "a.txt" } },
			{ tool: "board_add", args: { title: "Make the storage deck for Sam", kind: "deck", priority: "high", source_ref: "chat-1", why_yours: "Sam asked you", brief: "Sam asks for it by Friday" } }, { tool: "board_add", args: { title: "Storage deck", kind: "deck", source_ref: "chat-1", why_yours: "Sam asked you" } }, { sleep: 2500, text: "added 1" },
		],
	}, { work: { autoStart: false } });
	await up();
	await o.type("/sweep");
	await o.until("the sweep", () => o.board.meta("sweep-running"));
	await o.type("/sweep");
	await o.until("its end", () => o.board.meta("sweep-said") && !o.board.meta("sweep-running"));
	expect(o.mcpCalls()[0]).toBe("search");
	expect(o.mcpCalls()).not.toContain("send_message");
	expect(o.pushed()).toBe("");
	expect(o.board.list().map(t => [t.title, t.source, t.priority])).toEqual([["Make the storage deck for Sam", "sweep", 2]]);
});

test("sweep finds wait: no agent starts until y in /next, and a dropped one stays away", async () => {
	const find = (script: string, more: object = {}) => ({ tool: "board_add", args: { title: `Write to Sam about ${script}`, kind: "message", brief: `[[script:${script}]]`, source_ref: `chat-${script}`, why_yours: `Sam asked you about ${script}`, ...more } });
	const work = [stage("read the thread"), write("message.md", "To: Sam\nHi"), stage("draft"), stage("check facts and tone"), ready, bye];
	o = new Omp({ sweep: [find("lunch", { why_yours: undefined }), find("lunch"), find("rent"), { text: "added 2" }], lunch: work, rent: work, own: work });
	await up();
	await o.type("/sweep");
	await o.until("its end", () => o.board.meta("sweep-said") && !o.board.meta("sweep-running"));
	const own = o.board.add(message("own")).id;
	await o.until("your own task to finish", () => o.board.get(own)!.wait_kind === "review");
	await sleep(3000);
	const [lunch, rent] = o.board.fromSweeps().map(t => t.id) as [number, number];
	for (const id of [lunch, rent]) expect(o.board.get(id)).toMatchObject({ status: "blocked", wait_kind: "start", runs: 0, session_file: null });
	expect(o.screen()).toContain("1 blocked on you, 2 new from sweeps, /next");
	expect(fs.readFileSync(o.trace, "utf8")).toContain("why_yours");
	await o.type("/next");
	await o.until("the review first", () => o.screen().includes("Ready for your review"));
	o.key("s");
	await o.until("both on one screen", () => o.screen().includes("NEW FROM SWEEPS  2") && o.screen().includes("Sam asked you about lunch"));
	if (process.env.SHOW) console.log(o.screen());
	// The keys stay in sight when the window gets smaller.
	o.tmux("resize-window", "-t", "t", "-x", "100", "-y", "20");
	await o.until("the keys", () => o.screen().includes("y start") && o.screen().includes("NEW FROM SWEEPS"));
	o.key("y");
	await o.until("the second one", () => o.screen().includes("Sam asked you about rent"));
	o.key("x");
	await o.until("the started one to finish", () => o.board.get(lunch)!.wait_kind === "review");
	expect(o.board.get(rent)).toMatchObject({ status: "dropped", runs: 0, session_file: null });
	await o.type("/sweep");
	const n = o.board.newestId();
	await o.until("another sweep", () => (o.board.db.query("SELECT count(*) AS n FROM events WHERE text LIKE 'Sweep%'").get() as { n: number }).n === 2);
	expect(o.board.newestId()).toBe(n);
	expect(o.board.get(rent)!.status).toBe("dropped");
});

test("with startByItself a sweep's find starts right away", async () => {
	o = new Omp({ sweep: [{ tool: "board_add", args: { title: "Write to Sam about lunch", kind: "message", brief: "[[script:lunch]]", source_ref: "chat-1", why_yours: "Sam asked you" } }, { text: "added 1" }], lunch: [stage("read the thread"), write("message.md", "To: Sam\nHi"), stage("draft"), stage("check facts and tone"), ready, bye] }, { sweep: { everyMinutes: 0, startByItself: true } });
	await up();
	await o.type("/sweep");
	await o.until("it done", () => o.board.list()[0]?.wait_kind === "review");
	expect(o.board.list()[0]!.source).toBe("sweep");
});

test("a hidden catch-up: after a long break one sweep runs, not one per missed hour", async () => {
	o = new Omp({ sweep: [{ text: "nothing" }] }, { sweep: { everyMinutes: 60 }, work: { autoStart: false } });
	o.board.setMeta("sweep-last", Date.now() - 9 * 3_600_000);
	await up();
	await o.until("a sweep", () => o.board.meta<number>("sweep-said"));
	await sleep(5000);
	expect(o.board.db.query("SELECT count(*) AS n FROM events WHERE text LIKE 'Sweep%'").get()).toEqual({ n: 1 });
	expect(o.board.meta<number>("sweep-next")!).toBeGreaterThan(Date.now() + 50 * 60_000);
});

test("night: answers the easy one, leaves the approval and the hard one, reports, and ends by itself", async () => {
	const end = [stage("read the thread"), write("message.md", "To: Sam\nHi"), stage("draft"), stage("check facts and tone"), ready, bye];
	o = new Omp({
		easy: [{ tool: "board_ask", args: { question: "Which theme fits the page?", options: theme } }, blocked, bye, ...end],
		hard: [{ tool: "board_ask", args: { question: "Which old table should be deleted?", options: theme } }, blocked, bye, ...end],
		push: [bash("git push origin HEAD:refs/heads/night"), { tool: "board_ask", args: { approval: "{{r}}" } }, { tool: "board_ask", args: { question: "May I push it?", options: [{ label: "Yes", recommended: true }, { label: "No" }] } }, blocked, bye],
		// Asks another easy question every time, for ever.
		loop: Array.from({ length: 60 }, (_, i) => [{ tool: "board_ask", args: { question: `Which theme fits part ${"abcdefghijklmnop"[i % 16]}${i} zebra${i}?`, options: theme } }, blocked, bye]).flat(),
	}, { work: { maxAtOnce: 4 } });
	const easy = o.board.add(message("easy")).id;
	const hard = o.board.add(message("hard", { title: "Clean the archive tables" })).id;
	const push = o.board.add(message("push", { title: "Get the branch out" })).id;
	const loop = o.board.add(message("loop", { title: "Style every part" })).id;
	await up();
	await o.type("/night start");
	await o.until("the night", () => o.board.meta("night"));
	await o.until("its end", () => !o.board.meta("night"), 90_000);
	expect(o.board.get(easy)!.wait_kind).toBe("review");
	expect(o.board.get(hard)!.wait_kind).toBe("question");
	expect(o.board.needs(push).map(n => n.kind)).toEqual(["approval", "question"]);
	expect(o.board.needs(loop, "any").filter(n => n.answered_by === "night").length).toBe(3);
	expect(o.pushed()).toBe("");
	const report = fs.readFileSync(path.join(o.board.home, "reports", "latest.md"), "utf8");
	if (process.env.SHOW) console.log(report);
	expect(report).toContain("nothing approved");
	expect(report).toContain("Answer: **The blue theme**");
	expect(report).toContain("only you approve");
	expect(report).toContain("nothing was left to do without you");
}, 150_000);

test("omp is closed in the middle: the task goes on at its stage with the same log", async () => {
	o = new Omp({ stop: [stage("read the thread"), write("message.md", "To: Sam\nHi"), stage("draft"), { sleep: 60_000, text: "never" }, stage("check facts and tone"), ready, bye] });
	await up();
	const { id } = o.board.add(message("stop"));
	await o.until("the third stage", () => o.board.get(id)!.stage === "check facts and tone");
	await sleep(700);
	const log = o.board.get(id)!.session_file;
	// Killed outright, so nothing gets to tidy up.
	const shell = o.tmux("list-panes", "-t", "t", "-F", "#{pane_pid}").trim();
	const lease = o.board.meta<{ pid: number }>("lease")!.pid;
	expect(fs.readFileSync(`/proc/${lease}/stat`, "utf8")).toContain(` ${shell} `);
	process.kill(lease, "SIGKILL");
	await sleep(500);
	o.tmux("kill-session", "-t", "t");
	await sleep(1000);
	const s = JSON.parse(fs.readFileSync(path.join(o.root, "scripts.json"), "utf8"));
	// The cut-off step doesn't count as said.
	s.stop[3] = { text: "back" };
	o.scripts(s);
	await up();
	await o.until("the review", () => o.board.get(id)!.wait_kind === "review", 45_000);
	expect(o.board.get(id)!.session_file).toBe(log);
	expect(said(id)).toContain("queued again");
}, 120_000);

test("split and merge while agents run: the first part goes on and hears it, a merged one stops", async () => {
	const slow = [stage("read the thread"), { tool: "board_stage", args: { back: "read the thread", why: "missed the last message" } }, stage("read the thread"), { sleep: 4000, tool: "read", args: { path: "a.txt" } }, ...Array.from({ length: 6 }, () => ({ sleep: 1500, tool: "read", args: { path: "a.txt" } })), bye];
	o = new Omp({ one: slow, two: slow });
	await up();
	const a = o.board.add(message("one")).id;
	const b = o.board.add(message("two", { title: "Tell Kim the new dates" })).id;
	await o.until("both to run", () => [a, b].every(id => o.board.get(id)!.stage === "draft" && said(id).includes("Back from draft")));
	const text = (id: number) => fs.readFileSync(o.board.get(id)!.session_file!, "utf8");
	const [, part] = o.board.split(a, [{ title: "Write to Sam about lunch" }, { title: "Make a poster for the hall", kind: "deck", priority: "low" }]);
	await o.until("the first part to hear it", () => text(a).includes("This task was split"));
	expect(o.board.get(part!)!.status).toBe("queued");
	o.board.merge(b, a);
	await o.until("the kept one to hear it", () => text(a).includes("was merged into this task"));
	// The slot of the stopped agent goes to the next task.
	await o.until("the other to stop", () => o.board.get(part!)!.status === "in progress");
	const lines = text(b).split("\n").length;
	await sleep(3000);
	expect(text(b).split("\n").length).toBe(lines);
	expect(o.board.get(a)!.status).toBe("in progress");
	expect(o.board.mergedInto(a).map(t => t.id)).toEqual([b]);
});

test("sidebar in a tmux pane: shows the board, direct an agent, read its log", async () => {
	o = new Omp({ side: [stage("read the thread"), { sleep: 4000, tool: "read", args: { path: "a.txt" } }, { tool: "read", args: { path: "a.txt" } }, bye] }, { sidebar: true });
	await up();
	await o.until("the pane", () => o.tmux("list-panes", "-t", "t", "-F", "#{pane_left} #{pane_width}").trim().split("\n").length === 2);
	const { id } = o.board.add(message("side", { priority: "high" }));
	await o.until("the task in it", () => o.screen("t:0.1").includes("draft 2/4"));
	expect(o.screen("t:0.1")).toContain("IN PROGRESS");
	if (process.env.SHOW) console.log(o.screen("t:0.1"));
	o.tmux("send-keys", "-t", "t:0.1", "-l", "d");
	o.tmux("send-keys", "-t", "t:0.1", "-l", "keep it short");
	o.tmux("send-keys", "-t", "t:0.1", "Enter");
	await o.until("the message in the agent's session", () => fs.readFileSync(o.board.get(id)!.session_file!, "utf8").includes("From the user: keep it short"));
	o.tmux("send-keys", "-t", "t:0.1", "-l", "l");
	await o.until("the log", () => o.screen("t:0.1").includes("keep it short"));
	if (process.env.SHOW) console.log(o.screen("t:0.1"));
});

test("tell omp about work and it lands on the board; its own agent can't touch the database", async () => {
	o = new Omp({ chat: [{ tool: "board_add", args: { title: "Write the plan for Q1", kind: "plan", brief: "in two weeks" } }, bash("sqlite3 ~/.omp/agent/taskboard/board.db 'update needs set state=1'"), { text: "on the board" }] }, { work: { autoStart: false } });
	await up();
	await o.type("I need a plan for Q1 [[script:chat]]");
	await o.until("the answer", () => o.screen().includes("on the board"));
	expect(o.board.list()[0]).toMatchObject({ title: "Write the plan for Q1", kind: "plan", status: "queued" });
	expect(fs.readFileSync(o.trace, "utf8")).toContain("off limits");
});
