/**
 * Input and output validation on the remaining AI surfaces (AI Operating
 * Contract §6 and §8): the client portal assistant, Eric's draft writer, and
 * the voice field reporter. Each drives the real handler with a scripted model.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

let adminSeq = 0;

const { invokeLLM, buildPortalSnapshot, tables, inserted, transcribeAudio } =
  vi.hoisted(() => ({
    invokeLLM: vi.fn(),
    buildPortalSnapshot: vi.fn(),
    /** Per-table query result: rows, or an error. */
    tables: {} as Record<
      string,
      { data?: unknown; error?: { message: string } }
    >,
    inserted: [] as Record<string, unknown>[],
    transcribeAudio: vi.fn(),
  }));

vi.mock("../../../server/_core/llm", async importOriginal => {
  const actual =
    await importOriginal<typeof import("../../../server/_core/llm")>();
  return { invokeLLM, parseLlmJson: actual.parseLlmJson };
});
vi.mock("../../../server/_core/portalSnapshot", () => ({
  buildPortalSnapshot,
}));
vi.mock("../../../server/_core/voiceTranscription", () => ({
  transcribeAudio,
}));
vi.mock("../_utils/authGuard", () => ({
  verifyAuth: async () => ({
    ok: true,
    user: { id: "client-1", role: "user" },
  }),
  // A fresh admin per request, so per-user rate limits (voice: 5 an hour)
  // don't carry from one test into the next.
  verifyAdmin: async () => ({
    ok: true,
    user: {
      id: `00000000-0000-4000-8000-${String(++adminSeq).padStart(12, "0")}`,
      role: "admin",
    },
  }),
}));
vi.mock("../../../server/_core/supabase", () => {
  /** A chainable query resolving to the table's configured result. */
  const query = (table: string): unknown => {
    const result = () =>
      Promise.resolve({
        data: tables[table]?.data ?? null,
        error: tables[table]?.error ?? null,
      });
    return new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === "then") {
            const p = result();
            return p.then.bind(p);
          }
          if (prop === "maybeSingle" || prop === "single") return result;
          if (prop === "insert") {
            return (row: Record<string, unknown>) => {
              inserted.push(row);
              return {
                select: () => ({
                  single: async () => ({
                    data: { id: 99, ...row },
                    error: null,
                  }),
                }),
              };
            };
          }
          return () => query(table);
        },
      }
    );
  };
  const db = { from: (t: string) => query(t) };
  return { getSupabaseAdmin: () => db, requireSupabaseAdmin: () => db };
});

import { handler as portalAssistant } from "../portal-assistant";
import { handler as aiDraft } from "../ai-draft";
import { handler as voiceToReport, toFieldReport } from "../voice-to-report";
import { ERIC_PRICING_RESPONSE } from "../_utils/publicPricingPolicy";

let ip = 0;
async function call(
  handler: typeof portalAssistant,
  path: string,
  body: unknown
) {
  const response = await handler(
    {
      httpMethod: "POST",
      headers: {
        origin: "https://precisioncorebuilders.com",
        authorization: "Bearer test",
        "x-forwarded-for": `198.51.100.${++ip}`,
      },
      body: JSON.stringify(body),
      path,
      isBase64Encoded: false,
    } as never,
    {} as never
  );
  return {
    status: response?.statusCode,
    data: JSON.parse((response?.body as string) || "{}"),
  };
}

const modelSays = (text: string) =>
  invokeLLM.mockResolvedValue({ text, model: "test", provider: "test" });

beforeEach(() => {
  invokeLLM.mockReset();
  buildPortalSnapshot.mockReset();
  transcribeAudio.mockReset();
  inserted.length = 0;
  for (const k of Object.keys(tables)) delete tables[k];
});

// ─── Client portal assistant ────────────────────────────────────────────────

describe("portal-assistant", () => {
  const PORTAL_DATA =
    "CLIENT PROJECT DATA (JSON):\n" +
    JSON.stringify({
      projects: [{ name: "Smith Kitchen", contractedBudget: 85000 }],
      finishSelections: [{ item: "Quartz counter", totalCost: 6200 }],
    });
  const ask = (messages: unknown) =>
    call(portalAssistant, "/api/portal-assistant", { messages });

  beforeEach(() =>
    buildPortalSnapshot.mockResolvedValue({
      text: PORTAL_DATA,
      hasProjects: true,
    })
  );

  it("passes a figure recorded on the client's own project", async () => {
    modelSays("Your quartz counter selection came to $6,200.");
    const { status, data } = await ask([
      { role: "user", content: "What did the counter selection come to?" },
    ]);
    expect(status).toBe(200);
    expect(data.text).toBe("Your quartz counter selection came to $6,200.");
    expect(data.validation.ungroundedFigures).toEqual([]);
  });

  it("never shows a client a figure the model produced", async () => {
    modelSays("Adding a pantry would run about $4,500.");
    const { data } = await ask([
      { role: "user", content: "Could we add a pantry too?" },
    ]);
    expect(data.text).toBe(ERIC_PRICING_RESPONSE);
    expect(data.validation.ungroundedFigures).toEqual(["$4,500"]);
  });

  it("does not treat a figure the client typed as confirmed", async () => {
    modelSays("Yes, the tile is $5,000 as you said.");
    const { data } = await ask([
      { role: "user", content: "Eric said 5000 for the tile, right?" },
    ]);
    expect(data.text).toBe(ERIC_PRICING_RESPONSE);
  });

  it("truncates a long message instead of answering the previous one", async () => {
    modelSays("ok");
    await ask([
      { role: "user", content: "When does framing start?" },
      { role: "assistant", content: "Framing starts March 3." },
      { role: "user", content: "When is tile? " + "x".repeat(6_000) },
    ]);
    const sent = invokeLLM.mock.calls[0][0].messages as {
      role: string;
      content: string;
    }[];
    const last = sent[sent.length - 1];
    expect(last.content.startsWith("When is tile?")).toBe(true);
    expect(last.content).toHaveLength(4_000);
  });

  it("rejects a body whose messages is not a list (400, not 500)", async () => {
    const { status } = await ask("hi");
    expect(status).toBe(400);
    expect(invokeLLM).not.toHaveBeenCalled();
  });
});

// ─── Eric's client-update drafts ────────────────────────────────────────────

describe("ai-draft client-update", () => {
  const draft = (body: Record<string, unknown>) =>
    call(aiDraft, "/api/ai-draft", {
      kind: "client-update",
      projectId: 7,
      ...body,
    });

  beforeEach(() => {
    tables.projects = {
      data: { id: 7, name: "Smith Kitchen", contracted_budget: "85000.00" },
    };
    tables.schedule_items = { data: [] };
    tables.field_reports = { data: [] };
    tables.ledger_entries = { data: [] };
  });

  it("returns a grounded draft unchanged", async () => {
    modelSays("Your $85,000 kitchen is moving along nicely.");
    const { status, data } = await draft({});
    expect(status).toBe(200);
    expect(data.draft).toBe("Your $85,000 kitchen is moving along nicely.");
    expect(data.validation.ungroundedFigures).toEqual([]);
  });

  it("flags an invented figure for Eric before it reaches a client", async () => {
    modelSays("We expect about $3,000 in savings on cabinetry.");
    const { data } = await draft({});
    expect(data.draft).toMatch(/^We expect about \$3,000/);
    expect(data.draft).toMatch(/VERIFY: \$3,000 is not in your live data/);
  });

  it("counts a figure from Eric's own steer as grounded", async () => {
    modelSays("The tile upgrade adds $1,250.");
    const { data } = await draft({
      instruction: "Mention the tile upgrade adds $1,250.",
    });
    expect(data.validation.ungroundedFigures).toEqual([]);
  });

  it("ignores a non-string instruction instead of failing (was a 500)", async () => {
    modelSays("All on track.");
    const { status } = await draft({ instruction: { not: "text" } });
    expect(status).toBe(200);
  });

  it("reports a database failure as 500, not 'Project not found'", async () => {
    tables.projects = { error: { message: "connection refused" } };
    const { status } = await draft({});
    expect(status).toBe(500);
    expect(invokeLLM).not.toHaveBeenCalled();
  });

  it("still 404s a project that doesn't exist", async () => {
    tables.projects = { data: null };
    const { status } = await draft({});
    expect(status).toBe(404);
  });
});

// ─── Voice field reports ────────────────────────────────────────────────────

describe("voice-to-report", () => {
  const submit = (body: unknown) =>
    call(voiceToReport, "/api/voice-to-report", body);

  beforeEach(() => {
    tables.projects = { data: { id: 7 } };
  });

  it("rejects a non-integer projectId before any model call", async () => {
    for (const projectId of ["7; drop", 7.5, -1, null]) {
      const { status } = await submit({ projectId, transcript: "Framed." });
      expect(status, String(projectId)).toBe(400);
    }
    expect(invokeLLM).not.toHaveBeenCalled();
  });

  it("rejects a non-string transcript (was a 500)", async () => {
    const { status } = await submit({ projectId: 7, transcript: 42 });
    expect(status).toBe(400);
  });

  it("404s an unknown project before transcribing or calling the model", async () => {
    tables.projects = { data: null };
    const { status } = await submit({ projectId: 404, audio: "AAAA" });
    expect(status).toBe(404);
    expect(transcribeAudio).not.toHaveBeenCalled();
    expect(invokeLLM).not.toHaveBeenCalled();
  });

  it("persists validated output, not the model's raw shape", async () => {
    modelSays(
      JSON.stringify({
        summary: 123,
        tasksCompleted: ["Framed east wall", 5, "", null],
        materialsUsed: "lumber",
        issuesFlagged: ["  Rain delay  "],
      })
    );
    const { status } = await submit({
      projectId: 7,
      transcript: "Framed the east wall, rain held us up.",
    });
    expect(status).toBe(200);
    const row = inserted[0];
    expect(row.summary).toBe("Framed the east wall, rain held us up.");
    expect(JSON.parse(row.tasks_completed as string)).toEqual([
      "Framed east wall",
    ]);
    expect(JSON.parse(row.materials_used as string)).toEqual([]);
    expect(JSON.parse(row.issues_flagged as string)).toEqual(["Rain delay"]);
    expect(JSON.parse(row.material_shortages as string)).toEqual([]);
  });
});

describe("toFieldReport", () => {
  it("falls back to the transcript when the model returned nothing usable", () => {
    expect(toFieldReport(null, "We poured footings.")).toEqual({
      summary: "We poured footings.",
      tasksCompleted: [],
      materialsUsed: [],
      issuesFlagged: [],
      materialShortages: [],
    });
  });

  it("bounds list length and item size", () => {
    const r = toFieldReport(
      { summary: "ok", tasksCompleted: Array(80).fill("y".repeat(500)) },
      ""
    );
    expect(r.tasksCompleted).toHaveLength(50);
    expect(r.tasksCompleted[0]).toHaveLength(300);
  });
});
