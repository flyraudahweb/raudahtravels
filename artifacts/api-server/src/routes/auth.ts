import { Router } from "express";
import { db } from "@workspace/db";
import { profilesTable } from "@workspace/db";
import { getAuth } from "@clerk/express";
import { eq, sql } from "drizzle-orm";
import { randomUUID } from "crypto";

const router = Router();

router.get("/auth/profile", async (req, res) => {
  const { userId } = getAuth(req);
  if (!userId) return res.status(401).json({ error: "Unauthorized" });

  const profile = await db.query.profilesTable.findFirst({
    where: eq(profilesTable.clerkUserId, userId),
  });
  if (!profile) return res.status(404).json({ error: "Profile not found" });

  return res.json({
    id: profile.id,
    clerkUserId: profile.clerkUserId,
    email: profile.email,
    fullName: profile.fullName,
    phone: profile.phone,
    avatarUrl: profile.avatarUrl,
    role: profile.role,
    accountStatus: profile.accountStatus,
    ninNumber: profile.ninNumber,
    passportNumber: profile.passportNumber,
    dateOfBirth: profile.dateOfBirth,
    address: profile.address,
    createdAt: profile.createdAt,
  });
});

router.put("/auth/profile", async (req, res) => {
  const { userId } = getAuth(req);
  if (!userId) return res.status(401).json({ error: "Unauthorized" });

  const { fullName, phone, avatarUrl, ninNumber, passportNumber, dateOfBirth, address } = req.body ?? {};
  const trimmedName = typeof fullName === "string" ? fullName.trim() : "";
  if (fullName !== undefined && (!trimmedName || trimmedName.length > 120)) {
    return res.status(400).json({ error: "Enter a full name between 1 and 120 characters." });
  }

  const [updated] = await db
    .update(profilesTable)
    .set({ fullName: fullName === undefined ? undefined : trimmedName, phone, avatarUrl, ninNumber, passportNumber, dateOfBirth, address, updatedAt: new Date() })
    .where(eq(profilesTable.clerkUserId, userId))
    .returning();

  if (!updated) return res.status(404).json({ error: "Profile not found" });
  return res.json({
    id: updated.id,
    clerkUserId: updated.clerkUserId,
    email: updated.email,
    fullName: updated.fullName,
    phone: updated.phone,
    avatarUrl: updated.avatarUrl,
    role: updated.role,
    accountStatus: updated.accountStatus,
    ninNumber: updated.ninNumber,
    passportNumber: updated.passportNumber,
    dateOfBirth: updated.dateOfBirth,
    address: updated.address,
    createdAt: updated.createdAt,
  });
});

router.post("/auth/profile/sync", async (req, res) => {
  const { userId } = getAuth(req);
  if (!userId) return res.status(401).json({ error: "Unauthorized" });
  const { clerkUserId, email, fullName, avatarUrl } = req.body ?? {};
  if (clerkUserId !== userId) return res.status(403).json({ error: "You can only sync your own profile." });
  const initialName = typeof fullName === "string" ? fullName.trim() : "";
  if (!email || !initialName) {
    return res.status(400).json({ error: "Missing required fields" });
  }

  const [profile] = await db
    .insert(profilesTable)
    .values({ id: randomUUID(), clerkUserId: userId, email, fullName: initialName, avatarUrl, role: "user" })
    .onConflictDoUpdate({
      target: profilesTable.clerkUserId,
      set: {
        email,
        avatarUrl,
        // Only fill in legacy blank names. Profile edits take precedence over sign-in data.
        fullName: sql`coalesce(nullif(btrim(${profilesTable.fullName}), ''), excluded.full_name)`,
        updatedAt: new Date(),
      },
    })
    .returning();

  return res.json({
    id: profile.id,
    clerkUserId: profile.clerkUserId,
    email: profile.email,
    fullName: profile.fullName,
    phone: profile.phone,
    avatarUrl: profile.avatarUrl,
    role: profile.role,
    accountStatus: profile.accountStatus,
    ninNumber: profile.ninNumber,
    passportNumber: profile.passportNumber,
    dateOfBirth: profile.dateOfBirth,
    address: profile.address,
    createdAt: profile.createdAt,
  });
});

export default router;
