/**
 * @vitest-environment jsdom
 *
 * Recharts 3 sorts tooltip rows alphabetically by default, which flipped the
 * dashboards' two-series tooltips ("Actual" above "Estimated", "Issues" above
 * "Reports"). `keepSeriesOrder` restores draw order; this pins it against the
 * real recharts tooltip so a future upgrade cannot silently reorder them.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { Bar, BarChart, Tooltip, XAxis } from "recharts";
import { keepSeriesOrder } from "@/pages/admin/Analytics";

afterEach(cleanup);

const data = [{ name: "Canby", estimated: 110_000, actual: 120_000 }];

function tooltipRows(sorter?: typeof keepSeriesOrder) {
  const { container } = render(
    <BarChart width={400} height={200} data={data}>
      <XAxis dataKey="name" />
      <Tooltip defaultIndex={0} active itemSorter={sorter} />
      <Bar dataKey="estimated" name="Estimated" isAnimationActive={false} />
      <Bar dataKey="actual" name="Actual" isAnimationActive={false} />
    </BarChart>
  );
  return Array.from(
    container.querySelectorAll(".recharts-tooltip-item-name")
  ).map(el => el.textContent);
}

describe("dashboard tooltip row order", () => {
  it("lists series in the order they are drawn", () => {
    expect(tooltipRows(keepSeriesOrder)).toEqual(["Estimated", "Actual"]);
  });

  it("documents why: recharts' own default sorts by name", () => {
    expect(tooltipRows()).toEqual(["Actual", "Estimated"]);
  });
});
