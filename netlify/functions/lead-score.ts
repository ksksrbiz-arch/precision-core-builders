import { scoreLead } from "../../server/_core/leadScoring";
import { withGuards } from "./_lib/http";
import { isLLMConfigError } from "./_lib/llm/prompts";
import { z } from "zod";

// Admin-only: the Command Center's lead board is the only caller. It used to
// be `auth: "none"`, which let anyone on the internet spend the LLM budget.
// Fields still feed straight into an LLM prompt (server/_core/leadScoring.ts),
// so every one stays bounded against token inflation.
const leadSchema = z
  .object({
    name: z.string().trim().max(200).optional(),
    projectType: z.string().trim().max(200).optional(),
    budget: z.string().trim().max(100).optional(),
    location: z.string().trim().max(200).optional(),
    timeline: z.string().trim().max(100).optional(),
    message: z.string().trim().max(3_000).optional(),
    description: z.string().trim().max(3_000).optional(),
  })
  .refine(v => v.name || v.projectType, {
    message: "Please provide at least a lead name or project type.",
  });

export const handler = withGuards(
  {
    methods: ["POST"],
    auth: "admin",
    rateLimit: {
      key: ({ user }) => `lead-score:${user?.id}`,
      maxRequests: 30,
      windowMs: 60_000,
    },
  },
  async ({ event, json, error }) => {
    try {
      const rawLead = JSON.parse(event.body ?? "{}");
      const parsed = leadSchema.safeParse(rawLead);
      if (!parsed.success) {
        return error(
          400,
          parsed.error.issues[0]?.message ?? "Invalid lead data."
        );
      }

      const score = await scoreLead(parsed.data);
      return json(200, score);
    } catch (err) {
      console.error("[lead-score]", err);
      const configError = isLLMConfigError(err);
      return error(
        configError ? 503 : 500,
        configError
          ? "AI service is not configured. Please contact the site administrator."
          : "Lead scoring temporarily unavailable. Please try again."
      );
    }
  }
);
