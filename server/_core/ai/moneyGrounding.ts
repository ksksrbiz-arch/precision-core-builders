/**
 * Money grounding for free-text AI answers over operational data.
 *
 * The Ops Co-pilot and the Daily Briefing summarize figures that code already
 * computed (`buildOpsSnapshot`, tool results). The model may restate those
 * figures; it may not originate one — no projected final cost, no "probably
 * around $40k", no total it added up itself. The prompt says so; this checks
 * rather than trusts (AI Operating Contract §8, non-negotiable #4).
 *
 * A dollar figure in the answer is grounded when it matches a number in the
 * supplied sources to the precision the answer states it at: "$12,500" must
 * match 12,500 to the dollar, "$120k" anything that rounds to it, "$1.2M"
 * anything within $50,000. Signs are ignored — a ledger credit of -5000 may be
 * described as "a $5,000 credit".
 *
 * Deliberately conservative: a figure the sources cannot account for is
 * flagged even when it might be innocent arithmetic, because "compute, then
 * explain" means the code does the arithmetic. The surfaces downgrade rather
 * than discard: the answer is kept and a VERIFY note names the figures.
 */

/** "$12,500", "$12,500.50", "$120k", "$1.2M", "$3 million". */
const MONEY_RE =
  /\$\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?:\s?(k|m|mm|b|bn|thousand|million|billion)\b)?/gi;

/** Every number in the source text, with optional thousands separators. */
const SOURCE_NUMBER_RE = /\d+(?:,\d{3})*(?:\.\d+)?/g;

const MULTIPLIERS: Record<string, number> = {
  k: 1e3,
  thousand: 1e3,
  m: 1e6,
  mm: 1e6,
  million: 1e6,
  b: 1e9,
  bn: 1e9,
  billion: 1e9,
};

type StatedFigure = {
  /** The figure as written, for the VERIFY note. */
  text: string;
  value: number;
  /** How far a source number may sit from `value` and still be this figure. */
  tolerance: number;
};

function statedFigures(answer: string): StatedFigure[] {
  const out: StatedFigure[] = [];
  for (const m of answer.matchAll(MONEY_RE)) {
    const [raw, whole, fraction = "", suffix] = m;
    const multiplier = suffix ? (MULTIPLIERS[suffix.toLowerCase()] ?? 1) : 1;
    const value = Number(`${whole.replace(/,/g, "")}.${fraction || "0"}`);
    if (!Number.isFinite(value)) continue;
    // Precision is the place value of the last digit written: "$1.2M" is
    // stated to the nearest $100,000; "$12,500" to the nearest dollar.
    const placeValue = multiplier * 10 ** -fraction.length;
    out.push({
      text: raw.trim(),
      value: value * multiplier,
      // Half a unit either way, and never tighter than rounding to the cent.
      tolerance: Math.max(placeValue / 2, 0.005),
    });
  }
  return out;
}

function sourceNumbers(sources: readonly string[]): number[] {
  const nums: number[] = [];
  for (const s of sources) {
    for (const m of s.matchAll(SOURCE_NUMBER_RE)) {
      // "12,500" is one number in prose, but "[12,500]" is two in JSON: keep
      // both readings so neither form goes unrecognised.
      const parts = m[0].includes(",") ? [m[0], ...m[0].split(",")] : [m[0]];
      for (const part of parts) {
        const n = Number(part.replace(/,/g, ""));
        if (Number.isFinite(n)) nums.push(n);
      }
    }
  }
  return nums;
}

/**
 * The dollar figures in `answer` that no number in `sources` accounts for, as
 * written, de-duplicated, in order of appearance. Empty when every figure is
 * grounded (or the answer states none).
 */
export function ungroundedDollarFigures(
  answer: string,
  sources: readonly string[]
): string[] {
  const figures = statedFigures(answer);
  if (!figures.length) return [];
  const known = sourceNumbers(sources);
  const flagged: string[] = [];
  for (const f of figures) {
    if (f.value === 0) continue;
    const grounded = known.some(n => Math.abs(n - f.value) <= f.tolerance);
    if (!grounded && !flagged.includes(f.text)) flagged.push(f.text);
  }
  return flagged;
}

/**
 * Append a VERIFY note naming the ungrounded figures. The answer is kept — it
 * is an internal surface and the rest of it may be sound — but the reader is
 * told plainly which numbers did not come from the data.
 */
export function withMoneyVerify(answer: string, ungrounded: string[]): string {
  if (!ungrounded.length) return answer;
  const list = ungrounded.join(", ");
  return (
    `${answer.trimEnd()}\n\n` +
    `VERIFY: ${list} ${ungrounded.length === 1 ? "is" : "are"} not in your ` +
    "live data. The figures in this app come from the ledger and the estimator, " +
    "so check the job before relying on this."
  );
}
