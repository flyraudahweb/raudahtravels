import type { RequestHandler } from "express";
import { getAuth } from "@clerk/express";
import { db, profilesTable } from "@workspace/db";
import { eq } from "drizzle-orm";

// A Clerk session may outlive a local suspension. Always check the live profile.
export const activeAccount: RequestHandler = async (req, res, next) => {
  const { userId } = getAuth(req);
  if (!userId || req.method === "OPTIONS") return next();
  const profile = await db.query.profilesTable.findFirst({
    where: eq(profilesTable.clerkUserId, userId),
    columns: { id: true, clerkUserId: true, role: true, accountStatus: true },
  });
  if (!profile || profile.accountStatus === "active") return next();
  res.set("Cache-Control", "private, no-store");
  // Only return the fields the account gate needs to explain a suspension.
  if ((req.method === "GET" && req.path === "/auth/profile") ||
      (req.method === "POST" && req.path === "/auth/profile/sync")) {
    res.json(profile);
    return;
  }
  res.status(403).json({ error: "Account access is unavailable. Please contact support." });
};
