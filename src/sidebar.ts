/** The sidebar: a program of its own in a pane to the right of omp. Reads and writes the same database. Start: sidebar.ts <board folder> <project folder> */
import { Board } from "./board";
import { BoardView } from "./view";

const [home, dir] = process.argv.slice(2);
if (!home || !dir) {
	console.error("Usage: sidebar.ts <board folder> <project folder>");
	process.exit(2);
}
const board = new Board(home);
const out = process.stdout;
const quit = () => {
	out.write("\x1b[?25h\x1b[?1049l");
	process.stdin.setRawMode?.(false);
	board.close();
	process.exit(0);
};
const view = new BoardView({ board, close: quit, height: () => out.rows || 40, dir });
let last = "";
const draw = () => {
	const cols = (out.columns || 36) - 1;
	const frame = view.render(cols).map(l => `${l}\x1b[0m\x1b[K`).join("\r\n");
	if (frame !== last) out.write(`\x1b[H${frame}\x1b[J`);
	last = frame;
};
out.write("\x1b[?1049h\x1b[?25l\x1b[2J");
process.stdin.setRawMode?.(true);
process.stdin.setEncoding("utf8");
process.stdin.on("data", (data: string) => {
	if (data === "\x03") return quit();
	// Fast typing can arrive as one chunk. Escape sequences and pastes stay whole.
	for (const key of data.startsWith("\x1b") ? [data] : data) view.handleInput(key);
	draw();
});
process.stdin.on("end", quit);
out.on("resize", () => {
	last = "";
	draw();
});
for (const s of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.on(s, quit);
let seen = "";
let ticks = 0;
setInterval(() => {
	const v = board.version();
	if (v === seen && ++ticks % 20) return;
	seen = v;
	draw();
}, 500);
draw();
