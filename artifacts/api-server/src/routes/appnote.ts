// Routes AppNote calls to keep a requisition up to date as its approval note
// moves through AppNote: link the note number, add status updates, and close
// the requisition once the note is fully approved.
//
// They accept only the AppNote key (x-appnote-api-key, the same secret as the
// requisition download) and never a browser session. Each one writes only the
// rows it names and is safe to repeat: AppNote retries when Reqflow is down.

import { Router, type Request, type Response, type NextFunction } from "express";
import { timingSafeEqual } from "node:crypto";
import { db } from "@workspace/db";
import { requisitionsTable, approvalNotesTable, statusUpdatesTable } from "@workspace/db";
import { and, eq } from "drizzle-orm";
import { todayIST } from "../lib/business-days";
import { logger } from "../lib/logger";

const router = Router();

/** Stages AppNote may post: the ones Reqflow offers, plus the setbacks. */
const STAGES = new Set([
  "prepared", "checked", "reviewed_purchase", "accounts_reviewed",
  "reviewed_person1", "reviewed_person2", "reviewed_person3",
  "reviewed_md", "reviewed_chairman",
  "on_hold", "rejected", "sent_back",
]);

const CLOSABLE = new Set(["assigned", "in_progress"]);

function requireAppNoteKey(req: Request, res: Response, next: NextFunction) {
  const configured = process.env.APPNOTE_REQFLOW_DOWNLOAD_API_KEY;
  const supplied = req.get("x-appnote-api-key");
  if (configured && configured.length >= 32 && supplied) {
    const expected = Buffer.from(configured);
    const given = Buffer.from(supplied);
    if (expected.length === given.length && timingSafeEqual(expected, given)) {
      next();
      return;
    }
  }
  res.status(401).json({ error: "AppNote key required" });
}

const text = (value: unknown, max: number) =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;

async function findRequisition(req: Request, res: Response) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "Invalid requisition id" });
    return null;
  }
  const [row] = await db.select({ id: requisitionsTable.id, status: requisitionsTable.status })
    .from(requisitionsTable).where(eq(requisitionsTable.id, id));
  if (!row) {
    res.status(404).json({ error: "Requisition not found" });
    return null;
  }
  return row;
}

router.use("/appnote", requireAppNoteKey);

// Link an approval note number to the requisition, as the Purchase Head does
// by hand, with the same "Prepared" status update. With previous_note_number
// the existing link is renamed instead.
router.post("/appnote/requisitions/:id/approval-note", async (req, res) => {
  const requisition = await findRequisition(req, res);
  if (!requisition) return;
  const noteNumber = text(req.body?.note_number, 200);
  const previous = text(req.body?.previous_note_number, 200);
  const byName = text(req.body?.by_name, 200) || "AppNote";
  if (!noteNumber) { res.status(400).json({ error: "note_number is required" }); return; }

  const result = await db.transaction(async (tx) => {
    const linked = await tx.select().from(approvalNotesTable)
      .where(and(eq(approvalNotesTable.requisition_id, requisition.id), eq(approvalNotesTable.note_number, noteNumber)));
    if (linked.length) return { changed: false, reason: "already linked" };

    if (previous && previous !== noteNumber) {
      const [renamed] = await tx.update(approvalNotesTable).set({ note_number: noteNumber })
        .where(and(eq(approvalNotesTable.requisition_id, requisition.id), eq(approvalNotesTable.note_number, previous)))
        .returning();
      if (renamed) {
        await tx.insert(statusUpdatesTable).values({
          requisition_id: requisition.id, updated_by_name: byName, stage: "prepared",
          notes: `Approval Note: ${noteNumber} (was ${previous})`, update_date: todayIST(),
        });
        return { changed: true, renamed: true };
      }
    }

    await tx.insert(approvalNotesTable).values({
      requisition_id: requisition.id, note_number: noteNumber, created_by_name: byName,
    });
    await tx.insert(statusUpdatesTable).values({
      requisition_id: requisition.id, updated_by_name: byName, stage: "prepared",
      notes: `Approval Note: ${noteNumber}`, update_date: todayIST(),
    });
    return { changed: true };
  });
  logger.info({ requisition: requisition.id, ...result }, "AppNote approval note link");
  res.json(result);
});

// Unlink a note number, when its draft is deleted in AppNote.
router.delete("/appnote/requisitions/:id/approval-note", async (req, res) => {
  const requisition = await findRequisition(req, res);
  if (!requisition) return;
  const noteNumber = text(req.body?.note_number, 200);
  if (!noteNumber) { res.status(400).json({ error: "note_number is required" }); return; }
  const removed = await db.delete(approvalNotesTable)
    .where(and(eq(approvalNotesTable.requisition_id, requisition.id), eq(approvalNotesTable.note_number, noteNumber)))
    .returning({ id: approvalNotesTable.id });
  res.json({ changed: removed.length > 0 });
});

// Add a status update. The notes carry AppNote's reference, so a retry of an
// update that did arrive is not added twice.
router.post("/appnote/requisitions/:id/status-update", async (req, res) => {
  const requisition = await findRequisition(req, res);
  if (!requisition) return;
  const stage = text(req.body?.stage, 50);
  const notes = text(req.body?.notes, 4000);
  const byName = text(req.body?.by_name, 200) || "AppNote";
  if (!stage || !STAGES.has(stage)) { res.status(400).json({ error: "Unknown stage" }); return; }

  if (notes !== null) {
    const existing = await db.select({ id: statusUpdatesTable.id }).from(statusUpdatesTable)
      .where(and(eq(statusUpdatesTable.requisition_id, requisition.id), eq(statusUpdatesTable.stage, stage),
        eq(statusUpdatesTable.notes, notes)));
    if (existing.length) { res.json({ changed: false, reason: "already recorded" }); return; }
  }

  await db.insert(statusUpdatesTable).values({
    requisition_id: requisition.id, updated_by_name: byName, stage, notes, update_date: todayIST(),
  });
  res.status(201).json({ changed: true });
});

// Close the requisition once its approval note is fully approved. The same
// rule as the Purchase Head's own button: a linked note number is required.
router.post("/appnote/requisitions/:id/complete", async (req, res) => {
  const requisition = await findRequisition(req, res);
  if (!requisition) return;
  if (!CLOSABLE.has(requisition.status)) {
    res.json({ changed: false, reason: `the requisition is ${requisition.status}` });
    return;
  }
  const notes = await db.select({ id: approvalNotesTable.id }).from(approvalNotesTable)
    .where(eq(approvalNotesTable.requisition_id, requisition.id));
  if (!notes.length) {
    res.status(409).json({ error: "No approval note number is linked to this requisition" });
    return;
  }
  const [updated] = await db.update(requisitionsTable)
    .set({ status: "completed", completed_at: new Date(), updated_at: new Date() })
    .where(and(eq(requisitionsTable.id, requisition.id), eq(requisitionsTable.status, requisition.status)))
    .returning({ id: requisitionsTable.id });
  logger.info({ requisition: requisition.id, closed: Boolean(updated) }, "AppNote completed requisition");
  res.json({ changed: Boolean(updated) });
});

export default router;
