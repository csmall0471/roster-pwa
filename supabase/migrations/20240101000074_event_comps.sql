-- ── Comped families per event ────────────────────────────────────────────────
-- The coach can pick families who don't pay for an event (e.g. assistant
-- coaches). A comped family's whole signup prices at $0 — tickets and every
-- priced add-on (jerseys, etc.) — and they see the coach's comp_message on the
-- signup page. Rows are keyed by parent; any parent in the same family (shares
-- a kid) counts as comped, resolved in app code.
--
-- Coach-only table (not publicly readable) so the list never leaks through the
-- public event page; the server resolves it with the service client.
CREATE TABLE IF NOT EXISTS event_comps (
  event_id   uuid        NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  parent_id  uuid        NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id, parent_id)
);

ALTER TABLE event_comps ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "coach_all_event_comps" ON event_comps;
CREATE POLICY "coach_all_event_comps" ON event_comps
  FOR ALL TO authenticated
  USING      (NOT EXISTS (SELECT 1 FROM parent_auth WHERE auth_user_id = auth.uid()))
  WITH CHECK (NOT EXISTS (SELECT 1 FROM parent_auth WHERE auth_user_id = auth.uid()));

-- The note a comped family sees on the signup page (e.g. "Assistant coaches
-- don't pay. Thank you for all your help this season!"). The public page strips
-- it from the event payload and only hands it to comped families.
ALTER TABLE events ADD COLUMN IF NOT EXISTS comp_message text;

-- Marks a signup that was priced as comped, so the coach dashboard shows
-- "Comped" instead of "Mark paid".
ALTER TABLE event_signups ADD COLUMN IF NOT EXISTS comped boolean NOT NULL DEFAULT false;
