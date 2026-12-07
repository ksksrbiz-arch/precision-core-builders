/**
 * Client estimate reads must never include unsent drafts or internal working
 * fields. Records the query the repository builds against Supabase.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: Array<[string, unknown[]]> = [];

vi.mock("../db", () => {
  const result = Promise.resolve({ data: [], error: null, count: 0 });
  const builder: any = new Proxy(result, {
    get(target, prop) {
      if (prop === "then") return target.then.bind(target);
      return (...args: unknown[]) => {
        calls.push([String(prop), args]);
        return builder;
      };
    },
  });
  return {
    db: { from: (table: string) => (calls.push(["from", [table]]), builder) },
    paginate: () => ({ from: 0, to: 19 }),
  };
});

import { listEstimatesForClient } from "./estimatesRepo";

beforeEach(() => {
  calls.length = 0;
});

describe("listEstimatesForClient", () => {
  it("scopes to the client and to sent or approved estimates only", async () => {
    await listEstimatesForClient({ clientId: 7, projectId: 3 });

    expect(calls).toContainEqual(["eq", ["client_id", 7]]);
    expect(calls).toContainEqual(["eq", ["project_id", 3]]);
    expect(calls).toContainEqual([
      "or",
      ["sent_to_client.eq.true,approved_by_client.eq.true"],
    ]);
  });

  it("does not select internal working fields", async () => {
    await listEstimatesForClient({ clientId: 7 });

    const select = calls.find(([m]) => m === "select");
    const columns = String(select?.[1][0]);
    expect(columns).not.toContain("*");
    for (const internal of ["ai_reasoning", "additional_notes"]) {
      expect(columns).not.toContain(internal);
    }
    // Everything the portal Payments page renders is still there.
    for (const used of [
      "estimated_low",
      "estimated_mid",
      "estimated_high",
      "labor_cost",
      "materials_cost",
      "contingency",
      "sent_to_client",
      "approved_by_client",
      "expires_at",
      "projects(",
    ]) {
      expect(columns).toContain(used);
    }
  });
});
