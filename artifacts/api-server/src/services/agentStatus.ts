import { commissionRateError } from "./commissions/rates";
import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { agentsTable, agentWalletsTable, db, profilesTable, walletApprovalsTable } from "@workspace/db";

// Both admin activation routes must give the owner the same portal and wallet.
export async function changeAgentStatus(id: string, status: typeof agentsTable.$inferSelect.status, rate?: number) {
  return db.transaction(async tx => {
    const [current] = await tx.select().from(agentsTable).where(eq(agentsTable.id, id)).for("update");
    if (!current) return { error: "Agent not found", code: 404 } as const;
    if (rate !== undefined) {
      const error = commissionRateError(current.commissionType, rate);
      if (error) return { error, code: 400 } as const;
    }
    if (status === "active") {
      const [owner] = await tx.select().from(profilesTable).where(eq(profilesTable.id, current.userId)).for("update");
      if (!owner || owner.accountStatus !== "active" || !["user", "agent"].includes(owner.role)) {
        return { error: "Activation requires an active customer or agent account.", code: 409 } as const;
      }
      if (owner.role === "user") await tx.update(profilesTable).set({ role: "agent", updatedAt: new Date() })
        .where(eq(profilesTable.id, owner.id));
      await tx.insert(agentWalletsTable).values({ id: randomUUID(), agentId: id, balance: "0" }).onConflictDoNothing();
    } else {
      await tx.update(walletApprovalsTable).set({ revokedAt: new Date() }).where(and(
        eq(walletApprovalsTable.agentId, id), isNull(walletApprovalsTable.revokedAt), isNull(walletApprovalsTable.spentAt),
      ));
    }
    const [agent] = await tx.update(agentsTable).set({ status, commissionRate: rate?.toString(), updatedAt: new Date() })
      .where(eq(agentsTable.id, id)).returning();
    return { agent, previous: current } as const;
  });
}
