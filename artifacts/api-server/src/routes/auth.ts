import { enrolled, accountPhone } from "../lib/accountPhone";
import { Router } from "express";
import { db } from "@workspace/db";
import { profilesTable } from "@workspace/db";
import { clerkClient, getAuth } from "@clerk/express";
import { eq, sql } from "drizzle-orm";
import { randomUUID } from "crypto";

const router = Router();

function validateAvatarUrl(
  raw: unknown,
): { ok: true; value: string | null | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) return { ok: true, value: null };
  if (typeof raw !== "string") {
    return { ok: false, error: "Invalid avatar URL." };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (trimmed.length > 2048) {
    return { ok: false, error: "Avatar URL is too long." };
  }
  if (/^\/(?!\/)/.test(trimmed)) {
    return { ok: true, value: trimmed };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return { ok: true, value: trimmed };
    }
  } catch {
    // Fall through to rejection below.
  }
  return {
    ok: false,
    error: "Avatar URL must use https://, http://, or a relative / path.",
  };
}

function isValidEmailFormat(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.trim().length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())
  );
}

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
    needsPhone: enrolled(profile) && !accountPhone(profile.phone),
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
  const avatarCheck = validateAvatarUrl(avatarUrl);
  if (!avatarCheck.ok) {
    return res.status(400).json({ error: avatarCheck.error });
  }

  const current = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, userId) });
  const normalized = accountPhone(phone);
  if (current && enrolled(current) && phone !== undefined && !normalized) {
    return res.status(400).json({ error: "Enter a valid phone number including the country code." });
  }
  const [updated] = await db
    .update(profilesTable)
    .set({
      fullName: fullName === undefined ? undefined : trimmedName,
      phone: current && enrolled(current) ? normalized ?? undefined : phone,
      avatarUrl: avatarCheck.value,
      ninNumber,
      passportNumber,
      dateOfBirth,
      address,
      updatedAt: new Date(),
    })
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
  if (!initialName || initialName.length > 120) {
    return res.status(400).json({ error: "Missing required fields" });
  }
  const avatarCheck = validateAvatarUrl(avatarUrl);
  if (!avatarCheck.ok) {
    return res.status(400).json({ error: avatarCheck.error });
  }

  // Prefer the authoritative Clerk-verified email server-side when Clerk is configured.
  // Never allow client-supplied email to overwrite an existing profile's email.
  let verifiedPhone: string | null = null;
  let verifiedClerkEmail: string | null = null;
  if (process.env.CLERK_SECRET_KEY) {
    try {
      const clerkUser = await clerkClient.users.getUser(userId);
      if (clerkUser?.primaryPhoneNumber?.verification?.status === "verified") {
        verifiedPhone = accountPhone(clerkUser.primaryPhoneNumber.phoneNumber);
      }
      const primary = clerkUser?.primaryEmailAddress;
      if (primary?.emailAddress && primary.verification?.status === "verified") {
        verifiedClerkEmail = primary.emailAddress.trim();
      } else {
        const verifiedOther = clerkUser?.emailAddresses?.find(
          (addr) => addr.emailAddress && addr.verification?.status === "verified",
        );
        if (verifiedOther?.emailAddress) {
          verifiedClerkEmail = verifiedOther.emailAddress.trim();
        }
      }
    } catch {
      verifiedClerkEmail = null;
    }
  }

  const existingProfile = await db.query.profilesTable.findFirst({
    where: eq(profilesTable.clerkUserId, userId),
    columns: { id: true, email: true },
  });

  let insertEmail = verifiedClerkEmail;
  if (!insertEmail) {
    if (!existingProfile && process.env.CLERK_SECRET_KEY) {
      return res.status(400).json({ error: "Verify your email address before syncing your profile." });
    }
    if (!isValidEmailFormat(email)) {
      return res.status(400).json({ error: "Missing required fields" });
    }
    insertEmail = email.trim();
  }

  const [profile] = await db
    .insert(profilesTable)
    .values({
      id: randomUUID(),
      clerkUserId: userId,
      email: insertEmail,
      phone: verifiedPhone,
      fullName: initialName,
      avatarUrl: avatarCheck.value ?? null,
      role: "user",
    })
    .onConflictDoUpdate({
      target: profilesTable.clerkUserId,
      set: {
        // Only update an existing profile's email when verified directly from Clerk.
        ...(verifiedClerkEmail
          ? { email: verifiedClerkEmail }
          : { email: sql`coalesce(nullif(btrim(${profilesTable.email}), ''), excluded.email)` }),
        ...(avatarCheck.value !== undefined ? { avatarUrl: avatarCheck.value } : {}),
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
    needsPhone: enrolled(profile) && !accountPhone(profile.phone),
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
