/**
 * Portal Assistant — POST /api/portal-assistant
 *
 * A client-facing conversational assistant for the project portal. Answers a
 * client's questions about THEIR OWN project (status, schedule, recent updates,
 * finish selections, client-visible decisions) using a strictly client-scoped,
 * client-safe snapshot. Requires an authenticated user; data is scoped to the
 * caller's own client record, so internal cost/margin/vendor/lead data is never
 * exposed.
 */
import { invokeLLM } from "../../server/_core/llm";
import { buildPortalSnapshot } from "../../server/_core/portalSnapshot";
import { withGuards } from "./_lib/http";
import { PROMPTS, isLLMConfigError } from "./_lib/llm/prompts";
import { routeAi } from "../../server/_core/ai/router";
import { specialistPrompt } from "../../server/_core/ai/specialists";
import { z } from "zod";
import { ungroundedDollarFigures } from "../../server/_core/ai/moneyGrounding";
import {
  ERIC_PRICING_RESPONSE,
  isPricingRequest,
} from "./_utils/publicPricingPolicy";

/**
 * Input budget: the last 12 turns, each capped at 4,000 characters. A long
 * message is truncated, not dropped — dropping it made the assistant answer
 * the client's previous question instead of the one they just asked.
 */
const MAX_MESSAGES = 12;
const MAX_CONTENT_CHARS = 4_000;
const portalMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().transform(s => s.slice(0, MAX_CONTENT_CHARS)),
});

export const handler = withGuards(
  {
    methods: ["POST"],
    // Any authenticated user — data is scoped to their own client record.
    auth: "user",
    // Rate limit: 15 questions per minute per user.
    rateLimit: {
      key: ({ user }) => `portal-assistant:${user?.id}`,
      maxRequests: 15,
      windowMs: 60_000,
    },
  },
  async ({ event, user, json, error }) => {
    try {
      const body = JSON.parse(event.body ?? "{}") as { messages?: unknown };
      const raw = Array.isArray(body.messages) ? body.messages : [];
      const messages = raw
        .flatMap((m: unknown) => {
          const parsed = portalMessageSchema.safeParse(m);
          return parsed.success ? [parsed.data] : [];
        })
        .slice(-MAX_MESSAGES);

      if (!messages.length) {
        return error(400, "No messages provided.");
      }

      // PORTAL surface: reaches client-liaison and the public contracts, and
      // can never route into an internal operational specialist.
      const lastUserMessage =
        [...messages].reverse().find(m => m.role === "user")?.content ?? "";
      if (isPricingRequest(lastUserMessage)) {
        return json(200, {
          text: ERIC_PRICING_RESPONSE,
          route: "client-liaison",
        });
      }
      const snapshot = await buildPortalSnapshot(user!.id);
      const route = routeAi({ message: lastUserMessage, surface: "portal" });

      const result = await invokeLLM({
        feature: "portal-assistant",
        userId: user!.id,
        messages: [
          {
            role: "system",
            content: [
              PROMPTS.portalAssistant,
              specialistPrompt(route.id),
              "Never calculate a new price, cost estimate, or budget range. Eric prepares all project pricing. Refer new pricing questions to Eric.",
              snapshot.text,
            ].join("\n\n"),
          },
          ...messages,
        ],
        maxTokens: 700,
        temperature: 0.4,
      });

      // Output validation (contract §8). The client may hear figures already
      // recorded on their project — the contract amount, a selection's cost,
      // a logged decision's budget impact. A figure the model produced itself
      // is a price Eric never gave, and a VERIFY note can't un-show it to a
      // client, so the whole answer falls back to the pricing hand-off.
      // Only the project's own records count as a source: a figure the client
      // typed ("Eric said 5000, right?") must not come back confirmed.
      const ungrounded = ungroundedDollarFigures(result.text, [snapshot.text]);
      if (ungrounded.length) {
        console.warn(
          "[portal-assistant] replaced an answer with ungrounded figures:",
          ungrounded.join(", ")
        );
      }

      return json(200, {
        text: ungrounded.length ? ERIC_PRICING_RESPONSE : result.text,
        validation: { ungroundedFigures: ungrounded },
        provider: result.provider,
        hasProjects: snapshot.hasProjects,
        route: route.id,
        routeReason: route.reason,
      });
    } catch (err) {
      console.error("[portal-assistant]", err);
      const isConfigError = isLLMConfigError(err);
      return error(
        isConfigError ? 503 : 500,
        isConfigError
          ? "The assistant isn't available right now. Please check back soon."
          : "The assistant is temporarily unavailable. Please try again."
      );
    }
  }
);
