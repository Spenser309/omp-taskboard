/** Next time the clock reads HH:MM, local time. */
export function nextClock(text: string, now = new Date()): Date {
	const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text.trim());
	if (!m) throw new Error(`"${text}" isn't a time like 07:00`);
	const at = new Date(now);
	at.setHours(Number(m[1]), Number(m[2]), 0, 0);
	if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
	return at;
}
const p2 = (n: number) => String(n).padStart(2, "0");
/** The way your system writes a time: 10:30 PM or 22:30. */
export const hhmm = (t: number | Date) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }).replace(/\s/g, " ");
export const stamp = (t: number | Date) =>
	((d: Date) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`)(new Date(t));
