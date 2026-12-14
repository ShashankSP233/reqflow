import type { Request, Response, NextFunction } from "express";
import { timingSafeEqual } from "node:crypto";
import { db } from "@workspace/db";
import { usersTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import "../lib/session-types";

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const requestedPath = req.originalUrl.split("?", 1)[0];
  const configuredKey = process.env.APPNOTE_REQFLOW_DOWNLOAD_API_KEY;
  const suppliedKey = req.get("x-appnote-api-key");
  const isDownloadEndpoint = req.method === "GET"
    && /^\/api\/requisitions\/\d+\/download$/.test(requestedPath);

  // AppNote can retrieve only the requisition PDF route. The route below
  // still enforces its status check (assigned to purchase or later).
  if (isDownloadEndpoint && configuredKey && configuredKey.length >= 32 && suppliedKey) {
    const expected = Buffer.from(configuredKey);
    const supplied = Buffer.from(suppliedKey);
    if (expected.length === supplied.length && timingSafeEqual(expected, supplied)) {
      req.currentUser = { id: 0, name: "AppNote service", role: "purchase_head", site_name: null };
      next();
      return;
    }
  }

  const userId = req.session.userId;
  if (!userId) {
    res.status(401).json({ error: "Not logged in" });
    return;
  }

  const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId));
  if (!user) {
    // The account behind this session was deleted — clear it rather than
    // leave the browser holding a cookie for a user that no longer exists.
    req.session.destroy(() => {});
    res.status(401).json({ error: "Not logged in" });
    return;
  }

  req.currentUser = { id: user.id, name: user.name, role: user.role, site_name: user.site_name };
  next();
}

export function requirePurchaseHead(req: Request, res: Response, next: NextFunction) {
  if (req.currentUser?.role !== "purchase_head") {
    res.status(403).json({ error: "Purchase Head access required" });
    return;
  }
  next();
}
