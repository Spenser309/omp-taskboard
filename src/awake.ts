import { type ChildProcess, spawn } from "node:child_process";

/** Keeps the Mac awake until released, or until omp itself is gone (-w). The screen may still turn off. */
export function awakeCommand(platform = process.platform, pid = process.pid): [string, string[]] | undefined {
	if (platform === "darwin") return ["/usr/bin/caffeinate", ["-i", "-m", "-s", "-w", String(pid)]];
	return undefined;
}
export function keepAwake(command = awakeCommand()): { on: boolean; release: () => void; failed: () => boolean } {
	if (!command) return { on: false, release() {}, failed: () => false };
	let failed = false;
	let child: ChildProcess | undefined = spawn(command[0], command[1], { stdio: "ignore" });
	child.on("error", () => (failed = true));
	child.on("exit", () => (child && (failed = true)));
	child.unref();
	return {
		on: true,
		failed: () => failed,
		release() {
			const c = child;
			child = undefined;
			c?.kill();
		},
	};
}
