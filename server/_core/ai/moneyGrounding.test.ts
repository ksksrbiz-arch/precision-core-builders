import { describe, expect, it } from "vitest";
import { ungroundedDollarFigures, withMoneyVerify } from "./moneyGrounding";

const SNAPSHOT = `OPERATIONAL DATA SNAPSHOT (JSON):
{"rollups":{"totalContracted":300000,"totalActualCost":120000,"projectsOverBudget":["Canby Farmhouse (actual $120,000 > contracted $100,000, over by $20,000)"]},"projects":[{"name":"Canby Farmhouse","contractedBudget":100000,"actualCost":120000},{"name":"Eugene ADU","contractedBudget":200000,"actualCost":null}],"recentLedger":[{"amountDelta":-5000}],"leads":[{"estimatedValue":1234567}]}`;

describe("ungroundedDollarFigures", () => {
  it("accepts figures restated from the snapshot, in any common format", () => {
    const answer =
      "Canby Farmhouse is over budget: $120,000 actual against $100,000 " +
      "contracted, over by $20,000. Total contracted is $300000 ($300k). " +
      "The lead is worth about $1.2M. A $5,000 credit was logged.";
    expect(ungroundedDollarFigures(answer, [SNAPSHOT])).toEqual([]);
  });

  it("flags a figure the model originated", () => {
    const answer =
      "Canby Farmhouse is at $120,000 and will likely finish near $145,000.";
    expect(ungroundedDollarFigures(answer, [SNAPSHOT])).toEqual(["$145,000"]);
  });

  it("holds an exact figure to the dollar, not to a nearby number", () => {
    // 120,000 is in the data; 120,500 is not, even though it is close.
    expect(ungroundedDollarFigures("Spent $120,500.", [SNAPSHOT])).toEqual([
      "$120,500",
    ]);
  });

  it("holds an abbreviated figure to the precision it is written at", () => {
    // $1.2M covers 1,234,567; $1.25M (nearest $10k) does not.
    expect(ungroundedDollarFigures("Lead: $1.2M", [SNAPSHOT])).toEqual([]);
    expect(ungroundedDollarFigures("Lead: $1.25M", [SNAPSHOT])).toEqual([
      "$1.25M",
    ]);
    expect(ungroundedDollarFigures("$121k", [SNAPSHOT])).toEqual(["$121k"]);
  });

  it("does not treat a word starting with m or b as a multiplier", () => {
    // "$20,000 more" is $20,000, not $20 billion or $20 million.
    expect(ungroundedDollarFigures("$20,000 more", [SNAPSHOT])).toEqual([]);
    expect(ungroundedDollarFigures("$20,000 but", [SNAPSHOT])).toEqual([]);
  });

  it("checks against every source, including the user's own figures", () => {
    const user = "If I add $15,000 to the Eugene ADU contract, where are we?";
    const answer = "Eugene ADU would move from $200,000 to $215,000.";
    // $215,000 is the model's own sum; $15,000 came from the user.
    expect(ungroundedDollarFigures(answer, [SNAPSHOT, user])).toEqual([
      "$215,000",
    ]);
  });

  it("reads a comma-grouped number both as one figure and as a JSON list", () => {
    const src = ['{"a":[12,500]}'];
    expect(ungroundedDollarFigures("$12,500", src)).toEqual([]);
    expect(ungroundedDollarFigures("$12 and $500", src)).toEqual([]);
    expect(ungroundedDollarFigures("$13", src)).toEqual(["$13"]);
  });

  it("ignores $0 and answers with no dollar figures", () => {
    expect(ungroundedDollarFigures("Nothing logged: $0.", [""])).toEqual([]);
    expect(ungroundedDollarFigures("Two tasks are overdue.", [""])).toEqual([]);
  });

  it("de-duplicates repeated figures", () => {
    expect(
      ungroundedDollarFigures("$9,999 now, $9,999 later", [SNAPSHOT])
    ).toEqual(["$9,999"]);
  });
});

describe("withMoneyVerify", () => {
  it("returns the answer untouched when every figure is grounded", () => {
    expect(withMoneyVerify("All good.", [])).toBe("All good.");
  });

  it("keeps the answer and appends a VERIFY note naming the figures", () => {
    const out = withMoneyVerify("Likely $145,000.\n", ["$145,000"]);
    expect(out.startsWith("Likely $145,000.")).toBe(true);
    expect(out).toMatch(/VERIFY: \$145,000 is not in your live data/);
  });

  it("pluralises for several figures", () => {
    expect(withMoneyVerify("x", ["$1", "$2"])).toMatch(
      /VERIFY: \$1, \$2 are not in your live data/
    );
  });
});
