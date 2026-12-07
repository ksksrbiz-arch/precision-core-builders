/**
 * The business calendar date. Precision Core Builders works in Eugene, OR, but
 * Netlify Functions run in UTC — so `new Date().toISOString().slice(0, 10)`
 * rolls over to tomorrow at 4 pm Pacific (5 pm during daylight time). Anything
 * that means "today" for Eric or a client (overdue checks, the date an AI
 * surface is told) must use this instead.
 */
export const BUSINESS_TIME_ZONE = "America/Los_Angeles";

const formatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: BUSINESS_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Today's date in the business time zone, as YYYY-MM-DD. */
export function businessToday(now: Date = new Date()): string {
  // en-CA formats as YYYY-MM-DD; build it from parts so it never depends on
  // locale data shipped with the runtime.
  const parts = Object.fromEntries(
    formatter.formatToParts(now).map(p => [p.type, p.value])
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}
