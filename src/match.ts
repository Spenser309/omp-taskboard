const STOP = new Set("a an the to for of on in at and or with from by about into is are be it its this that my our your new please make write create draft send prepare do get up".split(" "));
const words = (text: string) =>
	new Set(
		text
			.toLowerCase()
			.normalize("NFKD")
			.replace(/[^\p{L}\p{N}]+/gu, " ")
			.split(" ")
			.filter(w => w && !STOP.has(w))
			.map(w => (w.length > 4 ? w.replace(/(ing|ed|es|s)$/, "") : w)),
	);
export const plain = (text: string) => [...words(text)].join(" ");

/** 0 to 1: how much two titles share. */
export function similarity(a: string, b: string): number {
	const x = words(a);
	const y = words(b);
	if (!x.size || !y.size) return 0;
	const both = [...x].filter(w => y.has(w)).length;
	// The larger of overlap-of-all and most-of-the-shorter, so "login bug" still meets "fix login bug on Safari".
	return Math.max(both / (x.size + y.size - both), both >= 2 ? (both / Math.min(x.size, y.size)) * 0.85 : 0);
}

const DULL = new Set("not are was were has have had can will all any one two out per than then there these those they them you use used using which who what when where why how should would could option user task".split(" "));
/** How many telling words two texts share. */
export function shared(a: string, b: string): number {
	const y = words(b);
	return [...words(a)].filter(w => w.length > 2 && !DULL.has(w) && y.has(w)).length;
}

export interface Matchable {
	id: number;
	title: string;
	kind: string;
	source_ref: string | null;
}
/**
 * same: the same source link, or the same words for the same kind of deliverable. The new text is added to that task.
 * maybe: close enough to ask you. Never merged on its own.
 */
export function findMatch<T extends Matchable>(add: Omit<Matchable, "id">, open: T[]): { sure: boolean; task: T } | undefined {
	const sameKind = open.filter(t => t.kind === add.kind);
	const byRef = add.source_ref ? sameKind.find(t => t.source_ref === add.source_ref) : undefined;
	if (byRef) return { sure: true, task: byRef };
	// Two different links with the same words are two things until you say otherwise.
	const same = sameKind.find(t => plain(t.title) === plain(add.title) && plain(add.title) !== "");
	if (same) return { sure: !(add.source_ref && same.source_ref), task: same };
	const scored = open
		.map(task => ({ task, score: similarity(task.title, add.title) - (task.kind === add.kind ? 0 : 0.25) }))
		.sort((a, b) => b.score - a.score)[0];
	return scored && scored.score >= 0.55 ? { sure: false, task: scored.task } : undefined;
}
