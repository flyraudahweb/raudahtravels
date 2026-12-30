// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  print: vi.fn(),
  signedIn: false,
  error: false,
  loading: false,
  search: "",
  settings: { landing_hero: { slideshowEnabled: true, aircraftEnabled: true }, room_surcharges: {} as Record<string, number> },
  formFields: [] as Array<{ fieldName: string; enabled: boolean; required: boolean }>,
  packages: [] as any[],
  refetch: vi.fn(),
  createBooking: vi.fn(),
  paystackEnabled: true,
  savedBooking: null as any,
  payments: [] as any[],
}));
vi.mock("@/utils/printReceipt", () => ({ printReceipt: state.print }));
vi.mock("wouter", () => ({
  useSearch: () => state.search,
  useLocation: () => ["/dashboard/book/umrah-a", vi.fn()],
  useRoute: () => [true, { id: "umrah-a" }],
  Link: ({ href, children, ...props }: any) =>
    h("a", { href, ...props }, children),
}));
vi.mock("@clerk/react", () => ({
  useUser: () => ({
    isSignedIn: state.signedIn,
    user: state.signedIn ? { id: "customer-a", firstName: "Test", lastName: "Traveller" } : undefined,
  }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: ({ queryKey }: { queryKey: string[] }) => ({
    data: queryKey[0] === "admin-booking-form-fields" ? { fields: state.formFields }
      : queryKey[0] === "app-config" ? { paystackEnabled: state.paystackEnabled }
      : state.settings,
  }),
}));
vi.mock("@workspace/api-client-react", () => ({
  useListPackages: (params: any) => ({
    data: {
      packages: state.packages.filter(
        (p) => !params.type || p.type === params.type,
      ),
    },
    isLoading: state.loading,
    isError: state.error,
    refetch: state.refetch,
  }),
  getListPackagesQueryKey: (params: any) => ["packages", params],
  useGetPackage: () => ({ data: state.packages[0], isLoading: state.loading }),
  getGetPackageQueryKey: () => ["package"],
  useCreateBooking: () => ({ mutateAsync: state.createBooking }),
  useGetBooking: () => ({ data: state.savedBooking }),
  useListPayments: () => ({ data: { payments: state.payments } }),
  getListPaymentsQueryKey: () => ["payments"],
}));
vi.mock("@/components/layout/Navbar", () => ({
  Navbar: () => h("nav", {}, "Navigation"),
}));
vi.mock("@/components/layout/Footer", () => ({
  Footer: () => h("footer", {}, "Footer"),
}));
vi.mock("@/components/ota/OtaSearchWidget", () => ({
  default: () => h("div", {}, "Travel search"),
}));
vi.mock("@/components/ota/ExchangeRates", () => ({
  default: () => h("div", {}, "Exchange rates"),
}));
import PackageCard from "../../raudah-travels/src/components/packages/PackageCard";
import Home from "../../raudah-travels/src/pages/public/Home";
import Packages from "../../raudah-travels/src/pages/public/Packages";
import PackageDetail from "../../raudah-travels/src/pages/public/PackageDetail";
import Terms from "../../raudah-travels/src/pages/public/Terms";
import BookingWizard from "../../raudah-travels/src/pages/dashboard/BookingWizard";
import DashboardPayExisting from "../../raudah-travels/src/pages/dashboard/DashboardPayExisting";
import DashboardPayments from "../../raudah-travels/src/pages/dashboard/DashboardPayments";

let container: HTMLDivElement, root: Root;
const fixture = (overrides = {}) =>
  ({
    id: "umrah-a",
    name: "Raudah Umrah Journey",
    type: "umrah",
    category: "premium",
    season: "Ramadan",
    description: "Our unchanged package description",
    price: 2400000,
    agentDiscount: 100000,
    depositAmount: 400000,
    durationDays: 10,
    departureDate: "2030-01-10",
    returnDate: "2030-01-20",
    departureCities: ["Lagos", "Abuja"],
    airlines: ["Example Airline"],
    maxCapacity: 30,
    currentBookings: 8,
    inclusions: [
      "Hotel accommodation",
      "Visa processing",
      "Transfers",
      "Guidance",
    ],
    imageUrl: null,
    starRating: 4,
    countdownEnabled: false,
    isRegistrationClosed: false,
    ...overrides,
  }) as any;
async function render(element: any) {
  await act(async () => root.render(element));
}
const button = (text: string) =>
  Array.from(container.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === text,
  )!;
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  sessionStorage.clear();
  state.print.mockClear();
  state.signedIn = false;
  state.error = false;
  state.loading = false;
  state.search = "";
  state.formFields = [];
  state.paystackEnabled = true;
  state.savedBooking = null;
  state.payments = [];
  state.settings = {
    landing_hero: { slideshowEnabled: true, aircraftEnabled: true },
    room_surcharges: {},
  };
  state.packages = [
    fixture(),
    fixture({
      id: "hajj-b",
      name: "Raudah Hajj Journey",
      type: "hajj",
      category: "standard",
    }),
  ];
  state.refetch.mockReset();
  state.createBooking.mockReset().mockResolvedValue({ id: "package-booking" });
  window.matchMedia = vi
    .fn()
    .mockReturnValue({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
  window.scrollTo = vi.fn();
  HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("preserves card content and guest booking destination without nested links", async () => {
  await render(h(PackageCard, { pkg: fixture(), detailed: true }));
  expect(
    container.querySelector(
      'a[href="/sign-in?redirect_url=/dashboard/book/umrah-a"]',
    )?.textContent,
  ).toBe("Book Now");
  expect(container.querySelector("a a")).toBeNull();
  for (const text of [
    "2,400,000",
    "per person",
    "10 Days",
    "22 spots left",
    "Example Airline",
    "Lagos, Abuja",
    "Visa processing",
    "+1 more inclusions",
    "Agent: ₦2,300,000",
  ])
    expect(container.textContent).toContain(text);
  expect(container.textContent).not.toContain("VAT");
});
it.each(["Luxury", "Economy"])("shows the named %s tier without conflicting hotel stars", async tier => {
  const pkg = fixture({
    category: "standard", name: `19th January ${tier}`, starRating: 5,
    inclusions: ["3-Star Hotel Makkah"], maxCapacity: 0, currentBookings: 0,
  });
  state.packages = [pkg];
  await render(h(PackageCard, { pkg, detailed: true }));
  expect(container.textContent).toContain(tier.toLowerCase());
  expect(container.textContent).toContain("3-Star Hotel Makkah");
  expect(container.textContent).not.toContain("0 spots left");
  expect(container.textContent).not.toMatch(/5 Star|Sold Out|Infinity/);
  await render(h(PackageDetail));
  expect(container.textContent).toContain("See inclusions");
  expect(container.textContent).not.toMatch(/5 Star|Sold Out|Infinity/);
});

it("keeps signed-in booking links and disables sold-out or closed bookings", async () => {
  state.signedIn = true;
  await render(h(PackageCard, { pkg: fixture() }));
  expect(
    container.querySelector('a[href="/dashboard/book/umrah-a"]'),
  ).not.toBeNull();
  await render(h(PackageCard, { pkg: fixture({ currentBookings: 30 }) }));
  expect(button("Sold Out").disabled).toBe(true);
  expect(
    container.querySelector('a[href="/dashboard/book/umrah-a"]'),
  ).toBeNull();
  await render(
    h(PackageCard, { pkg: fixture({ isRegistrationClosed: true }) }),
  );
  expect(button("Registration Closed").disabled).toBe(true);
  expect(container.querySelector('a[href="/packages/umrah-a"]')).not.toBeNull();
});
it("keeps omitted registration fields hidden even when older settings require them", async () => {
  state.signedIn = true;
  state.formFields = ["passportExpiry", "passportIssuingAuthority", "civility", "placeOfBirth",
    "ethnicGroup", "levelOfStudy", "underCover", "observation", "roomPreference"].map((fieldName) => ({
    fieldName,
    enabled: true,
    required: true,
  }));
  await render(h(BookingWizard));
  expect(container.querySelector("#packageDepartureCity")).not.toBeNull();
  await act(async () => button("Continue").click());
  expect(container.querySelector("#passportNumber")).not.toBeNull();
  expect(container.querySelector("#passportIssueDate")).not.toBeNull();
  expect(container.querySelector("#passportExpiry, #passportIssuingAuthority")).toBeNull();

  await act(async () => button("Continue").click());
  expect(container.querySelector('label[for="firstName"]')?.textContent).toBe("First Name");
  expect(container.querySelector('label[for="lastName"]')?.textContent).toBe("Last Name");
  expect(container.textContent).not.toMatch(/Civility|Place of Birth|Ethnic Group|Level of Study|Under Cover|Observation/i);
  expect(container.textContent).toMatch(/Marital Status/);
  expect(container.textContent).toMatch(/Mahram/);
  await act(async () => button("Continue").click());
  expect(container.textContent).toContain("Contact & Address");
  expect(container.textContent).not.toMatch(/Departure City|Room Preference/);
});
it("collects package departure and room choices once and carries them into checkout", async () => {
  state.signedIn = true;
  state.settings.room_surcharges = { double: 150000 };
  state.packages[0].packageDates = [{
    id: "kano-flight", outbound: "2030-01-10", returnDate: "2030-01-20",
    outboundRoute: "KANO-JEDDAH", airline: "Example Airline",
  }];
  await render(h(BookingWizard));
  expect(container.querySelector("#packageDepartureCity")).toBeNull();
  const flight = container.querySelector("fieldset")!;
  expect(flight.textContent).toMatch(/Example Airline.*10 nights.*Departure.*10 Jan 2030.*Kano → Jeddah.*Return.*20 Jan 2030/);
  expect(flight.querySelector("button")).toBeNull();
  expect(container.textContent).toContain("Selected flight");
  const room = (size: number) => container.querySelector<HTMLInputElement>(`input[type="radio"][value="${size}"]`)!;
  expect(room(4).checked).toBe(true);
  expect(container.textContent).toContain("Speed Train");
  expect(container.textContent).not.toContain("VIP Transport");
  await act(async () => room(2).click());
  expect(room(4).checked).toBe(false);
  await act(async () => room(4).click());
  expect(room(2).checked).toBe(false);
  await act(async () => room(2).click());

  for (let step = 0; step < 3; step++) await act(async () => button("Continue").click());
  expect(container.textContent).toContain("Contact & Address");
  expect(container.textContent).not.toContain("Departure City");
  expect(container.textContent).not.toContain("Room Preference");
  expect(container.querySelector("#specialRequests")).not.toBeNull();

  await act(async () => button("Continue").click());
  expect(container.textContent).toContain("2-Person Room Upgrade");
  expect(container.textContent?.match(/Departure/g)).toHaveLength(1);
  expect(container.textContent).toMatch(/Departure.*10 Jan 2030.*Return.*20 Jan 2030/);
  expect(container.textContent).not.toContain("Room surcharge");
  expect(container.textContent).not.toContain("Bank Transfer");
  expect(container.textContent).not.toContain("Cash at Office");
  expect(container.textContent).not.toContain("Minimum Deposit");
  state.paystackEnabled = false;
  await render(h(BookingWizard));
  expect(button("Pay Online · ₦2,900,000").disabled).toBe(true);
  expect(container.textContent).toContain("Online payment is currently unavailable");

  state.paystackEnabled = true;
  await render(h(BookingWizard));
  const gateway = vi.fn().mockResolvedValueOnce(Response.json({ accessCode: "checkout-token", reference: "RDH-test" }))
    .mockResolvedValueOnce(Response.json(settled("package-booking", "RDH-test")));
  const resumeTransaction = vi.fn();
  vi.stubGlobal("fetch", gateway);
  vi.stubGlobal("PaystackPop", class { resumeTransaction = resumeTransaction; });
  await act(async () => button("Pay Online · ₦2,900,000").click());
  const submit = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'))
    .find((item) => item.textContent?.trim() === "Continue to Paystack")!;
  await act(async () => submit.click());
  expect(state.createBooking).toHaveBeenCalledWith({ data: expect.objectContaining({
    departureCity: "KANO", packageDateId: "kano-flight", roomPreference: "double", specialRequestAddonIds: ["two_person_room"], expectedTotal: 2900000,
  }) });
  expect(gateway.mock.calls[0][0]).toBe("/api/payments/paystack/initialize");
  expect(JSON.parse(gateway.mock.calls[0][1].body).bookingId).toBe("package-booking");
  expect(resumeTransaction).toHaveBeenCalledWith("checkout-token", expect.any(Object));
  await act(async () => resumeTransaction.mock.calls[0][1].onSuccess({ reference: "RDH-test" }));
  expect(gateway.mock.calls[1][0]).toBe("/api/payments/paystack/verify");
  expect(container.textContent).toContain("Booking Confirmed!");
});
it("keeps cancelled checkout tied to the saved booking after refresh and clears details for a separate booking", async () => {
  state.signedIn = true;
  const resume = vi.fn((_access, options) => options.onCancel());
  vi.stubGlobal("PaystackPop", class { resumeTransaction = resume; });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ accessCode: "token", reference: "RDH-test" })));
  await render(h(BookingWizard));
  for (let step = 0; step < 4; step++) await act(async () => button("Continue").click());
  await act(async () => button("Pay Online · ₦2,400,000").click());
  const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'))
    .find(b => b.textContent === "Continue to Paystack")!;
  await act(async () => { confirm.click(); confirm.click(); });
  expect(state.createBooking).toHaveBeenCalledTimes(1);
  expect(resume).toHaveBeenCalledTimes(1);
  expect(button("Review and pay")).toBeDefined();
  expect(button("Back")).toBeUndefined();
  await render(h(BookingWizard, { key: "refreshed" }));
  expect(button("Review and pay")).toBeDefined();
  await act(async () => button("Start a separate booking").click());
  expect(container.textContent).toContain("Package Summary");
  expect(state.createBooking).toHaveBeenCalledTimes(1);
});

it("lets a customer clear a withdrawn last departure and continue", async () => {
  state.signedIn = true;
  state.packages[0].packageDates = [{ id: "withdrawn", outbound: "2099-05-01", outboundRoute: "KANO-JED" }];
  await render(h(BookingWizard));
  expect(container.textContent).toContain("Selected flight");
  state.packages[0].packageDates = [];
  await render(h(BookingWizard));
  await act(async () => button("Clear selection").click());
  await act(async () => button("Continue").click());
  expect(container.textContent).not.toContain("This flight is no longer available");
  expect(button("Back")).toBeDefined();
});

it("excludes past and closed flights and keeps same-day departures selectable", async () => {
  state.signedIn = true;
  state.packages[0].packageDates = [
    { id: "old", outbound: "2000-01-01", outboundRoute: "ABUJA-MADINAH" },
    { id: "closed", outbound: "2099-01-01", status: "closed", outboundRoute: "CLOSED-JED" },
    { id: "today", outbound: new Intl.DateTimeFormat("sv-SE", { timeZone: "Africa/Lagos" }).format(new Date()), outboundRoute: "KANO-JED" },
  ];
  await render(h(BookingWizard));
  const flight = container.querySelector("fieldset")!;
  expect(flight.textContent).toContain("Kano → JED");
  expect(container.textContent).toContain("Abuja, Closed · No upcoming flights");
  expect(flight.textContent).not.toMatch(/Abuja|Closed|2000|2099/i);
  expect(flight.querySelector("button")).toBeNull();
  expect(container.textContent).toContain("Selected flight");
});

function settled(bookingId: string, reference: string, amount = 1900000) {
  const amountPaid = 500000 + amount;
  const bookingConfirmed = amountPaid >= 2400000;
  return {
    verified: true, reference, bookingConfirmed,
    payment: { id: "payment-id", bookingId, amount, createdAt: "2026-01-01T00:00:00Z", reference, status: "verified", method: "paystack" },
    balance: { amountPaid, totalPrice: 2400000, status: bookingConfirmed ? "confirmed" : "pending", archived: false },
  };
}

it("keeps the receipt hidden until a successful recheck and prints only the credited payment", async () => {
  state.signedIn = true;
  state.savedBooking = { status: "pending", totalPrice: 2400000, amountPaid: 500000, package: fixture() };
  const gateway = vi.fn().mockResolvedValueOnce(Response.json({ accessCode: "code", reference: "RDH-existing" }))
    .mockResolvedValueOnce(Response.json({ error: "unavailable" }, {status: 503}))
    .mockResolvedValueOnce(Response.json(settled("umrah-a", "RDH-existing", 100000)));
  const resume = vi.fn();
  vi.stubGlobal("PaystackPop", class { resumeTransaction = resume; });
  vi.stubGlobal("fetch", gateway);
  await render(h(DashboardPayExisting));
  const pay = button("Pay Online · ₦1,900,000");
  await act(async () => { pay.click(); pay.click(); });
  expect(resume).toHaveBeenCalledTimes(1);
  const callbacks = resume.mock.calls[0][1];
  await act(async () => { callbacks.onSuccess({ reference: "other" }); callbacks.onCancel(); });
  expect(button("Print Receipt")).toBeUndefined();
  expect(container.textContent).toContain("Payment verification pending");
  expect(JSON.parse(gateway.mock.calls[1][1].body)).toEqual({ bookingId: "umrah-a", reference: "RDH-existing" });
  await act(async () => button("Check payment status").click());
  expect(container.textContent).toContain("Remaining balance₦1,800,000");
  expect(container.textContent).not.toContain("Payment Confirmed!");
  await act(async () => button("Print Receipt").click());
  expect(state.print).toHaveBeenCalledWith(expect.objectContaining({
    id: "payment-id", amount: 100000, amountPaidSoFar: 600000, createdAt: "2026-01-01T00:00:00Z",
  }));
  expect(gateway).toHaveBeenCalledTimes(3);
});

it.each(["reference", "trxref"])("verifies a hosted return via %s without opening another checkout", async param => {
  state.signedIn = true;
  state.search = "?" + param + "=RDH-existing";
  state.savedBooking = { status: "confirmed", totalPrice: 2400000, amountPaid: 2400000, package: fixture() };
  const gateway = vi.fn().mockResolvedValue(Response.json(settled("umrah-a", "RDH-existing")));
  vi.stubGlobal("fetch", gateway);
  await render(h(DashboardPayExisting));
  expect(gateway).toHaveBeenCalledTimes(1);
  expect(gateway.mock.calls[0][0]).toBe("/api/payments/paystack/verify");
  expect(container.textContent).toContain("Payment Confirmed!");
  expect(container.textContent).toContain("Payment amount₦1,900,000");
});

it("opens Paystack to pay an existing package balance and keeps historical payment records visible", async () => {
  state.signedIn = true;
  state.savedBooking = { status: "pending", pilgrimCount: 1, totalPrice: 2400000, amountPaid: 500000, package: fixture(), fullName: "Test Traveller", reference: "REF-123", packageDate: { outbound: "2031-01-01", outboundRoute: "KANO-JED" } };
  const gateway = vi.fn().mockResolvedValue(Response.json(settled("umrah-a", "RDH-existing")));
  vi.stubGlobal("fetch", gateway);
  await render(h(DashboardPayExisting));
  expect(container.textContent).toMatch(/Test Traveller.*REF-123.*KANO-JED.*2031/);
  expect(container.textContent).not.toContain("Bank Transfer");
  expect(container.textContent).not.toContain("Cash at Office");
  await act(async () => button("Pay Online · ₦1,900,000").click());
  expect(gateway).toHaveBeenCalledWith("/api/payments/paystack/initialize", expect.objectContaining({ method: "POST" }));
  expect(container.textContent).toContain("Payment Confirmed!");

  state.payments = [{ id: "legacy-payment", status: "verified", method: "bank_transfer", amount: 500000, createdAt: "2026-01-01" }];
  await render(h(DashboardPayments));
  expect(container.textContent).toContain("Bank Transfer");
  expect(container.querySelectorAll('[title="Print receipt"]')).toHaveLength(1);
  state.payments = [{ ...state.payments[0], status: "pending", method: "paystack" }];
  await render(h(DashboardPayments));
  expect(container.querySelector('[title="Print receipt"]')).toBeNull();
  expect(button("Record Payment")).toBeUndefined();
  expect(container.querySelector('a[href="/dashboard/bookings"]')?.textContent).toContain("Pay Online");
});
it("preserves catalogue filtering and resets the controlled price slider", async () => {
  await render(h(Packages));
  await act(async () => button("premium").click());
  expect(container.querySelectorAll("article")).toHaveLength(1);
  const slider = container.querySelector('[role="slider"]')!;
  await act(async () =>
    slider.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Home", bubbles: true }),
    ),
  );
  expect(container.textContent).toContain("No packages found");
  await act(async () => button("Clear filters").click());
  expect(container.querySelectorAll("article")).toHaveLength(2);
  expect(
    container.querySelector('[role="slider"]')?.getAttribute("aria-valuenow"),
  ).toBe("10000000");
});
it("uses the simpler homepage copy and preserves desktop imagery controls", async () => {
  await render(h(Home));
  expect(container.querySelector('a[href="/app"]')).toBeNull();
  expect(container.textContent).toContain("Raudah App coming soon");
  expect(container.textContent).not.toContain("Why Choose Raudah Travels?");
  expect(container.textContent).not.toContain("Begin Your Sacred Journey Today");
  expect(
    container.querySelectorAll('[data-testid="home-hero-images"] img'),
  ).toHaveLength(5);
  expect(container.querySelector("#home-hero-heading")?.textContent).toBe(
    "Travel simply. Pray peacefully. Explore with confidence.",
  );
  expect(container.querySelector('[aria-labelledby="home-hero-heading"]')?.textContent).toBe(
    "Travel simply. Pray peacefully. Explore with confidence.Raudah Travel & Tours",
  );
  await act(async () => button("Hajj").click());
  expect(container.querySelectorAll("article")).toHaveLength(1);
  expect(container.querySelector("article")?.textContent).toContain(
    "Raudah Hajj Journey",
  );
  state.settings.landing_hero = {
    slideshowEnabled: false,
    aircraftEnabled: false,
  };
  await render(h(Home));
  expect(
    container.querySelectorAll('[data-testid="home-hero-images"] img'),
  ).toHaveLength(0);
});
it("uses the brand gradient without loading hero photography on mobile", async () => {
  window.matchMedia = vi.fn((query) => ({
    matches: query !== "(min-width: 768px)",
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia;
  await render(h(Home));
  const hero = container.querySelector('[aria-labelledby="home-hero-heading"]')!;
  expect(hero.classList.contains("bg-gradient-to-br")).toBe(true);
  expect(hero.querySelector("img")).toBeNull();
  expect(hero.textContent).toContain("Raudah Travel & Tours");
  expect(container.textContent).toContain("Travel search");
});
it("provides retry on catalogue errors and shows full online payment and preserves booking routes on detail", async () => {
  state.error = true;
  await render(h(Packages));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "Unable to load packages",
  );
  await act(async () => button("Try again").click());
  expect(state.refetch).toHaveBeenCalledOnce();
  state.error = false;
  await render(h(PackageDetail));
  expect(container.textContent).toContain("Our unchanged package description");
  expect(container.textContent).toContain("Full payment required online");
  expect(container.textContent).not.toContain("Required Deposit");
  const policy = container.querySelector("table")!;
  expect(policy.caption?.textContent).toBe("Package cancellation and refund rules");
  expect(policy.tBodies[0].rows).toHaveLength(4);
  expect(policy.textContent).toContain("You may be eligible for a partial refund.");
  expect(policy.textContent).toContain("The package is non-refundable.");
  expect(policy.textContent).toContain("Flights booked separately");
  expect(container.querySelector('a[href="/terms#package-cancellations"]')).not.toBeNull();
  expect(
    container.querySelectorAll(
      'a[href="/sign-in?redirect_url=/dashboard/book/umrah-a"]',
    ),
  ).toHaveLength(2);
  state.packages[0].isRegistrationClosed = true;
  await render(h(PackageDetail));
  expect(container.querySelector('a[href*="/dashboard/book/"]')).toBeNull();
  await render(h(Terms));
  expect(container.querySelector("table")?.textContent).toBe(policy.textContent);
});
