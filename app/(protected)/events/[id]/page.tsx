import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { renderMarkdown, markdownClass } from "@/lib/markdown";
import type { EventSignup, EventWithDetails, SavedSibling, SignupPlayer } from "@/lib/types";
import EventManageControls from "../_components/EventManageControls";
import PreviewAsMenu from "../_components/PreviewAsMenu";
import EventReminderPanel from "../_components/EventReminderPanel";
import EventInviteButton from "../_components/EventInviteButton";
import InviteRosterPanel from "../_components/InviteRosterPanel";
import SignupsDashboard from "../_components/SignupsDashboard";
import VipPanel, { type VipCandidate } from "../_components/VipPanel";
import { formatInEventZone } from "@/lib/events/when";

type Recipient = { name: string; email: string | null; phone: string | null };

type ViewRow = {
  created_at: string;
  visitor_key: string | null;
  parent_id: string | null;
  parents: { first_name: string | null; last_name: string | null } | null;
};

type TeamWithParents = {
  name: string;
  roster: {
    players: {
      id: string;
      first_name: string;
      last_name: string;
      grade: string | null;
      shirt_size: string | null;
      date_of_birth: string | null;
      player_parents: {
        parents: {
          id: string;
          first_name: string;
          last_name: string;
          email: string | null;
          phone: string | null;
        } | null;
      }[];
    } | null;
  }[];
};

export default async function EventManagePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const supabase = await createClient();

  const [{ data: event }, { data: signupsRaw }, { data: viewsRaw }, { data: invitesRaw }] =
    await Promise.all([
    supabase
      .from("events")
      .select("*, event_fields(*), event_price_tiers(*, event_tier_fields(*))")
      .eq("id", id)
      .single(),
    supabase
      .from("event_signups")
      .select("*")
      .eq("event_id", id)
      .order("created_at", { ascending: false }),
    supabase
      .from("event_views")
      .select("created_at, visitor_key, parent_id, parents(first_name, last_name)")
      .eq("event_id", id)
      .order("created_at", { ascending: false }),
    supabase
      .from("event_invites")
      .select("parent_id, name, sent_at")
      .eq("event_id", id)
      .order("name", { ascending: true }),
  ]);

  if (!event) notFound();
  const ev = event as EventWithDetails;
  ev.event_fields = [...(ev.event_fields ?? [])].sort((a, b) => a.position - b.position);

  const signups = (signupsRaw ?? []) as EventSignup[];

  // "Who should {kid} sit by?" picks from the signup form live in their own
  // table. Resolve the picked teammates to names so the dashboard can show them
  // beside each player's other answers. Best-effort: tolerate a DB without the
  // table. Shown when the event asks the question, or picks exist anyway.
  let sitBy: Record<string, string[]> | null = null;
  {
    const { data: pickRows, error: pickErr } = await supabase
      .from("event_sit_by_picks")
      .select("player_id, picked_player_id, created_at")
      .eq("event_id", id)
      .order("created_at", { ascending: true });
    const picks = pickErr ? [] : ((pickRows ?? []) as { player_id: string; picked_player_id: string }[]);
    if ((ev as unknown as { collect_sit_by?: boolean }).collect_sit_by || picks.length > 0) {
      const pickedIds = [...new Set(picks.map((r) => r.picked_player_id))];
      const nameOf = new Map<string, string>();
      if (pickedIds.length) {
        const { data: pl } = await supabase.from("players").select("id, first_name, last_name").in("id", pickedIds);
        for (const r of (pl ?? []) as { id: string; first_name: string | null; last_name: string | null }[])
          nameOf.set(r.id, `${r.first_name ?? ""} ${r.last_name ?? ""}`.trim() || "Unknown player");
      }
      sitBy = {};
      for (const r of picks) (sitBy[r.player_id] ??= []).push(nameOf.get(r.picked_player_id) ?? "Unknown player");
    }
  }

  // Open metrics: total opens, unique visitors (by parent or anon key), and a
  // recent list with names where the visitor was a known parent.
  // parent_id is a to-one FK, so `parents` is a single row at runtime even
  // though the query builder types it as an array.
  const views = (viewsRaw ?? []) as unknown as ViewRow[];
  const uniqueKeys = new Set(
    views.map((v, i) => v.parent_id ?? v.visitor_key ?? `anon-${i}`)
  );
  const recentOpens = views.slice(0, 25).map((v) => ({
    name: v.parents
      ? `${v.parents.first_name ?? ""} ${v.parents.last_name ?? ""}`.trim() || "Parent"
      : "Anonymous visitor",
    at: v.created_at,
  }));
  const metrics = {
    opensTotal: views.length,
    opensUnique: uniqueKeys.size,
    recentOpens,
  };

  // The invite list can span multiple teams (event_teams; primary = team_id).
  // Union their rosters into one PLAYER-centric list (each kid with their
  // parents, deduped across teams). Inviting a player invites all its parents.
  const { data: etRows } = await supabase.from("event_teams").select("team_id").eq("event_id", id);
  const teamIds = [
    ...new Set([...(ev.team_id ? [ev.team_id] : []), ...((etRows ?? []).map((r) => r.team_id as string))]),
  ];

  const recipients: Recipient[] = [];
  type RPlayer = { id: string; name: string; teams: Set<string>; parents: { id: string; name: string; email: string | null }[] };
  const rosterPlayerMap = new Map<string, RPlayer>();
  // Parents keyed by id, with everything the coach needs to reproduce the
  // parent-facing prefill when adding a signup on their behalf: the parent's
  // kids (with roster attributes), the family's other parents, and — attached
  // further down — their saved siblings.
  type RParentAcc = {
    id: string;
    name: string;
    email: string | null;
    phone: string | null;
    players: Map<string, SignupPlayer>;
    familyParents: Map<string, string>; // id → name (co-parents who share a kid)
  };
  const rosterParentMap = new Map<string, RParentAcc>();
  const seenRecipient = new Set<string>();
  let teamName: string | null = null;
  const multiTeam = teamIds.length > 1;
  if (teamIds.length) {
    const { data: teamRows } = await supabase
      .from("teams")
      .select(
        "id, name, roster(players(id, first_name, last_name, grade, shirt_size, date_of_birth, player_parents(parents(id, first_name, last_name, email, phone))))"
      )
      .in("id", teamIds);
    const teamArr = (teamRows ?? []) as unknown as (TeamWithParents & { id: string })[];
    teamName = teamArr.find((t) => t.id === ev.team_id)?.name ?? teamArr[0]?.name ?? null;
    for (const team of teamArr) {
      for (const r of team.roster ?? []) {
        const pl = r.players;
        if (!pl) continue;
        let rp = rosterPlayerMap.get(pl.id);
        if (!rp) {
          rp = { id: pl.id, name: `${pl.first_name} ${pl.last_name}`.trim(), teams: new Set(), parents: [] };
          rosterPlayerMap.set(pl.id, rp);
        }
        rp.teams.add(team.name);
        const playerName = `${pl.first_name} ${pl.last_name}`.trim();
        // Every parent on THIS kid, so each is recorded as the others' family parent.
        const kidParents = (pl.player_parents ?? [])
          .map((pp) => pp.parents)
          .filter((p): p is NonNullable<typeof p> => Boolean(p));
        for (const p of kidParents) {
          const pname = `${p.first_name} ${p.last_name}`.trim();
          if (!rp.parents.some((x) => x.id === p.id))
            rp.parents.push({ id: p.id, name: pname, email: p.email });
          let rpar = rosterParentMap.get(p.id);
          if (!rpar) {
            rpar = { id: p.id, name: pname, email: p.email, phone: p.phone, players: new Map(), familyParents: new Map() };
            rosterParentMap.set(p.id, rpar);
          }
          rpar.players.set(pl.id, {
            id: pl.id,
            name: playerName,
            grade: pl.grade,
            shirt_size: pl.shirt_size,
            date_of_birth: pl.date_of_birth,
          });
          for (const co of kidParents)
            rpar.familyParents.set(co.id, `${co.first_name} ${co.last_name}`.trim());
          if (!seenRecipient.has(p.id)) {
            seenRecipient.add(p.id);
            recipients.push({ name: pname, email: p.email, phone: p.phone });
          }
        }
      }
    }
  }
  const rosterPlayers = [...rosterPlayerMap.values()];

  // Every other player in the org, so the coach can invite kids who aren't on
  // the event's teams (a friend's kid, a player from another team, etc.).
  const { data: allPlayersRaw } = await supabase
    .from("players")
    .select("id, first_name, last_name, roster(teams(name)), player_parents(parents(id, first_name, last_name, email))")
    .order("last_name")
    .order("first_name");
  type OtherPlayer = { id: string; name: string; teams: string[]; parents: { id: string; name: string; email: string | null }[] };
  const otherPlayers: OtherPlayer[] = (
    (allPlayersRaw ?? []) as unknown as {
      id: string;
      first_name: string;
      last_name: string;
      roster: { teams: { name: string } | null }[] | null;
      player_parents: { parents: { id: string; first_name: string; last_name: string; email: string | null } | null }[] | null;
    }[]
  )
    .filter((pl) => !rosterPlayerMap.has(pl.id))
    .map((pl) => ({
      id: pl.id,
      name: `${pl.first_name} ${pl.last_name}`.trim(),
      teams: [...new Set((pl.roster ?? []).map((r) => r.teams?.name).filter((n): n is string => Boolean(n)))],
      parents: (pl.player_parents ?? [])
        .map((pp) => pp.parents)
        .filter((p): p is NonNullable<typeof p> => Boolean(p))
        .map((p) => ({ id: p.id, name: `${p.first_name} ${p.last_name}`.trim(), email: p.email })),
    }));

  // Saved siblings for every roster parent (RLS lets the coach read their own
  // roster's families). Skip any already linked to / named like a roster player,
  // so the same kid isn't offered under both the Player and Sibling tiers.
  const allParentIds = [...rosterParentMap.keys()];
  const sibsByParent = new Map<string, SavedSibling[]>();
  if (allParentIds.length) {
    const { data: sibRows } = await supabase
      .from("siblings")
      .select("name, attributes, parent_id, player_id")
      .in("parent_id", allParentIds);
    for (const s of (sibRows ?? []) as {
      name: string;
      attributes: SavedSibling["attributes"] | null;
      parent_id: string;
      player_id: string | null;
    }[]) {
      if (s.player_id) continue;
      const arr = sibsByParent.get(s.parent_id) ?? [];
      arr.push({ name: s.name, attributes: s.attributes ?? {} });
      sibsByParent.set(s.parent_id, arr);
    }
  }

  const rosterParents = [...rosterParentMap.values()]
    .map((p) => {
      const players = [...p.players.values()];
      const kidNames = new Set(players.map((k) => k.name.trim().toLowerCase()));
      const siblings = (sibsByParent.get(p.id) ?? []).filter(
        (s) => !kidNames.has(s.name.trim().toLowerCase())
      );
      const familyParents = [...p.familyParents.entries()]
        .sort(([idA], [idB]) => (idA === p.id ? -1 : idB === p.id ? 1 : 0))
        .map(([, name]) => ({ name }))
        .filter((x) => x.name);
      return { id: p.id, name: p.name, email: p.email, phone: p.phone, players, siblings, familyParents };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  // Build the absolute share link server-side so client components don't need
  // to read window (avoids hydration mismatch + effect-driven state).
  const h = await headers();
  const proto = h.get("x-forwarded-proto") ?? "https";
  const shareUrl = `${proto}://${h.get("host")}/event/${ev.slug}`;

  // Per-parent response sets, used both for the invite picker's status badges
  // and the funnel counts. RSVP'd = a signup that isn't a decline.
  const invites = (invitesRaw ?? []) as {
    parent_id: string | null;
    name: string | null;
    email?: string | null;
    sent_at: string;
  }[];
  const openedSet = new Set(views.map((v) => v.parent_id).filter((x): x is string => Boolean(x)));
  const goingSet = new Set(
    signups.filter((s) => !s.declined && s.parent_id).map((s) => s.parent_id as string)
  );
  const declinedSet = new Set(
    signups.filter((s) => s.declined && s.parent_id).map((s) => s.parent_id as string)
  );
  const invitedSet = new Set(invites.map((i) => i.parent_id).filter((x): x is string => Boolean(x)));

  type IStatus = "none" | "invited" | "opened" | "declined" | "rsvped";
  const statusOf = (pid: string): IStatus =>
    goingSet.has(pid)
      ? "rsvped"
      : declinedSet.has(pid)
        ? "declined"
        : openedSet.has(pid)
          ? "opened"
          : invitedSet.has(pid)
            ? "invited"
            : "none";
  // A player's status is the furthest-along of its parents (a co-parent's RSVP
  // counts for the kid).
  const RANK: Record<IStatus, number> = { none: 0, invited: 1, opened: 2, declined: 3, rsvped: 4 };
  const bestStatus = (ids: string[]): IStatus =>
    ids.reduce<IStatus>((best, id) => (RANK[statusOf(id)] > RANK[best] ? statusOf(id) : best), "none");

  // Player-centric picker rows. Inviting a player emails ALL its parents.
  const toRow = (pl: { id: string; name: string; parents: { id: string; name: string; email: string | null }[] }, teamTag: string) => {
    const parentIds = pl.parents.map((p) => p.id);
    const emails = pl.parents.filter((p) => p.email).length;
    const names = pl.parents.map((p) => p.name).join(", ");
    const sub =
      teamTag +
      (names || "No parent on file") +
      (pl.parents.length === 0
        ? ""
        : emails === 0
          ? " · no email"
          : emails < pl.parents.length
            ? ` · ${emails}/${pl.parents.length} have email`
            : "");
    return {
      key: pl.id,
      label: pl.name,
      sub,
      parentIds,
      emailCount: emails,
      status: bestStatus(parentIds),
      invited: parentIds.some((id) => invitedSet.has(id)),
      extra: false,
    };
  };
  const otherTag = (pl: OtherPlayer) => `${pl.teams.length ? pl.teams.join(", ") : "No team"} · `;
  const inviteRows = rosterPlayers.map((pl) => toRow(pl, multiTeam ? `${[...pl.teams].join(", ")} · ` : ""));
  // Players outside the event's teams: already-invited ones join the list
  // (marked as extra); the rest are offered in the "add a player" search.
  const extraCandidates: typeof inviteRows = [];
  for (const pl of otherPlayers) {
    if (pl.parents.length === 0) continue; // no one to invite
    const row = { ...toRow(pl, otherTag(pl)), extra: true };
    if (row.invited) inviteRows.push(row);
    else extraCandidates.push(row);
  }
  // Keep any other invited parent visible (e.g. one no longer linked to a kid).
  const listedParentIds = new Set(inviteRows.flatMap((r) => r.parentIds));
  for (const i of invites) {
    if (!i.parent_id || listedParentIds.has(i.parent_id)) continue;
    inviteRows.push({
      key: `p:${i.parent_id}`,
      label: i.name ?? "Invited parent",
      sub: i.email ?? "invited",
      parentIds: [i.parent_id],
      emailCount: i.email ? 1 : 0,
      status: statusOf(i.parent_id),
      invited: true,
      extra: true,
    });
  }
  inviteRows.sort((a, b) => a.label.localeCompare(b.label));

  // Funnel over invited players (a player is "invited" if any parent was).
  const invitedRows = inviteRows.filter((r) => r.invited);
  const engaged = (s: IStatus) => s === "opened" || s === "rsvped" || s === "declined";
  const funnel = {
    invited: invitedRows.length,
    opened: invitedRows.filter((r) => engaged(r.status)).length,
    rsvped: invitedRows.filter((r) => r.status === "rsvped").length,
    declined: invitedRows.filter((r) => r.status === "declined").length,
  };

  // VIP / comped families: the current list, plus who's an assistant coach on
  // the event's teams (one-tap select). Tolerates a DB without event_comps.
  const { data: compRows } = await supabase.from("event_comps").select("parent_id").eq("event_id", id);
  const compIds = (compRows ?? []).map((r) => r.parent_id as string);
  const asstIds = new Set<string>();
  if (teamIds.length) {
    const { data: asstRows } = await supabase
      .from("teams")
      .select("assistant_coach_parent_ids")
      .in("id", teamIds);
    for (const r of (asstRows ?? []) as { assistant_coach_parent_ids: string[] | null }[])
      for (const pid of r.assistant_coach_parent_ids ?? []) asstIds.add(pid);
  }
  const vipCandidates: VipCandidate[] = rosterParents.map((p) => ({
    id: p.id,
    name: p.name,
    kids: p.players.map((k) => k.name),
    assistantCoach: asstIds.has(p.id),
  }));
  // Keep VIPs / assistant coaches who aren't on these rosters selectable too.
  const missing = [...new Set([...compIds, ...asstIds])].filter((pid) => !rosterParentMap.has(pid));
  if (missing.length) {
    const { data: extra } = await supabase.from("parents").select("id, first_name, last_name").in("id", missing);
    for (const p of (extra ?? []) as { id: string; first_name: string | null; last_name: string | null }[])
      vipCandidates.push({
        id: p.id,
        name: `${p.first_name ?? ""} ${p.last_name ?? ""}`.trim() || "Parent",
        kids: [],
        assistantCoach: asstIds.has(p.id),
      });
  }

  const dateStr = ev.starts_at
    ? formatInEventZone(ev.starts_at, { dateStyle: "full", timeStyle: "short" })
    : null;

  // Families that would get a manual reminder (RSVP'd, not declined, reachable by
  // email — a contact email or a linked parent). Each family = one email.
  const remindableSignups = signups.filter((s) => !s.declined && (s.email || s.parent_id));
  const remindableCount = remindableSignups.length;
  const money = (c: number) => `$${(c / 100).toFixed(2)}`;
  const reminderFamilies = remindableSignups.map((s) => ({
    id: s.id,
    label:
      (s.name?.trim() || s.email || "Guest") +
      (!s.paid && (s.total_cents ?? 0) > 0 ? ` · ${money(s.total_cents)} due` : ""),
  }));

  return (
    <div className="space-y-6">
      <Link href="/events" className="text-sm text-gray-500 hover:text-gray-700">
        ← Events
      </Link>

      <div>
        <div className="flex items-center gap-2">
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white">{ev.title}</h1>
          <span className="rounded-full px-2 py-0.5 text-xs font-medium bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300">
            {ev.status}
          </span>
        </div>
        {dateStr && <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">{dateStr}</p>}
        {ev.location && <p className="text-sm text-gray-500 dark:text-gray-400">{ev.location}</p>}
        {ev.description && (
          <div
            className={`mt-2 text-gray-700 dark:text-gray-200 ${markdownClass}`}
            dangerouslySetInnerHTML={{ __html: renderMarkdown(ev.description) }}
          />
        )}
      </div>

      <div className="rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-4 space-y-4">
        <EventManageControls eventId={ev.id} shareUrl={shareUrl} status={ev.status} />
        <PreviewAsMenu
          slug={ev.slug}
          parents={rosterParents.map((p) => ({
            id: p.id,
            name: p.name,
            players: p.players.map((k) => k.name),
          }))}
        />
        {ev.status === "published" && recipients.length > 0 && (
          <div className="border-t border-gray-100 dark:border-gray-800 pt-4 space-y-4">
            <EventInviteButton
              title={ev.title}
              shareUrl={shareUrl}
              recipients={recipients}
              teamName={teamName}
            />
          </div>
        )}
        {ev.status !== "draft" && remindableCount > 0 && (
          <div className="border-t border-gray-100 dark:border-gray-800 pt-4">
            <EventReminderPanel
              eventId={ev.id}
              count={remindableCount}
              families={reminderFamilies}
              initialDaysBefore={ev.reminder_days_before ?? null}
              initialNote={ev.reminder_note ?? ""}
            />
          </div>
        )}
      </div>

      {ev.status === "published" && (
        <section>
          <h2 className="mb-2 text-xs font-semibold uppercase tracking-wider text-gray-400 dark:text-gray-500">
            Invite players
          </h2>
          {inviteRows.length === 0 && !ev.team_id && (
            <p className="mb-2 text-sm text-gray-500 dark:text-gray-400">
              No team is attached, so search for players below, or{" "}
              <Link href={`/events/${ev.id}/edit`} className="font-semibold text-blue-600 hover:underline">
                attach a team
              </Link>
              .
            </p>
          )}
          <InviteRosterPanel eventId={ev.id} rows={inviteRows} candidates={extraCandidates} stats={funnel} />
        </section>
      )}

      <VipPanel
        eventId={ev.id}
        candidates={vipCandidates}
        initialSelected={compIds}
        initialMessage={ev.comp_message ?? ""}
      />

      {ev.status !== "published" && (
        <p className="text-sm text-gray-500 dark:text-gray-400">
          Publish this event to invite players and track RSVPs.
        </p>
      )}

      <SignupsDashboard
        sitBy={sitBy}
        eventId={ev.id}
        fields={ev.event_fields}
        tiers={ev.event_price_tiers}
        rosterParents={rosterParents}
        signups={signups}
        metrics={metrics}
      />
    </div>
  );
}
