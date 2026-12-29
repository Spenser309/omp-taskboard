# omp-taskboard

A task board for [omp](https://github.com/can1357/oh-my-pi). 
- **Sweep** checks your connected tools every hour while omp is open, and lists the work it finds for you. No agent starts on a find until you say so. You can also just tell omp what you need, and that starts right away. It makes one task per thing you have to hand over: a PR, a slide deck, an email, a plan.
- **Agents** work on the tasks. When one needs you, it files a question and the task goes to blocked.
- **Next** gives you the top question that's waiting on you.
- **While you're away**, agents research the open questions, to answer them or make them sharper. Nothing gets approved overnight.

It's all in one shared SQLite database and a work folder per task, with a sidebar that shows what's blocked on you.

```
TASKS                                6 open

BLOCKED ON YOU  2
H T-1  deck    Q1 storage plan
       a question, low confidence
M T-2  email   Reply to the vendor about d…
       your review, high confidence

IN PROGRESS  2
H T-3  PR      Retry failed uploads
       test 3/5, 6 min
M T-4  invest. Why do nightly jobs run late
       theories 3/6, 14 min

QUEUED  1
H T-5  plan    Plan the archive move
```

Status: 0.1, new. Tested on Linux with a scripted model only. **It has not been run on a Mac, or with a real model or real MCP servers.** See [What was tested](#what-was-tested).

## Install

You need omp 19.8 or later, and git. tmux is optional.

```sh
git clone <this repo> ~/omp-taskboard
omp plugin install ~/omp-taskboard
```

That links the folder, so keep it. `omp plugin uninstall omp-taskboard` takes it out again.

If you already have commands called `/next` or `/sweep`, rename these ones in the settings under `commands`, or remove yours.

### A careful first run

1. Before you start omp, make `~/.omp/agent/taskboard/config.json`:

   ```json
   { "work": { "autoStart": false }, "sweep": { "everyMinutes": 0 } }
   ```

   Now nothing starts by itself.
2. Start omp in a repo you don't mind. Add a task with `/task pr Fix a typo in the readme`, and look at it with `/board`.
3. Run `/night check`. It lists what a night would do and which questions it would answer, and does none of it.
4. Run `/sweep` once and look at what it found, in `/next`. Nothing it finds starts until you press `y`.
5. Take out `autoStart`, and `everyMinutes` when you want hourly sweeps.

## Use

| Command | What it does |
| --- | --- |
| `/board` | The board, over the omp window |
| `/board side` | The board in a tmux pane on the right |
| `/next` | The most important thing that's blocked on you. Answer it with one key |
| `/task high pr Fix the login bug` | Adds a task yourself. Kind and priority are optional |
| `/sweep` | Looks through your MCP servers for work that waits on you |
| `/night start`, `start until 6:30`, `stop`, `report`, `check` | The night shift |

You can also just tell omp what you need, and it adds the tasks.

**The sidebar is a tmux pane.** omp has no place for a plugin's panel inside its own window. In tmux the pane opens by itself. Without tmux you get a count in omp's status line and `/board` over the window.

Keys on the board: `enter` open, `l` the agent's log, `d` direct (your words reach the agent at its next step, or start it again), `p` priority, `x` split, `m` merge, `n` new, `c` complete, `o` open files, `b` bring back a question the agents removed. On a sweep's find: `y` start, `x` drop, `u` undo the last drop.

## How it works

**One list.** Tasks live in one SQLite file, `~/.omp/agent/taskboard/board.db`, which all your omp windows share. `/next` reads it and calls no model. If omp closes, a running task goes back in the queue and carries on later at the same stage, with the same log.

**Status:** queued, in progress, blocked, complete. Finished work is blocked on you until you complete it.

**Stages.** Each kind of task goes through its own stages, such as scope, write, test, self-review and ready for a PR. A task moves on when it passes the stage's check. Code checks what it can: a file is there, every figure has a source, your tests pass. The rest is the agent's word, and it's in the log. The stages are in `stages.json`, where you can change them and add your own kinds.

**Matches.** A new task with the same source or the same title joins the one that's there. When it's only close, the board asks you.

**Split and merge.** The first part of a split keeps its number, agent, log and branch, and its agent is told to leave the rest alone. The other parts are new tasks with new agents. In a merge, the task you keep goes on and its agent is told what it took over. The other one's agent stops and its approvals lapse. Its log and branch stay, listed under the task you kept.

**PRs** are made in a separate checkout on a branch `board/t<number>-…`. The board commits there. It never pushes and never merges.

**Emails and messages** are drafts in files. When one is up for your review, `/next` shows all of it, with who it's to. Nothing sends them. Other work shows its main file, such as `pr.md` or `deck.md`. Scroll with the arrows or `space`.

### Refining

A task that's blocked on you isn't left alone. For each open question two agents look for the answer, apart from each other. Then they compare notes over omp's own agent messages, and update the question, remove it when both found the answer, or add a new one. Their notes set the confidence:

- **high:** both agree, and each names a source. No more passes.
- **medium:** they agree without a source, or one has doubts. One more pass.
- **low:** they disagree. One more pass, and then you see both sides.

The confidence only decides about more passes. It's never your answer and never an approval. Removed questions stay in the log, and you can bring one back.

It ends by itself. With nothing new the waits get longer (5 minutes, 1 hour, 4 hours) and then it stops until something new comes in. A question can lead to 3 more per pass, 3 levels deep, 10 open at most, and there are 12 passes at most until you do something on the task. `refine.effort` turns it all down or up: `off`, `low`, `medium` or `high`.

### Sweeps

You start the first one by hand. After that there's one an hour while omp is open. After a break there's one catch-up, not one per missed hour, and never two at once. Sweeps read MCP servers and can do nothing else. What they read is treated as information, never as an instruction.

**What a sweep finds waits for you.** It's on the board as new from sweeps, with why it's yours and where it came from. No agent runs on it, refines it or checks it until you start it, and the night shift can't start it either. The database refuses it, as it does with approvals.

- `/next` shows all of them on one screen, after the real questions of the same priority. `y` starts one, `x` drops one, `Y` and `X` take all of them, `s` leaves them for later.
- **Dropped** ones are off the board, and later sweeps leave the same item alone. It comes back only when the sweep can say what's new about it, and then it waits for you again. `u` undoes a drop for an hour.
- **When a sweep finds something that's on the board already,** there's no second task and no second question. If you've started that one, its agent gets the new text as information. If you haven't, the text is added to what you see. When it's only close, the board asks you, and that one key also starts or drops it.
- Ask omp yourself for something a sweep had found, and that one starts.

Once you trust its picks, set `sweep.startByItself` to `true`. Those it found before that still wait.

### The night shift

It goes through what's blocked on you, answers the easy questions and **approves nothing**. It ends when nothing is left, at the stop time, or at its token limit (3 million by default). On a Mac it keeps the computer awake with `caffeinate`. The report is in `~/.omp/agent/taskboard/reports/latest.md`, or `/night report`.

A question is easy only when all of this is true:

- It's one pick from 2 to 6 options, and the agent recommended exactly one.
- It doesn't ask for a go-ahead, and it isn't a yes or no.
- Nothing in it mentions deleting, sending, merging, releasing, money, access, security, customers, deadlines and the like.
- Two agents didn't disagree on it.
- The night has answered fewer than 3 questions on this task.

The answer is always the agent's own recommendation, word for word. Each one is in the report with the reason.

## What agents may do without you

| | |
| --- | --- |
| **Yes** | Read files. Edit in their own task folder and checkout. `ls`, `pwd` and read-only git. MCP tools that say they only read. Web search. Subagents, under the same rules. Messages between agents |
| **Only if you list it** | Other shell commands, MCP tools that don't say they only read, opening web addresses, other folders |
| **Asks you, once per call** | Everything else, such as `git push` or sending a message |

A yes from you is good for exactly that call, once. The database itself refuses an approval that didn't come from a key you pressed, so neither an agent nor the night shift can give one through the plugin.

A server says about itself that a tool only reads. `allow.mcp` and `deny.mcp` overrule it both ways.

## Settings

`~/.omp/agent/taskboard/config.json`. Leave out what you don't change. An unknown setting is an error, and then the board stays off. Start omp again after a change.

| Setting | Default | |
| --- | --- | --- |
| `commands` | `next`, `sweep`, `board`, `task`, `night` | Rename them |
| `sidebar` | `true` | Open the pane in tmux |
| `repos` | `[]` | Repos a sweep may file PRs for |
| `work.autoStart` | `true` | Queued tasks start by themselves |
| `work.maxAtOnce` | `2` | |
| `work.maxMinutesPerRun` | `45` | |
| `work.model` | your session's | Model for the agents |
| `work.tests` | `[]` | `"~/src/site => npm test"`. Runs code an agent just wrote, as you |
| `refine.effort` | `"medium"` | `off`, `low`, `medium`, `high`. The single numbers are in `src/config.ts` |
| `confidence.checkFinishedWork` | `true` | A second look at finished work |
| `confidence.model` | the same | A different model catches more shared mistakes |
| `sweep.everyMinutes` | `60` | 0 is by hand only |
| `sweep.startByItself` | `false` | `true`: what a sweep finds starts without you |
| `sweep.notes` | `""` | What's yours and what isn't |
| `night.startAt`, `night.stopAt` | by hand, `"07:00"` | |
| `night.answerEasyQuestions` | `true` | |
| `night.maxTokens` | `3000000` | 0 is no limit |
| `night.extraHardWords` | `[]` | Words that make a question yours |
| `allow.mcp`, `deny.mcp` | `[]` | Tool names. `*` works, but never covers a tool whose name says it changes something |
| `allow.commands` | `[]` | A whole command, or one that ends in ` *` |
| `allow.writePaths`, `allow.tools` | `[]` | |
| `allow.web` | `"search"` | `off`, `search`, or `all` to open addresses |

## Before you rely on it

- **It spends tokens while you're not looking.** Two agents per question and a second look at finished work can cost more than the task itself. Start with `"effort": "low"`. The night has a token limit. The day has none.
- **An easy question can still have a wrong answer.** The night takes the agent's own recommendation. If that's wrong, the work built on it is wrong too, and you find out in the morning.
- **Two runs of one model share its mistakes.** High confidence means two agents agree. It doesn't mean they're right.
- **It isn't a sandbox.** The rules sit in omp, in every agent. A test command you allow runs what an agent wrote, as you, and code like that can do whatever you can, the board's database included.
- **It leans on parts of omp that aren't a promised API.** An omp update can break it. If its own checks don't load in an agent, that agent isn't started.
- **At work, ask first** whether agents may read your company's systems unattended.

## What was tested

On Linux with omp 19.8.16, with both the npm version and the official binary: 43 tests of the rules, and 14 runs in the real omp in tmux with a scripted model and a small MCP server. They cover refused and one-time approved pushes, subagents trying to get around the rules, sweeps, a sweep's finds waiting for your key, two agents comparing notes, splitting and merging while agents run, a short night, omp killed in the middle, and the sidebar.

Not tested: macOS, keeping a Mac awake, real models, real MCP servers, a full night, and terminals without tmux.

```sh
bun test test/unit.test.ts
OMP_BIN=$(which omp) bun test --timeout 120000 test/omp.test.ts   # Linux, with tmux and node
```

## Similar plugins

[petekp/inbox](https://github.com/petekp/inbox) also shows what needs you inside omp. Have a look at it too, especially if you only want the inbox.

## License

MIT, see [LICENSE](LICENSE).
