import { db } from "../db";
import { adminProcedure, protectedProcedure, router } from "../_core/trpc";
import { assertProjectAccess } from "../_core/access";
import { logAdminAction } from "../_core/auditLog";
import {
  countProjectLedgerEntries,
  createProject,
  deleteProject,
  getCostAdjustmentTotals,
  getMyProject,
  getPortfolioProfitability,
  getProfitabilitySources,
  getProjectById,
  getProjectRow,
  getProjectsStats,
  listProjects,
  setProjectArchived,
  updateProject,
  updateProjectProgress,
} from "../_data/projectsRepo";
import { TRPCError } from "@trpc/server";
import { z } from "zod";

const ProjectStatusEnum = z.enum([
  "lead",
  "estimate_sent",
  "contracted",
  "in_progress",
  "punch_list",
  "complete",
  "on_hold",
]);

/**
 * Fields shared by create and update. NO defaults live here on purpose: Zod 4
 * applies `.default()` values even inside `.partial()`, so deriving the update
 * schema from a default-bearing one made every update silently write
 * `status: "lead"`, `state: "OR"` and `clientPortalEnabled: true` — e.g.
 * renaming an in-progress project reset it to "lead" and re-enabled a client
 * portal Eric had switched off. Defaults are applied to create only.
 */
const ProjectFields = z.object({
  clientId: z.number().int().positive(),
  name: z.string().min(1).max(300),
  startDate: z.string().datetime().optional(),
  budget: z.number().positive().optional(),
  description: z.string().optional(),
  status: ProjectStatusEnum.optional(),
  projectType: z.string().max(100).optional(),
  address: z.string().optional(),
  city: z.string().max(100).optional(),
  state: z.string().max(50).optional(),
  zip: z.string().max(10).optional(),
  estimatedBudget: z.number().positive().optional(),
  contractedBudget: z.number().positive().optional(),
  estimatedStartDate: z.string().datetime().optional(),
  estimatedEndDate: z.string().datetime().optional(),
  clientPortalEnabled: z.boolean().optional(),
  siteCamUrl: z.string().url().optional(),
  permitNumbers: z.string().optional(),
});

const CreateProjectInput = ProjectFields.extend({
  status: ProjectStatusEnum.optional().default("lead"),
  state: z.string().max(50).optional().default("OR"),
  clientPortalEnabled: z.boolean().optional().default(true),
});

/**
 * Update: every field optional (`undefined` = leave unchanged). Fields a user
 * can legitimately blank out are also `.nullable()` (`null` = set the column
 * NULL), otherwise an edit form could never clear a budget, date, address, etc.
 */
const UpdateProjectInput = z
  .object({ id: z.number().int().positive() })
  .merge(ProjectFields.partial())
  .extend({
    description: z.string().nullable().optional(),
    projectType: z.string().max(100).nullable().optional(),
    address: z.string().nullable().optional(),
    city: z.string().max(100).nullable().optional(),
    zip: z.string().max(10).nullable().optional(),
    estimatedBudget: z.number().positive().nullable().optional(),
    contractedBudget: z.number().positive().nullable().optional(),
    estimatedStartDate: z.string().datetime().nullable().optional(),
    estimatedEndDate: z.string().datetime().nullable().optional(),
    siteCamUrl: z.string().url().nullable().optional(),
    permitNumbers: z.string().nullable().optional(),
  });

export const projectsRouter = router({
  // Admin-only. This returns every project with its client's name/email/phone,
  // and used to be protectedProcedure — so any signed-in portal client could
  // list the whole book of business. Portal clients use `myProject`.
  list: adminProcedure
    .input(
      z
        .object({
          page: z.number().int().positive().optional(),
          pageSize: z.number().int().min(1).max(100).optional(),
          status: ProjectStatusEnum.optional(),
          search: z.string().optional(),
          // Archived projects are hidden by default (lists, pickers).
          archived: z.enum(["exclude", "only", "include"]).optional(),
        })
        .optional()
        .default({})
    )
    .query(async ({ input }) => {
      return listProjects(input);
    }),

  // Returns the authenticated client's own active project (portal use).
  myProject: protectedProcedure.query(async ({ ctx }) => {
    if (!ctx.user) return null;
    // Admins don't use this endpoint; they use the admin list.
    if (ctx.user.role === "admin") return null;
    // Filter by the client row whose user_id matches the authenticated user.
    // Supabase foreign-table filters use the `foreignTable.column` syntax.
    return getMyProject(ctx.user.id);
  }),

  getById: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      // Admins pass unconditionally; a portal client only gets their own,
      // portal-enabled project (FORBIDDEN otherwise, without leaking whether
      // the id exists).
      const owned = await assertProjectAccess(ctx, input.id);
      return owned ?? (await getProjectById(input.id));
    }),

  create: adminProcedure
    .input(CreateProjectInput)
    .mutation(async ({ input, ctx }) => {
      const data = await createProject({
        client_id: input.clientId,
        name: input.name,
        description: input.description,
        status: input.status,
        project_type: input.projectType,
        address: input.address,
        city: input.city,
        state: input.state ?? "OR",
        zip: input.zip,
        estimated_budget: input.estimatedBudget,
        contracted_budget: input.contractedBudget,
        estimated_start_date: input.estimatedStartDate,
        estimated_end_date: input.estimatedEndDate,
        client_portal_enabled: input.clientPortalEnabled ?? true,
        site_cam_url: input.siteCamUrl,
        permit_numbers: input.permitNumbers,
      });
      await logAdminAction(db, ctx, "project.create", data.id, {
        name: data.name,
        clientId: data.client_id,
        status: data.status,
      });
      return data;
    }),

  update: adminProcedure
    .input(UpdateProjectInput)
    .mutation(async ({ input, ctx }) => {
      const {
        id,
        // `startDate`/`budget` are accepted for backwards compatibility but map
        // to no column; spreading them into the patch made Postgres reject it.
        startDate: _startDate,
        budget: _budget,
        clientId,
        projectType,
        estimatedBudget,
        contractedBudget,
        estimatedStartDate,
        estimatedEndDate,
        clientPortalEnabled,
        siteCamUrl,
        permitNumbers,
        ...rest
      } = input;
      const data = await updateProject(id, {
        ...(clientId !== undefined && { client_id: clientId }),
        ...(projectType !== undefined && { project_type: projectType }),
        ...(estimatedBudget !== undefined && {
          estimated_budget: estimatedBudget,
        }),
        ...(contractedBudget !== undefined && {
          contracted_budget: contractedBudget,
        }),
        ...(estimatedStartDate !== undefined && {
          estimated_start_date: estimatedStartDate,
        }),
        ...(estimatedEndDate !== undefined && {
          estimated_end_date: estimatedEndDate,
        }),
        ...(clientPortalEnabled !== undefined && {
          client_portal_enabled: clientPortalEnabled,
        }),
        ...(siteCamUrl !== undefined && { site_cam_url: siteCamUrl }),
        ...(permitNumbers !== undefined && { permit_numbers: permitNumbers }),
        ...rest,
      });
      await logAdminAction(db, ctx, "project.update", id, {
        updatedFields: Object.keys(rest).concat(
          clientId !== undefined ? ["clientId"] : [],
          projectType !== undefined ? ["projectType"] : []
        ),
      });
      return data;
    }),

  updateProgress: adminProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        completionPercent: z.number().int().min(0).max(100).optional(),
      })
    )
    .mutation(async ({ input }) => {
      const updates: Record<string, unknown> = {};
      if (input.completionPercent !== undefined)
        updates.completion_percent = input.completionPercent;
      if (Object.keys(updates).length === 0) {
        return getProjectRow(input.id);
      }
      return updateProjectProgress(input.id, updates);
    }),

  // Archive hides a project from lists, pickers and the dashboard but keeps
  // every record (ledger, reports, estimates) intact; `unarchive` restores it.
  // Client-portal access is a separate switch (`clientPortalEnabled`).
  archive: adminProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const row = await setProjectArchived(input.id, new Date().toISOString());
      await logAdminAction(db, ctx, "project.archive", input.id, {
        projectId: input.id,
      });
      return row;
    }),

  unarchive: adminProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const row = await setProjectArchived(input.id, null);
      await logAdminAction(db, ctx, "project.unarchive", input.id, {
        projectId: input.id,
      });
      return row;
    }),

  // Hard delete is only for a project with no financial history (e.g. a lead
  // created by mistake). Deleting cascades into the immutable ledger, so
  // anything with ledger entries must be archived instead. No UI calls this.
  delete: adminProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const entries = await countProjectLedgerEntries(input.id);
      if (entries > 0) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "This project has financial history in the ledger and can't be deleted. Archive it instead.",
        });
      }
      await logAdminAction(db, ctx, "project.delete", input.id, {
        projectId: input.id,
      });
      return deleteProject(input.id);
    }),

  stats: adminProcedure.query(async () => {
    const [all, costTotals] = await Promise.all([
      getProjectsStats(),
      getCostAdjustmentTotals(),
    ]);
    return {
      total: all.length,
      byStatus: {
        lead: all.filter(p => p.status === "lead").length,
        // The remaining three statuses used to be dropped, so the status
        // chart's bars didn't add up to `total` (and a lone punch-list or
        // on-hold project read as "No project data yet").
        estimateSent: all.filter(p => p.status === "estimate_sent").length,
        contracted: all.filter(p => p.status === "contracted").length,
        active: all.filter(p => p.status === "in_progress").length,
        punchList: all.filter(p => p.status === "punch_list").length,
        complete: all.filter(p => p.status === "complete").length,
        onHold: all.filter(p => p.status === "on_hold").length,
      },
      totalEstimated: all.reduce(
        (s, p) => s + Number(p.estimated_budget ?? 0),
        0
      ),
      totalActual: all.reduce(
        (s, p) => s + (costTotals.get(p.id as number) ?? 0),
        0
      ),
      // Budget basis (contracted, else estimated) of ONLY the projects that have
      // logged costs. A margin of "all estimated value" vs "costs logged so far"
      // counts every lead and un-started job as pure profit — a portfolio with
      // $1M quoted and $50k spent read as a 95% margin. Comparing like with like
      // keeps the dashboard's Gross Margin honest.
      // Projects with ANY cost entries. A net total can be zero or negative
      // (supplier credits are negative cost_adjustment entries), so "costs
      // logged" can't be read off totalActual's sign.
      projectsWithCostEntries: all.filter(p => costTotals.has(p.id as number))
        .length,
      costedBasis: all.reduce((s, p) => {
        if ((costTotals.get(p.id as number) ?? 0) <= 0) return s;
        return (
          s +
          (Number(p.contracted_budget ?? 0) || Number(p.estimated_budget ?? 0))
        );
      }, 0),
    };
  }),

  profitability: adminProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .query(async ({ input }) => {
      const [projectRes, materialsRes, ledgerRes] =
        await getProfitabilitySources(input.id);

      if (projectRes.error) throw new Error(projectRes.error.message);
      const project = projectRes.data;

      const materialsCost = (materialsRes.data ?? []).reduce(
        (sum, m) =>
          sum +
          Number(m.unit_price_current ?? 0) * Number(m.quantity_needed ?? 0),
        0
      );

      const changeOrderTotal = (ledgerRes.data ?? [])
        .filter(
          e =>
            e.entry_type === "change_order" ||
            e.entry_type === "cost_adjustment"
        )
        .reduce((sum, e) => sum + Number(e.amount_delta ?? 0), 0);

      // Actual cost is derived from the ledger, not a manually maintained
      // column: the sum of every cost_adjustment entry's amount_delta. This
      // is the same source of truth used by profitabilitySummary/stats.
      const actualCost = (ledgerRes.data ?? [])
        .filter(e => e.entry_type === "cost_adjustment")
        .reduce((sum, e) => sum + Number(e.amount_delta ?? 0), 0);

      const contracted = Number(project.contracted_budget ?? 0);
      const estimated = Number(project.estimated_budget ?? 0);
      const budget = contracted || estimated;
      const projectedCost = actualCost > 0 ? actualCost : materialsCost;
      const margin = budget > 0 ? ((budget - projectedCost) / budget) * 100 : 0;
      const variance = budget - projectedCost;

      return {
        projectId: input.id,
        contracted,
        estimated,
        actualCost,
        materialsCost,
        changeOrderTotal,
        projectedCost,
        margin,
        variance,
        completionPercent: Number(project.completion_percent ?? 0),
        status: project.status,
        onBudget: variance >= 0,
      };
    }),

  // Portfolio-wide profitability rollup. Moves ProfitabilityTable's
  // client-side margin math server-side so the table and the analytics
  // charts share one source of truth. Decimal columns arrive as strings, so
  // every numeric field is coerced via `num()`.
  profitabilitySummary: adminProcedure.query(async () => {
    const num = (v: unknown): number => {
      const x = typeof v === "string" ? parseFloat(v) : Number(v);
      return Number.isFinite(x) ? x : 0;
    };

    const [rows, costTotals] = await Promise.all([
      getPortfolioProfitability(),
      getCostAdjustmentTotals(),
    ]);

    const projects = rows.map(p => {
      const contracted = num(p.contracted_budget);
      const estimated = num(p.estimated_budget);
      const actualCost = costTotals.get(p.id as number) ?? 0;
      // Margin is measured against the contracted value when present,
      // otherwise the estimate.
      const basis = contracted || estimated;
      const profit = basis - actualCost;
      const marginPct = basis > 0 ? (profit / basis) * 100 : 0;
      // Variance is measured against the SAME basis as profit/margin
      // (contracted-or-estimate), not the estimate alone — otherwise a project
      // with a contracted budget reports profit and variance against different
      // denominators. Positive = actual cost over budget (i.e. variance
      // === -profit), matching the ProfitabilityView "over estimate" display.
      const variance = basis > 0 ? actualCost - basis : 0;
      return {
        id: p.id as number,
        name: p.name as string,
        status: (p.status ?? null) as string | null,
        contracted,
        estimated,
        actualCost,
        basis,
        profit,
        marginPct,
        variance,
        hasData: basis > 0 || actualCost > 0,
      };
    });

    const totals = projects.reduce(
      (acc, r) => {
        acc.contracted += r.contracted;
        acc.estimated += r.estimated;
        acc.actualCost += r.actualCost;
        acc.profit += r.profit;
        acc.basis += r.basis;
        return acc;
      },
      { contracted: 0, estimated: 0, actualCost: 0, profit: 0, basis: 0 }
    );

    // Blended margin over the projects that HAVE logged costs, measured against
    // the same contracted-or-estimate basis as their profit. Including every
    // lead and un-started job counted its whole budget as profit, so a book of
    // work with $50k spent against $1M quoted read as a ~95% margin.
    const costed = projects.filter(r => r.actualCost > 0 && r.basis > 0);
    const costedBasis = costed.reduce((s, r) => s + r.basis, 0);
    const costedProfit = costed.reduce((s, r) => s + r.profit, 0);
    const marginPct = costedBasis > 0 ? (costedProfit / costedBasis) * 100 : 0;

    return {
      projects,
      totals: { ...totals, costedBasis, marginPct },
    };
  }),
});
