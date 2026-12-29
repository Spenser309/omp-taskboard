// Scripted model for tests: no network. A user text containing [[script:NAME]] picks SCRIPTS[NAME].
import * as fs from "node:fs";
// @ts-ignore omp resolves this to itself
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai";
export default function (pi: any) {
  const file = process.env.NR_SCRIPT!;
  const load = () => JSON.parse(fs.readFileSync(file, "utf8"));
  let n = 0;
  const textOf = (m: any) => typeof m.content === "string" ? m.content : (m.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
  pi.registerProvider("scripted", {
    baseUrl: "https://scripted.invalid/", apiKey: "x", api: "scripted-api",
    streamSimple(model: any, context: any, options: any) {
      const stream = new AssistantMessageEventStream();
      queueMicrotask(async () => {
        const scripts = load();
        let idx = -1, name = "";
        for (let i = 0; i < context.messages.length; i++) {
          const m = context.messages[i];
          if (m.role !== "user" && m.role !== "developer") continue;
          const all = [...textOf(m).matchAll(/\[\[script:([\w-]+)\]\]/g)];
          if (all.length) { idx = i; name = all[all.length - 1][1]; }
        }
        // The second agent gets its own script, NAME-C, and a sweep gets "sweep".
        const has = (t: string) => (context.tools ?? []).some((x: any) => x.name === t);
        if (has("board_notes") && !has("board_ask")) name += "-C";
        else if (has("board_check")) name += "-C";
        else if (has("board_add") && has("board_learn")) { name = "sweep"; idx = -1; }
        const step = context.messages.slice(idx + 1).filter((m: any) => m.role === "assistant").length;
        const last = context.messages[context.messages.length - 1];
        if (process.env.NR_TRACE) fs.appendFileSync(process.env.NR_TRACE, JSON.stringify({ name, step, tools: (context.tools ?? []).map((t: any) => t.name), last: { role: last?.role, isError: last?.isError, text: textOf(last ?? {}).slice(0, 1500) } }) + "\n");
        // {{q}} and {{r}}: the newest question and refusal number the agent was told.
        const said = context.messages.map(textOf).join("\n");
        const newest = (re: RegExp) => [...said.matchAll(re)].at(-1)?.[1] ?? "0";
        const fill = (v: any) => JSON.parse(JSON.stringify(v).replace(/"\{\{q\}\}"/g, newest(/\bq(\d+)\b/g)).replace(/"\{\{r\}\}"/g, newest(/\(r(\d+)\)/g)).replace(/\{\{files\}\}/g, newest(/Task folder: (\S+)/g)));
        const s = fill(scripts[name]?.[step] ?? scripts[name]?.at(-1)?.repeat ?? { text: "ok" });
        if (s.sleep) await new Promise(r => { const t = setTimeout(r, s.sleep); options?.signal?.addEventListener("abort", () => { clearTimeout(t); r(0); }); });
        const calls = s.calls ?? (s.tool ? [{ tool: s.tool, args: s.args }] : []);
        const content: any[] = [];
        if (s.text) content.push({ type: "text", text: s.text });
        for (const c of calls) content.push({ type: "toolCall", id: `call_${process.pid}_${++n}_${Math.random().toString(36).slice(2, 7)}`, name: c.tool, arguments: c.args ?? {} });
        const msg: any = { role: "assistant", content, api: "scripted-api", provider: "scripted", model: model.id, stopReason: calls.length ? "toolUse" : "stop", timestamp: Date.now(),
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
        if (options?.signal?.aborted) { msg.stopReason = "aborted"; msg.content = []; stream.push({ type: "start", partial: msg }); stream.push({ type: "error", reason: "aborted", error: msg }); return; }
        stream.push({ type: "start", partial: { ...msg, content: [] } });
        content.forEach((c, i) => {
          if (c.type === "text") { stream.push({ type: "text_start", contentIndex: i, partial: msg }); stream.push({ type: "text_delta", contentIndex: i, delta: c.text, partial: msg }); stream.push({ type: "text_end", contentIndex: i, content: c.text, partial: msg }); }
          else { stream.push({ type: "toolcall_start", contentIndex: i, partial: msg }); stream.push({ type: "toolcall_delta", contentIndex: i, delta: JSON.stringify(c.arguments), partial: msg }); stream.push({ type: "toolcall_end", contentIndex: i, toolCall: c, partial: msg }); }
        });
        stream.push({ type: "done", reason: msg.stopReason, message: msg });
      });
      return stream;
    },
    models: [{ id: "scripted", name: "Scripted", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 16000 }],
  });
}
