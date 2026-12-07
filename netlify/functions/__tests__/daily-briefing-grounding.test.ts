/**
 * The Daily Briefing goes out by in-app notification, email and SMS with no
 * one reviewing it first, so a dollar figure the snapshot doesn't hold must
 * arrive marked VERIFY rather than as fact.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { invokeLLM, inserted, sendEmail, sendSms } = vi.hoisted(() => ({
  invokeLLM: vi.fn(),
  inserted: [] as Record<string, unknown>[],
  sendEmail: vi.fn(async () => ({ ok: true })),
  sendSms: vi.fn(async () => ({ ok: true })),
}));

vi.mock("@netlify/functions", () => ({
  // Expose the scheduled function's body directly.
  schedule: (_cron: string, fn: () => unknown) => fn,
}));
vi.mock("../../../server/_core/llm", () => ({
  invokeLLM,
  isLLMConfigured: () => true,
}));
vi.mock("../../../server/_core/opsSnapshot", () => ({
  buildOpsSnapshot: async () => ({
    text:
      "OPERATIONAL DATA SNAPSHOT (JSON):\n" +
      JSON.stringify({ rollups: { totalContracted: 300000 } }),
    rollups: {},
    weatherSensitiveUpcoming: [],
  }),
}));
vi.mock("../../../server/_core/weather", () => ({
  getEugeneForecast: async () => [],
}));
vi.mock("../../../server/_core/delivery", () => ({ sendEmail, sendSms }));
vi.mock("../../../server/db", () => {
  /** A chainable query that resolves to `result`. */
  const query = (result: unknown): unknown =>
    new Proxy(Promise.resolve(result), {
      get(target, prop) {
        if (prop === "then") return target.then.bind(target);
        return () => query(result);
      },
    });
  return {
    db: {
      from: (table: string) => {
        if (table === "users") return query({ data: [{ id: "admin-1" }] });
        // notifications: nothing sent yet today; record what gets inserted.
        return new Proxy(query({ data: [] }) as object, {
          get(target, prop) {
            if (prop === "insert") {
              return async (row: Record<string, unknown>) => {
                inserted.push(row);
                return { error: null };
              };
            }
            return Reflect.get(target, prop);
          },
        });
      },
    },
  };
});

import { handler } from "../daily-briefing";

const run = () => (handler as unknown as () => Promise<unknown>)();

beforeEach(() => {
  inserted.length = 0;
  invokeLLM.mockReset();
  sendEmail.mockClear();
  sendSms.mockClear();
});

describe("daily-briefing money grounding", () => {
  it("delivers a grounded briefing unchanged", async () => {
    invokeLLM.mockResolvedValue({ text: "All quiet. $300,000 contracted." });
    await run();
    expect(inserted).toHaveLength(1);
    expect(inserted[0].body).toBe("All quiet. $300,000 contracted.");
  });

  it("marks an invented figure VERIFY in every channel", async () => {
    invokeLLM.mockResolvedValue({
      text: "Expect about $42,000 in change orders this month.",
    });
    await run();
    const body = inserted[0].body as string;
    expect(body).toMatch(/^Expect about \$42,000/);
    expect(body).toMatch(/VERIFY: \$42,000 is not in your live data/);
    // Email and SMS carry the same validated text, not the raw model output.
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ text: body })
    );
    expect(sendSms).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining("VERIFY") })
    );
  });
});
