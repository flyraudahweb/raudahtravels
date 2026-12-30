// @vitest-environment jsdom
import { act, createElement as h, lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const profile = { id: "test", clerkUserId: "customer", role: "user", fullName: "Amina Bello", accountStatus: "active" };
const currentProfile = vi.fn();
const summary = vi.fn();
const save = vi.fn();
const upload = vi.fn();
const submitFile = vi.fn();
const records = vi.fn();
vi.mock("@/lib/upload", () => ({ uploadFile: (...args: unknown[]) => upload(...args) }));

vi.mock("@/App", () => ({ basePath: "" }));
vi.mock("@clerk/react", () => ({
  useUser: () => ({ isLoaded: true, isSignedIn: true, user: { id: "customer" } }),
  useClerk: () => ({ signOut: vi.fn() }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({}),
  useQuery: () => ({ data: { updates: [] } }),
}));
vi.mock("@workspace/api-client-react", () => ({
  getGetProfileQueryKey: () => ["profile"],
  useGetProfile: () => currentProfile(),
  useUpdateProfile: () => ({ mutate: save }),
  useListDocuments: () => ({ data: { documents: [] } }),
  getListDocumentsQueryKey: () => ["documents"],
  useCreateDocument: () => ({ mutate: submitFile }),
  useListPayments: () => records(),
  getListPaymentsQueryKey: () => ["payments"],
  useListBookings: () => records(),
  getListBookingsQueryKey: () => ["bookings"],
  getListNotificationsQueryKey: () => ["notifications"],
  useListNotifications: () => ({ data: { unreadCount: 1 } }),
  getGetDashboardSummaryQueryKey: () => ["summary"],
  useGetDashboardSummary: () => summary(),
}));

import UserDashboard from "../../raudah-travels/src/pages/dashboard/UserDashboard";
import RouteErrorBoundary from "../../raudah-travels/src/components/RouteErrorBoundary";
import AccountGate, { AuthEntry } from "../../raudah-travels/src/components/AccountGate";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  currentProfile.mockReturnValue({ data: profile });
  summary.mockReturnValue({ data: { upcomingDepartures: [], recentPayments: [], unreadNotifications: 1 } });
  window.history.replaceState({}, "", "/dashboard");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([["user", "/dashboard"], ["agent", "/agent"], ["staff", "/admin"], ["admin", "/admin"]])(
  "recovers from revisiting the sign-in challenge as %s", async (role, destination) => {
    window.history.replaceState({}, "", "/sign-in/factor-one");
    currentProfile.mockReturnValue({ data: { ...profile, role } });
    await act(async () => root.render(h(AuthEntry, { children: "Sign in form" })));
    expect(location.pathname).toBe(destination);
    expect(container.textContent).not.toContain("Sign in form");
  }
);

async function openDashboard(path = "/dashboard") {
  window.history.replaceState({}, "", path);
  await act(async () => root.render(h(AccountGate, { portal: "/dashboard", component: UserDashboard })));
}

it("renders a signed-in pilgrim's dashboard before their first booking", async () => {
  await openDashboard();
  expect(container.querySelector("h1")?.textContent).toContain("Amina Bello");
  expect(container.textContent).toContain("No payments yet");
  expect(container.textContent).toContain("No upcoming trips");
});

it.each([
  { isError: true, error: { status: 503 } },
  { data: { ...profile, role: "moderator" } },
  { data: { ...profile, accountStatus: "blocked" } },
  { data: { ...profile, clerkUserId: "another-account" } },
])("does not mount or redirect to another portal for an unavailable profile %#", async result => {
  currentProfile.mockReturnValue(result);
  await openDashboard();
  expect(location.pathname).toBe("/dashboard");
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Try again");
  expect(summary).not.toHaveBeenCalled();
});

it("offers recovery for stalled sign-in and can still finish when a profile arrives", async () => {
  vi.useFakeTimers();
  currentProfile.mockReturnValue({ isPending: true });
  await openDashboard();
  await act(async () => vi.advanceTimersByTime(15_000));
  expect(container.textContent).toContain("Try again");
  currentProfile.mockReturnValue({ data: profile });
  await openDashboard();
  expect(container.textContent).toContain("Amina Bello");
});

it.each([["admin", "/admin"], ["super_admin", "/admin"], ["staff", "/admin"], ["agent", "/agent"]])(
  "sends %s to the right portal", async (role, destination) => {
    currentProfile.mockReturnValue({ data: { ...profile, role } });
    await openDashboard();
    expect(location.pathname).toBe(destination);
    expect(summary).not.toHaveBeenCalled();
  },
);

it("returns an unknown dashboard path to the overview", async () => {
  await openDashboard("/dashboard/outdated-link");
  expect(location.pathname).toBe("/dashboard");
  expect(container.textContent).toContain("Amina Bello");
});

it("offers retry instead of reporting no payments after a failed summary request", async () => {
  const refetch = vi.fn();
  summary.mockReturnValue({ isError: true, refetch });
  await openDashboard();
  expect(container.textContent).not.toContain("No payments yet");
  container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click();
  expect(refetch).toHaveBeenCalledOnce();
});

it.each([["bookings", "No bookings yet"], ["payments", "No payments recorded"]])(
  "distinguishes failed, offline, malformed and empty %s responses", async (page, empty) => {
    const refetch = vi.fn();
    for (const result of [{ isError: true }, { isPaused: true }, { data: "<html>error</html>" }]) {
      records.mockReturnValue({ ...result, refetch });
      await openDashboard("/dashboard/" + page);
      expect(container.textContent).not.toContain(empty);
      container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click();
    }
    expect(refetch).toHaveBeenCalledTimes(3);
    records.mockReturnValue({ data: { [page]: [] } });
    await openDashboard("/dashboard/" + page);
    expect(container.textContent).toContain(empty);
  },
);

it("keeps the latest document selection when the previous file finishes last", async () => {
  await openDashboard("/dashboard/documents");
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="button-upload-document"]')!.click());
  const input = document.querySelector<HTMLInputElement>("#fileUpload")!;
  const select = async (name: string) => {
    Object.defineProperty(input, "files", { value: [new File(["test"], name)], configurable: true });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  };
  let resolveFirst!: (value: string) => void;
  upload.mockReturnValueOnce(new Promise<string>(resolve => { resolveFirst = resolve; }));
  upload.mockResolvedValueOnce("/second");
  await select("first.pdf");
  await select("second.pdf");
  expect(upload.mock.calls.map(([, folder]) => folder)).toEqual(["passports", "passports"]);
  await act(async () => resolveFirst("/first"));
  expect(document.body.textContent).toContain("second.pdf");
  await act(async () => {
    input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(submitFile.mock.calls[0][0].data).toMatchObject({ url: "/second", fileName: "second.pdf" });
});

it("preserves edits across a profile refresh and only sends changed fields", async () => {
  await openDashboard("/dashboard/profile");
  const input = container.querySelector<HTMLInputElement>("#fullName")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "  New Name ");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  currentProfile.mockReturnValue({ data: { ...profile, phone: "1234" } });
  await openDashboard("/dashboard/profile");
  expect(input.value).toBe("  New Name ");
  expect(container.querySelector<HTMLInputElement>("#phone")!.value).toBe("1234");
  await act(async () => container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  expect(save.mock.calls[0][0]).toEqual({ data: { fullName: "New Name" } });
});

it("recovers once from an outdated dashboard import and offers manual retry if it still fails", async () => {
  const reload = vi.fn();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", Object.create(window, { location: { value: { reload } } }));
  const container = document.createElement("div");
  const root = createRoot(container, { onCaughtError: () => {} });
  try {
    for (const attempt of [1, 2]) {
      const Dashboard = lazy(async () => {
        throw new TypeError("Failed to fetch dynamically imported module: /assets/UserDashboard-old.js");
      });
      await act(async () => root.render(
        h(RouteErrorBoundary, { key: attempt, children: h(Suspense, { fallback: "Loading" }, h(Dashboard)) }),
      ));
      expect(reload).toHaveBeenCalledTimes(1);
    }
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Reload page");
    container.querySelector("button")!.click();
    expect(reload).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    sessionStorage.clear();
  }
});
