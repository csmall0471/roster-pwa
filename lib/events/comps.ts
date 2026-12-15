import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

// Comped families (event_comps): the coach picks parents who don't pay for an
// event. A whole family counts — any parent who shares a kid with a comped
// parent — so co-parents land on the same free signup.

// Every parent in a family: the given parent plus anyone who shares a kid.
async function familyIds(service: SupabaseClient, parentId: string): Promise<string[]> {
  const { data: mine } = await service.from("player_parents").select("player_id").eq("parent_id", parentId);
  const playerIds = [...new Set((mine ?? []).map((r) => r.player_id as string))];
  if (playerIds.length === 0) return [parentId];
  const { data: co } = await service.from("player_parents").select("parent_id").in("player_id", playerIds);
  return [...new Set([parentId, ...((co ?? []).map((r) => r.parent_id as string))])];
}

// Is this parent's family comped for the event? Needs a service-role client
// (event_comps is coach-only under RLS).
export async function isFamilyComped(
  service: SupabaseClient,
  eventId: string,
  parentId: string | null | undefined,
): Promise<boolean> {
  if (!parentId) return false;
  const ids = await familyIds(service, parentId);
  const { data, error } = await service
    .from("event_comps")
    .select("parent_id")
    .eq("event_id", eventId)
    .in("parent_id", ids)
    .limit(1);
  if (error) return false; // table not migrated yet → nobody comped
  return (data ?? []).length > 0;
}
