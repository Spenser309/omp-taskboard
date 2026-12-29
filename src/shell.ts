/**
 * Splits a shell line into plain commands, or returns undefined when it holds anything that could do more than run
 * those commands (redirects, substitutions, variables, background jobs, wildcards, escapes).
 */
export function plainCommands(line: string): string[][] | undefined {
	const commands: string[][] = [];
	let words: string[] = [];
	let word: string | undefined;
	const endWord = () => {
		if (word !== undefined) words.push(word);
		word = undefined;
	};
	const endCommand = () => {
		endWord();
		if (!words.length) return false;
		commands.push(words);
		words = [];
		return true;
	};
	for (let i = 0; i < line.length; i++) {
		const c = line[i]!;
		if (c === "'") {
			const end = line.indexOf("'", i + 1);
			if (end < 0) return undefined;
			word = (word ?? "") + line.slice(i + 1, end);
			i = end;
		} else if (c === '"') {
			word ??= "";
			for (i++; line[i] !== '"'; i++) {
				if (i >= line.length || line[i] === "$" || line[i] === "`" || line[i] === "!") return undefined;
				if (line[i] === "\\") {
					if (line[i + 1] !== '"' && line[i + 1] !== "\\") return undefined;
					i++;
				}
				word += line[i];
			}
		} else if (c === " " || c === "\t") endWord();
		else if (c === ";" || c === "\n") {
			if (!endCommand() && c === ";") return undefined;
		} else if (c === "|" || c === "&") {
			const twice = line[i + 1] === c;
			if ((c === "&" && !twice) || !endCommand()) return undefined;
			if (twice) i++;
			if (!line.slice(i + 1).trim()) return undefined;
		} else if (/[A-Za-z0-9_\-+=.,/:@%^]/.test(c)) word = (word ?? "") + c;
		// HEAD~1: a tilde inside a word is only a tilde.
		else if (c === "~" && word && /[A-Za-z0-9]$/.test(word)) word += c;
		else return undefined;
	}
	endCommand();
	// NAME=value in front of a command changes its environment.
	if (commands.some(cmd => /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(cmd[0]!))) return undefined;
	return commands.length ? commands : undefined;
}

const GIT_READ = new Set(["status", "diff", "log", "show", "blame", "ls-files", "rev-parse", "shortlog"]);

/** pwd, ls and git commands that only read. Options that write a file or start a program are out. */
export function isReadOnlyCommand(argv: string[]): boolean {
	const [name, ...args] = argv;
	if (name === "pwd" || name === "ls") return true;
	if (name !== "git" || !GIT_READ.has(args[0] ?? "")) return false;
	return !args.some(a => /^--(out|ext|textc|open|exec|upload|receive|no-index)/.test(a) || /^-O/.test(a));
}

export function matchesAllowed(argv: string[], allowed: string[]): boolean {
	return allowed.some(rule => {
		const want = rule.trim().split(/\s+/);
		const open = want.at(-1) === "*" && want.length > 1;
		if (open) want.pop();
		return (open ? argv.length >= want.length : argv.length === want.length) && want.every((w, i) => w === argv[i]);
	});
}
