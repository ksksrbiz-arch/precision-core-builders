/**
 * Data-access layer for the `estimates` table (and its related reads).
 *
 * Query shapes (tables, `select(...)` strings, filters, ordering, ranges, and
 * snake_case insert/update mapping) are preserved exactly from the original
 * estimatesRouter — this is a structural refactor, not a behaviour change.
 */
import { data, paginate, unwrapList, unwrapVoid } from "./repository";

export type ListEstimatesParams = {
  page?: number;
  pageSize?: number;
  projectId?: number;
};

export async function listEstimates(params: ListEstimatesParams) {
  const { from, to } = paginate(params);
  let q = data
    .from("estimates")
    .select("*, clients(id,name,email), projects(id,name)", {
      count: "exact",
    })
    .order("created_at", { ascending: false })
    .range(from, to);
  if (params.projectId) q = q.eq("project_id", params.projectId);
  return unwrapList(await q);
}

export async function getEstimateById(id: number) {
  const { data: row, error } = await data
    .from("estimates")
    // user_id lets markSent notify the client's portal login.
    .select("*, clients(id,name,email,user_id), projects(id,name)")
    .eq("id", id)
    .single();
  if (error) throw new Error(error.message);
  return row;
}

export type CreateEstimateInput = {
  projectId?: number;
  clientId?: number;
  squareFootage?: number;
  projectType?: string;
  complexity?: "low" | "medium" | "high";
  materials?: string[];
  location?: string;
  additionalNotes?: string;
  estimatedLow?: number;
  estimatedMid?: number;
  estimatedHigh?: number;
  laborCost?: number;
  materialsCost?: number;
  permitsCost?: number;
  contingency?: number;
  aiReasoning?: string;
};

export async function createEstimate(input: CreateEstimateInput) {
  const { data: row, error } = await data
    .from("estimates")
    .insert({
      project_id: input.projectId,
      client_id: input.clientId,
      square_footage: input.squareFootage,
      project_type: input.projectType,
      complexity: input.complexity,
      materials: input.materials ? JSON.stringify(input.materials) : null,
      location: input.location,
      additional_notes: input.additionalNotes,
      estimated_low: input.estimatedLow,
      estimated_mid: input.estimatedMid,
      estimated_high: input.estimatedHigh,
      labor_cost: input.laborCost,
      materials_cost: input.materialsCost,
      permits_cost: input.permitsCost,
      contingency: input.contingency,
      ai_reasoning: input.aiReasoning,
      expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    })
    .select()
    .single();
  if (error) throw new Error(error.message);
  return row;
}

/**
 * Update an existing estimate. Mirrors `createEstimate`'s camel→snake column
 * mapping but only writes the fields actually provided (partial update), so an
 * edit never clobbers untouched columns. Bumps `updated_at`. Does NOT touch
 * `sent_at`/`approved_at` send/approve semantics.
 */
/** Partial-update input: `undefined` = unchanged, `null` = clear the column. */
export type UpdateEstimateInput = {
  [K in keyof CreateEstimateInput]?: CreateEstimateInput[K] | null;
};

export async function updateEstimate(id: number, input: UpdateEstimateInput) {
  const patch: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };
  if (input.projectId !== undefined) patch.project_id = input.projectId;
  if (input.clientId !== undefined) patch.client_id = input.clientId;
  if (input.squareFootage !== undefined)
    patch.square_footage = input.squareFootage;
  if (input.projectType !== undefined) patch.project_type = input.projectType;
  if (input.complexity !== undefined) patch.complexity = input.complexity;
  if (input.materials !== undefined)
    patch.materials = input.materials ? JSON.stringify(input.materials) : null;
  if (input.location !== undefined) patch.location = input.location;
  if (input.additionalNotes !== undefined)
    patch.additional_notes = input.additionalNotes;
  if (input.estimatedLow !== undefined)
    patch.estimated_low = input.estimatedLow;
  if (input.estimatedMid !== undefined)
    patch.estimated_mid = input.estimatedMid;
  if (input.estimatedHigh !== undefined)
    patch.estimated_high = input.estimatedHigh;
  if (input.laborCost !== undefined) patch.labor_cost = input.laborCost;
  if (input.materialsCost !== undefined)
    patch.materials_cost = input.materialsCost;
  if (input.permitsCost !== undefined) patch.permits_cost = input.permitsCost;
  if (input.contingency !== undefined) patch.contingency = input.contingency;
  if (input.aiReasoning !== undefined) patch.ai_reasoning = input.aiReasoning;

  const { data: row, error } = await data
    .from("estimates")
    .update(patch)
    .eq("id", id)
    .select()
    .single();
  if (error) throw new Error(error.message);
  return row;
}

export async function markEstimateSent(id: number) {
  const { data: row, error } = await data
    .from("estimates")
    .update({ sent_to_client: true, sent_at: new Date().toISOString() })
    .eq("id", id)
    .select()
    .single();
  if (error) throw new Error(error.message);
  return row;
}

export async function markEstimateApproved(id: number) {
  const { data: row, error } = await data
    .from("estimates")
    .update({
      approved_by_client: true,
      approved_at: new Date().toISOString(),
    })
    .eq("id", id)
    .select()
    .single();
  if (error) throw new Error(error.message);
  return row;
}

/** Find the client record owned by a given auth user. */
export async function getClientIdForUser(userId: string) {
  const { data: client } = await data
    .from("clients")
    .select("id")
    .eq("user_id", userId)
    .maybeSingle();
  return client;
}

/**
 * Columns a client may see. Excludes internal working fields (`ai_reasoning`,
 * `additional_notes`, `materials`, `location`) that the portal never renders.
 */
export const CLIENT_ESTIMATE_COLUMNS =
  "id,project_id,client_id,project_type,complexity,square_footage," +
  "estimated_low,estimated_mid,estimated_high," +
  "labor_cost,materials_cost,permits_cost,contingency," +
  "sent_to_client,sent_at,approved_by_client,approved_at,expires_at,created_at";

/**
 * A client's estimates — only those Eric has sent (approved ones were
 * necessarily sent). Unsent drafts used to come back here and render in the
 * portal with a "Draft" badge. Mirrors the `estimates_client_select` RLS
 * policy (migration 0017), which applies the same rule to browser reads.
 */
export async function listEstimatesForClient(params: {
  clientId: number;
  projectId?: number;
}) {
  let q = data
    .from("estimates")
    .select(
      `${CLIENT_ESTIMATE_COLUMNS}, projects(id,name,status,completion_percent)`,
      { count: "exact" }
    )
    .eq("client_id", params.clientId)
    .or("sent_to_client.eq.true,approved_by_client.eq.true")
    .order("created_at", { ascending: false });
  if (params.projectId) q = q.eq("project_id", params.projectId);
  return unwrapList(await q);
}

export async function deleteEstimate(id: number) {
  return unwrapVoid(await data.from("estimates").delete().eq("id", id));
}
