import { beforeEach, describe, expect, it, vi } from "vitest";

/** Filters applied to the materials query, in call order. */
const { calls, getArchivedProjectIds } = vi.hoisted(() => ({
  calls: [] as string[],
  getArchivedProjectIds: vi.fn(),
}));
vi.mock("./repository", () => {
  const query: Record<string, unknown> = {};
  for (const m of ["select", "order", "range", "eq", "or"]) {
    query[m] = (...args: unknown[]) => {
      if (m === "eq" || m === "or") calls.push(`${m} ${args.join(" ")}`);
      return query;
    };
  }
  query.then = (resolve: (v: unknown) => unknown) =>
    resolve({ data: [], error: null, count: 0 });
  return {
    data: { from: () => query },
    paginate: () => ({ from: 0, to: 9 }),
    unwrapList: (r: { data: unknown[]; count: number }) => ({
      data: r.data,
      total: r.count,
    }),
    unwrapVoid: () => undefined,
  };
});
vi.mock("./projectsRepo", async importOriginal => {
  const actual = await importOriginal<typeof import("./projectsRepo")>();
  return {
    liveProjectFilter: actual.liveProjectFilter,
    getArchivedProjectIds: () => getArchivedProjectIds(),
  };
});

import { computeIsShortage, listMaterials } from "./materialsRepo";

describe("listMaterials liveProjectsOnly", () => {
  beforeEach(() => {
    calls.length = 0;
    getArchivedProjectIds.mockReset();
  });

  it("leaves out archived projects' materials but keeps unassigned stock", async () => {
    getArchivedProjectIds.mockResolvedValue([4, 11]);
    await listMaterials({ shortagesOnly: true, liveProjectsOnly: true });
    expect(calls).toEqual([
      "eq is_shortage true",
      "or project_id.is.null,project_id.not.in.(4,11)",
    ]);
  });

  it("adds no filter when nothing is archived", async () => {
    getArchivedProjectIds.mockResolvedValue([]);
    await listMaterials({ shortagesOnly: true, liveProjectsOnly: true });
    expect(calls).toEqual(["eq is_shortage true"]);
  });

  it("is opt-in: the Materials page still lists everything", async () => {
    await listMaterials({ shortagesOnly: true });
    expect(calls).toEqual(["eq is_shortage true"]);
    expect(getArchivedProjectIds).not.toHaveBeenCalled();
  });
});

describe("computeIsShortage", () => {
  it("is true when ordered is less than needed", () => {
    expect(computeIsShortage(10, 3)).toBe(true);
    expect(computeIsShortage(10, 0)).toBe(true);
    expect(computeIsShortage(10, null)).toBe(true);
    expect(computeIsShortage(10, undefined)).toBe(true);
  });

  it("is false when ordered meets or exceeds needed", () => {
    expect(computeIsShortage(10, 10)).toBe(false);
    expect(computeIsShortage(10, 12)).toBe(false);
  });

  it("is false when needed is missing or non-numeric", () => {
    expect(computeIsShortage(null, 5)).toBe(false);
    expect(computeIsShortage(undefined, 5)).toBe(false);
    expect(computeIsShortage(Number.NaN, 5)).toBe(false);
  });

  it("accepts string numbers (Postgrest decimal shape)", () => {
    expect(computeIsShortage("8", "2")).toBe(true);
    expect(computeIsShortage("8", "8")).toBe(false);
  });
});
