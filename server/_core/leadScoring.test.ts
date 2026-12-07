/**
 * Lead scoring must never let the model originate a dollar figure
 * (CLAUDE.md non-negotiable 4). The scorer used to ask for — and return — an
 * `estimatedValue`, which the Command Center showed as "Est. value" and the
 * ops co-pilot then repeated as fact.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeLLM = vi.fn();
vi.mock("./llm", async () => {
  const actual = await vi.importActual<typeof import("./llm")>("./llm");
  return { ...actual, invokeLLM: (...a: unknown[]) => invokeLLM(...a) };
});

const { scoreLead, LEAD_SCORE_SYSTEM_PROMPT } = await import("./leadScoring");

function modelSays(json: Record<string, unknown>) {
  invokeLLM.mockResolvedValueOnce({ text: JSON.stringify(json) });
}

beforeEach(() => invokeLLM.mockReset());

describe("scoreLead", () => {
  it("does not ask the model for a dollar figure", () => {
    expect(LEAD_SCORE_SYSTEM_PROMPT).not.toMatch(/estimatedValue/);
    expect(LEAD_SCORE_SYSTEM_PROMPT).toMatch(
      /do not state or estimate any dollar amount/i
    );
  });

  it("drops a dollar figure the model volunteers anyway", async () => {
    modelSays({
      score: 88,
      priority: "high",
      reasoning: "Clear scope, local.",
      suggestedAction: "Call today.",
      estimatedValue: 450000,
    });
    const scored = await scoreLead({ name: "Jane", projectType: "ADU" });
    expect(scored).toEqual({
      score: 88,
      priority: "high",
      reasoning: "Clear scope, local.",
      suggestedAction: "Call today.",
    });
    expect(scored).not.toHaveProperty("estimatedValue");
  });

  it("clamps the score and derives priority when the model garbles it", async () => {
    modelSays({ score: 140, priority: "critical" });
    const scored = await scoreLead({ name: "Sam" });
    expect(scored.score).toBe(100);
    expect(scored.priority).toBe("urgent");
    expect(scored.reasoning).toBe("");
  });
});
