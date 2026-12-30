// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { checkRoom, matchesSearch, roomGuidance, type GroundRecord } from "../../raudah-travels/src/lib/groundStaff";
import AdminGroundStaff from "../../raudah-travels/src/pages/admin/AdminGroundStaff";

vi.mock("@clerk/react", () => ({ useUser: () => ({ user: { id: "ground-staff" } }) }));

const pending = { version: "v1", done: false, at: null, by: null };
const base: GroundRecord = {
  checks: { visa: pending, ticket: pending, arrival: pending },
  visaStatus: "approved", expiry: null, visaAvailable: true, ticketAvailable: false,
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
  expect(roomGuidance({ ...base, category: "luxury" })).toMatchObject({ separate: true, attention: true });
  expect(roomGuidance({ ...base, lead: upgraded })).toMatchObject({ maximum: 2, upgraded: true });
  expect(roomGuidance({ ...base, lead: { ...base, room: "Single" } }).maximum).toBe(1);
  expect(roomGuidance({ ...base, type: "visa_only" }).hasRoom).toBe(false);
  expect(matchesSearch({ ...base, lead: upgraded }, "RDH-101 upgrade")).toBe(true);
  expect(matchesSearch(base, "#320 guest")).toBe(true);
});

it("keeps the two-person limit on an unsettled upgrade and carries the hold to a dependent", () => {
  const hold = { ...upgraded, upgradeStatus: "review" as const };
  for (const record of [hold, { ...base, kind: "child", lead: hold }]) {
    const rule = roomGuidance(record);
    expect(rule.maximum).toBe(2);
    expect(checkRoom(rule, 2, false)).toContain("verify the room upgrade payment");
    expect(checkRoom(rule, 4, false)).toContain("exceeds");
  }
});

it("records a room conflict separately and submits only the reviewed placement after a correction", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const row = { ...upgraded, packageName: "Luxury", upgradeStatus: "paid" };
  const flagged = { ...row, checks: { ...row.checks, arrival: { ...pending, flagged: true, by: "Desk", version: "next" } } };
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json([row]))
    .mockResolvedValueOnce(Response.json({ success: true }))
    .mockResolvedValueOnce(Response.json([flagged]))
    .mockResolvedValueOnce(Response.json({ success: true }))
    .mockResolvedValueOnce(Response.json([{ ...row, checks: { ...row.checks, arrival: {
      ...pending, done: true, version: "done", room: { people: 2, mixed: false, verified: true },
    } } }]));
  vi.stubGlobal("fetch", fetcher);
  const client = new QueryClient();
  const container = document.createElement("div");
  const root = createRoot(container);
  const button = (label: string) => [...container.querySelectorAll("button")].find(b => b.textContent?.includes(label))!;
  const see = (text: string) => vi.waitFor(async () => {
    await act(async () => {});
    expect(container.textContent).toContain(text);
  });
  try {
    await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(AdminGroundStaff))));
    await see("Paid room upgrade");
    expect(button("Mark as done").disabled).toBe(true);
    await act(async () => button("Flag room conflict").click());
    await see("Room conflict flagged by Desk");
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ version: "v1", task: "arrival", done: false, flag: true });
    await act(async () => button("Review flagged rooms").click());
    const people = container.querySelector<HTMLInputElement>("article input[type=number]")!;
    const mixed = container.querySelector<HTMLSelectElement>("article select")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(people, "2");
      people.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      mixed.value = "no";
      mixed.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(button("Mark as done").disabled).toBe(true);
    await act(async () => container.querySelector<HTMLInputElement>("article input[type=checkbox]")!.click());
    await act(async () => button("Mark as done").click());
    await see("No bookings match");
    expect(JSON.parse(fetcher.mock.calls[3][1].body)).toEqual({
      version: "next", task: "arrival", done: true, room: { people: 2, mixed: false, verified: true },
    });
    await act(async () => button("Clear filters").click());
    await see("Checked occupancy");
  } finally {
    await act(async () => root.unmount());
    client.clear();
    vi.unstubAllGlobals();
  }
});

it("loads a profile only on demand and saves the selected check without completing other tasks", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const row = { ...base, packageName: "December Economy" };
  const get = vi.fn().mockResolvedValueOnce(Response.json([row]))
    .mockResolvedValueOnce(Response.json({ passportNumber: "DEMO-123", hotels: [{ city: "Makkah", hotel: "Example Hotel" }] }))
    .mockResolvedValueOnce(Response.json({ success: true }))
    .mockResolvedValueOnce(Response.json([{ ...row, checks: { ...row.checks, arrival: { ...pending, done: true, version: "v2" } } }]));
  vi.stubGlobal("fetch", get);
  const container = document.createElement("div");
  const root = createRoot(container);
  const client = new QueryClient();
  async function click(label: string) {
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).toContain(label);
    });
    const button = [...container.querySelectorAll("button")].find(item => item.textContent?.includes(label));
    await act(async () => button!.click());
  }
  try {
    await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(AdminGroundStaff))));
    await click("View full pilgrim info");
    expect(get.mock.calls[1][0]).toBe("/api/admin/ground-staff/1");
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).toContain("Example Hotel");
      expect(container.textContent).toContain("DEMO-123");
    });
    await click("Mark as done");
    expect(JSON.parse(get.mock.calls[2][1].body)).toEqual({ task: "arrival", version: "v1", done: true });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(container.textContent).toContain("Reopen");
    });
    await click("Visas");
    expect(container.textContent).toContain("Visa review · Pending");
    expect(container.textContent).not.toContain("DEMO-123");
  } finally {
    await act(async () => root.unmount());
    client.clear();
    vi.unstubAllGlobals();
  }
});

it("surfaces requests, filters by transport and hides stale data when access is revoked", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const get = vi.fn().mockResolvedValueOnce(Response.json([
    upgraded, { ...base, name: "Guest Two", id: "2", request: "Wheelchair", checks: { ...base.checks, arrival: { ...pending, done: true } },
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
    await act(async () => button("Rooms to verify").click());
    expect(container.textContent).not.toContain("Guest Two");
    expect(button("Mark as done").disabled).toBe(true);
    const people = container.querySelector<HTMLInputElement>("article input[type=number]")!;
    const sharing = container.querySelector<HTMLSelectElement>("article select")!;
    async function enter(size: string) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(people, size);
        people.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    await enter("4");
    await act(async () => {
      sharing.value = "no";
      sharing.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.textContent).toContain("exceeds the recorded limit");
    expect(button("Mark as done").disabled).toBe(true);
    await enter("2");
    const confirm = container.querySelector<HTMLInputElement>("article input[type=checkbox]")!;
    await act(async () => confirm.click());
    expect(button("Mark as done").disabled).toBe(false);
    await act(async () => button("Missing tickets").click());
    expect(container.textContent).toContain("Guest Two");
    expect(button("Mark as done").disabled).toBe(true);
    await act(async () => button("Visas").click());
    expect(container.textContent).toContain("Visa review");
    expect(container.querySelector("a")?.getAttribute("href")).toContain("/documents/visa");
    await act(async () => button("Tickets").click());
    expect(container.textContent).toContain("Ticket review");
    expect(button("Mark as done").disabled).toBe(true);
    await act(async () => button("Arrivals").click());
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
