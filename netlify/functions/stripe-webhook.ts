/**
 * stripe-webhook — Receives Stripe webhook events and records payment
 * completions in Supabase. Configure this endpoint in Stripe Dashboard:
 *   <your-site-url>/.netlify/functions/stripe-webhook
 * where <your-site-url> is the value of VITE_SITE_URL (e.g.
 * https://precisioncorebuilders.com or https://precision-core.netlify.app).
 *
 * Security: every request is verified with the Stripe-Signature header
 * against STRIPE_WEBHOOK_SECRET. Unsigned or tampered events are rejected
 * before any database write happens.
 *
 * Events handled:
 * - invoice.paid → record payment in billing_events
 * - checkout.session.completed → record payment link completion
 * - invoice.payment_failed → flag for follow-up
 * - charge.refunded → record refund + post negative ledger reversal
 *
 * Idempotency: the billing_events insert (UNIQUE stripe_event_id) is the gate.
 * Only the delivery that inserted the row posts to the ledger; a failed write
 * returns 500 so Stripe retries instead of the payment being silently lost.
 */
import type { Handler } from "@netlify/functions";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createHmac, timingSafeEqual } from "node:crypto";
import { ENV } from "../../server/_core/env";
import { requireSupabaseAdmin } from "../../server/_core/supabase";

/**
 * Coerce a Stripe metadata value into a positive integer project id.
 * Stripe metadata values arrive as strings; anything non-numeric → null.
 */
function parseProjectId(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const n = typeof raw === "number" ? raw : parseInt(String(raw), 10);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

/**
 * Resolve the PCB project id for a paid Stripe invoice. We look at the invoice
 * metadata first, then fall back to the first line item's metadata (Stripe
 * copies subscription/line metadata there). Returns null when unresolvable.
 */
function resolveInvoiceProjectId(data: Record<string, any>): number | null {
  return (
    parseProjectId(data.metadata?.project_id) ??
    parseProjectId(data.metadata?.projectId) ??
    parseProjectId(data.lines?.data?.[0]?.metadata?.project_id) ??
    null
  );
}

/**
 * Resolve the project a refunded charge belongs to.
 *
 * `charge.metadata` is empty for payments made through an invoice or a payment
 * link — the project id was stamped on the INVOICE / payment-link session, not
 * the charge — so reading it alone meant refunds never reached the ledger. Fall
 * back to the billing_events row we wrote when the payment landed, matched by
 * the charge's invoice id or payment intent.
 */
async function resolveRefundProjectId(
  db: SupabaseClient,
  charge: Record<string, any>
): Promise<number | null> {
  const direct =
    parseProjectId(charge.metadata?.project_id) ??
    parseProjectId(charge.metadata?.projectId);
  if (direct !== null) return direct;

  const lookups: Array<[string, string]> = [];
  if (typeof charge.invoice === "string" && charge.invoice) {
    lookups.push(["stripe_invoice_id", charge.invoice]);
  }
  if (typeof charge.payment_intent === "string" && charge.payment_intent) {
    lookups.push(["metadata->>payment_intent", charge.payment_intent]);
  }
  for (const [column, value] of lookups) {
    const { data, error } = await db
      .from("billing_events")
      .select("project_id")
      .eq(column, value)
      .limit(5);
    if (error) {
      console.error("[stripe-webhook] refund project lookup failed:", error);
      continue;
    }
    const hit = (data ?? []).find(
      (r: { project_id: number | null }) => r.project_id != null
    );
    const id = parseProjectId(hit?.project_id);
    if (id !== null) return id;
  }
  return null;
}

/** Postgres error codes the billing insert can hit. */
const PG_UNIQUE_VIOLATION = "23505";
const PG_FOREIGN_KEY_VIOLATION = "23503";

/**
 * Thrown when a write fails in a way Stripe should retry. The handler turns it
 * into a 500, and Stripe redelivers the event (with backoff, for up to 3 days).
 */
class RetryableWebhookError extends Error {}

/**
 * Record a Stripe event in billing_events — this insert IS the idempotency
 * gate. `stripe_event_id` is UNIQUE, so a redelivered (or concurrently
 * delivered) event fails with a unique violation and we report "duplicate";
 * only the delivery whose insert actually landed may post to the ledger.
 * (A read-then-write pre-check let two concurrent deliveries both pass and
 * both post the payment.)
 *
 * - "recorded":  new event, linked to `row.project_id` → safe to post ledger.
 * - "unlinked":  new event, but its project id doesn't exist (FK violation);
 *                recorded with no project so the money is still visible to
 *                admin, and nothing is posted to any ledger.
 * - "duplicate": already processed → do nothing more.
 *
 * Any other failure throws RetryableWebhookError so the payment isn't lost
 * behind a 200 that tells Stripe to stop retrying.
 */
async function recordBillingEvent(
  db: SupabaseClient,
  row: Record<string, unknown> & { project_id?: number | null }
): Promise<"recorded" | "unlinked" | "duplicate"> {
  const { error } = await db.from("billing_events").insert(row);
  if (!error) return "recorded";
  if (error.code === PG_UNIQUE_VIOLATION) return "duplicate";
  if (error.code === PG_FOREIGN_KEY_VIOLATION && row.project_id != null) {
    console.error(
      `[stripe-webhook] project ${row.project_id} not found; recording event ${String(row.stripe_event_id)} unlinked`
    );
    const retry = await db
      .from("billing_events")
      .insert({ ...row, project_id: null });
    if (!retry.error) return "unlinked";
    if (retry.error.code === PG_UNIQUE_VIOLATION) return "duplicate";
    console.error("[stripe-webhook] Insert error:", retry.error);
    throw new RetryableWebhookError("billing_events insert failed");
  }
  console.error("[stripe-webhook] Insert error:", error);
  throw new RetryableWebhookError("billing_events insert failed");
}

/**
 * Post a ledger entry for an event we just recorded. If the ledger write
 * fails, remove the billing_events row so Stripe's retry is not mistaken for
 * a duplicate — otherwise the payment would never reach the ledger.
 */
async function postLedgerOrRollback(
  db: SupabaseClient,
  stripeEventId: string,
  entry: Record<string, unknown>
): Promise<void> {
  const { error } = await db.from("ledger_entries").insert(entry);
  if (!error) return;
  console.error("[stripe-webhook] Ledger insert error:", error);
  const rollback = await db
    .from("billing_events")
    .delete()
    .eq("stripe_event_id", stripeEventId);
  if (rollback.error) {
    // The retry will now look like a duplicate. Make it loud: this payment
    // needs a manual ledger entry.
    console.error(
      `[stripe-webhook] MANUAL RECONCILIATION NEEDED: event ${stripeEventId} is in billing_events but not the ledger`,
      rollback.error
    );
  }
  throw new RetryableWebhookError("ledger insert failed");
}

/**
 * Amount of THIS refund, in cents. `charge.amount_refunded` is cumulative
 * across every refund on the charge, so using it on a second partial refund
 * would reverse the first one again. Stripe sends the prior cumulative value
 * in `previous_attributes`, which gives the exact delta on every API version;
 * `charge.refunds` (newest first) is only present on API versions before
 * 2022-11-15, so it is the fallback.
 */
export function refundDeltaCents(
  charge: Record<string, any>,
  previousAttributes: Record<string, any> | undefined
): number {
  const total = charge.amount_refunded;
  const before = previousAttributes?.amount_refunded;
  if (typeof total === "number" && typeof before === "number") {
    return Math.max(0, total - before);
  }
  const latest = charge.refunds?.data?.[0]?.amount;
  if (typeof latest === "number") return latest;
  return typeof total === "number" ? total : 0;
}

/**
 * Record a client payment in the project ledger so the immutable ledger and the
 * portal financials reflect real money received. Uses the "milestone" entry
 * type (the closest existing enum value for a payment milestone) and stores the
 * amount in dollars, matching the decimal columns elsewhere in the schema.
 */
async function recordLedgerPayment(
  db: SupabaseClient,
  stripeEventId: string,
  input: {
    projectId: number;
    amountCents: number;
    currency: string;
    invoiceId?: string | null;
    invoiceNumber?: string | null;
    invoiceUrl?: string | null;
    source: string;
  }
): Promise<void> {
  const dollars = (input.amountCents / 100).toFixed(2);
  const currency = (input.currency || "usd").toUpperCase();
  const ref = input.invoiceNumber || input.invoiceId || "";
  const title = ref ? `Payment received — ${ref}` : "Payment received";
  const description = ref
    ? `Client payment of $${dollars} ${currency} received via Stripe for ${input.source} ${ref}.`
    : `Client payment of $${dollars} ${currency} received via Stripe (${input.source}).`;

  await postLedgerOrRollback(db, stripeEventId, {
    project_id: input.projectId,
    author_id: null,
    entry_type: "milestone",
    title,
    description,
    amount_delta: dollars,
    document_url: input.invoiceUrl ?? null,
    document_name: ref ? `Invoice ${ref}` : null,
    visible_to_client: true,
  });
}

/**
 * Verify a Stripe webhook signature.
 * Mirrors `stripe.webhooks.constructEvent` so we don't pull in the SDK.
 *
 * @returns true when the signature is valid AND the timestamp is within
 *          `toleranceSeconds` of now (default 5 minutes — Stripe default).
 */
export function verifyStripeSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
  toleranceSeconds = 300,
  nowSeconds = Math.floor(Date.now() / 1000)
): boolean {
  if (!signatureHeader || !secret) return false;

  // Header format: "t=<timestamp>,v1=<sig1>,v1=<sig2>,..."
  let timestamp: string | null = null;
  const v1Sigs: string[] = [];
  for (const part of signatureHeader.split(",")) {
    const [k, v] = part.split("=");
    if (k === "t") timestamp = v ?? null;
    else if (k === "v1" && v) v1Sigs.push(v);
  }
  if (!timestamp || v1Sigs.length === 0) return false;

  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return false;
  if (Math.abs(nowSeconds - ts) > toleranceSeconds) return false;

  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`, "utf8")
    .digest("hex");
  const expectedBuf = Buffer.from(expected, "hex");

  return v1Sigs.some(sig => {
    const sigBuf = Buffer.from(sig, "hex");
    return (
      sigBuf.length === expectedBuf.length &&
      timingSafeEqual(sigBuf, expectedBuf)
    );
  });
}

export const handler: Handler = async event => {
  const headers = {
    "Content-Type": "application/json",
  };

  if (event.httpMethod !== "POST") {
    return { statusCode: 405, headers, body: "" };
  }

  // Reject unsigned events outright. Without a secret in the env we can't
  // trust anything that arrives — fail closed.
  if (!ENV.stripeWebhookSecret) {
    console.error("[stripe-webhook] STRIPE_WEBHOOK_SECRET not configured");
    return {
      statusCode: 503,
      headers,
      body: JSON.stringify({ error: "Webhook secret not configured" }),
    };
  }

  const rawBody = event.body ?? "";
  const sigHeader =
    (event.headers as Record<string, string | undefined>)["stripe-signature"] ??
    (event.headers as Record<string, string | undefined>)["Stripe-Signature"];

  if (!verifyStripeSignature(rawBody, sigHeader, ENV.stripeWebhookSecret)) {
    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({ error: "Invalid signature" }),
    };
  }

  let body: Record<string, any>;
  try {
    body = JSON.parse(rawBody || "{}");
  } catch (err) {
    console.warn("[stripe-webhook] invalid JSON payload", err);
    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({ error: "Invalid JSON in webhook body" }),
    };
  }
  const eventType: string = body.type ?? "";
  const data = body.data?.object;

  if (!data) {
    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({ error: "No event data" }),
    };
  }
  // The event id is the idempotency key; Stripe always sends one.
  if (typeof body.id !== "string" || !body.id) {
    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({ error: "No event id" }),
    };
  }

  const db = requireSupabaseAdmin();

  try {
    switch (eventType) {
      case "invoice.paid": {
        const projectId = resolveInvoiceProjectId(data);
        const outcome = await recordBillingEvent(db, {
          stripe_event_id: body.id,
          stripe_invoice_id: data.id,
          event_type: "invoice.paid",
          amount_cents: data.amount_paid ?? 0,
          currency: data.currency ?? "usd",
          client_email: data.customer_email ?? null,
          client_name: data.customer_name ?? null,
          description: data.description ?? data.lines?.data?.[0]?.description,
          invoice_url: data.hosted_invoice_url ?? null,
          invoice_pdf: data.invoice_pdf ?? null,
          project_id: projectId,
          metadata: {
            stripe_customer_id: data.customer,
            invoice_number: data.number,
          },
        });

        // Reconcile the payment into the project ledger — only for the
        // delivery that actually recorded the event, and only when it
        // belongs to a real project.
        if (projectId !== null && outcome === "recorded") {
          await recordLedgerPayment(db, body.id, {
            projectId,
            amountCents: data.amount_paid ?? 0,
            currency: data.currency ?? "usd",
            invoiceId: data.id,
            invoiceNumber: data.number,
            invoiceUrl: data.hosted_invoice_url,
            source: "invoice",
          });
        }
        break;
      }

      case "checkout.session.completed": {
        const projectId = parseProjectId(data.metadata?.project_id);
        const outcome = await recordBillingEvent(db, {
          stripe_event_id: body.id,
          event_type: "checkout.completed",
          amount_cents: data.amount_total ?? 0,
          currency: data.currency ?? "usd",
          client_email: data.customer_details?.email ?? null,
          client_name: data.customer_details?.name ?? null,
          description: `Payment link completion`,
          project_id: projectId,
          metadata: {
            payment_intent: data.payment_intent,
            payment_link: data.payment_link,
            session_id: data.id,
          },
        });

        if (projectId !== null && outcome === "recorded") {
          await recordLedgerPayment(db, body.id, {
            projectId,
            amountCents: data.amount_total ?? 0,
            currency: data.currency ?? "usd",
            invoiceId: data.invoice ?? null,
            invoiceNumber: null,
            invoiceUrl: null,
            source: "payment link",
          });
        }
        break;
      }

      case "invoice.payment_failed": {
        await recordBillingEvent(db, {
          stripe_event_id: body.id,
          stripe_invoice_id: data.id,
          event_type: "payment_failed",
          amount_cents: data.amount_due ?? 0,
          currency: data.currency ?? "usd",
          client_email: data.customer_email ?? null,
          client_name: data.customer_name ?? null,
          description: `Payment failed: ${data.last_finalization_error?.message ?? "unknown reason"}`,
          metadata: {
            attempt_count: data.attempt_count,
            next_attempt: data.next_payment_attempt,
          },
        });
        break;
      }

      case "charge.refunded": {
        const projectId = await resolveRefundProjectId(db, data);
        const latestRefund = data.refunds?.data?.[0];
        const refundCents = refundDeltaCents(
          data,
          body.data?.previous_attributes
        );

        const outcome = await recordBillingEvent(db, {
          stripe_event_id: body.id,
          event_type: "charge.refunded",
          amount_cents: refundCents,
          currency: data.currency ?? "usd",
          client_email:
            data.billing_details?.email ?? data.receipt_email ?? null,
          client_name: data.billing_details?.name ?? null,
          description: `Refund issued: ${latestRefund?.reason ?? "requested_by_customer"}`,
          project_id: projectId,
          metadata: {
            charge_id: data.id,
            refund_id: latestRefund?.id ?? null,
            payment_intent: data.payment_intent,
            amount_refunded_cumulative: data.amount_refunded ?? 0,
          },
        });

        // Post a negative ledger entry so the immutable ledger and the portal
        // financials reflect the reversal. Same idempotency gate as payments.
        if (projectId !== null && outcome === "recorded" && refundCents > 0) {
          const dollars = (-(refundCents / 100)).toFixed(2);
          const currency = (data.currency || "usd").toUpperCase();
          await postLedgerOrRollback(db, body.id, {
            project_id: projectId,
            author_id: null,
            entry_type: "milestone",
            title: "Refund issued",
            description: `Refund of ${(refundCents / 100).toFixed(2)} ${currency} issued via Stripe (charge ${data.id}).`,
            amount_delta: dollars,
            document_url: null,
            document_name: null,
            visible_to_client: true,
          });
        }
        break;
      }

      default:
        // Acknowledge but don't process unhandled events
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({ received: true, ignored: eventType }),
        };
    }

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ received: true, type: eventType }),
    };
  } catch (err) {
    console.error("[stripe-webhook] Error:", err);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        error: "Webhook processing failed",
      }),
    };
  }
};
