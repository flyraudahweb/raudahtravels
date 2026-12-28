import { it, expect, vi } from "vitest";
import { resolveTravelFile } from "../src/services/channels/travelDocuments";
import { resolveHoldRecipients } from "../src/services/payments/packageHolds";
vi.mock("@workspace/db", () => import("@workspace/db/schema"));
vi.mock("../src/services/payments/packageHolds", () => ({
  resolveHoldRecipients: vi.fn(),
}));
vi.mock("../src/lib/bookingAccess", () => ({
  hasStaffGrant: async () => true,
}));
const request = {
  id: "file",
  staffId: "staff",
  kind: "visa" as const,
  version: "2028-01-01T00:00:00.000Z",
};
async function resolve({
  chat = {},
  booking = {},
  visa = {},
  recent = true,
  snapshot = {},
  channel = "whatsapp" as "whatsapp" | "telegram",
} = {}) {
  vi.mocked(resolveHoldRecipients).mockResolvedValue([
    {
      channel,
      channelUserId: "12345",
      sessionId: "s",
      isOperator: false,
      ...chat,
    },
  ]);
  const staff = { role: "staff", accountStatus: "active" };
  const owner = { role: "user", accountStatus: "active", id: "owner" };
  const db = {
    query: {
      profilesTable: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce(staff)
          .mockResolvedValueOnce(owner),
      },
      bookingsTable: {
        findFirst: async () => ({
          status: "confirmed",
          amountPaid: "100",
          totalPrice: "100",
          userId: "owner",
          aiSessionId: "s",
          ...booking,
        }),
      },
      visaApplicationsTable: {
        findFirst: async () => ({
          status: "approved",
          updatedAt: new Date(request.version),
          visaDocumentUrl: "/api/files/documents/visa-abc.pdf",
          ...visa,
        }),
      },
      aiRegistrationSubmissionsTable: { findFirst: async () => ({ snapshot }) },
    },
    execute: async () => ({ rows: recent ? [{}] : [] }),
  };
  return resolveTravelFile(db as any, channel, request);
}
it("allows an approved self-service chat or a verified private customer link", async () => {
  expect(await resolve()).toBeTruthy();
  expect(
    await resolve({
      channel: "telegram",
      recent: false,
      chat: { binding: "owner", sessionId: null },
    }),
  ).toBeTruthy();
});
it("refuses unverified and operator delivery, expired windows, stale files and unpaid reservations", async () => {
  for (const options of [
    { recent: false },
    { snapshot: { actorRole: "agent" } },
    { chat: { isOperator: true } },
    { chat: { isOperator: undefined } },
    { chat: { binding: "another" } },
    { chat: { channelUserId: "-1001" } },
    { chat: { sessionId: "another" } },
    { booking: { amountPaid: "90" } },
    { booking: { status: "cancelled" } },
    { booking: { isArchived: true } },
    { visa: { status: "processing" } },
    { visa: { updatedAt: new Date(0) } },
    { visa: { visaDocumentUrl: "https://example.com/file.pdf" } },
  ])
    expect(await resolve(options)).toBeNull();
});
