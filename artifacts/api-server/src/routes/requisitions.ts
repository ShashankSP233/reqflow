import { createRequire } from "module";
import PDFDocument from "pdfkit";
import { findUploadFile } from "../lib/uploads-dir";

const require = createRequire(import.meta.url);
const { ZipArchive } = require("archiver");

import { Router } from "express";
import { db } from "@workspace/db";
import {
  requisitionsTable,
  requisitionItemsTable,
  projectsTable,
  sitesTable,
  attachmentsTable,
  queriesTable,
  queryRepliesTable,
  statusUpdatesTable,
  approvalNotesTable,
  requisitionPartialRelationsTable,
  requisitionPartialRelationItemsTable,
  usersTable,
  holidaysTable,
  userProjectsTable,
  localPurchaseTagEventsTable,
} from "@workspace/db";
import {
  eq,
  ne,
  and,
  sql,
  inArray,
  or,
  isNull,
  desc,
} from "drizzle-orm";
import {
  computeCompliance,
  isBusinessDay,
  toDateOnlyIST,
  todayIST,
} from "../lib/business-days";
import type { SessionUser } from "../lib/session-types";
import { isPurchaseLead, purchaseLeadLabel } from "../lib/roles";

const router = Router();

// Project-based data isolation (point 8): purchase_head sees everything;
// everyone else sees requisitions for projects they've been explicitly
// assigned to via Setup > Users — PLUS, always, any requisition they're
// personally part of (raised it, checking it, approving it, or assigned to
// work it), even on a project they aren't formally added to. Without this
// fallback, the person who raises a requisition can lose access to their
// own submission the moment it's created, before anyone's had a chance to
// add them to the project.
async function getAllowedProjectIds(
  user: SessionUser | undefined,
): Promise<number[] | "all"> {
  if (!user || isPurchaseLead(user.role)) return "all";
  const rows = await db
    .select({ project_id: userProjectsTable.project_id })
    .from(userProjectsTable)
    .where(eq(userProjectsTable.user_id, user.id));
  return rows.map((r) => r.project_id);
}

function personalInvolvementCondition(userId: number) {
  return or(
    eq(requisitionsTable.raised_by_id, userId),
    eq(requisitionsTable.checker1_id, userId),
    eq(requisitionsTable.checker2_id, userId),
    eq(requisitionsTable.approver_id, userId),
    eq(requisitionsTable.assigned_to_id, userId),
  );
}

function assignedToCurrentUserCondition(userId: number) {
  return eq(requisitionsTable.assigned_to_id, userId);
}

function isPersonallyInvolved(
  userId: number,
  r: {
    raised_by_id: number | null;
    checker1_id: number | null;
    checker2_id: number | null;
    approver_id: number | null;
    assigned_to_id: number | null;
  },
): boolean {
  return (
    r.raised_by_id === userId ||
    r.checker1_id === userId ||
    r.checker2_id === userId ||
    r.approver_id === userId ||
    r.assigned_to_id === userId
  );
}

// Fixes the "extra space" class of discrepancy automatically for everyone —
// doesn't touch casing/spelling, since that's what the item-name autocomplete
// (GET /item-names, wired into the frontend) is for.
function normalizeItemName(name: string): string {
  return name.trim().replace(/\s+/g, " ");
}

function canEditRequisition(
  user: SessionUser,
  r: {
    raised_by_id: number | null;
    checker1_id: number | null;
    checker2_id: number | null;
    approver_id: number | null;
    status: string;
  },
): boolean {
  if (isPurchaseLead(user.role)) return true;
  const isParty =
    r.raised_by_id === user.id ||
    r.checker1_id === user.id ||
    r.checker2_id === user.id ||
    r.approver_id === user.id;
  if (!isParty) return false;
  return ["draft", "pending_checkers", "pending_approver", "on_hold"].includes(
    r.status,
  );
}

function fmt(r: Record<string, unknown>) {
  return {
    ...r,
    created_at:
      r.created_at instanceof Date
        ? (r.created_at as Date).toISOString()
        : r.created_at,
    updated_at:
      r.updated_at instanceof Date
        ? (r.updated_at as Date).toISOString()
        : r.updated_at,
    submitted_at:
      r.submitted_at instanceof Date
        ? (r.submitted_at as Date).toISOString()
        : (r.submitted_at ?? null),
    approved_at:
      r.approved_at instanceof Date
        ? (r.approved_at as Date).toISOString()
        : (r.approved_at ?? null),
    completed_at:
      r.completed_at instanceof Date
        ? (r.completed_at as Date).toISOString()
        : (r.completed_at ?? null),
    assigned_at:
      r.assigned_at instanceof Date
        ? (r.assigned_at as Date).toISOString()
        : (r.assigned_at ?? null),
    checker1_reviewed_at:
      r.checker1_reviewed_at instanceof Date
        ? (r.checker1_reviewed_at as Date).toISOString()
        : (r.checker1_reviewed_at ?? null),
    checker2_reviewed_at:
      r.checker2_reviewed_at instanceof Date
        ? (r.checker2_reviewed_at as Date).toISOString()
        : (r.checker2_reviewed_at ?? null),
    approver_reviewed_at:
      r.approver_reviewed_at instanceof Date
        ? (r.approver_reviewed_at as Date).toISOString()
        : (r.approver_reviewed_at ?? null),
    held_at:
      r.held_at instanceof Date
        ? (r.held_at as Date).toISOString()
        : (r.held_at ?? null),
  };
}

function fmtItem(item: Record<string, unknown>) {
  const quantity = Number(item.quantity);
  const expectedCost =
    item.expected_cost != null ? Number(item.expected_cost) : null;
  const isUnitCost = item.expected_cost_is_unit === true;
  return {
    ...item,
    quantity,
    expected_cost: expectedCost,
    line_total:
      expectedCost == null
        ? null
        : isUnitCost
          ? quantity * expectedCost
          : expectedCost,
  };
}

function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return "";

  const str = String(value);

  // CSV fields containing commas, quotes, or newlines must be quoted.
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }

  return str;
}

function csvRow(values: unknown[]): string {
  return values.map(csvEscape).join(",");
}

function csvSection(
  title: string,
  headers: string[],
  rows: unknown[][],
): string {
  return [csvRow([title]), csvRow(headers), ...rows.map(csvRow), ""].join(
    "\r\n",
  );
}

async function enrichRequisition(row: Record<string, unknown>) {
  const id = row.id as number;
  const activeItems = await getActiveItems(id);
  return {
    ...fmt(row),
    item_count: activeItems.length,
    total_expected_cost: activeItems.reduce(
      (total, item) =>
        total +
        (item.expected_cost != null
          ? item.expected_cost_is_unit === true
            ? Number(item.quantity) * Number(item.expected_cost)
            : Number(item.expected_cost)
          : 0),
      0,
    ),
  };
}

async function getRelationLineage(id: number) {
  const lineage = [id];
  let currentId = id;

  while (true) {
    const [relation] = await db
      .select({
        parent_requisition_id:
          requisitionPartialRelationsTable.parent_requisition_id,
      })
      .from(requisitionPartialRelationsTable)
      .where(
        eq(requisitionPartialRelationsTable.child_requisition_id, currentId),
      )
      .limit(1);
    if (!relation) break;
    lineage.push(relation.parent_requisition_id);
    currentId = relation.parent_requisition_id;
  }

  return lineage.reverse();
}

async function getActiveItems(id: number) {
  const [requisition] = await db
    .select({ status: requisitionsTable.status })
    .from(requisitionsTable)
    .where(eq(requisitionsTable.id, id));
  const relationItemRows = await db
    .select({
      parent_item_id: requisitionPartialRelationItemsTable.parent_item_id,
      child_item_id: requisitionPartialRelationItemsTable.child_item_id,
    })
    .from(requisitionPartialRelationItemsTable)
    .innerJoin(
      requisitionPartialRelationsTable,
      eq(
        requisitionPartialRelationItemsTable.relation_id,
        requisitionPartialRelationsTable.id,
      ),
    )
    .where(eq(requisitionPartialRelationsTable.parent_requisition_id, id));
  const items = await db
    .select()
    .from(requisitionItemsTable)
    .where(eq(requisitionItemsTable.requisition_id, id))
    .orderBy(requisitionItemsTable.sort_order);
  if (relationItemRows.length === 0) return items;

  const childItems = await db
    .select()
    .from(requisitionItemsTable)
    .where(inArray(requisitionItemsTable.id, relationItemRows.map((row) => row.child_item_id)));
  const parentItemsById = new Map(items.map((item) => [item.id, item]));
  const childItemsById = new Map(childItems.map((item) => [item.id, item]));
  const linkedParentItemIds = new Set(relationItemRows.map((row) => row.parent_item_id));
  const partiallyFulfilledItemIds = new Set(
    relationItemRows.flatMap((row) => {
      const parentItem = parentItemsById.get(row.parent_item_id);
      const childItem = childItemsById.get(row.child_item_id);
      if (!parentItem || !childItem) return [];
      return Number(parentItem.quantity) !== Number(childItem.quantity) ||
        parentItem.expected_cost !== childItem.expected_cost
        ? [parentItem.id]
        : [];
    }),
  );

  if (
    requisition?.status === "completed" &&
    linkedParentItemIds.size === items.length &&
    partiallyFulfilledItemIds.size === 0
  ) {
    for (const itemId of linkedParentItemIds) partiallyFulfilledItemIds.add(itemId);
  }

  return items.filter(
    (item) => !linkedParentItemIds.has(item.id) || partiallyFulfilledItemIds.has(item.id),
  );
}

async function getLocalPurchaseTagState(requisitionId: number) {
  const [latestEvent] = await db
    .select({ action: localPurchaseTagEventsTable.action })
    .from(localPurchaseTagEventsTable)
    .where(eq(localPurchaseTagEventsTable.requisition_id, requisitionId))
    .orderBy(desc(localPurchaseTagEventsTable.id))
    .limit(1);
  return latestEvent?.action === "tagged";
}

const baseSelect = {
  id: requisitionsTable.id,
  ref_number: requisitionsTable.ref_number,
  project_id: requisitionsTable.project_id,
  project_name: projectsTable.name,
  site_id: requisitionsTable.site_id,
  site_name: requisitionsTable.site_name,
  raised_by_id: requisitionsTable.raised_by_id,
  raised_by_name: requisitionsTable.raised_by_name,
  requisition_date: requisitionsTable.requisition_date,
  priority: requisitionsTable.priority,
  purpose: requisitionsTable.purpose,
  notes: requisitionsTable.notes,
  status: requisitionsTable.status,
  checker1_id: requisitionsTable.checker1_id,
  checker1_name: requisitionsTable.checker1_name,
  checker1_suggestion: requisitionsTable.checker1_suggestion,
  checker1_reviewed_at: requisitionsTable.checker1_reviewed_at,
  checker1_status: requisitionsTable.checker1_status,
  checker2_id: requisitionsTable.checker2_id,
  checker2_name: requisitionsTable.checker2_name,
  checker2_suggestion: requisitionsTable.checker2_suggestion,
  checker2_reviewed_at: requisitionsTable.checker2_reviewed_at,
  checker2_status: requisitionsTable.checker2_status,
  approver_id: requisitionsTable.approver_id,
  approver_name: requisitionsTable.approver_name,
  approver_suggestion: requisitionsTable.approver_suggestion,
  approver_reviewed_at: requisitionsTable.approver_reviewed_at,
  approver_status: requisitionsTable.approver_status,
  hold_reason: requisitionsTable.hold_reason,
  held_at: requisitionsTable.held_at,
  pre_hold_status: requisitionsTable.pre_hold_status,
  purchase_head_id: requisitionsTable.purchase_head_id,
  purchase_head_name: requisitionsTable.purchase_head_name,
  // Role of whoever assigned it, so the workflow can say Purchase Manager
  // instead of Purchase Head when a manager did the assigning.
  purchase_head_role: sql<string | null>`(SELECT ${usersTable.role} FROM ${usersTable} WHERE ${usersTable.id} = ${requisitionsTable.purchase_head_id})`,
  assigned_to_id: requisitionsTable.assigned_to_id,
  assigned_to_name: requisitionsTable.assigned_to_name,
  assigned_at: requisitionsTable.assigned_at,
  submitted_at: requisitionsTable.submitted_at,
  approved_at: requisitionsTable.approved_at,
  completed_at: requisitionsTable.completed_at,
  created_at: requisitionsTable.created_at,
  updated_at: requisitionsTable.updated_at,
  open_query_count: sql<number>`(
    WITH RECURSIVE ancestors(id) AS (
      SELECT parent_requisition_id FROM requisition_partial_relations WHERE child_requisition_id = ${requisitionsTable.id}
      UNION ALL
      SELECT relation.parent_requisition_id FROM requisition_partial_relations relation
      INNER JOIN ancestors ON relation.child_requisition_id = ancestors.id
    )
    SELECT COUNT(*)::int FROM queries q
    WHERE q.is_resolved IS FALSE
      AND (q.requisition_id = ${requisitionsTable.id} OR q.requisition_id IN (SELECT id FROM ancestors))
  )`,
};

// ── List ─────────────────────────────────────────────────────────────────────
router.get("/requisitions", async (req, res) => {
  const {
    status,
    priority,
    raised_by_id,
    assigned_to_id,
    checker1_id,
    checker2_id,
    approver_id,
    checker_id,
    project_id,
    search,
    needs_action,
    has_queries,
    updates_due_today,
  } = req.query;
  const conditions = [];
  if (status === "not_completed")
    conditions.push(ne(requisitionsTable.status, "completed"));
  else if (status === "open")
    conditions.push(
      sql`${requisitionsTable.status} NOT IN ('completed', 'rejected')`,
    );
  else if (status)
    conditions.push(eq(requisitionsTable.status, String(status)));
  if (priority)
    conditions.push(eq(requisitionsTable.priority, String(priority)));
  if (raised_by_id)
    conditions.push(eq(requisitionsTable.raised_by_id, Number(raised_by_id)));
  if (assigned_to_id)
    conditions.push(
      eq(requisitionsTable.assigned_to_id, Number(assigned_to_id)),
    );
  if (checker1_id)
    conditions.push(eq(requisitionsTable.checker1_id, Number(checker1_id)));
  if (checker2_id)
    conditions.push(eq(requisitionsTable.checker2_id, Number(checker2_id)));
  if (approver_id)
    conditions.push(eq(requisitionsTable.approver_id, Number(approver_id)));
  if (project_id)
    conditions.push(eq(requisitionsTable.project_id, Number(project_id)));
  if (has_queries === "true") {
    conditions.push(sql`${requisitionsTable.status} NOT IN ('completed', 'rejected') AND EXISTS (
      WITH RECURSIVE ancestors(id) AS (
        SELECT parent_requisition_id FROM requisition_partial_relations WHERE child_requisition_id = ${requisitionsTable.id}
        UNION ALL
        SELECT relation.parent_requisition_id FROM requisition_partial_relations relation
        INNER JOIN ancestors ON relation.child_requisition_id = ancestors.id
      )
      SELECT 1 FROM queries q
      WHERE q.is_resolved IS FALSE
        AND (q.requisition_id = ${requisitionsTable.id} OR q.requisition_id IN (SELECT id FROM ancestors))
    )`);
  }
  if (updates_due_today === "true") {
    if (req.currentUser?.role !== "purchase_member") {
      conditions.push(sql`FALSE`);
    } else {
      const todayStr = todayIST();
      const holidayRows = await db
        .select({ date: holidaysTable.date })
        .from(holidaysTable);
      const holidaySet = new Set(holidayRows.map((holiday) => holiday.date));
      if (!isBusinessDay(todayStr, holidaySet)) {
        conditions.push(sql`FALSE`);
      } else {
        conditions.push(
          and(
            assignedToCurrentUserCondition(req.currentUser.id),
            eq(requisitionsTable.status, "in_progress"),
            sql`NOT EXISTS (
            WITH RECURSIVE ancestors(id) AS (
              SELECT parent_requisition_id FROM requisition_partial_relations
              WHERE child_requisition_id = ${requisitionsTable.id}
              UNION
              SELECT relation.parent_requisition_id
              FROM requisition_partial_relations relation
              INNER JOIN ancestors ON relation.child_requisition_id = ancestors.id
            )
            SELECT 1 FROM status_updates update_row
            WHERE update_row.update_date = ${todayStr}
              AND (update_row.requisition_id = ${requisitionsTable.id}
                OR update_row.requisition_id IN (SELECT id FROM ancestors))
          )`,
          ),
        );
      }
    }
  }
  // A checker can be checker1 on one requisition and checker2 on another —
  // this matches either role for the same person in a single query.
  if (checker_id)
    conditions.push(
      or(
        eq(requisitionsTable.checker1_id, Number(checker_id)),
        eq(requisitionsTable.checker2_id, Number(checker_id)),
      ),
    );
  if (needs_action === "true" && req.currentUser) {
    const userId = req.currentUser.id;
    if (req.currentUser.role === "checker") {
      conditions.push(
        or(
          and(
            eq(requisitionsTable.status, "pending_checkers"),
            or(
              and(
                eq(requisitionsTable.checker1_id, userId),
                or(
                  isNull(requisitionsTable.checker1_status),
                  eq(requisitionsTable.checker1_status, "pending"),
                ),
              ),
              and(
                eq(requisitionsTable.checker2_id, userId),
                or(
                  isNull(requisitionsTable.checker2_status),
                  eq(requisitionsTable.checker2_status, "pending"),
                ),
              ),
            ),
          ),
          and(
            eq(requisitionsTable.status, "on_hold"),
            or(
              eq(requisitionsTable.checker1_id, userId),
              eq(requisitionsTable.checker2_id, userId),
            ),
          ),
        ),
      );
    } else if (req.currentUser.role === "approver") {
      conditions.push(
        and(
          or(
            eq(requisitionsTable.status, "pending_approver"),
            eq(requisitionsTable.status, "on_hold"),
          ),
          eq(requisitionsTable.approver_id, userId),
        ),
      );
    } else if (req.currentUser.role === "purchase_member") {
      conditions.push(
        and(
          eq(requisitionsTable.status, "in_progress"),
          assignedToCurrentUserCondition(userId),
        ),
      );
    } else if (req.currentUser.role === "site_user") {
      conditions.push(
        and(
          eq(requisitionsTable.status, "draft"),
          eq(requisitionsTable.raised_by_id, userId),
        ),
      );
    } else if (isPurchaseLead(req.currentUser.role)) {
      conditions.push(
        inArray(requisitionsTable.status, [
          "pending_checkers",
          "pending_approver",
          "approved",
          "on_hold",
        ]),
      );
    } else {
      conditions.push(sql`FALSE`);
    }
  }
  // One unified search across requisition details, requested items, and every
  // person recorded in its workflow (requester, reviewers, purchase head,
  // approver, and assigned purchase member).
  if (search) {
    const term = `%${String(search).trim().toLowerCase()}%`;
    conditions.push(
      or(
        sql`LOWER(${requisitionsTable.ref_number}) LIKE ${term}`,
        sql`LOWER(${requisitionsTable.raised_by_name}) LIKE ${term}`,
        sql`LOWER(COALESCE(${requisitionsTable.checker1_name}, '')) LIKE ${term}`,
        sql`LOWER(COALESCE(${requisitionsTable.checker2_name}, '')) LIKE ${term}`,
        sql`LOWER(COALESCE(${requisitionsTable.approver_name}, '')) LIKE ${term}`,
        sql`LOWER(COALESCE(${requisitionsTable.purchase_head_name}, '')) LIKE ${term}`,
        sql`LOWER(COALESCE(${requisitionsTable.assigned_to_name}, '')) LIKE ${term}`,
        sql`LOWER(COALESCE(${requisitionsTable.purpose}, '')) LIKE ${term}`,
        sql`LOWER(COALESCE(${requisitionsTable.site_name}, '')) LIKE ${term}`,
        sql`EXISTS (
        SELECT 1 FROM requisition_items ri
        WHERE ri.requisition_id = ${requisitionsTable.id}
        AND (LOWER(ri.item_name) LIKE ${term} OR LOWER(COALESCE(ri.asset_name, '')) LIKE ${term})
      )`,
      ),
    );
  }

  const allowedProjectIds = await getAllowedProjectIds(req.currentUser);
  if (allowedProjectIds !== "all" && req.currentUser) {
    const projectAccess =
      allowedProjectIds.length > 0
        ? inArray(requisitionsTable.project_id, allowedProjectIds)
        : undefined;
    const personalAccess = personalInvolvementCondition(req.currentUser.id);
    conditions.push(
      projectAccess ? or(projectAccess, personalAccess) : personalAccess,
    );
  }

  const rows = await db
    .select(baseSelect)
    .from(requisitionsTable)
    .leftJoin(projectsTable, eq(requisitionsTable.project_id, projectsTable.id))
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(sql`${requisitionsTable.created_at} DESC`);

  const enriched = await Promise.all(
    rows.map((r) => enrichRequisition(r as Record<string, unknown>)),
  );
  res.json(enriched);
});

// ── Create ────────────────────────────────────────────────────────────────────
router.post("/requisitions", async (req, res) => {
  const currentUser = req.currentUser;
  if (!currentUser) {
    res.status(401).json({ error: "Not logged in" });
    return;
  }

  const {
    project_id,
    site_id,
    requisition_date,
    priority,
    purpose,
    notes,
    items = [],
  } = req.body;

  if (!project_id || !site_id || !requisition_date) {
    res
      .status(400)
      .json({ error: "project_id, site_id and requisition_date are required" });
    return;
  }

  if (!Number.isInteger(site_id) || site_id < 1) {
    res.status(400).json({ error: "site_id must identify a stored site" });
    return;
  }

  const [site] = await db
    .select({ name: sitesTable.name, location: sitesTable.location })
    .from(sitesTable)
    .where(eq(sitesTable.id, site_id))
    .limit(1);
  if (!site) {
    res.status(400).json({ error: "The selected site does not exist" });
    return;
  }

  if (requisition_date !== todayIST()) {
    res
      .status(400)
      .json({
        error:
          "The requisition date must be today — it can't be backdated or postdated.",
      });
    return;
  }

  // Generate ref number: REQ-YYYYMMDD-XXXX
  const dateStr = requisition_date.replace(/-/g, "");
  const countRow = await db
    .select({ count: sql<number>`COUNT(*)::int` })
    .from(requisitionsTable);
  const seq = String((countRow[0]?.count ?? 0) + 1).padStart(4, "0");
  const ref_number = `REQ-${dateStr}-${seq}`;

  const [req_row] = await db
    .insert(requisitionsTable)
    .values({
      ref_number,
      project_id: project_id ?? null,
      site_id,
      raised_by_id: currentUser.id,
      raised_by_name: currentUser.name,
      site_name: site.location || site.name,
      requisition_date,
      priority: priority ?? "medium",
      purpose: purpose ?? null,
      notes: notes ?? null,
      status: "draft",
    })
    .returning();

  // Insert items if provided
  if (items.length > 0) {
    await db.insert(requisitionItemsTable).values(
      items.map((item: Record<string, unknown>, idx: number) => ({
        requisition_id: req_row.id,
        item_name: normalizeItemName(String(item.item_name)),
        quantity: String(item.quantity ?? 1),
        unit: (item.unit as string) ?? null,
        reference_no: (item.reference_no as string) ?? null,
        expected_cost:
          item.expected_cost != null ? String(item.expected_cost) : null,
        expected_cost_is_unit: true,
        description: (item.description as string) ?? null,
        remark: (item.remark as string) ?? null,
        asset_id: (item.asset_id as number) ?? null,
        asset_name: (item.asset_name as string) ?? null,
        sort_order: idx,
      })),
    );
  }

  const enriched = await enrichRequisition(
    req_row as unknown as Record<string, unknown>,
  );
  res.status(201).json(enriched);
});

// ── Get ───────────────────────────────────────────────────────────────────────
router.get("/requisitions/:id", async (req, res) => {
  const id = Number(req.params.id);
  const rows = await db
    .select(baseSelect)
    .from(requisitionsTable)
    .leftJoin(projectsTable, eq(requisitionsTable.project_id, projectsTable.id))
    .where(eq(requisitionsTable.id, id));

  if (!rows.length) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const allowedProjectIds = await getAllowedProjectIds(req.currentUser);
  const hasProjectAccess =
    allowedProjectIds === "all" ||
    rows[0].project_id == null ||
    allowedProjectIds.includes(rows[0].project_id);
  const hasPersonalAccess =
    req.currentUser && isPersonallyInvolved(req.currentUser.id, rows[0]);
  if (!hasProjectAccess && !hasPersonalAccess) {
    res.status(403).json({ error: "You don't have access to this project" });
    return;
  }

  const lineageIds = await getRelationLineage(id);
  const lineageRows = await db
    .select({
      id: requisitionsTable.id,
      ref_number: requisitionsTable.ref_number,
    })
    .from(requisitionsTable)
    .where(inArray(requisitionsTable.id, lineageIds));
  const refsById = new Map(lineageRows.map((row) => [row.id, row.ref_number]));
  const items = await getActiveItems(id);
  const attachments = await db
    .select()
    .from(attachmentsTable)
    .where(
      and(
        inArray(attachmentsTable.requisition_id, lineageIds),
        eq(attachmentsTable.context, "requisition"),
      ),
    );
  const queries = await db
    .select()
    .from(queriesTable)
    .where(inArray(queriesTable.requisition_id, lineageIds))
    .orderBy(queriesTable.created_at);
  const queryIds = queries.map((q) => q.id);
  const replies =
    queryIds.length > 0
      ? await db
          .select()
          .from(queryRepliesTable)
          .where(inArray(queryRepliesTable.query_id, queryIds))
      : [];
  const replyAttachments =
    replies.length > 0
      ? await db
          .select()
          .from(attachmentsTable)
          .where(
            and(
              eq(attachmentsTable.context, "query_reply"),
              inArray(
                attachmentsTable.context_id,
                replies.map((r) => r.id),
              ),
            ),
          )
      : [];
  const statusUpdates = await db
    .select()
    .from(statusUpdatesTable)
    .where(inArray(statusUpdatesTable.requisition_id, lineageIds))
    .orderBy(statusUpdatesTable.created_at);
  const localPurchaseTagged = await getLocalPurchaseTagState(id);
  const relation = await db
    .select({
      parent_id: requisitionPartialRelationsTable.parent_requisition_id,
      child_id: requisitionPartialRelationsTable.child_requisition_id,
      relation_type: requisitionPartialRelationsTable.relation_type,
    })
    .from(requisitionPartialRelationsTable)
    .where(
      or(
        eq(requisitionPartialRelationsTable.parent_requisition_id, id),
        eq(requisitionPartialRelationsTable.child_requisition_id, id),
      ),
    )
    .orderBy(requisitionPartialRelationsTable.created_at);
  const relatedIds = Array.from(
    new Set(relation.flatMap((r) => [r.parent_id, r.child_id])),
  );
  if (relatedIds.some((relatedId) => !refsById.has(relatedId))) {
    const relatedRows = await db
      .select({
        id: requisitionsTable.id,
        ref_number: requisitionsTable.ref_number,
      })
      .from(requisitionsTable)
      .where(inArray(requisitionsTable.id, relatedIds));
    for (const relatedRow of relatedRows)
      refsById.set(relatedRow.id, relatedRow.ref_number);
  }

  let compliance = null;
  if (rows[0].status === "in_progress" && rows[0].assigned_at) {
    const holidayRows = await db.select().from(holidaysTable);
    const holidaySet = new Set(holidayRows.map((h) => h.date));
    const latestStatusUpdate = statusUpdates.reduce<Date | null>(
      (latest, update) =>
        !latest || update.created_at > latest ? update.created_at : latest,
      null,
    );
    const lastUpdateDate = latestStatusUpdate
      ? toDateOnlyIST(latestStatusUpdate)
      : toDateOnlyIST(rows[0].assigned_at as unknown as Date);
    compliance = computeCompliance(lastUpdateDate, holidaySet, todayIST());
  }

  const baseUrl = process.env.BASE_URL ?? "/api";
  const fmtAttachment = (a: (typeof attachments)[0]) => ({
    ...a,
    uploaded_at: a.uploaded_at.toISOString(),
    url: `${baseUrl}/files/${a.filename}`,
  });

  const queriesWithReplies = queries.map((q) => ({
    ...q,
    inherited: q.requisition_id !== id,
    source_requisition_id: q.requisition_id,
    source_ref_number: refsById.get(q.requisition_id) ?? null,
    created_at: q.created_at.toISOString(),
    resolved_at: q.resolved_at?.toISOString() ?? null,
    replies: replies
      .filter((r) => r.query_id === q.id)
      .map((r) => ({
        ...r,
        created_at: r.created_at.toISOString(),
        attachments: replyAttachments
          .filter((a) => a.context_id === r.id)
          .map(fmtAttachment),
      })),
    attachments: [],
  }));

  res.json({
    ...fmt(rows[0] as Record<string, unknown>),
    item_count: items.length,
    total_expected_cost: items.reduce(
      (s, i) =>
        s +
        (i.expected_cost != null
          ? i.expected_cost_is_unit === true
            ? Number(i.quantity) * Number(i.expected_cost)
            : Number(i.expected_cost)
          : 0),
      0,
    ),
    items: items.map((i) => fmtItem(i as unknown as Record<string, unknown>)),
    attachments: attachments.map((a) => ({
      ...fmtAttachment(a),
      inherited: a.requisition_id !== id,
      source_requisition_id: a.requisition_id,
      source_ref_number: refsById.get(a.requisition_id) ?? null,
    })),
    queries: queriesWithReplies,
    status_updates: statusUpdates.map((u) => ({
      ...u,
      inherited: u.requisition_id !== id,
      source_requisition_id: u.requisition_id,
      source_ref_number: refsById.get(u.requisition_id) ?? null,
      created_at: u.created_at.toISOString(),
    })),
    continuation: relation.find((r) => r.parent_id === id)
      ? (refsById.get(relation.find((r) => r.parent_id === id)!.child_id) ??
        null)
      : null,
    continuation_requisition_id:
      relation.find((r) => r.parent_id === id)?.child_id ?? null,
    parent: relation.find((r) => r.child_id === id)
      ? (refsById.get(relation.find((r) => r.child_id === id)!.parent_id) ??
        null)
      : null,
    parent_requisition_id:
      relation.find((r) => r.child_id === id)?.parent_id ?? null,
    is_continuation: lineageIds.length > 1,
    local_purchase_tagged: localPurchaseTagged,
    compliance,
  });
});

// Purchase heads can tag or untag requisitions at any stage, including after
// completion. Each change is appended to the separate audit table.
router.put("/requisitions/:id/local-purchase-tag", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "Invalid requisition ID." });
    return;
  }
  if (!req.currentUser || !isPurchaseLead(req.currentUser.role)) {
    res
      .status(403)
      .json({
        error: "Only the purchase head or purchase manager can change the local purchase tag.",
      });
    return;
  }

  const tagged = req.body?.tagged;
  if (typeof tagged !== "boolean") {
    res.status(400).json({ error: "tagged must be true or false." });
    return;
  }

  const [existing] = await db
    .select({ id: requisitionsTable.id })
    .from(requisitionsTable)
    .where(eq(requisitionsTable.id, id));
  if (!existing) {
    res.status(404).json({ error: "Requisition not found." });
    return;
  }

  const currentState = await getLocalPurchaseTagState(id);
  if (currentState !== tagged) {
    await db.insert(localPurchaseTagEventsTable).values({
      requisition_id: id,
      action: tagged ? "tagged" : "untagged",
      changed_by_id: req.currentUser.id,
      changed_by_name: req.currentUser.name,
    });
  }
  res.json({ requisition_id: id, tagged });
});

// ── Approver Priority Update ─────────────────────────────────────────────────
router.patch("/requisitions/:id/priority", async (req, res) => {
  const id = Number(req.params.id);
  const { priority } = req.body;

  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "Invalid requisition ID." });
    return;
  }

  const allowedPriorities = ["low", "medium", "high", "urgent"];

  if (!allowedPriorities.includes(priority)) {
    res.status(400).json({
      error: "Invalid priority. Use low, medium, high, or urgent.",
    });
    return;
  }

  const [existing] = await db
    .select()
    .from(requisitionsTable)
    .where(eq(requisitionsTable.id, id));

  if (!existing) {
    res.status(404).json({ error: "Requisition not found." });
    return;
  }

  const user = req.currentUser;

  // Only the approver assigned to this requisition can change priority.
  if (
    !user ||
    !(
      isPurchaseLead(user.role) ||
      (user.role === "approver" && existing.approver_id === user.id)
    )
  ) {
    res.status(403).json({
      error: "Only the assigned approver can change requisition priority.",
    });
    return;
  }

  // Priority can only be changed while the requisition is with the approver.
  if (existing.status !== "pending_approver") {
    res.status(403).json({
      error:
        "Priority can only be changed while the requisition is pending approval.",
    });
    return;
  }

  const [updated] = await db
    .update(requisitionsTable)
    .set({
      priority,
      updated_at: new Date(),
    })
    .where(eq(requisitionsTable.id, id))
    .returning();

  if (!updated) {
    res.status(404).json({ error: "Requisition not found." });
    return;
  }

  res.json(
    await enrichRequisition(updated as unknown as Record<string, unknown>),
  );
});

// ── Update ────────────────────────────────────────────────────────────────────
router.patch("/requisitions/:id", async (req, res) => {
  const id = Number(req.params.id);
  const {
    project_id,
    site_id,
    raised_by_name,
    site_name,
    requisition_date,
    priority,
    purpose,
    notes,
    approver_id,
  } = req.body;

  const [existing] = await db
    .select()
    .from(requisitionsTable)
    .where(eq(requisitionsTable.id, id));
  if (!existing) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  if (!req.currentUser || !canEditRequisition(req.currentUser, existing)) {
    res
      .status(403)
      .json({ error: "You can't edit this requisition at its current stage" });
    return;
  }

  const updates: Record<string, unknown> = { updated_at: new Date() };
  if (project_id !== undefined) updates.project_id = project_id;
  if (site_id !== undefined) updates.site_id = site_id;
  if (raised_by_name !== undefined) updates.raised_by_name = raised_by_name;
  if (site_name !== undefined) updates.site_name = site_name;
  if (requisition_date !== undefined)
    updates.requisition_date = requisition_date;
  if (priority !== undefined) updates.priority = priority;
  if (purpose !== undefined) updates.purpose = purpose;
  if (notes !== undefined) updates.notes = notes;
  if (approver_id !== undefined) {
    if (!isPurchaseLead(req.currentUser?.role)) {
      res
        .status(403)
        .json({ error: "Only Purchase Head or Purchase Manager can change the assigned approver" });
      return;
    }
    const selectedApproverId = Number(approver_id);
    if (!Number.isInteger(selectedApproverId) || selectedApproverId <= 0) {
      res.status(400).json({ error: "Invalid approver ID" });
      return;
    }
    const [selectedApprover] = await db
      .select({
        id: usersTable.id,
        name: usersTable.name,
        role: usersTable.role,
      })
      .from(usersTable)
      .where(eq(usersTable.id, selectedApproverId));
    if (!selectedApprover || selectedApprover.role !== "approver") {
      res.status(400).json({ error: "Selected user is not an approver" });
      return;
    }
    updates.approver_id = selectedApprover.id;
    updates.approver_name = selectedApprover.name;
  }

  const [updated] = await db
    .update(requisitionsTable)
    .set(updates)
    .where(eq(requisitionsTable.id, id))
    .returning();
  if (!updated) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.json(
    await enrichRequisition(updated as unknown as Record<string, unknown>),
  );
});

// ── Delete ────────────────────────────────────────────────────────────────────
router.delete("/requisitions/:id", async (req, res) => {
  await db
    .delete(requisitionsTable)
    .where(eq(requisitionsTable.id, Number(req.params.id)));
  res.status(204).send();
});

// ── Items ─────────────────────────────────────────────────────────────────────
// Powers the item-name autocomplete on the create form (prevents spelling
// drift — "Steel Bar" vs "steel bar" vs "Steel  Bar" — by prompting with
// what's already been used, rather than requiring exact re-typing).
router.get("/item-names", async (_req, res) => {
  const rows = await db
    .selectDistinct({ item_name: requisitionItemsTable.item_name })
    .from(requisitionItemsTable);

  // Case-insensitive de-dupe: keep the first-seen casing for each distinct name.
  const seen = new Map<string, string>();
  for (const r of rows) {
    const trimmed = normalizeItemName(r.item_name);
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) seen.set(key, trimmed);
  }

  const names = Array.from(seen.values())
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 500);
  res.json(names);
});

router.get("/requisitions/:id/items", async (req, res) => {
  const id = Number(req.params.id);
  const items = await getActiveItems(id);
  res.json(items.map((i) => fmtItem(i as unknown as Record<string, unknown>)));
});

router.post("/requisitions/:id/items", async (req, res) => {
  const id = Number(req.params.id);
  const {
    item_name,
    quantity,
    unit,
    reference_no,
    expected_cost,
    description,
    remark,
    sort_order,
    asset_id,
    asset_name,
  } = req.body;
  if (!item_name || quantity == null) {
    res.status(400).json({ error: "item_name and quantity are required" });
    return;
  }

  const [existing] = await db
    .select()
    .from(requisitionsTable)
    .where(eq(requisitionsTable.id, id));
  if (!existing) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  if (!req.currentUser || !canEditRequisition(req.currentUser, existing)) {
    res
      .status(403)
      .json({ error: "You can't edit this requisition at its current stage" });
    return;
  }
  const existingItems = await db
    .select({ sort_order: requisitionItemsTable.sort_order })
    .from(requisitionItemsTable)
    .where(eq(requisitionItemsTable.requisition_id, id));

  const nextSortOrder =
    existingItems.length > 0
      ? Math.max(...existingItems.map((item) => item.sort_order ?? 0)) + 1
      : 0;

  const [item] = await db
    .insert(requisitionItemsTable)
    .values({
      requisition_id: id,
      item_name: normalizeItemName(item_name),
      quantity: String(quantity),
      unit: unit ?? null,
      reference_no: reference_no ?? null,
      expected_cost: expected_cost != null ? String(expected_cost) : null,
      expected_cost_is_unit: true,
      description: description ?? null,
      remark: remark ?? null,
      asset_id: asset_id ?? null,
      asset_name: asset_name ?? null,
      sort_order: sort_order ?? nextSortOrder,
    })
    .returning();
  res.status(201).json(fmtItem(item as unknown as Record<string, unknown>));
});

router.patch("/requisitions/:id/items/:itemId", async (req, res) => {
  const id = Number(req.params.id);
  const itemId = Number(req.params.itemId);
  const {
    item_name,
    quantity,
    unit,
    reference_no,
    expected_cost,
    description,
    remark,
    sort_order,
    asset_id,
    asset_name,
  } = req.body;

  const [existing] = await db
    .select()
    .from(requisitionsTable)
    .where(eq(requisitionsTable.id, id));
  if (!existing) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  if (!req.currentUser || !canEditRequisition(req.currentUser, existing)) {
    res
      .status(403)
      .json({ error: "You can't edit this requisition at its current stage" });
    return;
  }

  const updates: Record<string, unknown> = {};
  if (item_name !== undefined) updates.item_name = normalizeItemName(item_name);
  if (quantity !== undefined) updates.quantity = String(quantity);
  if (unit !== undefined) updates.unit = unit;
  if (reference_no !== undefined) updates.reference_no = reference_no;
  if (expected_cost !== undefined)
    updates.expected_cost =
      expected_cost != null ? String(expected_cost) : null;
  if (description !== undefined) updates.description = description;
  if (remark !== undefined) updates.remark = remark;
  if (asset_id !== undefined) updates.asset_id = asset_id;
  if (asset_name !== undefined) updates.asset_name = asset_name;
  if (sort_order !== undefined) updates.sort_order = sort_order;
  const [item] = await db
    .update(requisitionItemsTable)
    .set(updates)
    .where(eq(requisitionItemsTable.id, itemId))
    .returning();
  if (!item) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.json(fmtItem(item as unknown as Record<string, unknown>));
});

router.delete("/requisitions/:id/items/:itemId", async (req, res) => {
  await db
    .delete(requisitionItemsTable)
    .where(eq(requisitionItemsTable.id, Number(req.params.itemId)));
  res.status(204).send();
});

// ── Purchase Member In-Progress Requisition Print ─────────────────────────────
router.get("/requisitions/:id/print", async (req, res) => {
  const user = req.currentUser;

  // Only Purchase Members can print in-progress requisitions,
  // and only when the requisition is assigned to that member.
  if (!user || user.role !== "purchase_member") {
    res.status(403).json({
      error: "Only the assigned purchase member can print this requisition.",
    });
    return;
  }

  const id = Number(req.params.id);

  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "Invalid requisition ID." });
    return;
  }

  // Fetch the requisition.
  const rows = await db
    .select(baseSelect)
    .from(requisitionsTable)
    .leftJoin(projectsTable, eq(requisitionsTable.project_id, projectsTable.id))
    .where(eq(requisitionsTable.id, id))
    .limit(1);

  const requisition = rows[0];

  if (!requisition) {
    res.status(404).json({ error: "Requisition not found." });
    return;
  }

  // This print is only available while the requisition is in progress.
  if (requisition.status !== "in_progress") {
    res.status(403).json({
      error: "Only in-progress requisitions can be printed.",
    });
    return;
  }

  // The Purchase Member must actually be assigned to this requisition.
  if (requisition.assigned_to_id !== user.id) {
    res.status(403).json({
      error: "Only the assigned purchase member can print this requisition.",
    });
    return;
  }

  const items = await getActiveItems(id);

  const r = requisition as Record<string, unknown>;

  const csv = [
    "\uFEFF" +
      [
        "REQUISITION",
        csvRow(["Requisition No.", r.ref_number]),
        csvRow(["Raised By", r.raised_by_name]),
        csvRow(["Date", r.requisition_date]),
        csvRow([]),
      ].join("\r\n"),

    csvSection(
      "ITEMS",
      ["Name", "Description", "Vessel", "Qty", "Units", "Remark"],
      items.map((item) => [
        item.item_name,
        item.description,
        item.asset_name,
        Number(item.quantity),
        item.unit,
        item.remark,
      ]),
    ),
  ].join("\r\n");

  const filename = `${String(r.ref_number || `REQ-${id}`)}_Purchase_Requisition.csv`;

  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);

  res.send(csv);
});

// Once purchase has the requisition (assigned to a purchase member) its print
// is available: the approval note needs that print, and the requisition can
// only be completed after the approval note exists.
const DOWNLOADABLE_STATUSES = new Set(["assigned", "in_progress", "completed"]);

// ── Requisition PDF Download ──────────────────────────────────────────────────
router.get("/requisitions/:id/download", async (req, res) => {
  const user = req.currentUser;

  // Only Purchase Members and Purchase Head may download requisitions.
  if (!user || !(user.role === "purchase_member" || isPurchaseLead(user.role))) {
    res.status(403).json({
      error:
        "Only purchase members, purchase managers and purchase head can download requisitions.",
    });
    return;
  }

  const id = Number(req.params.id);

  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "Invalid requisition ID." });
    return;
  }

  // Fetch the requisition itself.
  const rows = await db
    .select(baseSelect)
    .from(requisitionsTable)
    .leftJoin(projectsTable, eq(requisitionsTable.project_id, projectsTable.id))
    .where(eq(requisitionsTable.id, id))
    .limit(1);

  const requisition = rows[0];

  if (!requisition) {
    res.status(404).json({ error: "Requisition not found." });
    return;
  }

  // Downloads start once the requisition has been assigned to purchase.
  if (!DOWNLOADABLE_STATUSES.has(String(requisition.status))) {
    res.status(403).json({
      error: "A requisition can be downloaded once it has been assigned to a purchase member.",
    });
    return;
  }

  // ── Fetch related data ─────────────────────────────────────────────────────

  const lineageIds = await getRelationLineage(id);
  const items = await getActiveItems(id);

  const attachments = await db
    .select()
    .from(attachmentsTable)
    .where(inArray(attachmentsTable.requisition_id, lineageIds))
    .orderBy(attachmentsTable.id);

  const queries = await db
    .select()
    .from(queriesTable)
    .where(inArray(queriesTable.requisition_id, lineageIds))
    .orderBy(queriesTable.id);

  const queryReplies =
    queries.length > 0
      ? await db
          .select()
          .from(queryRepliesTable)
          .where(
            inArray(
              queryRepliesTable.query_id,
              queries.map((q) => q.id),
            ),
          )
          .orderBy(queryRepliesTable.id)
      : [];

  const replyAttachments =
    queryReplies.length > 0
      ? await db
          .select()
          .from(attachmentsTable)
          .where(
            and(
              eq(attachmentsTable.context, "query_reply"),
              inArray(
                attachmentsTable.context_id,
                queryReplies.map((reply) => reply.id),
              ),
            ),
          )
          .orderBy(attachmentsTable.id)
      : [];

  const statusUpdates = await db
    .select()
    .from(statusUpdatesTable)
    .where(inArray(statusUpdatesTable.requisition_id, lineageIds))
    .orderBy(statusUpdatesTable.created_at);

  const approvalNotes = await db
    .select()
    .from(approvalNotesTable)
    .where(inArray(approvalNotesTable.requisition_id, lineageIds))
    .orderBy(approvalNotesTable.id);

  const r = requisition as Record<string, unknown>;

  // ── Create printable PDF ───────────────────────────────────────────────────

  const pdfBuffer = await new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margin: 40,
      bufferPages: true,
      info: {
        Title: `Requisition ${String(r.ref_number || id)}`,
        Author: "ReqFlow",
        Subject: "Purchase Requisition",
      },
    });

    const chunks: Buffer[] = [];

    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const pageWidth =
      doc.page.width - doc.page.margins.left - doc.page.margins.right;

    const bottomY = doc.page.height - doc.page.margins.bottom;

    const safeText = (value: unknown): string => {
      if (value === null || value === undefined || value === "") {
        return "—";
      }

      return String(value);
    };

    const drawSectionTitle = (title: string) => {
      doc.font("Helvetica-Bold").fontSize(13).text(title);

      doc.moveDown(0.4);
    };

    const ensureSpace = (height: number) => {
      if (doc.y + height > bottomY) {
        doc.addPage();
      }
    };

    /*
     * Draw a simple two-column table.
     *
     * IMPORTANT:
     * Always use the page's left margin instead of doc.x.
     * PDFKit changes doc.x while text is being written, which was
     * causing the previous rows to progressively shift to the right.
     */
    const drawFieldTable = (fields: Array<[string, unknown]>) => {
      const labelWidth = 145;
      const valueWidth = pageWidth - labelWidth;

      for (const [label, value] of fields) {
        const valueText = safeText(value);

        doc.font("Helvetica").fontSize(9);

        const valueHeight = doc.heightOfString(valueText, {
          width: valueWidth - 12,
        });

        const labelHeight = doc.heightOfString(label, {
          width: labelWidth - 12,
        });

        const rowHeight = Math.max(24, valueHeight + 10, labelHeight + 10);

        /*
         * If this row will not fit, start it on the next page.
         */
        if (doc.y + rowHeight > bottomY) {
          doc.addPage();
        }

        /*
         * ALWAYS start from the actual left page margin.
         */
        const startX = doc.page.margins.left;
        const startY = doc.y;

        /*
         * Draw the two cells.
         */
        doc.rect(startX, startY, labelWidth, rowHeight).stroke();

        doc.rect(startX + labelWidth, startY, valueWidth, rowHeight).stroke();

        /*
         * Label.
         */
        doc
          .font("Helvetica-Bold")
          .fontSize(9)
          .text(label, startX + 6, startY + 7, {
            width: labelWidth - 12,
            height: rowHeight - 10,
          });

        /*
         * Value.
         */
        doc
          .font("Helvetica")
          .fontSize(9)
          .text(valueText, startX + labelWidth + 6, startY + 7, {
            width: valueWidth - 12,
            height: rowHeight - 10,
          });

        /*
         * Move vertically only.
         * The next row will again use the fixed left margin.
         */
        doc.y = startY + rowHeight;
      }

      doc.moveDown(0.8);
    };

    /*
     * Draw one requisition item.
     *
     * The table itself handles page breaks, so long descriptions
     * and remarks will wrap vertically instead of forcing the
     * whole item into an unusable horizontal layout.
     */
    const drawItemsTable = () => {
      ensureSpace(80);

      drawSectionTitle(`Items (${items.length})`);

      if (items.length === 0) {
        doc.font("Helvetica").fontSize(9).text("No items recorded.");

        doc.moveDown();
        return;
      }

      const startX = doc.page.margins.left;

      // Item Name | Description | Qty | Unit Cost | Line Total
      const itemNameWidth = 125;
      const qtyWidth = 55;
      const unitCostWidth = 75;
      const lineTotalWidth = 80;
      const descriptionWidth =
        pageWidth - itemNameWidth - qtyWidth - unitCostWidth - lineTotalWidth;

      const headers = [
        "Item Name",
        "Description",
        "Qty",
        "Unit Cost",
        "Line Total",
      ];

      const widths = [
        itemNameWidth,
        descriptionWidth,
        qtyWidth,
        unitCostWidth,
        lineTotalWidth,
      ];

      const drawHeader = () => {
        const headerY = doc.y;

        /*
         * Keep the header together with the table.
         */
        if (headerY + 30 > bottomY) {
          doc.addPage();
        }

        const y = doc.y;
        let x = startX;

        for (let i = 0; i < headers.length; i++) {
          doc.rect(x, y, widths[i], 26).stroke();

          doc
            .font("Helvetica-Bold")
            .fontSize(8)
            .text(headers[i], x + 5, y + 8, {
              width: widths[i] - 10,
              height: 14,
              align: i >= 2 ? "right" : "left",
            });

          x += widths[i];
        }

        doc.y = y + 26;
      };

      const drawRow = (item: (typeof items)[number]) => {
        const itemName = safeText(item.item_name);
        const description = safeText(item.description);

        const quantity =
          item.quantity == null
            ? "—"
            : `${safeText(item.quantity)}${item.unit ? ` ${item.unit}` : ""}`;

        const values = [
          itemName,
          description,
          quantity,
          item.expected_cost == null
            ? "—"
            : Number(item.expected_cost).toLocaleString("en-IN"),
          item.expected_cost == null
            ? "—"
            : item.expected_cost_is_unit === true
              ? (
                  Number(item.quantity) * Number(item.expected_cost)
                ).toLocaleString("en-IN")
              : Number(item.expected_cost).toLocaleString("en-IN"),
        ];

        doc.font("Helvetica").fontSize(8);

        const padding = 5;

        /*
         * Calculate the required row height based on the
         * longest wrapped cell.
         */
        let rowHeight = 26;

        for (let i = 0; i < values.length; i++) {
          const height = doc.heightOfString(values[i], {
            width: widths[i] - padding * 2,
          });

          rowHeight = Math.max(rowHeight, height + padding * 2);
        }

        /*
         * Move the complete row to the next page if it
         * doesn't fit.
         */
        if (doc.y + rowHeight > bottomY) {
          doc.addPage();

          drawSectionTitle("Items (continued)");
          drawHeader();
        }

        const y = doc.y;
        let x = startX;

        for (let i = 0; i < values.length; i++) {
          doc.rect(x, y, widths[i], rowHeight).stroke();

          doc
            .font("Helvetica")
            .fontSize(8)
            .text(values[i], x + padding, y + padding, {
              width: widths[i] - padding * 2,
              height: rowHeight - padding * 2,
              align: i >= 2 ? "right" : "left",
            });

          x += widths[i];
        }

        doc.y = y + rowHeight;
      };

      drawHeader();

      for (const item of items) {
        drawRow(item);
      }

      doc.moveDown(0.8);
    };

    /*
     * Workflow table.
     */
    const workflowHeaders = [
      "Stage",
      "Person",
      "Status",
      "Suggestion",
      "Reviewed At",
    ];

    const workflowWidths = [75, 105, 70, 145, pageWidth - 395];

    const drawWorkflowHeader = () => {
      ensureSpace(30);

      const startX = doc.page.margins.left;
      const startY = doc.y;

      let x = startX;

      for (let i = 0; i < workflowHeaders.length; i++) {
        const width = workflowWidths[i];

        doc.rect(x, startY, width, 24).stroke();

        doc
          .font("Helvetica-Bold")
          .fontSize(7.5)
          .text(workflowHeaders[i], x + 5, startY + 7, {
            width: width - 10,
            height: 14,
          });

        x += width;
      }

      doc.y = startY + 24;
    };

    const drawWorkflowRow = (
      stage: string,
      person: unknown,
      status: unknown,
      suggestion: unknown,
      reviewedAt: unknown,
    ) => {
      const values = [
        stage,
        safeText(person),
        safeText(status),
        safeText(suggestion),
        safeText(reviewedAt),
      ];

      const padding = 5;

      doc.font("Helvetica").fontSize(7.5);

      let rowHeight = 22;

      /*
       * Calculate the height needed by every cell.
       */
      for (let i = 0; i < values.length; i++) {
        const height = doc.heightOfString(values[i], {
          width: workflowWidths[i] - padding * 2,
        });

        rowHeight = Math.max(rowHeight, height + padding * 2);
      }

      /*
       * If the row will not fit, start a new page
       * and redraw the Workflow heading/header.
       */
      if (doc.y + rowHeight > bottomY) {
        doc.addPage();

        drawSectionTitle("Workflow");
        drawWorkflowHeader();
      }

      const startX = doc.page.margins.left;
      const startY = doc.y;

      let x = startX;

      for (let i = 0; i < values.length; i++) {
        const width = workflowWidths[i];

        doc.rect(x, startY, width, rowHeight).stroke();

        doc
          .font(i === 0 ? "Helvetica-Bold" : "Helvetica")
          .fontSize(7.5)
          .text(values[i], x + padding, startY + padding, {
            width: width - padding * 2,
            height: rowHeight - padding * 2,
          });

        x += width;
      }

      doc.y = startY + rowHeight;
    };

    // ─────────────────────────────────────────────────────────────
    // PDF HEADER
    // ─────────────────────────────────────────────────────────────

    doc.font("Helvetica-Bold").fontSize(20).text("REQUISITION");

    doc
      .font("Helvetica")
      .fontSize(10)
      .text(`Reference Number: ${safeText(r.ref_number)}`);

    doc.moveDown(0.8);

    // ─────────────────────────────────────────────────────────────
    // 1. REQUISITION DETAILS
    // ─────────────────────────────────────────────────────────────

    drawSectionTitle("Requisition Details");

    drawFieldTable([
      ["Reference Number", r.ref_number],
      ["Status", r.status],
      ["Project", r.project_name],
      ["Site", r.site_name],
      ["Requester", r.raised_by_name],
      ["Requisition Date", r.requisition_date],
      ["Priority", r.priority],
      ["Purpose", r.purpose],
      ["Notes", r.notes],
      ["Submitted At", r.submitted_at],
      ["Approved At", r.approved_at],
      ["Completed At", r.completed_at],
      ["Created At", r.created_at],
      ["Updated At", r.updated_at],
      [
        "Total Estimate",
        items.reduce(
          (sum, item) =>
            sum +
            (item.expected_cost != null
              ? item.expected_cost_is_unit === true
                ? Number(item.quantity) * Number(item.expected_cost)
                : Number(item.expected_cost)
              : 0),
          0,
        ),
      ],
    ]);

    // ─────────────────────────────────────────────────────────────
    // APPROVAL NOTES
    // ─────────────────────────────────────────────────────────────

    if (approvalNotes.length > 0) {
      ensureSpace(60);

      drawSectionTitle("Approval Notes");

      drawFieldTable(
        approvalNotes.map((note, index) => [
          `Approval Note ${index + 1}`,
          note.note_number,
        ]),
      );
    }

    // ─────────────────────────────────────────────────────────────
    // 2. ITEMS
    // ─────────────────────────────────────────────────────────────

    drawItemsTable();
    // ─────────────────────────────────────────────────────────────
    // 3. WORKFLOW
    // ─────────────────────────────────────────────────────────────

    ensureSpace(80);

    drawSectionTitle("Workflow");
    drawWorkflowHeader();

    drawWorkflowRow(
      "Checker 1",
      r.checker1_name,
      r.checker1_status,
      r.checker1_suggestion,
      r.checker1_reviewed_at,
    );

    drawWorkflowRow(
      "Checker 2",
      r.checker2_name,
      r.checker2_status,
      r.checker2_suggestion,
      r.checker2_reviewed_at,
    );

    drawWorkflowRow(
      "Approver",
      r.approver_name,
      r.approver_status,
      r.approver_suggestion,
      r.approver_reviewed_at,
    );

    drawWorkflowRow(
      purchaseLeadLabel(r.purchase_head_role as string | null),
      r.purchase_head_name,
      "",
      "",
      "",
    );

    drawWorkflowRow(
      "Assigned Purchase Member",
      r.assigned_to_name,
      "",
      "",
      r.assigned_at,
    );

    // ─────────────────────────────────────────────────────────────
    // PAGE NUMBERS / FOOTERS
    // ─────────────────────────────────────────────────────────────

    /*
     * At this point all pages already exist, so PDFKit knows
     * the final page count.
     *
     * IMPORTANT:
     * The footer is placed INSIDE the bottom margin.
     * The old code used `page.height - 28`, which is below the
     * usable page area because the bottom margin is 40. That
     * caused PDFKit to create three extra pages containing
     * only the footer.
     */
    const pageRange = doc.bufferedPageRange();

    for (let i = 0; i < pageRange.count; i++) {
      doc.switchToPage(i);

      const footerY = doc.page.height - doc.page.margins.bottom + 2;

      doc
        .font("Helvetica")
        .fontSize(7)
        .text(
          `ReqFlow • ${safeText(r.ref_number)} • Page ${i + 1} of ${pageRange.count}`,
          doc.page.margins.left,
          footerY,
          {
            width: pageWidth,
            height: 10,
            align: "center",
          },
        );
    }

    doc.end();
  });

  // ── Create ZIP package ─────────────────────────────────────────────────────

  const safeRef = String(r.ref_number || `requisition-${id}`).replace(
    /[^a-zA-Z0-9_-]/g,
    "_",
  );

  // AppNote requests the generated print itself using Accept: application/pdf.
  // Keep the existing ZIP response as the default for browser downloads.
  const acceptsPdf = (req.get("accept") || "")
    .split(",")
    .some((type) => type.trim().split(";")[0].toLowerCase() === "application/pdf");
  if (acceptsPdf) {
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${safeRef}.pdf"`);
    res.setHeader("Content-Length", pdfBuffer.length);
    res.send(pdfBuffer);
    return;
  }

  res.setHeader("Content-Type", "application/zip");

  res.setHeader("Content-Disposition", `attachment; filename="${safeRef}.zip"`);

  const archive = new ZipArchive({
    zlib: { level: 9 },
  });

  archive.on("error", (err: Error) => {
    if (!res.headersSent) {
      res.status(500).json({
        error: "Failed to create download package.",
      });
    } else {
      res.destroy(err);
    }
  });

  archive.pipe(res);

  // Printable PDF.
  archive.append(pdfBuffer, {
    name: "Requisition.pdf",
  });

  // ── Physical upload directory ──────────────────────────────────────────────

  // ── Requisition attachments ────────────────────────────────────────────────

  for (const attachment of attachments) {
    const filePath = findUploadFile(attachment.filename);

    if (filePath) {
      archive.file(filePath, {
        name: `attachments/requisition/${attachment.original_name}`,
      });
    }
  }

  // ── Query-reply attachments ────────────────────────────────────────────────

  for (const attachment of replyAttachments) {
    const filePath = findUploadFile(attachment.filename);

    if (filePath) {
      archive.file(filePath, {
        name: `attachments/query-replies/${attachment.original_name}`,
      });
    }
  }

  await archive.finalize();
});

// ── Attachments list ──────────────────────────────────────────────────────────
router.get("/requisitions/:id/attachments", async (req, res) => {
  const id = Number(req.params.id);
  const lineageIds = await getRelationLineage(id);
  const baseUrl = process.env.BASE_URL ?? "/api";
  const atts = await db
    .select()
    .from(attachmentsTable)
    .where(inArray(attachmentsTable.requisition_id, lineageIds));
  res.json(
    atts.map((a) => ({
      ...a,
      inherited: a.requisition_id !== id,
      uploaded_at: a.uploaded_at.toISOString(),
      url: `${baseUrl}/files/${a.filename}`,
    })),
  );
});

export default router;
