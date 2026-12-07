-- Clients may read an estimate only once Eric has sent it.
--
-- `estimates_client_select` let a signed-in client SELECT every estimate linked
-- to their client record — including unsent drafts Eric is still working on —
-- straight from the browser (public anon key + their JWT), and the portal's
-- server query (estimates.listForClient) applied no filter either, so the
-- Payments page rendered drafts with a "Draft" badge. "Send" is the gate that
-- notifies the client; nothing before it should be visible. This is the same
-- class of leak as the October 2026 audit's S7 (unpublished field-report
-- drafts), and the same fix: the client SELECT policy requires the published
-- flag. Approved estimates were necessarily sent, so they stay visible.
--
-- Admin access (`estimates_admin_all`) is untouched. Realtime respects RLS, so
-- clients also stop receiving change events for drafts.
--
-- Idempotent. Apply via the Supabase SQL editor / connector or `pnpm db:push`.

DROP POLICY IF EXISTS "estimates_client_select" ON public.estimates;
CREATE POLICY "estimates_client_select"
  ON public.estimates FOR SELECT
  TO authenticated
  USING (
    client_id = public.client_id_for_user()
    AND (sent_to_client = true OR approved_by_client = true)
  );
