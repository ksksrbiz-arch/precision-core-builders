import { describe, expect, it } from "vitest";
import { QUICK_PROMPTS } from "./AIChatBox";
import { isPricingRequest } from "../../../netlify/functions/_utils/publicPricingPolicy";

describe("AIChatBox quick prompts", () => {
  it.each(QUICK_PROMPTS)(
    "'%s' is answerable on the public surface (no pricing deflection)",
    prompt => {
      expect(isPricingRequest(prompt)).toBe(false);
    }
  );

  it("never asks the public advisor for live project data", () => {
    for (const p of QUICK_PROMPTS) {
      expect(p).not.toMatch(/\b(my|our|tasks?|schedule for|client update)\b/i);
    }
  });
});
