// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { checkRoom, matchesSearch, roomGuidance, type GroundRecord } from "../../raudah-travels/src/lib/groundStaff";
import AdminGroundStaff from "../../raudah-travels/src/pages/admin/AdminGroundStaff";

vi.mock("@clerk/react", () => ({ useUser: () => ({ user: { id: "ground-staff" } }) }));

const base: GroundRecord = {
  id: "1", name: "Guest One", tag: 320, reference: "RDH-101", count: 1, kind: "adult",
  packageId: "pkg", packageName: "Umrah", category: "standard", type: "umrah",
  departure: "2027-01-05", returnDate: "2027-01-16", room: "Quad", addons: [], request: "",
  city: "Kano", route: null, airline: null, lead: null,
};
const upgraded = { ...base, addons: [{ id: "two_person_room", name: "Room upgrade", category: "accommodation" }] };

it("never lets a default Quad override an upgrade or widen a single room", () => {
  const rule = roomGuidance(upgraded);
  expect(rule).toMatchObject({ maximum: 2, attention: true, hasRequests: true });
  expect(checkRoom(rule, 4, false)).toContain("Stop");
  expect(roomGuidance({ ...upgraded, room: "single" }).maximum).toBe(1);
  expect(checkRoom(roomGuidance({ ...base, room: "Double" }), 3, true)).toContain("Stop");
  expect(checkRoom(roomGuidance(base), 4, true)).toContain("Within");
});

it("flags luxury, premium, dependants, missing room details and written exceptions for review", () => {
  for (const row of [
    { ...base, packageName: "Luxury Ramadan" }, { ...base, category: "premium" },
    { ...base, room: "Sharing" }, { ...base, room: null }, { ...base, kind: "infant", lead: upgraded },
  ]) {
    const rule = roomGuidance(row);
    expect(checkRoom(rule, 4, true)).toContain("Do not mix");
    expect(checkRoom(rule, 1, false)).toContain("Hold");
  }
  expect(checkRoom(roomGuidance({ ...base, request: "Private room" }), 4, true)).toContain("Do not mix");
  expect(checkRoom(roomGuidance({ ...base, request: "Ground floor" }), 4, true)).toContain("Hold");
  expect(roomGuidance({ ...base, type: "visa_only" }).hasRoom).toBe(false);
  expect(matchesSearch({ ...base, lead: upgraded }, "RDH-101 upgrade")).toBe(true);
  expect(matchesSearch(base, "#320 guest")).toBe(true);
});

it("surfaces requests, filters by transport and hides stale data when access is revoked", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const get = vi.fn().mockResolvedValueOnce(Response.json([
    upgraded, { ...base, name: "Guest Two", id: "2", request: "Wheelchair",
      addons: [{ id: "vip_transport", name: "VIP Transport", category: "transport" }] },
  ])).mockResolvedValueOnce(new Response("", { status: 403 }));
  vi.stubGlobal("fetch", get);
  const container = document.createElement("div");
  const root = createRoot(container);
  const client = new QueryClient();
  const button = (label: string) => [...container.querySelectorAll("button")].find(item => item.textContent?.includes(label))!;
  async function see(text: string) {
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).toContain(text);
    });
  }
  try {
    await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(AdminGroundStaff))));
    await see("Double · 2 max");
    expect(container.textContent).toContain("Wheelchair");
    await act(async () => button("Transport").click());
    expect(container.textContent).toContain("VIP Transport");
    expect(container.textContent).not.toContain("Guest One");
    await act(async () => button("Refresh").click());
    await see("Ask your administrator");
    expect(container.textContent).not.toContain("Guest Two");
  } finally {
    await act(async () => root.unmount());
    client.clear();
    vi.unstubAllGlobals();
  }
});
