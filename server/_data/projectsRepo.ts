/**
 * Data-access layer for the `projects` domain.
 *
 * Holds the Supabase query chains previously embedded in projectsRouter so the
 * router keeps only validation, authorization and shaping. Query shapes
 * (columns, embedded relations, filters, ordering, snake_case field mapping)
 * are preserved exactly.
 */
import {
  data,
  paginate,
  unwrapList,
  unwrapOne,
  unwrapVoid,
} from "./repository";

/** Archived projects are hidden unless a caller opts in. */
export type ArchivedFilter = "exclude" | "only" | "include";

export type ListProjectsInput = {
  page?: number;
  pageSize?: number;
  status?: string;
  search?: string;
  archived?: ArchivedFilter;
};

export async function listProjects(input: ListProjectsInput) {
  const { from, to } = paginate(input);
  let q = data
    .from("projects")
    .select("*, clients(id,name,email,phone)", { count: "exact" })
    .order("created_at", { ascending: false })
    .range(from, to);
  if (input.status) q = q.eq("status", input.status);
  if (input.search) q = q.ilike("name", `%${input.search}%`);
  const archived = input.archived ?? "exclude";
  if (archived === "exclude") q = q.is("archived_at", null);
  else if (archived === "only") q = q.not("archived_at", "is", null);
  return unwrapList(await q);
}

export async function getMyProject(userId: string) {
  const { data: row, error } = await data
    .from("projects")
    .select("*, clients!inner(id,name,email,phone,user_id)")
    .eq("client_portal_enabled", true)
    .eq("clients.user_id", userId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return row ?? null;
}

export async function getProjectById(id: number) {
  return unwrapOne(
    await data
      .from("projects")
      .select("*, clients(id,name,email,phone,user_id)")
      .eq("id", id)
      .single()
  );
}

export async function createProject(values: Record<string, unknown>) {
  return unwrapOne(
    await data.from("projects").insert(values).select().single()
  );
}

export async function updateProject(
  id: number,
  values: Record<string, unknown>
) {
  return unwrapOne(
    await data.from("projects").update(values).eq("id", id).select().single()
  );
}

export async function getProjectRow(id: number) {
  const { data: row } = await data
    .from("projects")
    .select()
    .eq("id", id)
    .single();
  return row;
}

export async function updateProjectProgress(
  id: number,
  updates: Record<string, unknown>
) {
  return unwrapOne(
    await data.from("projects").update(updates).eq("id", id).select().single()
  );
}

/** Archive (ISO timestamp) or restore (null) a project. */
export async function setProjectArchived(
  id: number,
  archivedAt: string | null
) {
  return unwrapOne(
    await data
      .from("projects")
      .update({ archived_at: archivedAt })
      .eq("id", id)
      .select()
      .single()
  );
}

/** How many ledger entries the project has (a hard delete would cascade them). */
export async function countProjectLedgerEntries(id: number): Promise<number> {
  const { count, error } = await data
    .from("ledger_entries")
    .select("id", { count: "exact", head: true })
    .eq("project_id", id);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

export async function deleteProject(id: number) {
  return unwrapVoid(await data.from("projects").delete().eq("id", id));
}

/**
 * Ids of archived projects. Child tables (materials, schedule, ledger, ...)
 * carry no archived flag of their own, so live-book views use this to leave an
 * archived job's rows out — see `liveProjectFilter`.
 */
export async function getArchivedProjectIds(): Promise<number[]> {
  const { data: rows, error } = await data
    .from("projects")
    .select("id")
    .not("archived_at", "is", null);
  if (error) throw new Error(error.message);
  return (rows ?? [])
    .map(r => r.id as unknown)
    .filter((id): id is number => Number.isSafeInteger(id));
}

/**
 * A PostgREST `or` filter keeping rows that belong to no project or to a live
 * one, for a child table with a nullable `project_id` (materials, estimates).
 * Null when nothing is archived, so callers skip the filter entirely. For a
 * NOT NULL `project_id`, use `.not("project_id", "in", archivedIdList(ids))`
 * instead — `not.in` alone drops null rows, which is why this one ORs them in.
 */
export function liveProjectFilter(archivedIds: number[]): string | null {
  return archivedIds.length
    ? `project_id.is.null,project_id.not.in.${archivedIdList(archivedIds)}`
    : null;
}

/** `(1,2,3)` — the list operand PostgREST's `in` operator takes. */
export function archivedIdList(archivedIds: number[]): string {
  return `(${archivedIds.join(",")})`;
}

export async function getProjectsStats() {
  // The dashboard counts the live book of business; archived jobs are out.
  const { data: rows, error } = await data
    .from("projects")
    .select("id, status, estimated_budget, contracted_budget")
    .is("archived_at", null);
  if (error) throw new Error(error.message);
  return rows ?? [];
}

export async function getProfitabilitySources(id: number) {
  return Promise.all([
    data
      .from("projects")
      .select(
        "id,name,estimated_budget,contracted_budget,completion_percent,status"
      )
      .eq("id", id)
      .single(),
    data
      .from("materials")
      .select("unit_price_current,quantity_needed")
      .eq("project_id", id),
    data
      .from("ledger_entries")
      .select("amount_delta,entry_type")
      .eq("project_id", id),
  ]);
}

/**
 * Portfolio-level profitability source rows: every project's budget/cost
 * columns in a single query for a whole-portfolio rollup. Kept separate from
 * `getProfitabilitySources` (which is per-project and also pulls materials +
 * ledger detail) so the summary stays a cheap single round-trip.
 */
export async function getPortfolioProfitability() {
  return unwrapList(
    await data
      .from("projects")
      .select("id,name,status,estimated_budget,contracted_budget")
  ).data;
}

/**
 * Actual cost per project, derived from the ledger rather than a manually
 * maintained column: the sum of every `cost_adjustment` ledger entry's
 * `amount_delta`, grouped by project. This is the single source of truth for
 * "actual cost" — there is no separate manual-entry path, so the figure
 * can't silently drift stale the way a hand-typed number would.
 */
export async function getCostAdjustmentTotals(): Promise<Map<number, number>> {
  const { data: rows, error } = await data
    .from("ledger_entries")
    .select("project_id,amount_delta")
    .eq("entry_type", "cost_adjustment");

  if (error) throw new Error(error.message);
  const totals = new Map<number, number>();
  for (const row of rows ?? []) {
    const projectId = row.project_id as number;
    const delta = Number(row.amount_delta ?? 0);
    totals.set(projectId, (totals.get(projectId) ?? 0) + delta);
  }
  return totals;
}

/**
 * Actual cost for ONE project — the same ledger-derived figure as
 * `getCostAdjustmentTotals`, scoped to a single id so callers that only need
 * one project don't scan every cost entry.
 */
export async function getProjectActualCost(projectId: number): Promise<number> {
  const { data: rows, error } = await data
    .from("ledger_entries")
    .select("amount_delta")
    .eq("project_id", projectId)
    .eq("entry_type", "cost_adjustment");
  if (error) throw new Error(error.message);
  return (rows ?? []).reduce(
    (sum: number, row: { amount_delta: unknown }) =>
      sum + Number(row.amount_delta ?? 0),
    0
  );
}
