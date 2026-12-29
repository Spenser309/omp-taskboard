export interface Question {
	question: string;
	/** Text shown with the question. Checked for hard words too. */
	context?: string;
	options: { label: string; value?: string; detail?: string; recommended?: boolean }[];
	multi?: boolean;
	freeText?: boolean;
}
export type Verdict = { easy: true; answer: string; value: string; why: string } | { easy: false; why: string };

/** Asking for a go-ahead is asking for an approval, whatever form it takes. */
const PERMISSION =
	/\b(may|can|could|shall) (i|we)\b|\bshould (i|we) (go|proceed|continue|start|run|do|apply|make|move|send|submit)\b|\b(ok|okay|fine|safe|alright) (to|if|with)\b|\bgo[- ]ahead\b|\bproceed\b|\bpermission|\bapprov|\ballow|\bauthori[sz]|\bconfirm|\bconsent|\bsign[- ]?off|\bwant me to\b|\bwould you like me to\b/i;

/** Things that reach other people, can't be undone, cost money, or touch access. Matched at the start of a word. */
const HARD = [
	"delet", "remov", "drop", "destroy", "purge", "wip", "eras", "truncat", "overwrit", "overrid", "discard", "revert", "reset", "rollback", "roll back", "irrevers", "permanent", "forc",
	"push", "merg", "rebas", "deploy", "releas", "publish", "ship", "rollout", "roll out", "launch", "migrat", "prod", "live", "restart", "reboot", "shut", "kill", "terminat",
	"send", "email", "e-mail", "messag", "notif", "post", "repl", "comment", "announc", "invit", "escalat", "assign", "ticket", "customer", "client", "vendor", "legal", "complian", "polic", "contract",
	"pay", "buy", "purchas", "order", "bill", "cost", "spend", "budget", "price", "refund", "invoice",
	"password", "credential", "secret", "token", "api key", "certificate", "login", "access", "admin", "sudo", "root", "encrypt", "secur", "privac", "personal data", "firewall",
	"disabl", "turn off", "skip", "bypass", "ignor", "suppress", "workaround", "downgrad", "upgrad", "install", "licen", "breaking", "schema", "database", "data loss", "backup", "deadline", "schedul", "cancel", "close", "accept", "agree", "waiv",
];

/**
 * The careful rule. A question is easy only when ALL of this holds:
 *  - it is one pick from 2 to 6 listed options, and the agent marked exactly one as its recommendation;
 *  - neither the question nor any option asks for a go-ahead;
 *  - no hard word appears anywhere in it.
 * The answer is always the recommended option, word for word. Nothing is ever made up.
 */
export function judge(q: Question, extraHardWords: string[] = []): Verdict {
	if (q.freeText || q.options.length === 0) return { easy: false, why: "it needs an answer in your own words" };
	if (q.multi) return { easy: false, why: "it takes more than one pick" };
	if (q.options.length < 2 || q.options.length > 6) return { easy: false, why: "it doesn't have 2 to 6 options" };
	const picks = q.options.filter(o => o.recommended);
	if (picks.length !== 1) return { easy: false, why: "the agent didn't recommend exactly one option" };
	const text = [q.question, q.context ?? "", ...q.options.flatMap(o => [o.label, o.value ?? "", o.detail ?? ""])].join("\n").replace(/[_*`]+/g, " ");
	const permission = PERMISSION.exec(text);
	if (permission) return { easy: false, why: `it asks for a go-ahead ("${permission[0]}")` };
	if (q.options.some(o => /^\W*(yes|no|y|n|approve|deny|reject|proceed|continue|go|stop)\b/i.test(o.label))) {
		return { easy: false, why: "it's a yes or no, so it reads as an approval" };
	}
	const lower = text.toLowerCase();
	for (const w of [...HARD, ...extraHardWords.map(w => w.toLowerCase())]) {
		// Shown as the whole word it was found in: "deleted", not "delet".
		const found = new RegExp(`(?:^|[^\\p{L}])(${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\p{L}*)`, "u").exec(lower);
		if (found) return { easy: false, why: `it touches something you should decide ("${found[1]}")` };
	}
	const pick = picks[0]!;
	return { easy: true, answer: pick.label, value: pick.value ?? pick.label, why: "one pick, the agent recommended it, and nothing in it is on the hard list" };
}
