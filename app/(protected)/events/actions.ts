"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { createClient, createServiceClient } from "@/lib/supabase/server";
import { buildEmailHtml, btn, esc, infoRow, infoTable } from "@/lib/email-template";
import { renderMarkdown } from "@/lib/markdown";
import { venmoPayLink, eventPayNote } from "@/lib/event-pay";
import { sendSignupConfirmation } from "@/lib/events/signup-confirmation";
import { buildPricedAttendees, type PricingTier } from "@/lib/events/signup-pricing";
import { buildEventReminderEmail, type ReminderEmailArgs } from "@/lib/events/reminder";
import { formatEventWhen, relativeEventPhrase, formatInEventZone } from "@/lib/events/when";
import { familyParentEmails, reminderFamily } from "@/lib/events/family";
import { isFamilyComped } from "@/lib/events/comps";
import type {
  AttendeeStatus,
  EventFieldType,
  EventSignup,
  EventStatus,
  SignupAttendee,
} from "@/lib/types";

type SupabaseClient = Awaited<ReturnType<typeof createClient>>;

// Coach = authenticated user with no parent_auth row. Every action re-checks
// this server-side since actions are reachable via direct POST.
async function requireCoach(supabase: SupabaseClient): Promise<string | null> {
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return null;
  const { data: parentLink } = await supabase
    .from("parent_auth")
    .select("parent_id")
    .eq("auth_user_id", user.id)
    .maybeSingle();
  if (parentLink) return null; // parents are not coaches
  return user.id;
}

function makeSlug(title: string): string {
  const base =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "event";
  const rand = crypto.randomUUID().replace(/-/g, "").slice(0, 6);
  return `${base}-${rand}`;
}

export type EventFieldInput = {
  id?: string;
  label: string;
  field_type: EventFieldType;
  options: string[];
  required: boolean;
  // Dependent field: index of the parent field WITHIN THE SAME LIST (new fields
  // have no id yet, so the dependency is positional and resolved after sync),
  // plus the parent answer that reveals it.
  parent_index?: number | null;
  parent_value?: string | null;
  // Optional explanation + example images shown under the question.
  help_text?: string | null;
  help_images?: string[];
};

export type EventTierFieldInput = {
  id?: string;
  label: string;
  field_type: EventFieldType;
  options: string[];
  required: boolean;
  price_adjust_cents: number; // applied when a Yes/No or checkbox field is yes/checked
  option_prices: number[]; // for select fields: cents per option (index-aligned)
  parent_index?: number | null; // see EventFieldInput
  parent_value?: string | null;
  help_text?: string | null;
  help_images?: string[];
};

export type EventTierInput = {
  id?: string;
  label: string;
  amount_cents: number;
  is_player: boolean;
  collect_attendees: boolean;
  player_attributes: string[];
  is_sibling: boolean;
  is_parent: boolean;
  fields: EventTierFieldInput[];
};

export type EventPayload = {
  id?: string;
  // The invite list can span multiple teams. team_ids[0] becomes the "primary"
  // team (events.team_id) used for email/brand; the full set is stored in
  // event_teams and feeds the per-player invite picker.
  team_ids: string[];
  title: string;
  description: string;
  location: string;
  starts_at: string | null;
  ends_at: string | null;
  signup_deadline: string | null;
  pay_url: string;
  pay_instructions: string;
  image_urls: string[];
  fields: EventFieldInput[];
  tiers: EventTierInput[];
};

export type SaveEventResult = { error?: string; id?: string; slug?: string };

export async function saveEvent(payload: EventPayload): Promise<SaveEventResult> {
  const supabase = await createClient();
  if (!(await requireCoach(supabase))) return { error: "Not authorized" };

  const title = payload.title.trim();
  if (!title) return { error: "Title is required" };

  const teamIds = [...new Set((payload.team_ids ?? []).filter(Boolean))];
  const eventRow = {
    team_id: teamIds[0] ?? null, // primary team (email/brand)
    title,
    description: payload.description.trim() || null,
    location: payload.location.trim() || null,
    starts_at: payload.starts_at || null,
    ends_at: payload.ends_at || null,
    signup_deadline: payload.signup_deadline || null,
    pay_url: payload.pay_url.trim() || null,
    pay_instructions: payload.pay_instructions.trim() || null,
    image_urls: payload.image_urls,
  };

  let eventId = payload.id;

  if (eventId) {
    const { error } = await supabase.from("events").update(eventRow).eq("id", eventId);
    if (error) return { error: error.message };
  } else {
    const { data, error } = await supabase
      .from("events")
      .insert({ ...eventRow, slug: makeSlug(title), status: "draft" })
      .select("id")
      .single();
    if (error) return { error: error.message };
    eventId = data.id;
  }

  // Sync the multi-team invite list (replace the whole set).
  await supabase.from("event_teams").delete().eq("event_id", eventId!);
  if (teamIds.length) {
    const { error: etErr } = await supabase
      .from("event_teams")
      .insert(teamIds.map((tid) => ({ event_id: eventId, team_id: tid })));
    if (etErr) return { error: etErr.message };
  }

  const fieldsResult = await syncChildren(
    supabase,
    "event_fields",
    "event_id",
    eventId!,
    payload.fields.map((f, i) => ({
      id: f.id,
      row: {
        event_id: eventId,
        label: f.label.trim(),
        field_type: f.field_type,
        options: f.options,
        required: f.required,
        position: i,
      },
    }))
  );
  if ("error" in fieldsResult) return { error: fieldsResult.error };

  const fieldDepsErr = await syncFieldDeps(supabase, "event_fields", fieldsResult.ids, payload.fields);
  if (fieldDepsErr) return { error: fieldDepsErr };

  const tiersResult = await syncChildren(
    supabase,
    "event_price_tiers",
    "event_id",
    eventId!,
    payload.tiers.map((t, i) => ({
      id: t.id,
      row: {
        event_id: eventId,
        label: t.label.trim(),
        amount_cents: Math.max(0, Math.round(t.amount_cents)),
        position: i,
        is_player: t.is_player,
        collect_attendees: t.collect_attendees,
        player_attributes: t.collect_attendees ? t.player_attributes : [],
        is_sibling: t.is_sibling,
        is_parent: t.is_parent,
      },
    }))
  );
  if ("error" in tiersResult) return { error: tiersResult.error };

  // Sync each tier's attendee fields now that we know the (possibly new) ids.
  for (let i = 0; i < payload.tiers.length; i++) {
    const tierId = tiersResult.ids[i];
    const tier = payload.tiers[i];
    const res = await syncChildren(
      supabase,
      "event_tier_fields",
      "tier_id",
      tierId,
      (tier.collect_attendees ? tier.fields : []).map((f, j) => ({
        id: f.id,
        row: {
          tier_id: tierId,
          label: f.label.trim(),
          field_type: f.field_type,
          options: f.field_type === "select" ? f.options : [],
          required: f.required,
          position: j,
          // Price adjustment only makes sense for the toggle field types.
          price_adjust_cents:
            f.field_type === "yesno" || f.field_type === "checkbox"
              ? Math.round(f.price_adjust_cents || 0)
              : 0,
          option_prices: f.field_type === "select" ? (f.option_prices ?? []).map((c) => Math.round(c || 0)) : [],
        },
      }))
    );
    if ("error" in res) return { error: res.error };
    const depsErr = await syncFieldDeps(
      supabase,
      "event_tier_fields",
      res.ids,
      tier.collect_attendees ? tier.fields : []
    );
    if (depsErr) return { error: depsErr };
  }

  // Fetch slug for the caller (so a freshly-created event can link out).
  const { data: ev } = await supabase.from("events").select("slug").eq("id", eventId!).single();

  revalidatePath("/events");
  revalidatePath(`/events/${eventId}`);
  return { id: eventId, slug: ev?.slug };
}

// Second pass after syncChildren: resolve each field's positional parent_index
// into the real parent_field_id (new fields only get ids on insert, so this
// can't happen in the first pass), and write the help text/images. Runs AFTER
// the row sync so ids are final. Pre-migration-065/066 the columns don't exist:
// a save that doesn't use these features must keep working, so the clear-only
// update swallows the missing-column error, while a save that actually sets a
// dependency or help content surfaces it.
async function syncFieldDeps(
  supabase: SupabaseClient,
  table: "event_fields" | "event_tier_fields",
  ids: string[],
  items: {
    parent_index?: number | null;
    parent_value?: string | null;
    help_text?: string | null;
    help_images?: string[];
  }[]
): Promise<string | null> {
  const EMPTY = {
    parent_field_id: null as string | null,
    parent_value: null as string | null,
    help_text: null as string | null,
    help_images: [] as string[],
  };
  const clearIds: string[] = [];
  const sets: { id: string; row: typeof EMPTY }[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const pi = it.parent_index;
    const hasDep = pi != null && pi >= 0 && pi < ids.length && pi !== i;
    const helpText = it.help_text?.trim() || null;
    const helpImages = (it.help_images ?? []).filter(Boolean);
    if (!hasDep && !helpText && helpImages.length === 0) {
      clearIds.push(ids[i]);
      continue;
    }
    sets.push({
      id: ids[i],
      row: {
        parent_field_id: hasDep ? ids[pi!] : null,
        parent_value: hasDep ? it.parent_value ?? "" : null,
        help_text: helpText,
        help_images: helpImages,
      },
    });
  }
  const missingColumn = (msg: string) =>
    /parent_field_id|parent_value|help_text|help_images/.test(msg) && /column|schema/i.test(msg);
  const migrationMsg =
    "Dependent questions and question help need a database update (migrations 065–066) before they can be saved.";
  if (clearIds.length) {
    const { error } = await supabase.from(table).update(EMPTY).in("id", clearIds);
    // Nothing to clear pre-migration — only fail when the features are in play.
    if (error && !(sets.length === 0 && missingColumn(error.message))) {
      return missingColumn(error.message) ? migrationMsg : error.message;
    }
  }
  for (const s of sets) {
    const { error } = await supabase.from(table).update(s.row).eq("id", s.id);
    if (error) return missingColumn(error.message) ? migrationMsg : error.message;
  }
  return null;
}

// Diff-sync child rows by id: update existing, insert new, delete removed.
// Returns the resulting row ids in payload order (callers use them to sync
// grandchildren, e.g. a tier's attendee fields). Preserving ids matters because
// signup data is keyed by field/tier id.
async function syncChildren(
  supabase: SupabaseClient,
  table: "event_fields" | "event_price_tiers" | "event_tier_fields",
  parentCol: "event_id" | "tier_id",
  parentId: string,
  items: { id?: string; row: Record<string, unknown> }[]
): Promise<{ ids: string[] } | { error: string }> {
  const { data: existing } = await supabase.from(table).select("id").eq(parentCol, parentId);
  const existingIds = new Set((existing ?? []).map((r) => r.id as string));
  const keptIds = new Set<string>();
  const ids: string[] = [];

  for (const item of items) {
    if (item.id && existingIds.has(item.id)) {
      keptIds.add(item.id);
      const { error } = await supabase.from(table).update(item.row).eq("id", item.id);
      if (error) return { error: error.message };
      ids.push(item.id);
    } else {
      const { data, error } = await supabase.from(table).insert(item.row).select("id").single();
      if (error) return { error: error.message };
      ids.push(data.id as string);
    }
  }

  const toDelete = [...existingIds].filter((id) => !keptIds.has(id));
  if (toDelete.length) {
    const { error } = await supabase.from(table).delete().in("id", toDelete);
    if (error) return { error: error.message };
  }
  return { ids };
}

export async function setEventStatus(
  eventId: string,
  status: EventStatus
): Promise<{ error?: string }> {
  const supabase = await createClient();
  if (!(await requireCoach(supabase))) return { error: "Not authorized" };
  const { error } = await supabase.from("events").update({ status }).eq("id", eventId);
  if (error) return { error: error.message };
  revalidatePath("/events");
  revalidatePath(`/events/${eventId}`);
  return {};
}

export async function togglePaid(
  signupId: string,
  paid: boolean
): Promise<{ error?: string }> {
  const supabase = await createClient();
  if (!(await requireCoach(supabase))) return { error: "Not authorized" };
  const { error } = await supabase
    .from("event_signups")
    .update({ paid, paid_at: paid ? new Date().toISOString() : null })
    .eq("id", signupId);
  if (error) return { error: error.message };
  revalidatePath("/events");
  return {};
}

export async function updateSignupNotes(
  signupId: string,
  notes: string
): Promise<{ error?: string }> {
  const supabase = await createClient();
  if (!(await requireCoach(supabase))) return { error: "Not authorized" };
  const { error } = await supabase
    .from("event_signups")
    .update({ coach_notes: notes.trim() || null })
    .eq("id", signupId);
  if (error) return { error: error.message };
  return {};
}

// ── Coach-side signup management ────────────────────────────────────────────
// The coach can create, edit, re-link (guest → invited parent), or delete any
// signup — including for people who never responded. Auth is the coach-trusted
// RLS model (any non-parent user has full access to event_signups), same as
// togglePaid. Totals are recomputed from the event's authoritative tiers.

export type CoachAttendeeInput = {
  tier_id: string;
  name: string | null;
  // Links a roster kid — round-tripped so coach edits don't strip stored links.
  player_id?: string | null;
  attributes: Record<string, string | number | boolean>; // keyed by field id
  status?: AttendeeStatus;
};

export type SaveSignupInput = {
  signup_id?: string | null; // update this row, or insert when absent
  event_id: string;
  parent_id: string | null; // set to link to an invited parent; null = guest
  name: string;
  email: string;
  phone: string;
  responses: Record<string, string | number | boolean>;
  attendees: CoachAttendeeInput[];
  decline?: boolean;
};

export type SaveSignupResult = { error: string } | { ok: true; signup: EventSignup };

export async function saveSignupAsCoach(
  input: SaveSignupInput
): Promise<SaveSignupResult> {
  const supabase = await createClient();
  if (!(await requireCoach(supabase))) return { error: "Not authorized" };

  const name = input.name.trim();
  if (!name) return { error: "Enter a name for this signup." };

  const { data: event } = await supabase
    .from("events")
    .select(
      "*, event_price_tiers(*, event_tier_fields(*))"
    )
    .eq("id", input.event_id)
    .single();
  if (!event) return { error: "Event not found." };

  const isDecline = input.decline === true;
  const comped = await isFamilyComped(createServiceClient(), input.event_id, input.parent_id);
  const { attendees, total_cents, attendingUnits } = buildPricedAttendees(
    (event.event_price_tiers ?? []) as unknown as PricingTier[],
    input.attendees,
    isDecline,
    { comped }
  );
  const declined = isDecline || attendingUnits === 0;

  const row = {
    event_id: input.event_id,
    parent_id: input.parent_id || null,
    name,
    email: input.email.trim() || null,
    phone: input.phone.trim() || null,
    responses: isDecline ? {} : input.responses,
    attendees,
    total_cents,
    declined,
    // Only written when true (saveEventComps clears it on un-comp), so
    // signups keep working on a DB that predates migration 0074.
    ...(comped ? { comped: true } : {}),
  };

  const q = input.signup_id
    ? supabase.from("event_signups").update(row).eq("id", input.signup_id)
    : supabase.from("event_signups").insert(row);
  const { data, error } = await q.select("*").single();
  if (error) return { error: error.message };

  // Confirm to the family the same way a self-signup does — only for a brand-new
  // signup (not edits) and never a decline. Send to the linked family's parents
  // plus any typed contact email. An email failure must never block the save.
  if (!input.signup_id && !declined) {
    const byEmail = new Map<string, string>(); // lowercased key → original, deduped
    const add = (e: string | null | undefined) => {
      const t = (e ?? "").trim();
      if (t) byEmail.set(t.toLowerCase(), t);
    };
    add(input.email);
    if (input.parent_id) {
      for (const e of await familyParentEmails(createServiceClient(), input.parent_id)) add(e);
    }
    if (byEmail.size) {
      const ev = event as unknown as {
        title: string;
        slug: string;
        starts_at: string | null;
        ends_at: string | null;
        location: string | null;
        description: string | null;
        image_urls: string[] | null;
        pay_url: string | null;
        pay_instructions: string | null;
      };
      const payUrl = comped ? null : venmoPayLink(ev.pay_url, eventPayNote(attendees, name, ev.title), total_cents);
      const h = await headers();
      const proto = h.get("x-forwarded-proto") ?? "https";
      const eventUrl = `${proto}://${h.get("host")}/event/${ev.slug}`;
      await sendSignupConfirmation({
        to: [...byEmail.values()],
        name,
        title: ev.title,
        attendees,
        total_cents,
        declined: false,
        pay_url: payUrl,
        pay_instructions: comped ? null : ev.pay_instructions,
        comp_message: comped ? (event as { comp_message?: string | null }).comp_message?.trim() ?? "" : null,
        event_url: eventUrl,
        starts_at: ev.starts_at,
        ends_at: ev.ends_at,
        location: ev.location,
        description: ev.description,
        image_urls: ev.image_urls,
      }).catch(() => {});
    }
  }

  revalidatePath(`/events/${input.event_id}`);
  return { ok: true, signup: data as EventSignup };
}

export async function deleteSignup(
  signupId: string,
  eventId: string
): Promise<{ error?: string }> {
  const supabase = await createClient();
  if (!(await requireCoach(supabase))) return { error: "Not authorized" };
  const { error } = await supabase.from("event_signups").delete().eq("id", signupId);
  if (error) return { error: error.message };
  revalidatePath(`/events/${eventId}`);
  return {};
}

export async function deleteEvent(eventId: string): Promise<{ error?: string }> {
  const supabase = await createClient();
  if (!(await requireCoach(supabase))) return { error: "Not authorized" };
  const { error } = await supabase.from("events").delete().eq("id", eventId);
  if (error) return { error: error.message };
  revalidatePath("/events");
  return {};
}

// ── Invites (tracked) ────────────────────────────────────────────────────────

type InviteParent = { id: string; first_name: string; last_name: string; email: string | null };

// Invite a hand-picked set of parents (the per-player picker on the event
// page). Records the invite (so it shows on each parent's dashboard) and emails
// the signup link to those with an address. Generalizes sendEventInvites, which
// blasts the whole team.
export type InviteParentsResult = { sent: number; failed: number; invited: number; error?: string };

export async function inviteParents(
  eventId: string,
  parentIds: string[]
): Promise<InviteParentsResult> {
  const supabase = await createClient();
  if (!(await requireCoach(supabase))) return { sent: 0, failed: 0, invited: 0, error: "Not authorized" };

  const ids = [...new Set(parentIds)].filter(Boolean);
  if (ids.length === 0) return { sent: 0, failed: 0, invited: 0, error: "Pick at least one player to invite." };

  const { data: event } = await supabase
    .from("events")
    .select("id, title, slug, status, team_id, starts_at, location, description")
    .eq("id", eventId)
    .single();
  if (!event) return { sent: 0, failed: 0, invited: 0, error: "Event not found." };
  if (event.status !== "published")
    return { sent: 0, failed: 0, invited: 0, error: "Publish the event before inviting." };

  const service = createServiceClient();

  const { data: parentRows } = await service
    .from("parents")
    .select("id, first_name, last_name, email")
    .in("id", ids);
  const parents = (parentRows ?? []) as InviteParent[];

  const h = await headers();
  const proto = h.get("x-forwarded-proto") ?? "https";
  const url = `${proto}://${h.get("host")}/event/${event.slug}`;
  const dateStr = event.starts_at
    ? formatInEventZone(event.starts_at, { dateStyle: "full", timeStyle: "short" })
    : null;

  let sent = 0;
  let failed = 0;
  let invited = 0;
  for (const p of parents) {
    // Record the invite first — it's what surfaces on the parent's dashboard,
    // and must happen whether or not we have an email for them.
    const { error: invErr } = await service.from("event_invites").upsert(
      {
        event_id: eventId,
        parent_id: p.id,
        name: `${p.first_name} ${p.last_name}`.trim(),
        email: p.email,
        sent_at: new Date().toISOString(),
      },
      { onConflict: "event_id,parent_id" }
    );
    if (!invErr) invited++;

    if (p.email) {
      try {
        await sendInviteEmail(p, event.title, url, dateStr, event.location, event.description);
        sent++;
      } catch {
        failed++;
      }
    }
  }

  revalidatePath(`/events/${eventId}`);
  return { sent, failed, invited };
}

async function sendInviteEmail(
  parent: InviteParent,
  title: string,
  url: string,
  dateStr: string | null,
  location: string | null,
  description: string | null
): Promise<void> {
  // Prefer the full (markdown) description; fall back to a When/Where summary.
  const rows =
    (dateStr ? infoRow("When", dateStr) : "") + (location ? infoRow("Where", location) : "");
  const details = description?.trim()
    ? renderMarkdown(description, { inline: true })
    : rows
      ? infoTable(rows)
      : "";

  const html = buildEmailHtml({
    teamName: title,
    htmlBody:
      `<p style="margin:0 0 14px;font-size:15px;color:#111827;">Hi ${esc(parent.first_name)},</p>` +
      `<p style="margin:0 0 12px;font-size:15px;color:#111827;">You're invited to <strong>${esc(title)}</strong>.</p>` +
      details +
      `<div style="margin:18px 0;">${btn("RSVP / Sign up", url)}</div>` +
      `<table role="presentation" width="100%" style="margin:0 0 14px;border-collapse:collapse;"><tr><td style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:12px 14px;font-size:13px;line-height:1.55;color:#1e3a8a;">` +
      `<strong>New here?</strong> It&rsquo;s quick — just enter your phone number on the signup page and your info (and all your players) fills in automatically. No account or password to set up.` +
      `</td></tr></table>` +
      `<p style="margin:0;font-size:13px;color:#6b7280;">Or open this link: <a href="${url}" style="color:#2563eb;">${esc(url)}</a></p>`,
  });
  const text =
    `Hi ${parent.first_name}, you're invited to ${title}.\n\n` +
    (description?.trim() ? `${description.trim()}\n\n` : "") +
    `RSVP / sign up: ${url}\n\n` +
    `New here? Just enter your phone number on the signup page and your info (and all your players) fills in automatically — no account or password needed.`;

  const { Resend } = await import("resend");
  const resend = new Resend(process.env.RESEND_API_KEY);
  const from = `${process.env.EMAIL_FROM_NAME ?? "CS Sports"} <${process.env.EMAIL_FROM ?? "onboarding@resend.dev"}>`;
  const { error } = await resend.emails.send({
    from,
    to: parent.email!,
    subject: `You're invited: ${title}`,
    html,
    text,
  });
  if (error) throw new Error(error.message);
}

// ── Manual reminder ───────────────────────────────────────────────────────────
export type SendReminderResult = { sent: number; failed: number; skipped: number; error?: string };

// Fields the reminder needs from an event row.
type ReminderEvent = {
  title: string;
  slug: string;
  starts_at: string | null;
  ends_at: string | null;
  location: string | null;
  description: string | null;
  image_urls: string[] | null;
  pay_url: string | null;
  pay_instructions: string | null;
};
// One family's RSVP.
type ReminderSignup = {
  name: string | null;
  attendees: SignupAttendee[] | null;
  total_cents: number | null;
  paid: boolean;
};
const REMINDER_EVENT_COLS =
  "title, slug, starts_at, ends_at, location, description, image_urls, pay_url, pay_instructions";

// Build the reminder email args for one family. When there's no signup (generic
// preview), attendees/who's-coming/cost are omitted. The Venmo pay link is added
// only when the family owes (unpaid with a balance). greetingNames greets all
// the family's parents ("Sara and Brandon").
function buildReminderArgs(
  event: ReminderEvent,
  signup: ReminderSignup | null,
  eventUrl: string,
  note?: string | null,
  greetingNames?: string[] | null
): ReminderEmailArgs {
  const attendees = signup?.attendees ?? null;
  const total = signup?.total_cents ?? 0;
  const owes = !!signup && !signup.paid && total > 0;
  const payUrl = owes
    ? venmoPayLink(event.pay_url, eventPayNote(attendees ?? [], signup?.name ?? "", event.title), total)
    : null;
  return {
    title: event.title,
    firstName: String(signup?.name ?? "there").split(" ")[0] || "there",
    leadPhrase: relativeEventPhrase(event.starts_at),
    whenStr: formatEventWhen(event.starts_at, event.ends_at),
    location: event.location ?? null,
    heroUrl: event.image_urls?.find((u) => u?.trim()) ?? null,
    eventUrl,
    owes,
    totalCents: total,
    payUrl,
    note,
    description: event.description ?? null,
    payInstructions: event.pay_instructions ?? null,
    attendees,
    greetingNames: greetingNames && greetingNames.length ? greetingNames : null,
  };
}

// Send the reminder now to everyone who RSVP'd (non-declined). Each family gets
// ONE email to all its parents (contact email + co-parents), with the coach
// BCC'd, and its own who's-coming + cost breakdown + Venmo link (if unpaid).
export async function sendEventReminder(
  eventId: string,
  note?: string | null
): Promise<SendReminderResult> {
  const supabase = await createClient();
  if (!(await requireCoach(supabase))) return { sent: 0, failed: 0, skipped: 0, error: "Not authorized" };

  const {
    data: { user },
  } = await supabase.auth.getUser();
  const coachEmail = user?.email ?? null; // BCC

  const { data: event } = await supabase
    .from("events")
    .select(`id, status, ${REMINDER_EVENT_COLS}`)
    .eq("id", eventId)
    .single();
  if (!event) return { sent: 0, failed: 0, skipped: 0, error: "Event not found." };
  if (event.status === "draft")
    return { sent: 0, failed: 0, skipped: 0, error: "Publish the event before sending reminders." };

  const { data: signups } = await supabase
    .from("event_signups")
    .select("name, email, parent_id, attendees, total_cents, paid, declined")
    .eq("event_id", eventId);

  const h = await headers();
  const proto = h.get("x-forwarded-proto") ?? "https";
  const eventUrl = `${proto}://${h.get("host")}/event/${event.slug}`;

  const service = createServiceClient();
  const { Resend } = await import("resend");
  const resend = new Resend(process.env.RESEND_API_KEY);
  const from = `${process.env.EMAIL_FROM_NAME ?? "CS Sports"} <${process.env.EMAIL_FROM ?? "onboarding@resend.dev"}>`;

  let sent = 0;
  let failed = 0;
  let skipped = 0;

  type SignupRow = ReminderSignup & { email: string | null; parent_id: string | null; declined: boolean };
  for (const s of (signups ?? []) as SignupRow[]) {
    if (s.declined) continue;

    const { recipients: to, greetingNames } = await reminderFamily(service, s.name, s.email, s.parent_id);
    if (to.length === 0) {
      skipped++;
      continue;
    }

    const { subject, html, text } = buildEventReminderEmail(
      buildReminderArgs(event as ReminderEvent, s, eventUrl, note, greetingNames)
    );

    try {
      const { error } = await resend.emails.send({
        from,
        to,
        subject,
        html,
        text,
        ...(coachEmail ? { bcc: coachEmail } : {}),
      });
      if (error) failed++;
      else sent++;
    } catch {
      failed++;
    }
  }

  revalidatePath(`/events/${eventId}`);
  return { sent, failed, skipped };
}

// Save the automatic-reminder schedule and/or the persisted note. Changing the
// schedule re-arms the reminder (clears reminder_sent_at) so it can fire again.
export async function updateReminderSettings(
  eventId: string,
  patch: { days_before?: number | null; note?: string }
): Promise<{ error?: string }> {
  const supabase = await createClient();
  if (!(await requireCoach(supabase))) return { error: "Not authorized" };

  const update: Record<string, unknown> = {};
  if (patch.days_before !== undefined) {
    update.reminder_days_before = patch.days_before; // null = off
    update.reminder_sent_at = null; // re-arm
  }
  if (patch.note !== undefined) update.reminder_note = patch.note.trim() || null;
  if (Object.keys(update).length === 0) return {};

  const { error } = await supabase.from("events").update(update).eq("id", eventId);
  if (error) return { error: error.message };
  revalidatePath(`/events/${eventId}`);
  return {};
}

// Load one family's RSVP for a per-family preview/test (null when not chosen).
async function loadReminderSignup(
  supabase: SupabaseClient,
  eventId: string,
  signupId: string | null | undefined
): Promise<ReminderSignup | null> {
  if (!signupId) return null;
  const { data } = await supabase
    .from("event_signups")
    .select("name, attendees, total_cents, paid")
    .eq("id", signupId)
    .eq("event_id", eventId)
    .maybeSingle();
  return (data as ReminderSignup | null) ?? null;
}

// Render the reminder email for an in-app preview — as the chosen family would
// see it (their who's-coming, cost breakdown, and Venmo link if unpaid) — plus
// the exact recipients it would send to and the BCC (the coach).
export async function previewReminder(
  eventId: string,
  signupId?: string | null,
  note?: string | null
): Promise<{ subject: string; html: string; recipients: string[]; bcc: string | null; error?: string }> {
  const supabase = await createClient();
  if (!(await requireCoach(supabase)))
    return { subject: "", html: "", recipients: [], bcc: null, error: "Not authorized" };

  const {
    data: { user },
  } = await supabase.auth.getUser();
  const bcc = user?.email ?? null;

  const { data: event } = await supabase.from("events").select(REMINDER_EVENT_COLS).eq("id", eventId).single();
  if (!event) return { subject: "", html: "", recipients: [], bcc, error: "Event not found." };

  const signup = await loadReminderSignup(supabase, eventId, signupId);

  // The addresses this family's reminder would actually go to + who to greet.
  let recipients: string[] = [];
  let greetingNames: string[] = [];
  if (signupId) {
    const { data: row } = await supabase
      .from("event_signups")
      .select("email, parent_id")
      .eq("id", signupId)
      .eq("event_id", eventId)
      .maybeSingle();
    const fam = await reminderFamily(createServiceClient(), signup?.name ?? null, row?.email ?? null, row?.parent_id ?? null);
    recipients = fam.recipients;
    greetingNames = fam.greetingNames;
  }

  const h = await headers();
  const proto = h.get("x-forwarded-proto") ?? "https";
  const eventUrl = `${proto}://${h.get("host")}/event/${event.slug}`;

  const { subject, html } = buildEventReminderEmail(
    buildReminderArgs(event as ReminderEvent, signup, eventUrl, note, greetingNames)
  );
  return { subject, html, recipients, bcc };
}

// Send the reminder to the coach's own email — the chosen family's version.
export async function sendTestReminder(
  eventId: string,
  signupId?: string | null,
  note?: string | null
): Promise<{ sent: number; error?: string }> {
  const supabase = await createClient();
  if (!(await requireCoach(supabase))) return { sent: 0, error: "Not authorized" };
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const to = user?.email;
  if (!to) return { sent: 0, error: "Your account has no email address to send a test to." };

  const { data: event } = await supabase.from("events").select(REMINDER_EVENT_COLS).eq("id", eventId).single();
  if (!event) return { sent: 0, error: "Event not found." };

  const signup = await loadReminderSignup(supabase, eventId, signupId);

  // Greet the same parents the family would see, even though this test goes to you.
  let greetingNames: string[] = [];
  if (signupId) {
    const { data: row } = await supabase
      .from("event_signups")
      .select("email, parent_id")
      .eq("id", signupId)
      .eq("event_id", eventId)
      .maybeSingle();
    greetingNames = (
      await reminderFamily(createServiceClient(), signup?.name ?? null, row?.email ?? null, row?.parent_id ?? null)
    ).greetingNames;
  }

  const h = await headers();
  const proto = h.get("x-forwarded-proto") ?? "https";
  const eventUrl = `${proto}://${h.get("host")}/event/${event.slug}`;

  const { subject, html, text } = buildEventReminderEmail(
    buildReminderArgs(event as ReminderEvent, signup, eventUrl, note, greetingNames)
  );

  const { Resend } = await import("resend");
  const resend = new Resend(process.env.RESEND_API_KEY);
  const from = `${process.env.EMAIL_FROM_NAME ?? "CS Sports"} <${process.env.EMAIL_FROM ?? "onboarding@resend.dev"}>`;
  const { error } = await resend.emails.send({ from, to, subject: `[Test] ${subject}`, html, text });
  if (error) return { sent: 0, error: error.message };
  return { sent: 1 };
}

// ── AI pre-fill ───────────────────────────────────────────────────────────────
// Paste a raw event email/flyer; Claude distills it into the form fields a parent
// needs (title, parent-relevant description, location, dates). Internal/marketing
// fluff (fundraising asks, unrelated promos) is dropped. Dates only when clearly
// present — never guessed.

export type EventDraft = {
  title: string;
  description: string;
  location: string;
  starts_at: string; // "YYYY-MM-DDTHH:MM" (local) or "" — feeds <input type=datetime-local>
  ends_at: string;
  signup_deadline: string;
};
export type ExtractDraftResult = { ok: true; draft: EventDraft } | { error: string };

export async function extractEventDraft(rawText: string): Promise<ExtractDraftResult> {
  const supabase = await createClient();
  if (!(await requireCoach(supabase))) return { error: "Not authorized" };

  const text = (rawText ?? "").trim();
  if (text.length < 20) return { error: "Paste a bit more text to work from." };

  const today = new Date().toISOString().split("T")[0];
  const Anthropic = (await import("@anthropic-ai/sdk")).default;
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 3 });

  const SCHEMA = {
    type: "object",
    additionalProperties: false,
    properties: {
      title: { type: "string", description: "Short, clear event name." },
      description: {
        type: "string",
        description:
          "Markdown. ONLY the details an attending parent/volunteer needs to show up prepared: what it is, key logistics (arrive-early, dress code, age/ratio rules, parking/carpool, what to bring), and a contact. Short paragraphs + bullet lists. Omit fundraising asks, donation solicitations, unrelated promos, and anything not actionable for attendees.",
      },
      location: { type: "string", description: "Venue and/or address, or \"\" if none stated." },
      starts_at: { type: "string", description: "\"YYYY-MM-DDTHH:MM\" (24h, local) if a concrete start date/time is present, else \"\". Never guess." },
      ends_at: { type: "string", description: "\"YYYY-MM-DDTHH:MM\" or \"\"." },
      signup_deadline: { type: "string", description: "\"YYYY-MM-DDTHH:MM\" or \"\"." },
    },
    required: ["title", "description", "location", "starts_at", "ends_at", "signup_deadline"],
  } as const;

  const SYSTEM =
    `You turn a pasted event announcement/email into structured fields for a youth-sports team event signup that PARENTS will see. ` +
    `Today is ${today}; use it to resolve the year for partial dates. ` +
    `Be faithful to the source — do not invent details. Output dates strictly as "YYYY-MM-DDTHH:MM" or "" when not clearly stated.`;

  try {
    const msg = await client.messages.create({
      model: "claude-opus-4-8",
      max_tokens: 4000,
      thinking: { type: "adaptive" },
      system: SYSTEM,
      output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
      messages: [{ role: "user", content: text.slice(0, 24000) }],
    });
    const block = msg.content.find((b) => b.type === "text");
    const raw = block && block.type === "text" ? block.text : "";
    if (!raw) return { error: "Claude returned nothing — try again." };
    const d = JSON.parse(raw) as Partial<EventDraft>;
    return {
      ok: true,
      draft: {
        title: d.title ?? "",
        description: d.description ?? "",
        location: d.location ?? "",
        starts_at: d.starts_at ?? "",
        ends_at: d.ends_at ?? "",
        signup_deadline: d.signup_deadline ?? "",
      },
    };
  } catch (e) {
    if (e instanceof Anthropic.APIError) {
      const msg = e.message ?? "";
      if (e.status === 400 && /credit balance|billing|too low/i.test(msg))
        return { error: "Anthropic API credit balance is too low — add credits in the API Console." };
      if (e.status === 401 || e.status === 403)
        return { error: "Anthropic API key is invalid or lacks access (ANTHROPIC_API_KEY)." };
    }
    return { error: e instanceof Error ? e.message : "Couldn't read that text." };
  }
}

// ── VIP / comped families ───────────────────────────────────────────────────
// The coach picks families who don't pay for this event (e.g. assistant
// coaches) plus a thank-you note they see on the signup page. Saving replaces
// the whole list, then re-prices any existing signup whose comp state changed
// (newly comped → $0; no longer comped → back to full price) so the dashboard
// and reminders stay right without the family re-submitting.
export async function saveEventComps(
  eventId: string,
  parentIds: string[],
  message: string
): Promise<{ error?: string; repriced?: number }> {
  const supabase = await createClient();
  if (!(await requireCoach(supabase))) return { error: "Not authorized" };

  const wanted = [...new Set(parentIds.filter(Boolean))].slice(0, 500);

  const { error: msgErr } = await supabase
    .from("events")
    .update({ comp_message: message.trim() || null })
    .eq("id", eventId);
  if (msgErr) return { error: msgErr.message };

  const { data: current, error: curErr } = await supabase
    .from("event_comps")
    .select("parent_id")
    .eq("event_id", eventId);
  if (curErr) return { error: curErr.message };
  const have = new Set((current ?? []).map((r) => r.parent_id as string));
  const toAdd = wanted.filter((id) => !have.has(id));
  const toRemove = [...have].filter((id) => !wanted.includes(id));
  if (toRemove.length) {
    const { error } = await supabase
      .from("event_comps")
      .delete()
      .eq("event_id", eventId)
      .in("parent_id", toRemove);
    if (error) return { error: error.message };
  }
  if (toAdd.length) {
    const { error } = await supabase
      .from("event_comps")
      .insert(toAdd.map((parent_id) => ({ event_id: eventId, parent_id })));
    if (error) return { error: error.message };
  }

  // Re-price existing family signups whose comp state flipped.
  const service = createServiceClient();
  const [{ data: ev }, { data: signups }] = await Promise.all([
    supabase.from("events").select("event_price_tiers(*, event_tier_fields(*))").eq("id", eventId).single(),
    supabase
      .from("event_signups")
      .select("id, parent_id, attendees, declined, comped")
      .eq("event_id", eventId)
      .not("parent_id", "is", null),
  ]);
  const tiers = ((ev?.event_price_tiers ?? []) as unknown as PricingTier[]);
  let repriced = 0;
  for (const s of (signups ?? []) as {
    id: string;
    parent_id: string;
    attendees: SignupAttendee[] | null;
    declined: boolean;
    comped: boolean | null;
  }[]) {
    const comped = await isFamilyComped(service, eventId, s.parent_id);
    if (comped === Boolean(s.comped)) continue;
    // Stored attributes are keyed by field LABEL; the pricing engine wants ids.
    const inputs = (s.attendees ?? []).map((a) => {
      const t = tiers.find((x) => x.id === a.tier_id);
      const idByLabel = new Map((t?.event_tier_fields ?? []).map((f) => [f.label, f.id]));
      const attributes: Record<string, string | number | boolean> = {};
      for (const [k, v] of Object.entries(a.attributes ?? {})) attributes[idByLabel.get(k) ?? k] = v;
      return { tier_id: a.tier_id, name: a.name, player_id: a.player_id ?? null, attributes, status: a.status };
    });
    const priced = buildPricedAttendees(tiers, inputs, s.declined, { comped });
    // Keep any attendee whose tier was since deleted (the engine drops them).
    const keptIds = new Set(tiers.map((t) => t.id));
    const orphans = (s.attendees ?? []).filter((a) => !keptIds.has(a.tier_id));
    const { error } = await supabase
      .from("event_signups")
      .update({
        attendees: s.declined ? s.attendees ?? [] : [...priced.attendees, ...orphans],
        total_cents: s.declined ? 0 : priced.total_cents,
        comped,
      })
      .eq("id", s.id);
    if (!error) repriced++;
  }

  revalidatePath(`/events/${eventId}`);
  return { repriced };
}
