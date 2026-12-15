"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { saveEventComps } from "../actions";

// One selectable person = one parent. Comping a parent comps their whole family
// (co-parents who share a kid land on the same free signup).
export type VipCandidate = {
  id: string; // parent id
  name: string;
  kids: string[];
  assistantCoach: boolean;
};

export default function VipPanel({
  eventId,
  candidates,
  initialSelected,
  initialMessage,
}: {
  eventId: string;
  candidates: VipCandidate[];
  initialSelected: string[];
  initialMessage: string;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [open, setOpen] = useState(initialSelected.length > 0);
  const [selected, setSelected] = useState<Set<string>>(new Set(initialSelected));
  const [message, setMessage] = useState(initialMessage);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);

  const savedKey = useMemo(() => [...initialSelected].sort().join(",") + "|" + initialMessage, [initialSelected, initialMessage]);
  const dirty = [...selected].sort().join(",") + "|" + message !== savedKey;

  const coaches = candidates.filter((c) => c.assistantCoach);
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q
      ? candidates.filter(
          (c) => c.name.toLowerCase().includes(q) || c.kids.some((k) => k.toLowerCase().includes(q))
        )
      : candidates;
    // VIPs first, then assistant coaches, then everyone else.
    const rank = (c: VipCandidate) => (selected.has(c.id) ? 0 : c.assistantCoach ? 1 : 2);
    return [...list].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keep order stable while ticking boxes
  }, [query, candidates]);

  const toggle = (id: string) =>
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  function save() {
    setStatus(null);
    start(async () => {
      const res = await saveEventComps(eventId, [...selected], message);
      if (res.error) {
        setStatus({ ok: false, text: res.error });
        return;
      }
      setStatus({
        ok: true,
        text:
          `Saved. ${selected.size} VIP famil${selected.size === 1 ? "y" : "ies"}` +
          (res.repriced ? ` · ${res.repriced} existing signup${res.repriced === 1 ? "" : "s"} re-priced` : ""),
      });
      router.refresh();
    });
  }

  return (
    <div className="rounded-xl border border-amber-200 bg-gradient-to-br from-amber-50 to-white p-4 dark:border-amber-900/60 dark:from-amber-950/30 dark:to-gray-900">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-3 text-left"
      >
        <div>
          <p className="flex items-center gap-2 text-sm font-semibold text-gray-900 dark:text-white">
            <span className="rounded-full bg-gradient-to-r from-amber-500 to-yellow-400 px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-widest text-white">
              ⭐ VIP
            </span>
            Comped families
          </p>
          <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
            {initialSelected.length
              ? `${initialSelected.length} famil${initialSelected.length === 1 ? "y doesn't" : "ies don't"} pay for this event`
              : "Pick people who don't pay (e.g. assistant coaches). Their tickets and add-ons are free."}
          </p>
        </div>
        <span className="text-xs font-medium text-blue-600">{open ? "Hide" : "Manage"}</span>
      </button>

      {open && (
        <div className="mt-4 space-y-4">
          <div>
            <label className="text-xs font-semibold text-gray-700 dark:text-gray-300">
              Message VIPs see on the signup page
            </label>
            <textarea
              rows={2}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              placeholder="Assistant coaches don't pay. Thank you for all your help this season!"
              className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-700 dark:bg-gray-950 dark:text-white"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search parents or players"
              className="min-w-0 flex-1 rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-sm dark:border-gray-700 dark:bg-gray-950 dark:text-white"
            />
            {coaches.length > 0 && (
              <button
                type="button"
                onClick={() => setSelected((s) => new Set([...s, ...coaches.map((c) => c.id)]))}
                className="rounded-lg border border-amber-300 bg-amber-100 px-3 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-200"
              >
                + All assistant coaches ({coaches.length})
              </button>
            )}
          </div>

          <ul className="max-h-72 divide-y divide-gray-100 overflow-y-auto rounded-lg border border-gray-200 bg-white dark:divide-gray-800 dark:border-gray-800 dark:bg-gray-950">
            {visible.length === 0 && (
              <li className="px-3 py-3 text-sm text-gray-500">No matching parents on this event&rsquo;s teams.</li>
            )}
            {visible.map((c) => {
              const on = selected.has(c.id);
              return (
                <li key={c.id}>
                  <label className={`flex cursor-pointer items-center gap-3 px-3 py-2 ${on ? "bg-amber-50 dark:bg-amber-950/30" : ""}`}>
                    <input type="checkbox" checked={on} onChange={() => toggle(c.id)} className="h-4 w-4 accent-amber-500" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-gray-900 dark:text-white">
                        {c.name}
                        {c.assistantCoach && (
                          <span className="ml-2 rounded-full bg-blue-100 px-1.5 py-0.5 text-[10px] font-semibold text-blue-700 dark:bg-blue-900/40 dark:text-blue-300">
                            Asst. coach
                          </span>
                        )}
                      </span>
                      {c.kids.length > 0 && (
                        <span className="block truncate text-xs text-gray-500 dark:text-gray-400">{c.kids.join(", ")}</span>
                      )}
                    </span>
                    {on && <span className="text-xs font-bold text-amber-600">⭐ VIP</span>}
                  </label>
                </li>
              );
            })}
          </ul>

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={save}
              disabled={pending || !dirty}
              className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-white hover:bg-amber-600 disabled:opacity-50"
            >
              {pending ? "Saving…" : "Save VIPs"}
            </button>
            {status && (
              <p className={`text-xs ${status.ok ? "text-green-700" : "text-red-600"}`}>{status.text}</p>
            )}
          </div>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            A VIP&rsquo;s whole family signs up for $0 and sees a gold VIP banner with your message. Families who
            already signed up are re-priced when you save.
          </p>
        </div>
      )}
    </div>
  );
}
