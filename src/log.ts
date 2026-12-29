import * as fs from "node:fs";

/** Text from agents, tickets or tools, made safe to print: no escape codes, no odd control characters. */
export const clean = (text: string) =>
	text
		.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-Z\\-_]|\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/\t/g, "  ")
		.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "");

const textOf = (content: any): string => (typeof content === "string" ? content : Array.isArray(content) ? content.filter(c => c?.type === "text").map(c => c.text).join("\n") : "");
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)} … ${s.length - max} more characters` : s);

export interface LogLine {
	who: "agent" | "tool" | "result" | "error" | "to agent";
	text: string;
}
/** An agent's saved omp session as readable lines. Reads the last 2 MB, which is what you scroll through. */
export function readLog(file: string | null): LogLine[] {
	if (!file || !fs.existsSync(file)) return [];
	const size = fs.statSync(file).size;
	const from = Math.max(0, size - 2_000_000);
	const fd = fs.openSync(file, "r");
	const buffer = Buffer.alloc(size - from);
	try {
		fs.readSync(fd, buffer, 0, buffer.length, from);
	} finally {
		fs.closeSync(fd);
	}
	const rows = buffer.toString("utf8").split("\n");
	if (from > 0) rows.shift();
	const out: LogLine[] = [];
	for (const row of rows) {
		let entry: any;
		try {
			entry = JSON.parse(row);
		} catch {
			continue;
		}
		const m = entry?.type === "message" ? entry.message : undefined;
		if (!m) continue;
		if (m.role === "assistant") {
			for (const c of m.content ?? []) {
				if (c.type === "text" && c.text?.trim()) out.push({ who: "agent", text: clean(c.text.trim()) });
				else if (c.type === "toolCall") out.push({ who: "tool", text: clean(`${c.name} ${cut(JSON.stringify(c.arguments), 400)}`) });
			}
			if (m.stopReason === "error") out.push({ who: "error", text: clean(m.errorMessage ?? "the model call failed") });
		} else if (m.role === "toolResult") out.push({ who: m.isError ? "error" : "result", text: clean(cut(textOf(m.content).trim(), 800)) });
		else if (m.role === "user") out.push({ who: "to agent", text: clean(cut(textOf(m.content).trim(), 1500)) });
	}
	return out;
}
