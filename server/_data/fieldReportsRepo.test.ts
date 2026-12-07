/**
 * getWeeklyStatsRows used to drop the Supabase error and return []. The router
 * zero-fills eight weeks from that, so a failing query looked like "no field
 * reports" — the Command Center hid its activity chart and never showed the
 * retry banner. A query error must reach the client as an error.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

let result: { data: unknown; error: { message: string } | null };

vi.mock("./repository", () => {
  const chain: any = new Proxy(() => chain, {
    get: (_t, prop) =>
      prop === "then"
        ? (resolve: (v: unknown) => void) => resolve(result)
        : chain,
    apply: () => chain,
  });
  return {
    data: { from: () => chain },
    paginate: () => ({ from: 0, to: 9 }),
    unwrapList: vi.fn(),
    unwrapOne: vi.fn(),
    unwrapVoid: vi.fn(),
  };
});

const { getWeeklyStatsRows } = await import("./fieldReportsRepo");

beforeEach(() => {
  result = { data: [], error: null };
});

describe("getWeeklyStatsRows", () => {
  it("returns the rows on success", async () => {
    const rows = [{ report_date: "2026-12-01", published_to_client: true }];
    result = { data: rows, error: null };
    await expect(getWeeklyStatsRows("2026-10-12")).resolves.toEqual(rows);
  });

  it("throws on a query error instead of reporting an empty eight weeks", async () => {
    result = { data: null, error: { message: "permission denied" } };
    await expect(getWeeklyStatsRows("2026-10-12")).rejects.toThrow(
      "permission denied"
    );
  });
});
