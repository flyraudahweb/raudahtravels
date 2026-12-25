// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import WalletApprovals from "../../raudah-travels/src/components/booking/WalletApprovals";
import { deskDraft } from "../../raudah-travels/src/lib/deskDraft";
import AdminBookPilgrim from "../../raudah-travels/src/pages/admin/AdminBookPilgrim";
import AgentClients from "../../raudah-travels/src/pages/agent/AgentClients";
import AgentPicker from "../../raudah-travels/src/components/booking/AgentPicker";
import { fetchAgentWallet } from "../../raudah-travels/src/lib/agent-wallet";
import { batchDetailsIssue, childPricing, detectPilgrimType, registrationDepartureCity } from "../../raudah-travels/src/lib/package-registration";

vi.mock("wouter", () => ({
  useSearch: () => "?packageId=package1",
  Link: ({ children }: any) => children,
}));
vi.mock("@/components/PassportScanner", () => ({ default: () => null }));
vi.mock("@/components/BatchPassportUpload", () => ({
  default: ({ onBatchReady, formConfig, initialPilgrims }: any) => h("button", {
    onClick: () => {
      for (const field of fields) expect(formConfig(field)).toEqual({ visible: false, required: false });
      onBatchReady(initialPilgrims.length ? initialPilgrims : ["a", "b"].map(id => ({
        id, packageDateId: id, firstName: "Test", lastName: id, dateOfBirth: "1990-01-01",
        passportNumber: "TEST" + id, phone: "8000000000", nationality: "Nigerian", gender: "male",
      })));
    },
  }, initialPilgrims.length ? "Resume " + initialPilgrims.length + " scans" : "Finish scans"),
}));
vi.mock("@/lib/upload", () => ({ uploadScannedImage: async (value: string) => value }));
vi.mock("@/lib/package-payment", () => ({ openAgentPackagePayment: async () => false }));

const schedule = [
  { id: "a", outbound: "2099-01-02", outboundRoute: "KANO-JEDDAH" },
  { id: "b", outbound: "2099-01-03", outboundRoute: "LAGOS - MEDINA" },
];
const fields = ["passportExpiry", "passportIssuingAuthority", "civility", "placeOfBirth",
  "ethnicGroup", "levelOfStudy", "underCover", "observation", "roomPreference", "occupation"];
const omitted = /Profession|Occupation|Civility|Place of Birth|Ethnic Group|Level of Study|Under Cover|Observation|Issuing Authority|Expiration Date|Expiry Date|Room Preference|Bank Transfer|Cash|Mark as verified/i;
let root: Root, client: QueryClient;
const request = vi.fn();
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", request.mockReset());
  client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  client.setQueryData(["admin-booking-form-fields", "public"], {
    fields: fields.map(fieldName => ({ fieldName, enabled: true, required: true })),
  });
  client.setQueryData(["app-config"], { paystackEnabled: true });
  const pkg = { id: "package1", name: "Test package", type: "umrah", price: 100000, maxCapacity: 20, currentBookings: 0 };
  client.setQueryData(["packages-for-booking"], { packages: [{ ...pkg, packageDates: schedule }] });
  client.setQueryData(["packages-active"], { packages: [pkg] });
  client.setQueryData(["agent-wallet"], { balance: 200000 });
  client.setQueryData(["agent-clients", 1, "", "all"], { clients: [], total: 0 });
  client.setQueryData(["agent-package-discounts"], { discounts: [] });
  client.setQueryData(["public-settings"], {});
  client.setQueryData(["admin-agents-list"], { agents: [] });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  deskDraft.clear();
  localStorage.clear();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const click = async (label: string) => {
  const button = Array.from(document.querySelectorAll("button")).find(b => b.textContent?.trim() === label);
  expect(button, label).toBeDefined();
  expect(button!.disabled, label).toBe(false);
  await act(async () => button!.click());
};
const render = async (child: ReturnType<typeof h>) => {
  await act(async () => root.render(h(QueryClientProvider, { client }, child)));
};

it("rejects wallet errors and malformed responses before they reach the shared cache", async () => {
  request.mockResolvedValueOnce(Response.json({ error: "Denied" }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({ balance: 0, transactions: [] }));
  await expect(fetchAgentWallet()).rejects.toThrow("Wallet unavailable");
  await expect(fetchAgentWallet()).rejects.toThrow("Wallet unavailable");
  await expect(fetchAgentWallet()).resolves.toMatchObject({ balance: 0 });
});

it("points staff and agents to the incomplete traveller before submitting a batch", () => {
  const required = (name: string) => ({ visible: true, required: name === "phone" });
  const first = { firstName: "Test", lastName: "Person", phone: "1234" };
  expect(batchDetailsIssue([first, { ...first, phone: "  " }], required)).toEqual({ index: 1, message: "Complete Phone Number" });
  expect(batchDetailsIssue([first, { ...first, dateOfBirth: "2099-01-01" }], required)?.index).toBe(1);
  expect(batchDetailsIssue([first], required)).toBeUndefined();
});

it("handles both legacy and current child pricing settings", () => {
  const fees = { childPrice: 0, infantPrice: 15000 };
  expect(childPricing(fees)).toEqual(fees);
  expect(childPricing(JSON.stringify(fees))).toEqual(fees);
});

it("expires desk drafts, isolates accounts and clears scans on page hide", () => {
  vi.useFakeTimers();
  try {
    const key = "admin_pilgrim_draft:desk";
    deskDraft.setItem(key, "sample-scan");
    expect(deskDraft.getItem("admin_pilgrim_draft:other")).toBeNull();
    expect(localStorage.getItem(key)).toBeNull();
    expect(sessionStorage.getItem(key)).toBeNull();
    vi.advanceTimersByTime(15 * 60 * 1000);
    expect(deskDraft.getItem(key)).toBeNull();
    deskDraft.setItem(key, "sample-scan");
    window.dispatchEvent(new Event("pagehide"));
    expect(deskDraft.getItem(key)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("resumes a family draft with the same parent and child registration IDs", async () => {
  const parent = crypto.randomUUID(), child = crypto.randomUUID();
  const draft = JSON.stringify({
    registrationId: parent, step: 5, packageId: "package1", packageDateId: "a",
    pilgrim: { firstName: "Test", lastName: "Person", phone: "8000000000" },
    childEntries: [{ id: child, type: "child", firstName: "Test", lastName: "Child", dateOfBirth: new Date(Date.now() - 4 * 365 * 86400000).toISOString().slice(0, 10) }],
  });
  request.mockImplementation(async (_url, opts) => {
    const { registrationId } = JSON.parse(opts.body);
    return Response.json({ reference: "PILGRIM-REF", booking: { id: registrationId } });
  });
  for (const key of ["before", "restored"]) {
    deskDraft.setItem("admin_pilgrim_draft:desk", draft);
    await render(h(AdminBookPilgrim, { key, staffId: "desk", canApproveCommission: false, canTakePayment: false }));
    await click("Create Booking");
  }
  const calls = request.mock.calls.filter(([url]) => url === "/api/admin/book-pilgrim").map(([, options]) => JSON.parse(options.body));
  expect(calls.map(body => body.registrationId)).toEqual([parent, child, parent, child]);
  for (const row of [calls[1], calls[3]]) expect(row).toMatchObject({ batchId: parent, parentBookingId: parent });
});

it("prevents incomplete children from creating a partial family booking", async () => {
  deskDraft.setItem("admin_pilgrim_draft:desk", JSON.stringify({
    step: 5, packageId: "package1", packageDateId: "a",
    childEntries: [{ id: crypto.randomUUID(), firstName: "Test", lastName: "Child", type: "child", dateOfBirth: "1990-01-01" }],
  }));
  await render(h(AdminBookPilgrim, { staffId: "desk", canApproveCommission: false, canTakePayment: false }));
  await click("Create Booking");
  expect(document.body.textContent).toContain("Travelling with Children?");
  expect(request.mock.calls.some(([url]) => url === "/api/admin/book-pilgrim")).toBe(false);
});

it("retries a partial family with stable booking IDs and withholds online checkout until complete", async () => {
  const parent = crypto.randomUUID(), child = crypto.randomUUID();
  deskDraft.setItem("admin_pilgrim_draft:desk", JSON.stringify({
    step: 5, registrationId: parent, packageId: "package1", packageDateId: "a",
    pilgrim: { firstName: "Test", lastName: "Person" },
    childEntries: [{ id: child, firstName: "Test", lastName: "Child", type: "child", dateOfBirth: new Date(Date.now() - 4 * 365 * 86400000).toISOString().slice(0, 10) }],
  }));
  let failed = false;
  request.mockImplementation(async (url, opts) => {
    if (url !== "/api/admin/book-pilgrim") return Response.json({ verified: true });
    const id = JSON.parse(opts.body).registrationId;
    if (id === child && !failed) {
      failed = true;
      return Response.json({ error: "Temporary problem" }, { status: 503 });
    }
    return Response.json({ reference: "REF", booking: { id } });
  });
  await render(h(AdminBookPilgrim, { staffId: "desk", canApproveCommission: false, canTakePayment: true }));
  await click("Create Booking");
  expect(document.body.textContent).not.toContain("Pay Online");
  expect(request.mock.calls.some(([url]) => url.includes("paystack"))).toBe(false);
  expect(localStorage.getItem("admin_pilgrim_draft:desk")).toBeNull();
  expect(deskDraft.getItem("admin_pilgrim_draft:desk")).not.toBeNull();
  await click("Retry family registration");
  expect(deskDraft.getItem("admin_pilgrim_draft:desk")).toBeNull();
  expect(request.mock.calls.filter(([url]) => url === "/api/admin/book-pilgrim").map(([, opts]) => JSON.parse(opts.body).registrationId)).toEqual([parent, child, parent, child]);
  expect(request.mock.calls.filter(([url]) => url.includes("paystack"))).toHaveLength(1);
});

it("classifies ages on the exact second and twelfth birthdays", () => {
  const day = "2026-06-01";
  expect(detectPilgrimType("2024-06-02", day)).toBe("infant");
  expect(detectPilgrimType("2024-06-01", day)).toBe("child");
  expect(detectPilgrimType("2014-06-02", day)).toBe("child");
  expect(detectPilgrimType("2014-06-01", day)).toBe("adult");
});

it("uses the individual flight in a batch and ignores a stale contact city", () => {
  expect(registrationDepartureCity(schedule, "b", "KANO")).toBe("LAGOS");
  expect(registrationDepartureCity(schedule, "missing", "KANO")).toBeUndefined();
  expect(registrationDepartureCity([], undefined, "Abuja")).toBe("Abuja");
});

const registration = {
  bookingId: "saved", name: "Test Pilgrim", business: "Agency", staff: "Desk", reference: "PILGRIM-REF",
  packageName: "Test package", amount: 100000, snapshot: "version1", approvalId: null, expiresAt: null,
};

it("requires a fresh agent review after edits, allows 24 hours and revokes without charging", async () => {
  const key = ["wallet-approvals", true];
  const item = { ...registration, snapshot: "version2" };
  client.setQueryData(key, [registration]);
  request.mockImplementation(async (_url, opts) => opts.method
    ? Response.json({ id: "approval" }) : Response.json({ items: [{ ...item, approvalId: "approval" }] }));
  await render(h(WalletApprovals, { owner: true }));
  await click("Review");
  await act(async () => { client.setQueryData(key, [item]); });
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(document.querySelector("select")).toBeNull();
  });
  expect(request).not.toHaveBeenCalled();
  await click("Review");
  const select = document.querySelector("select")!;
  await act(async () => {
    select.value = "1440";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const confirm = document.querySelector("article button") as HTMLButtonElement;
  expect(confirm.textContent).toContain("Approve");
  await act(async () => confirm.click());
  expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({ bookingId: "saved", snapshot: "version2", minutes: 1440 });
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(document.body.textContent).toContain("Revoke");
  });
  await click("Revoke");
  await click("Confirm revocation");
  const posts = request.mock.calls.filter(([, opts]) => opts.method === "POST");
  expect(posts.map(([url]) => url)).toEqual(Array(2).fill("/api/payments/wallet/approvals"));
  expect(JSON.parse(posts[1][1].body)).toEqual({ bookingId: "saved", revokeId: "approval" });
});

it("pages through agents and searches across pages with keyboard selection", async () => {
  const agents = Array.from({ length: 14 }, (_, index) => ({
    id: String(index), businessName: "Agency " + index, agentCode: "RD-" + index,
    phone: index === 0 ? "+234 803 123 4567" : "080 123 45" + index, status: "active", commissionType: "fixed", commissionRate: 50000,
  }));
  const onSelect = vi.fn();
  await render(h(AgentPicker, { agents, value: "", onSelect }));
  await click("Next");
  expect(document.body.textContent).toContain("2 of 3");
  await click("Next");
  expect(document.body.textContent).toContain("Agency 13");
  await click("Prev");
  const input = document.querySelector<HTMLInputElement>('input[type="search"]')!;
  const search = async (query: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
    await act(async () => { input.dispatchEvent(new Event("input", { bubbles: true })); });
  };
  await search("unknown");
  expect(document.body.textContent).toContain("No matching agents");
  await search("rd13");
  expect(document.body.textContent).toContain("Agency 13");
  await search("08031234567");
  expect(document.body.textContent).toContain("Agency 0");
  await search("...");
  expect(document.body.textContent).toContain("No matching agents");
  await search("agency");
  expect(document.body.textContent).toContain("1 of 3");
  for (let n = 0; n < 2; n++) document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  await act(async () => (document.activeElement as HTMLElement).click());
  expect(onSelect).toHaveBeenCalledWith("1");
});

it.each([[true, true], [false, true], [true, false], [false, false]])("separates payment access %s from commission authority %s", async (canTakePayment, canApproveCommission) => {
  client.setQueryData(["admin-agents-list"], { agents: [
    { id: "a", businessName: "Alpha", agentCode: "A1", status: "active", commissionType: "fixed", commissionRate: "100000" },
    { id: "b", businessName: "Bravo", status: "active", commissionType: "percentage", commissionRate: "5" },
    { id: "c", businessName: "Charlie", status: "inactive" },
  ] });
  await render(h(AdminBookPilgrim, { canTakePayment, canApproveCommission, staffId: "desk" }));
  expect(document.querySelector('[aria-label="Search agents"]')).toBeNull();
  const add = Array.from(document.querySelectorAll("button")).find(b => b.textContent?.includes("Add agent"))!;
  await act(async () => add.click());
  const next = () => Array.from(document.querySelectorAll("button")).find(b => b.textContent?.trim() === "Continue")!;
  expect(next().disabled).toBe(true);
  const results = document.querySelector('[aria-label="Search agents"]')!.parentElement!.nextElementSibling!;
  expect(results.textContent).not.toMatch(/Charlie|Commission|100000/);
  await act(async () => results.querySelector("button")!.click());
  expect(document.body.textContent).toContain("₦100,000");
  const wallet = () => Array.from(document.querySelectorAll("label")).find(label => label.textContent?.includes("Request agent wallet approval"))?.querySelector("input");
  expect(!!wallet()).toBe(canTakePayment);
  if (canTakePayment) await act(async () => wallet()!.click());
  if (!canApproveCommission) {
    expect(document.body.textContent).not.toContain("Edit commission");
    expect(document.querySelector("#agent-commission")).toBeNull();
    return;
  }
  await click("Edit commission");
  const amount = document.querySelector<HTMLInputElement>("#agent-commission")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(amount, "-10");
    amount.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(next().disabled).toBe(true);
  expect(document.body.textContent).toContain("valid commission amount and approval reason");
  await click("Change");
  expect(next().disabled).toBe(true);
  await click("Bravo");
  expect(next().disabled).toBe(false);
  expect(document.body.textContent).toContain("5%");
  expect(document.querySelector("#agent-commission")).toBeNull();
  expect(wallet()?.checked).toBeFalsy();
  await click("Remove agent");
  expect(document.querySelector('[aria-label="Search agents"]')).toBeNull();
});

it("blocks a withdrawn agent in a saved draft until staff review the assignment", async () => {
  deskDraft.setItem("admin_pilgrim_draft:desk", JSON.stringify({
    step: 5, packageId: "package1", packageDateId: "a", selectedAgentId: "inactive", waitForAgent: true,
    customCommission: "15000",
  }));
  await render(h(AdminBookPilgrim, { staffId: "desk", canApproveCommission: false, canTakePayment: true }));
  expect(document.body.textContent).toContain("This agent is unavailable");
  expect(Array.from(document.querySelectorAll("button")).find(b => b.textContent?.includes("Create Booking"))?.disabled).toBe(true);
  await click("Review agent");
  await click("Remove agent");
  expect(JSON.parse(deskDraft.getItem("admin_pilgrim_draft:desk")!)).toMatchObject({
    selectedAgentId: "", waitForAgent: false, customCommission: "",
  });
});

it("waits for an agent and charges only the reviewed booking on staff confirmation", async () => {
  client.setQueryData(["admin-agents-list"], { agents: [{ id: "agency", status: "active", businessName: "Test agency" }] });
  deskDraft.setItem("admin_pilgrim_draft:desk", JSON.stringify({
    step: 5, packageId: "package1", packageDateId: "a", selectedAgentId: "agency", waitForAgent: true,
    pilgrim: { firstName: "Test", lastName: "Pilgrim", phone: "8000000000" },
  }));
  client.setQueryData(["wallet-approvals", false], [
    { ...registration, approvalId: "authorized" },
    { ...registration, name: "Other Pilgrim", bookingId: "other", approvalId: "other-approval" },
  ]);
  request.mockImplementation(async url => url === "/api/admin/book-pilgrim"
    ? Response.json({ reference: "PILGRIM-REF", booking: { id: "saved" } })
    : url === "/api/payments/admin-record" ? Response.json({ payment: { status: "verified" } }) : Response.json({ items: [] }));
  await render(h(AdminBookPilgrim, { staffId: "desk", canApproveCommission: false, canTakePayment: true }));
  await click("Create Booking");
  expect(document.body.textContent).not.toContain("Other Pilgrim");
  const submitted = request.mock.calls.find(([url]) => url === "/api/admin/book-pilgrim")!;
  expect(JSON.parse(submitted[1].body)).toMatchObject({ requestWalletApproval: true, registrationId: expect.any(String) });
  await click("Charge wallet");
  expect(request.mock.calls.some(([url]) => url.startsWith("/api/payments/"))).toBe(false);
  const pay = document.querySelector("article button") as HTMLButtonElement;
  expect(pay.textContent).toContain("Pay");
  await act(async () => pay.click());
  expect(document.body.textContent).toContain("Payment verified");
  const charges = request.mock.calls.filter(([url]) => url === "/api/payments/admin-record");
  expect(charges).toHaveLength(1);
  expect(JSON.parse(charges[0][1].body)).toEqual({ method: "approved_wallet", checkoutId: "authorized", bookingId: "saved", amount: 100000 });
  expect(request.mock.calls.some(([url]) => url.includes("paystack"))).toBe(false);
  await click("Register Another for this Package");
  expect(JSON.parse(deskDraft.getItem("admin_pilgrim_draft:desk")!)).toMatchObject({
    step: 1, selectedAgentId: "", waitForAgent: false, customCommission: "",
  });
});

it.each([true, false])("saves staff registrations without crediting an old cash draft (payment access %s)", async canTakePayment => {
  deskDraft.setItem("admin_pilgrim_draft:desk", JSON.stringify({
    step: 2, packageId: "package1", packageDateId: "a",
    pilgrim: { firstName: "Test", lastName: "Person", phone: "8000000000", passportExpiry: "2099-10-10" },
    travel: { departureCity: "Lagos" },
    payment: { method: "cash", amountPaid: "100000", markVerified: true, paymentReference: "old" },
  }));
  const resumeTransaction = vi.fn((_code, options) => options.onCancel());
  vi.stubGlobal("PaystackPop", class { resumeTransaction = resumeTransaction; });
  request.mockImplementation(async (url: string) => url === "/api/admin/book-pilgrim"
    ? Response.json({ reference: "PILGRIM-REF", booking: { id: "saved" } })
    : Response.json({ accessCode: "access", reference: "RDH-staff" }));
  await render(h(AdminBookPilgrim, { canTakePayment, staffId: "desk", canApproveCommission: false }));
  for (let step = 2; step <= 4; step++) {
    expect(document.body.textContent).not.toMatch(omitted);
    if (step === 4) expect(document.body.textContent).not.toContain("Departure City");
    await click("Continue");
  }
  expect(document.body.textContent).toContain("Pay Online");
  expect(document.body.textContent).not.toMatch(omitted);
  await click("Create Booking");
  expect(document.body.textContent).toContain("PILGRIM-REF");
  const registration = request.mock.calls.find(([url]) => url === "/api/admin/book-pilgrim")!;
  const body = JSON.parse(registration[1].body);
  expect(body).toMatchObject({ paymentMethod: "paystack", amountPaid: 0, markVerified: false, departureCity: "KANO", passportExpiry: "2099-10-10" });
  expect(body.requestWalletApproval).toBe(false);
  expect(body).not.toHaveProperty("paymentReference");
  expect(resumeTransaction).toHaveBeenCalledTimes(canTakePayment ? 1 : 0);
  if (canTakePayment) await click("Pay Online");
  expect(request.mock.calls.filter(([url]) => url === "/api/admin/book-pilgrim")).toHaveLength(1);
  const attempts = request.mock.calls.filter(([url]) => url === "/api/payments/paystack/initialize");
  expect(attempts).toHaveLength(canTakePayment ? 2 : 0);
  for (const [, options] of attempts) expect(JSON.parse(options.body)).toEqual({ bookingId: "saved" });
});

it("keeps a staff booking available when the popup fails and only marks it paid after verification", async () => {
  deskDraft.setItem("admin_pilgrim_draft:desk", JSON.stringify({
    step: 2, packageId: "package1", packageDateId: "a",
    pilgrim: { firstName: "Test", lastName: "Person", phone: "8000000000", passportExpiry: "2099-10-10" },
    travel: { departureCity: "Lagos" },
  }));
  vi.stubGlobal("PaystackPop", class { resumeTransaction() { throw new Error("Unavailable"); } });
  const url = "https://checkout.paystack.com/desk";
  let paid = false;
  request.mockImplementation(async (path: string) => {
    if (path === "/api/admin/book-pilgrim") return Response.json({ reference: "DESK-REF", booking: { id: "saved" } });
    if (path.endsWith("/initialize")) return Response.json({ accessCode: "access", reference: "RDH-staff", authorizationUrl: url });
    return Response.json({ verified: true, bookingConfirmed: paid,
      balance: { amountPaid: 100000, totalPrice: 100000, status: paid ? "confirmed" : "pending" },
      payment: { id: "payment", bookingId: "saved", amount: 100000, status: "verified", method: "paystack",
        reference: "RDH-staff", createdAt: "2026-01-01T00:00:00Z" } });
  });
  await render(h(AdminBookPilgrim, { canTakePayment: true, staffId: "desk", canApproveCommission: false }));
  for (let step = 2; step <= 4; step++) await click("Continue");
  await click("Create Booking");
  expect(document.querySelector('a[target="_blank"]')?.getAttribute("href")).toBe(url);
  await click("Check payment status");
  expect(document.body.textContent).not.toContain("Payment verified");
  paid = true;
  await click("Check payment status");
  expect(document.body.textContent).toContain("Payment verified");
  expect(request.mock.calls.filter(([path]) => path.endsWith("/initialize"))).toHaveLength(1);
  expect(request.mock.calls.filter(([path]) => path.endsWith("/book-pilgrim"))).toHaveLength(1);
});

it.each(["paystack", "wallet"])("limits agent registration to Pay Online or wallet (%s)", async method => {
  request.mockImplementation(async () => Response.json({ id: "saved", reference: "A1", status: "pending" }));
  await render(h(AgentClients));
  for (let step = 1; step <= 4; step++) {
    expect(document.body.textContent).not.toMatch(omitted);
    if (step === 4) expect(document.body.textContent).not.toContain("Departure City");
    await click("Next Step");
  }
  expect(document.body.textContent).not.toMatch(omitted);
  expect(document.body.textContent).toMatch(/Pay Online.*Wallet/);
  const wallet = Array.from(document.querySelectorAll("button")).find(b => b.textContent?.startsWith("Wallet"))!;
  expect(wallet.getAttribute("aria-pressed")).toBe("false");
  if (method === "wallet") await act(async () => wallet.click());
  await click("Complete Registration");
  const registration = request.mock.calls.find(([url]) => url === "/api/agent/register-client")!;
  const body = JSON.parse(registration[1].body);
  expect(body.paymentMethod).toBe(method);
  expect(body.expectedWalletAmount).toBe(method === "wallet" ? 100000 : undefined);
  expect(body.amountPaid).toBe(method === "wallet" ? undefined : 0);
  expect(body.checkoutId).toBeTruthy();
});

it.each(["staff", "agent"])("registers each %s batch traveller once, without opening checkout mid-batch", async role => {
  const staff = role === "staff";
  const path = staff ? "/api/admin/book-pilgrim" : "/api/agent/register-client";
  request.mockImplementation(async (url, options) => {
    if (url !== path) return Response.json({});
    const id = JSON.parse(options.body).packageDateId;
    return Response.json({ id, booking: { id }, reference: "REF-" + id, status: "pending" });
  });
  if (staff) {
    deskDraft.setItem("admin_pilgrim_draft:desk", JSON.stringify({ packageId: "package1", packageDateId: "a" }));
    await render(h(AdminBookPilgrim, { canTakePayment: true, staffId: "desk", canApproveCommission: false }));
    expect(document.body.textContent).toContain("Kano → Jeddah");
  } else {
    client.setQueryData(["packages-active"], client.getQueryData(["packages-for-booking"]));
    await render(h(AgentClients));
    const flight = Array.from(document.querySelectorAll("fieldset button")).find(b => b.textContent?.includes("Kano → Jeddah"));
    await act(async () => (flight as HTMLButtonElement).click());
  }
  const batch = Array.from(document.querySelectorAll("button")).find(b => b.textContent?.includes("Batch"))!;
  await act(async () => batch.click());
  await click(staff ? "Continue" : "Next Step");
  await click("Finish scans");
  await click("← Back to Passports");
  await click("Resume 2 scans");
  expect(document.body.textContent).not.toMatch(omitted);
  expect(document.body.textContent).not.toContain("Departure City");
  expect(document.body.textContent).toContain("Kano → Jeddah");
  await click("Next →");
  expect(document.body.textContent).toContain("Lagos → Medina");
  await click("Continue to Payment →");
  expect(document.body.textContent).not.toMatch(omitted);
  if (!staff) {
    await click("Wallet");
    await click("← Back to Details");
    await click("Continue to Payment →");
  }
  await click(staff ? "Create 2 Bookings" : "Register 2 Clients");
  expect(document.body.textContent).toContain("REF-b");
  const payloads = request.mock.calls.filter(([url]) => url === path).map(([, options]) => JSON.parse(options.body));
  expect(payloads.map(body => body.paymentMethod)).toEqual([staff ? "paystack" : "wallet", "paystack"]);
  expect(payloads.map(body => body.departureCity)).toEqual(["KANO", "LAGOS"]);
  expect(payloads.map(body => body.packageDateId)).toEqual(["a", "b"]);
  expect(request.mock.calls.some(([url]) => url === "/api/payments/paystack/initialize")).toBe(false);
});
