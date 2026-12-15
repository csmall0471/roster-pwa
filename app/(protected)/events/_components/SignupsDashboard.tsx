"use client";

import { useMemo, useState, useTransition } from "react";
import { fieldVisible } from "@/lib/events/field-visibility";
import { deleteSignup, togglePaid, updateSignupNotes } from "../actions";
import SignupEditor, { type RosterParentOption } from "./SignupEditor";
import { PLAYER_ATTRIBUTE_CATALOG } from "@/lib/types";
import type {
  EventField,
  EventPriceTier,
  EventPriceTierWithFields,
  EventSignup,
  SignupAttendee,
} from "@/lib/types";

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

// ── Attendance roll-up ─────────────────────────────────────────────────────
// A "participant type" is a price tier. Players/Siblings/Parents get canonical
// labels via their tier flags; any other tier keeps its coach-given label.
type Cat = { key: string; plural: string; singular: string; order: number };
type Person = {
  key: string;
  name: string;
  badge: string;
  family: string;
  order: number;
  participating: boolean;
  // Which participant type (Cat key) this person counts under — drives the chip filters.
  catKey: string;
  // Named attendees carry their tier + stored answers (keyed by question label).
  tierId?: string;
  attributes?: SignupAttendee["attributes"];
};

type AnswerValue = string | number | boolean | null | undefined;

// One question as the dashboard shows it. `key` is how answers are stored:
// standard player attributes and custom tier fields are both keyed by LABEL on
// the attendee snapshot; event-level questions are keyed by field id.
type QuestionCol = {
  id: string;
  label: string;
  key: string;
  field_type: string;
  parent_field_id?: string | null;
  parent_value?: string | null;
};

// Every question a tier asks per attendee, in the same order as the signup form:
// the standard roster attributes first, then the coach's custom tier fields.
// The "Who should {kid} sit by?" seating picks live in their own table, not on
// the signup, so the page passes them in (player id → picked teammates' names)
// and they're merged onto player attendees under this synthetic key.
const SIT_BY_KEY = "__sit_by";
export type SitByNames = Record<string, string[]>;

function withSitBy(a: SignupAttendee, sitBy: SitByNames | null): SignupAttendee["attributes"] {
  const attrs = a.attributes ?? {};
  if (!sitBy || !a.player_id) return attrs;
  const names = sitBy[a.player_id];
  return names?.length ? { ...attrs, [SIT_BY_KEY]: names.join(", ") } : attrs;
}

function tierQuestions(t: EventPriceTierWithFields | undefined, sitBy: SitByNames | null = null): QuestionCol[] {
  if (!t || !t.collect_attendees) return [];
  const common: QuestionCol[] = (t.player_attributes ?? [])
    .map((k) => PLAYER_ATTRIBUTE_CATALOG.find((c) => c.key === k))
    .filter((c): c is (typeof PLAYER_ATTRIBUTE_CATALOG)[number] => Boolean(c))
    .map((c) => ({ id: c.label, label: c.label, key: c.label, field_type: c.field_type }));
  const custom: QuestionCol[] = [...(t.event_tier_fields ?? [])]
    .sort((a, b) => a.position - b.position)
    .map((f) => ({
      id: f.id,
      label: f.label,
      key: f.label,
      field_type: f.field_type,
      parent_field_id: f.parent_field_id ?? null,
      parent_value: f.parent_value ?? null,
    }));
  const sit: QuestionCol[] =
    sitBy && t.is_player ? [{ id: SIT_BY_KEY, label: "Sit by", key: SIT_BY_KEY, field_type: "text" }] : [];
  return [...common, ...custom, ...sit];
}

function eventQuestions(fields: EventField[]): QuestionCol[] {
  return fields.map((f) => ({
    id: f.id,
    label: f.label,
    key: f.id,
    field_type: f.field_type,
    parent_field_id: f.parent_field_id ?? null,
    parent_value: f.parent_value ?? null,
  }));
}

// Pair every question with its answer. Unanswered questions stay in the list
// (value undefined); a question hidden by a dependent-field rule is flagged
// `notAsked` so "skipped because of an earlier answer" reads differently from
// "left blank".
function answersFor(questions: QuestionCol[], stored: Record<string, AnswerValue>) {
  const byId = new Map(questions.map((q) => [q.id, q]));
  const valuesById: Record<string, AnswerValue> = {};
  for (const q of questions) valuesById[q.id] = stored[q.key];
  return questions.map((q) => ({
    q,
    value: stored[q.key],
    notAsked: !fieldVisible(q, valuesById, byId),
  }));
}

function isBlank(v: AnswerValue) {
  return v === undefined || v === null || (typeof v === "string" && v.trim() === "");
}

function formatAnswer(v: AnswerValue, fieldType: string) {
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (fieldType === "date" && typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
    const [y, m, d] = v.split("-").map(Number);
    return new Date(y, m - 1, d).toLocaleDateString(undefined, { dateStyle: "medium" });
  }
  return String(v);
}

function AnswerList({
  rows,
  compact = false,
}: {
  rows: ReturnType<typeof answersFor>;
  compact?: boolean;
}) {
  if (rows.length === 0) return null;
  return (
    <dl className={compact ? "mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs" : "mt-1 space-y-1"}>
      {rows.map(({ q, value, notAsked }) => {
        const blank = isBlank(value);
        const dd = notAsked && blank ? (
          <span className="italic text-gray-300 dark:text-gray-600">Not asked</span>
        ) : blank ? (
          <span className="italic text-amber-600 dark:text-amber-400">No answer</span>
        ) : (
          <span className="text-gray-800 dark:text-gray-200">{formatAnswer(value, q.field_type)}</span>
        );
        return compact ? (
          <div key={q.id} className="contents">
            <dt className="text-gray-500 dark:text-gray-400">{q.label}</dt>
            <dd className="min-w-0 break-words">{dd}</dd>
          </div>
        ) : (
          <div key={q.id} className="flex justify-between gap-3">
            <dt className="text-gray-500 dark:text-gray-400">{q.label}</dt>
            <dd className="text-right">{dd}</dd>
          </div>
        );
      })}
    </dl>
  );
}
type TypeCount = { key: string; label: string; attending: number; participating: number; declined: number; order: number };

function tierCat(t: EventPriceTier): Cat {
  if (t.is_player) return { key: "player", plural: "Players", singular: "Player", order: 0 };
  if (t.is_sibling) return { key: "sibling", plural: "Siblings", singular: "Sibling", order: 1 };
  if (t.is_parent) return { key: "parent", plural: "Parents", singular: "Parent", order: 2 };
  return { key: `t:${t.id}`, plural: t.label, singular: t.label, order: 3 + t.position };
}

// Roll signups up into per-type counts and flat coming / not-coming lists.
// The SignupAttendee only carries is_player, so siblings/parents are resolved
// by joining tier_id back to the event's tiers.
function computeAttendance(signups: EventSignup[], tiers: EventPriceTier[], sitBy: SitByNames | null) {
  const byTierId = new Map(tiers.map((t) => [t.id, tierCat(t)]));
  const classify = (a: SignupAttendee): Cat =>
    byTierId.get(a.tier_id) ??
    (a.is_player
      ? { key: "player", plural: "Players", singular: "Player", order: 0 }
      : {
          key: a.tier_label || "other",
          plural: a.tier_label || "Other",
          singular: a.tier_label || "Other",
          order: 99,
        });

  const counts = new Map<string, TypeCount>();
  const coming: Person[] = [];
  const notComing: Person[] = [];
  let wholeFamilyOut = 0;

  const bump = (cat: Cat, declined: boolean, participating: boolean) => {
    const c =
      counts.get(cat.key) ??
      { key: cat.key, label: cat.plural, attending: 0, participating: 0, declined: 0, order: cat.order };
    if (declined) c.declined++;
    else {
      c.attending++;
      if (participating) c.participating++;
    }
    counts.set(cat.key, c);
  };

  for (const s of signups) {
    const family = s.name;
    const list = s.attendees ?? [];
    if (list.length === 0) {
      // No attendee rows: a "can't make it" decline for the whole family.
      if (s.declined) {
        notComing.push({ key: s.id, name: family, badge: "Whole family", family: "", order: -1, participating: false, catKey: "family" });
        wholeFamilyOut++;
      }
      continue;
    }
    // Count-only tiers have no names — group those into one "× N" line per tier.
    // Keyed by cat + participating so watchers and participants stay separate.
    const unnamedComing = new Map<string, { cat: Cat; n: number; participating: boolean }>();
    const unnamedOut = new Map<string, { cat: Cat; n: number; participating: boolean }>();
    list.forEach((a, i) => {
      const cat = classify(a);
      const declined = a.status === "declined";
      // "Participating" = attending and actually being charged the per-person
      // fee. Watchers (e.g. adults who opted out of the water) attend at $0.
      const participating = !declined && (a.amount_cents ?? 0) > 0;
      bump(cat, declined, participating);
      const nm = (a.name ?? "").trim();
      if (nm) {
        (declined ? notComing : coming).push({
          key: `${s.id}:${i}`,
          name: nm,
          badge: cat.singular,
          family,
          order: cat.order,
          participating,
          catKey: cat.key,
          tierId: a.tier_id,
          attributes: withSitBy(a, sitBy),
        });
      } else {
        const m = declined ? unnamedOut : unnamedComing;
        const gk = `${cat.key}:${participating ? "p" : "w"}`;
        const e = m.get(gk) ?? { cat, n: 0, participating };
        e.n++;
        m.set(gk, e);
      }
    });
    for (const { cat, n, participating } of unnamedComing.values())
      coming.push({ key: `${s.id}:${cat.key}:${participating ? "p" : "w"}:c`, name: `${cat.plural} × ${n}`, badge: cat.singular, family, order: cat.order, participating, catKey: cat.key });
    for (const { cat, n } of unnamedOut.values())
      notComing.push({ key: `${s.id}:${cat.key}:d`, name: `${cat.plural} × ${n}`, badge: cat.singular, family, order: cat.order, participating: false, catKey: cat.key });
  }

  const byOrderThenName = (a: Person, b: Person) =>
    a.order - b.order || a.name.localeCompare(b.name);
  coming.sort(byOrderThenName);
  notComing.sort(byOrderThenName);
  const types = [...counts.values()].sort((a, b) => a.order - b.order);
  const totalAttending = types.reduce((n, t) => n + t.attending, 0);
  const totalParticipating = types.reduce((n, t) => n + t.participating, 0);
  const totalOut = types.reduce((n, t) => n + t.declined, 0) + wholeFamilyOut;
  return { types, coming, notComing, totalAttending, totalParticipating, totalOut };
}

type Metrics = {
  opensTotal: number;
  opensUnique: number;
  recentOpens: { name: string; at: string }[];
};

export default function SignupsDashboard({
  eventId,
  fields,
  tiers,
  rosterParents,
  signups: initial,
  metrics,
  sitBy = null,
}: {
  eventId: string;
  fields: EventField[];
  tiers: EventPriceTierWithFields[];
  rosterParents: RosterParentOption[];
  signups: EventSignup[];
  metrics: Metrics;
  // null = the event doesn't ask "who should they sit by".
  sitBy?: SitByNames | null;
}) {
  const [signups, setSignups] = useState(initial);
  const [openMetrics, setOpenMetrics] = useState(false);
  // Editor state: `undefined` = closed, `null` = adding new, a signup = editing.
  const [editing, setEditing] = useState<EventSignup | null | undefined>(undefined);
  const att = useMemo(() => computeAttendance(signups, tiers, sitBy), [signups, tiers, sitBy]);
  // Tapping a summary chip filters the Coming / Not coming lists below it.
  // null = everyone; a Cat key = that participant type; "participating" = only
  // those actually paying per person. Tapping the active chip again clears it.
  const [filter, setFilter] = useState<string | null>(null);
  const toggleFilter = (f: string | null) => setFilter((cur) => (cur === f ? null : f));
  const tierById = useMemo(() => new Map(tiers.map((t) => [t.id, t])), [tiers]);
  const questionsByTier = useMemo(
    () => new Map(tiers.map((t) => [t.id, tierQuestions(t, sitBy)])),
    [tiers, sitBy]
  );
  const matches = (p: Person) =>
    filter === null ? true : filter === "participating" ? p.participating : p.catKey === filter;
  const shownComing = att.coming.filter(matches);
  // "Participating" is about who's attending, so nobody on the not-coming list matches.
  const shownOut = att.notComing.filter(matches);
  const filterLabel =
    filter === null
      ? null
      : filter === "participating"
        ? "participating"
        : (att.types.find((t) => t.key === filter)?.label ?? "").toLowerCase();

  // Splice a saved (created or edited) signup into the local list.
  function applySaved(s: EventSignup) {
    setSignups((list) => {
      const i = list.findIndex((x) => x.id === s.id);
      if (i === -1) return [s, ...list];
      const copy = [...list];
      copy[i] = s;
      return copy;
    });
  }
  function applyDeleted(id: string) {
    setSignups((list) => list.filter((s) => s.id !== id));
  }

  const grandTotal = signups.reduce((s, x) => s + x.total_cents, 0);
  const collected = signups.filter((s) => s.paid).reduce((s, x) => s + x.total_cents, 0);

  function applyPaid(id: string, paid: boolean) {
    setSignups((list) =>
      list.map((s) => (s.id === id ? { ...s, paid, paid_at: paid ? new Date().toISOString() : null } : s))
    );
  }

  return (
    <div className="space-y-6">
      {/* Metric cards */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Link opens" value={String(metrics.opensTotal)} sub={`${metrics.opensUnique} unique`} />
        <Stat label="Signups" value={String(signups.length)} />
        <Stat label="Total owed" value={money(grandTotal)} />
        <Stat label="Collected" value={money(collected)} sub={`${money(grandTotal - collected)} outstanding`} />
      </div>

      {/* Attendance roll-up: counts per participant type + coming/not-coming */}
      {att.totalAttending + att.totalOut > 0 && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            {att.types.map((t) => (
              <button
                type="button"
                key={t.key}
                onClick={() => toggleFilter(t.key)}
                aria-pressed={filter === t.key}
                className={`rounded-xl border px-3 py-2 text-left transition ${
                  filter === t.key
                    ? "border-blue-600 bg-blue-50 ring-2 ring-blue-600 dark:bg-blue-900/30"
                    : "border-gray-200 bg-white hover:border-gray-400 dark:border-gray-800 dark:bg-gray-900"
                }`}
              >
                <span className="text-xl font-bold text-gray-900 dark:text-white">{t.attending}</span>{" "}
                <span className="text-sm text-gray-600 dark:text-gray-300">{t.label}</span>
                {t.participating > 0 && t.participating < t.attending && (
                  <span className="ml-1 text-xs text-blue-600 dark:text-blue-400">· {t.participating} participating</span>
                )}
                {t.declined > 0 && (
                  <span className="ml-1 text-xs text-gray-400">(+{t.declined} out)</span>
                )}
              </button>
            ))}
            {/* "Coming" is the everyone view, so it clears any filter. */}
            <button
              type="button"
              onClick={() => setFilter(null)}
              aria-pressed={filter === null}
              className={`rounded-xl bg-gray-900 px-3 py-2 text-left text-white dark:bg-white dark:text-gray-900 ${
                filter === null ? "ring-2 ring-gray-900 ring-offset-2 dark:ring-white dark:ring-offset-gray-950" : "opacity-70 hover:opacity-100"
              }`}
            >
              <span className="text-xl font-bold">{att.totalAttending}</span>{" "}
              <span className="text-sm opacity-80">coming</span>
            </button>
            {/* Participation headcount — the paying-per-person total (e.g. how many
                are actually in the water), shown only when the event charges. */}
            {att.totalParticipating > 0 && (
              <button
                type="button"
                onClick={() => toggleFilter("participating")}
                aria-pressed={filter === "participating"}
                className={`rounded-xl bg-blue-600 px-3 py-2 text-left text-white hover:bg-blue-700 ${
                  filter === "participating" ? "ring-2 ring-blue-600 ring-offset-2 dark:ring-offset-gray-950" : ""
                }`}
              >
                <span className="text-xl font-bold">{att.totalParticipating}</span>{" "}
                <span className="text-sm opacity-80">participating</span>
                {att.totalAttending > att.totalParticipating && (
                  <span className="ml-1 text-xs opacity-80">
                    · {att.totalAttending - att.totalParticipating} watching
                  </span>
                )}
              </button>
            )}
          </div>

          {filterLabel !== null && (
            <p className="text-sm text-gray-600 dark:text-gray-400">
              Showing only <span className="font-semibold">{filterLabel}</span>.{" "}
              <button type="button" onClick={() => setFilter(null)} className="font-medium text-blue-600 hover:text-blue-800">
                Show everyone
              </button>
            </p>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <PeopleList
              title={`Coming (${filter === null ? att.totalAttending : shownComing.length})`}
              people={shownComing}
              tone="green"
              empty={filter === null ? "Nobody's confirmed yet." : "Nobody here."}
              showWatching={att.totalParticipating > 0}
              questionsByTier={questionsByTier}
            />
            <PeopleList
              title={`Not coming (${filter === null ? att.totalOut : shownOut.length})`}
              people={shownOut}
              tone="red"
              empty={filter === null ? "Nobody's declined." : "Nobody here."}
              questionsByTier={questionsByTier}
            />
          </div>
        </div>
      )}

      {/* Who opened */}
      {metrics.recentOpens.length > 0 && (
        <div className="rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900">
          <button
            onClick={() => setOpenMetrics((v) => !v)}
            className="flex w-full items-center justify-between px-4 py-3 text-sm font-medium text-gray-700 dark:text-gray-300"
          >
            <span>Recent link opens</span>
            <span className="text-gray-400">{openMetrics ? "▲" : "▼"}</span>
          </button>
          {openMetrics && (
            <ul className="border-t border-gray-100 dark:border-gray-800 divide-y divide-gray-100 dark:divide-gray-800">
              {metrics.recentOpens.map((o, i) => (
                <li key={i} className="flex items-center justify-between px-4 py-2 text-sm">
                  <span className="text-gray-700 dark:text-gray-300">{o.name}</span>
                  <span className="text-gray-400">
                    {new Date(o.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Signups */}
      <div>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white">
            Signups ({signups.length})
          </h2>
          <button
            onClick={() => setEditing(null)}
            className="rounded-lg bg-blue-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-blue-700"
          >
            + Add a signup
          </button>
        </div>
        {signups.length === 0 ? (
          <p className="rounded-xl border border-dashed border-gray-300 dark:border-gray-700 p-6 text-center text-sm text-gray-400">
            No signups yet. Use “Add a signup” to record one for someone who hasn’t responded.
          </p>
        ) : (
          <ul className="space-y-3">
            {signups.map((s) => (
              <SignupRow
                key={s.id}
                signup={s}
                fields={fields}
                tierById={tierById}
                sitBy={sitBy}
                eventId={eventId}
                onPaid={applyPaid}
                onEdit={() => setEditing(s)}
                onDeleted={applyDeleted}
              />
            ))}
          </ul>
        )}
      </div>

      {editing !== undefined && (
        <SignupEditor
          eventId={eventId}
          tiers={tiers}
          fields={fields}
          rosterParents={rosterParents}
          signup={editing}
          onClose={() => setEditing(undefined)}
          onSaved={applySaved}
        />
      )}
    </div>
  );
}

function PeopleList({
  title,
  people,
  tone,
  empty,
  showWatching = false,
  questionsByTier,
}: {
  title: string;
  people: Person[];
  tone: "green" | "red";
  empty: string;
  showWatching?: boolean;
  questionsByTier: Map<string, QuestionCol[]>;
}) {
  const head =
    tone === "green"
      ? "bg-green-50 text-green-800 dark:bg-green-900/30 dark:text-green-300"
      : "bg-red-50 text-red-800 dark:bg-red-900/30 dark:text-red-300";
  return (
    <div className="overflow-hidden rounded-xl border border-gray-200 dark:border-gray-800">
      <div className={`px-4 py-2 text-sm font-semibold ${head}`}>{title}</div>
      {people.length === 0 ? (
        <p className="bg-white px-4 py-3 text-sm text-gray-400 dark:bg-gray-900">{empty}</p>
      ) : (
        <ul className="divide-y divide-gray-100 bg-white dark:divide-gray-800 dark:bg-gray-900">
          {people.map((p) => {
            // Every question this person's tier asks, answered or not.
            const qs = p.tierId ? (questionsByTier.get(p.tierId) ?? []) : [];
            const answers = qs.length > 0 ? answersFor(qs, p.attributes ?? {}) : [];
            return (
            <li key={p.key} className="px-4 py-2 text-sm">
             <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate text-gray-800 dark:text-gray-200">
                {p.name}
                {p.family && <span className="text-gray-400"> · {p.family}</span>}
              </span>
              <span className="flex shrink-0 items-center gap-1">
                {showWatching && !p.participating && (
                  <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">
                    watching
                  </span>
                )}
                <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-gray-500 dark:bg-gray-800 dark:text-gray-400">
                  {p.badge}
                </span>
              </span>
             </div>
              {answers.length > 0 && <AnswerList rows={answers} compact />}
            </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-3">
      <p className="text-xs text-gray-500 dark:text-gray-400">{label}</p>
      <p className="mt-1 text-xl font-bold text-gray-900 dark:text-white">{value}</p>
      {sub && <p className="text-xs text-gray-400">{sub}</p>}
    </div>
  );
}

function SignupRow({
  signup,
  fields,
  tierById,
  sitBy,
  eventId,
  onPaid,
  onEdit,
  onDeleted,
}: {
  signup: EventSignup;
  fields: EventField[];
  tierById: Map<string, EventPriceTierWithFields>;
  sitBy: SitByNames | null;
  eventId: string;
  onPaid: (id: string, paid: boolean) => void;
  onEdit: () => void;
  onDeleted: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [notes, setNotes] = useState(signup.coach_notes ?? "");
  const [savedNotes, setSavedNotes] = useState(signup.coach_notes ?? "");
  const [pending, start] = useTransition();

  function remove() {
    if (!window.confirm(`Remove ${signup.name}'s signup? This can't be undone.`)) return;
    start(async () => {
      const res = await deleteSignup(signup.id, eventId);
      if (!res.error) onDeleted(signup.id);
    });
  }

  function flipPaid() {
    const next = !signup.paid;
    onPaid(signup.id, next); // optimistic
    start(async () => {
      await togglePaid(signup.id, next);
    });
  }

  function saveNotes() {
    if (notes === savedNotes) return;
    setSavedNotes(notes);
    start(async () => {
      await updateSignupNotes(signup.id, notes);
    });
  }

  // Defensive: tolerate rows that predate the attendees/responses columns.
  const attendeeList = signup.attendees ?? [];
  const responseMap = signup.responses ?? {};

  const hasDetails =
    attendeeList.length > 0 ||
    fields.length > 0 ||
    signup.email ||
    signup.phone;

  // Group attendees by tier for display.
  const byTier = new Map<string, { label: string; amount_cents: number; rows: typeof attendeeList }>();
  for (const a of attendeeList) {
    const g = byTier.get(a.tier_id) ?? { label: a.tier_label, amount_cents: a.amount_cents, rows: [] };
    g.rows.push(a);
    byTier.set(a.tier_id, g);
  }

  return (
    <li className="rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-semibold text-gray-900 dark:text-white">
            {signup.name}
            {!signup.parent_id && (
              <span className="ml-2 rounded-full bg-gray-100 px-2 py-0.5 text-xs font-normal text-gray-500 dark:bg-gray-800">
                guest
              </span>
            )}
          </p>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            {new Date(signup.created_at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
            {signup.total_cents > 0 && <> · {money(signup.total_cents)}</>}
          </p>
        </div>
        {signup.comped ? (
          <span className="shrink-0 rounded-full bg-gradient-to-r from-amber-500 to-yellow-400 px-3 py-1 text-xs font-bold text-white">
            ⭐ VIP · comped
          </span>
        ) : (
        <button
          onClick={flipPaid}
          disabled={pending}
          className={`shrink-0 rounded-full px-3 py-1 text-xs font-semibold disabled:opacity-50 ${
            signup.paid
              ? "bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300"
              : "bg-gray-100 text-gray-600 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-300"
          }`}
        >
          {signup.paid ? "✓ Paid" : "Mark paid"}
        </button>
        )}
      </div>

      <div className="mt-2 flex items-center gap-3 text-xs font-medium">
        {hasDetails && (
          <button onClick={() => setExpanded((v) => !v)} className="text-blue-600 hover:text-blue-800">
            {expanded ? "Hide details" : "Details"}
          </button>
        )}
        <button onClick={onEdit} className="text-gray-600 hover:text-gray-900 dark:text-gray-300 dark:hover:text-white">
          Edit
        </button>
        <button onClick={remove} disabled={pending} className="text-red-600 hover:text-red-800 disabled:opacity-50">
          Remove
        </button>
      </div>

      {expanded && (
        <div className="mt-3 space-y-3 border-t border-gray-100 dark:border-gray-800 pt-3 text-sm">
          {(signup.email || signup.phone) && (
            <p className="text-gray-600 dark:text-gray-400">
              {signup.email}
              {signup.email && signup.phone ? " · " : ""}
              {signup.phone}
            </p>
          )}

          {byTier.size > 0 && (
            <div className="space-y-2">
              {[...byTier.entries()].map(([tierId, g]) => {
                // Declined attendees are recorded but never charged, so the tier
                // subtotal counts only those actually attending.
                const attendingCount = g.rows.filter((a) => a.status !== "declined").length;
                return (
                  <div key={tierId}>
                    <div className="flex justify-between text-xs font-semibold uppercase tracking-wide text-gray-400">
                      <span>
                        {g.label} × {attendingCount}
                        {attendingCount !== g.rows.length && (
                          <span className="text-gray-300"> (+{g.rows.length - attendingCount} declined)</span>
                        )}
                      </span>
                      <span>{money(g.amount_cents * attendingCount)}</span>
                    </div>
                    <ul className="mt-1 space-y-1">
                      {g.rows.map((a, i) => {
                        const declined = a.status === "declined";
                        // Every question this tier asks — "No" answers and blanks included.
                        const attrs = withSitBy(a, sitBy);
                        const answers = answersFor(tierQuestions(tierById.get(a.tier_id), sitBy), attrs);
                        // Answers stored under a question that's since been renamed/removed.
                        const known = new Set(answers.map((x) => x.q.key));
                        const extra = Object.entries(attrs).filter(
                          ([k, v]) => !known.has(k) && !isBlank(v)
                        );
                        if (!a.name && answers.length === 0 && extra.length === 0 && !declined) return null;
                        return (
                          <li
                            key={i}
                            className={declined ? "text-gray-400" : "text-gray-700 dark:text-gray-300"}
                          >
                            <span className={declined ? "line-through" : undefined}>{a.name ?? "—"}</span>
                            {declined && (
                              <span className="ml-2 rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-red-600 dark:bg-red-900/40 dark:text-red-300">
                                declined
                              </span>
                            )}
                            {answers.length > 0 && (
                              <AnswerList rows={answers} compact />
                            )}
                            {extra.length > 0 && (
                              <p className="text-xs text-gray-400">
                                {extra.map(([k, v]) => `${k}: ${formatAnswer(v, "")}`).join(", ")}
                              </p>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                );
              })}
            </div>
          )}

          {fields.length > 0 && (
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-gray-400">Responses</p>
              <AnswerList rows={answersFor(eventQuestions(fields), responseMap)} />
            </div>
          )}

          <div>
            <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-400">Coach notes</p>
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              onBlur={saveNotes}
              rows={2}
              placeholder="Private notes (e.g. paid via Venmo 6/10)"
              className="w-full rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-white focus:border-blue-500 focus:outline-none"
            />
          </div>
        </div>
      )}
    </li>
  );
}
