/**
 * The Ops Co-pilot grounds itself on this snapshot. Actual cost must come from
 * the ledger (cost_adjustment entries), not the stale `projects.actual_cost`
 * column — otherwise every project looks free and "over budget" never fires.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tables: Record<string, unknown[]> = {};
/** Exact counts the mocked DB reports for head/count queries, by table. */
const counts: Record<string, number> = {};
/** Every `.is(col, null)` filter applied, by table. */
const isFilters: Record<string, string[]> = {};
/** Every `.not(...)` / `.or(...)` filter applied, by table, as one string. */
const notFilters: Record<string, string[]> = {};
const orFilters: Record<string, string[]> = {};

vi.mock("../db", () => {
  function chain(table: string): any {
    const result = Promise.resolve({
      data: tables[table] ?? [],
      error: null,
      count: counts[table],
    });
    const proxy: any = new Proxy(result, {
      get(target, prop) {
        if (prop === "then") return target.then.bind(target);
        if (prop === "is") {
          return (col: string) => {
            (isFilters[table] ??= []).push(col);
            return proxy;
          };
        }
        if (prop === "not") {
          return (...args: string[]) => {
            (notFilters[table] ??= []).push(args.join(" "));
            return proxy;
          };
        }
        if (prop === "or") {
          return (filter: string) => {
            (orFilters[table] ??= []).push(filter);
            return proxy;
          };
        }
        // Every builder method (select/order/limit/eq/neq/...) is chainable.
        return () => proxy;
      },
    });
    return proxy;
  }
  return { db: { from: (t: string) => chain(t) } };
});

const getCostAdjustmentTotals = vi.fn();
const getArchivedProjectIds = vi.fn();
vi.mock("../_data/projectsRepo", async importOriginal => {
  const actual = await importOriginal<typeof import("../_data/projectsRepo")>();
  return {
    // The filter builders are pure — use the real ones.
    archivedIdList: actual.archivedIdList,
    liveProjectFilter: actual.liveProjectFilter,
    getCostAdjustmentTotals: () => getCostAdjustmentTotals(),
    getArchivedProjectIds: () => getArchivedProjectIds(),
  };
});

import { buildOpsSnapshot } from "./opsSnapshot";

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k];
  for (const k of Object.keys(counts)) delete counts[k];
  for (const k of Object.keys(isFilters)) delete isFilters[k];
  for (const k of Object.keys(notFilters)) delete notFilters[k];
  for (const k of Object.keys(orFilters)) delete orFilters[k];
  getCostAdjustmentTotals.mockReset();
  getArchivedProjectIds.mockReset();
  getArchivedProjectIds.mockResolvedValue([]);
  tables.projects = [
    {
      id: 1,
      name: "Canby Farmhouse",
      status: "in_progress",
      contracted_budget: "100000.00",
      estimated_budget: "110000.00",
      // Stale column that must be ignored:
      actual_cost: "0",
      completion_percent: 40,
    },
    {
      id: 2,
      name: "Eugene ADU",
      status: "contracted",
      contracted_budget: "200000.00",
      estimated_budget: "190000.00",
      actual_cost: "999999",
      completion_percent: 5,
    },
  ];
});

describe("buildOpsSnapshot", () => {
  it("derives actual cost and over-budget flags from ledger totals", async () => {
    getCostAdjustmentTotals.mockResolvedValue(new Map([[1, 120000]]));

    const snap = await buildOpsSnapshot();

    expect(snap.rollups.totalActualCost).toBe(120000);
    expect(snap.rollups.totalContracted).toBe(300000);
    expect(snap.rollups.projectsOverBudget).toEqual([
      // The overrun is computed in code, so the model never has to subtract.
      "Canby Farmhouse (actual $120,000 > contracted $100,000, over by $20,000)",
    ]);

    const payload = JSON.parse(snap.text.slice(snap.text.indexOf("{")));
    const byName = Object.fromEntries(
      payload.projects.map((p: any) => [p.name, p])
    );
    expect(byName["Canby Farmhouse"].actualCost).toBe(120000);
    // The stale 999999 column must not leak through for the other project.
    expect(byName["Eugene ADU"].actualCost).toBeNull();
  });

  it("degrades to zero cost (not a crash) when the ledger lookup fails", async () => {
    getCostAdjustmentTotals.mockRejectedValue(new Error("db down"));

    const snap = await buildOpsSnapshot();

    expect(snap.rollups.totalActualCost).toBe(0);
    expect(snap.rollups.projectsOverBudget).toEqual([]);
  });

  it("excludes archived projects, like the Command Center does", async () => {
    getCostAdjustmentTotals.mockResolvedValue(new Map());
    await buildOpsSnapshot();
    // One filter for the project list, one for the project count.
    expect(isFilters.projects).toEqual(["archived_at", "archived_at"]);
  });

  it("keeps archived projects' rows out of every child table", async () => {
    getCostAdjustmentTotals.mockResolvedValue(new Map());
    getArchivedProjectIds.mockResolvedValue([7, 9]);

    await buildOpsSnapshot();

    // project_id is NOT NULL on these, so a plain NOT IN is exact.
    for (const t of ["schedule_items", "ledger_entries", "field_reports"]) {
      expect(notFilters[t], t).toEqual(["project_id in (7,9)"]);
    }
    // Nullable project_id: rows with no project (stock materials, unattached
    // estimates) must survive, so these OR the nulls back in. Materials is
    // filtered twice: the shortage list and the shortage count.
    const keep = "project_id.is.null,project_id.not.in.(7,9)";
    expect(orFilters.estimates).toEqual([keep]);
    expect(orFilters.materials).toEqual([keep, keep]);
  });

  it("applies no child-table filter when nothing is archived", async () => {
    getCostAdjustmentTotals.mockResolvedValue(new Map());
    await buildOpsSnapshot();
    expect(notFilters).toEqual({});
    expect(orFilters).toEqual({});
  });

  it("still builds (unfiltered) when the archived lookup fails", async () => {
    getCostAdjustmentTotals.mockResolvedValue(new Map());
    getArchivedProjectIds.mockRejectedValue(new Error("db down"));
    tables.schedule_items = [
      { title: "Frame walls", project_id: 1, planned_end: "2000-01-01" },
    ];
    const snap = await buildOpsSnapshot();
    expect(snap.rollups.overdueTasks).toEqual([
      "Frame walls [Canby Farmhouse]",
    ]);
    expect(orFilters).toEqual({});
  });

  it("reports exact counts, not the length of the capped lists", async () => {
    getCostAdjustmentTotals.mockResolvedValue(new Map());
    // The lists are capped at 40 / 20 / 25 rows but the real totals are larger.
    counts.projects = 52;
    counts.pcb_leads = 87;
    counts.materials = 131;

    const snap = await buildOpsSnapshot();

    expect(snap.rollups.projectCount).toBe(52);
    expect(snap.rollups.openLeads).toBe(87);
    expect(snap.rollups.materialShortages).toBe(131);
  });

  it("falls back to the list length when a count query is unavailable", async () => {
    getCostAdjustmentTotals.mockResolvedValue(new Map());
    const snap = await buildOpsSnapshot();
    expect(snap.rollups.projectCount).toBe(2);
  });

  describe("overdue tasks use the Pacific business date", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("does not flag a task due today as overdue in the evening", async () => {
      getCostAdjustmentTotals.mockResolvedValue(new Map());
      // 2026-12-07 17:30 PST — UTC has already rolled over to the 8th.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-08T01:30:00Z"));
      tables.schedule_items = [
        { title: "Due today", project_id: 1, planned_end: "2026-12-07" },
        { title: "Due yesterday", project_id: 1, planned_end: "2026-12-06" },
      ];

      const snap = await buildOpsSnapshot();

      expect(snap.rollups.overdueTasks).toEqual([
        "Due yesterday [Canby Farmhouse]",
      ]);
      expect(snap.text).toContain('"today":"2026-12-07"');
    });
  });
});
