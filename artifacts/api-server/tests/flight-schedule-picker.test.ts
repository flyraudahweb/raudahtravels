// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import FlightSchedulePicker, { PackageTravelDates } from "../../raudah-travels/src/components/FlightSchedulePicker";
import { bookingSchedule, useBookingSchedule } from "../../raudah-travels/src/lib/package-registration";

it("shows the package window without inventing a flight or a missing return", () => {
  const trip = { departureDate: "2027-01-19", returnDate: "2027-02-02" };
  act(() => root.render(h(PackageTravelDates, { trip })));
  expect(document.body.textContent).toContain("19 Jan 2027 – 2 Feb 2027");
  expect(document.body.textContent).not.toContain("Flight details pending");
  act(() => root.render(h(PackageTravelDates, { trip: { ...trip, inclusions: ["Return Flights"] } })));
  expect(document.body.textContent).toContain("Flight details pending");
  act(() => root.render(h(PackageTravelDates, { trip: { ...trip, returnDate: null } })));
  expect(document.body.textContent).toContain("Departure");
  expect(document.body.textContent).not.toContain("2 Feb");
});

const dates = [
  { id: "later", outbound: "2031-01-03", outboundRoute: "KANO-JEDDAH", airline: "January" },
  { id: "other", outbound: "2030-12-30", outboundRoute: "ABUJA-MADINAH", airline: "Other city" },
  { id: "first", outbound: "2030-12-28", outboundRoute: "KANO-JEDDAH", returnDate: "2031-01-03", returnRoute: "MADINAH-KANO", airline: "First" },
  { id: "same", outbound: "2030-12-28", outboundRoute: "KANO-JEDDAH", airline: "Same day" },
];
let root: Root;
const onChange = vi.fn();
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onChange.mockReset();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("removes yesterday at Nigerian midnight even if the booking stays open", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2030-12-28T22:59:59Z"));
  function Preview() {
    const schedule = useBookingSchedule({ type: "umrah", packageDates: dates });
    return h(FlightSchedulePicker, { dates: schedule.available, value: "first", onChange });
  }
  await act(async () => root.render(h(Preview)));
  expect(document.body.textContent).toContain("Kano → Jeddah");
  await act(async () => { vi.advanceTimersByTime(1000); });
  expect(document.body.textContent).toContain("no longer available");
  expect(document.body.textContent).not.toContain("28 Dec");
  expect(onChange).not.toHaveBeenCalled();
});

it("rejects missing, invalid and reversed dates without turning off required selection", () => {
  const result = bookingSchedule({ type: "umrah", packageDates: [
    { id: "missing" }, { id: "invalid", outbound: "2031-02-29" },
    { id: "reversed", outbound: "2031-02-10", returnDate: "2031-02-09" },
  ] }, "2030-01-01");
  expect(result.available).toEqual([]);
  expect(result.valid()).toBe(false);
});

it("preselects a sole flight only when mandatory and there is no previous choice", async () => {
  await render("", dates.slice(0, 1), true);
  await render("expired", dates.slice(0, 1));
  expect(onChange).not.toHaveBeenCalled();
  await render("", dates.slice(0, 1));
  expect(onChange.mock.calls).toEqual([["later"]]);
});
const render = async (value = "", flights = dates, optional = false) => {
  await act(async () => root.render(h(FlightSchedulePicker, { dates: flights, value, onChange, optional })));
};
const buttons = () => Array.from(document.querySelectorAll("button"));
const click = async (text: string) => {
  const button = buttons().find(b => b.textContent?.includes(text));
  expect(button, text).toBeDefined();
  await act(async () => button!.click());
};
const filter = async (index: number, value: string) => {
  const select = document.querySelectorAll("select")[index];
  select.value = value;
  await act(async () => { select.dispatchEvent(new Event("change", { bubbles: true })); });
};

it("orders flights, shows three initially and distinguishes identical departures by ID", async () => {
  await render();
  expect(buttons()[0].textContent).toMatch(/First.*6 nights.*28 Dec 2030.*Kano → Jeddah.*3 Jan 2031.*Madinah → Kano/);
  expect(buttons()[1].textContent).toContain("Same day");
  expect(buttons().some(b => b.textContent?.includes("January"))).toBe(false);
  await click("Show more flights");
  expect(buttons()[3].textContent).toContain("January");
  await click("Same day");
  expect(onChange.mock.calls).toEqual([["same"]]);
});

it("resets incompatible months when changing origin and never books a filter choice", async () => {
  await render();
  await filter(1, "2031-01");
  expect(buttons()).toHaveLength(1);
  expect(buttons()[0].textContent).toContain("January");
  await filter(0, "ABUJA");
  expect(document.querySelectorAll("select")).toHaveLength(1);
  expect(buttons()[0].textContent).toContain("Other city");
  expect(onChange).not.toHaveBeenCalled();
  await click("Other city");
  expect(onChange).toHaveBeenCalledWith("other");
});

it("keeps a saved departure until a replacement is chosen", async () => {
  await render("later");
  expect(document.body.textContent).toContain("January");
  await click("Change flight");
  await click("Keep selected flight");
  expect(onChange).not.toHaveBeenCalled();
  expect(buttons()).toHaveLength(1);
  await click("Change flight");
  await click("First");
  expect(onChange.mock.calls).toEqual([["first"]]);
  await render("first");
  expect(document.body.textContent).not.toContain("January");
});

it("shows a single flight without extra controls and warns when a draft becomes unavailable", async () => {
  await render("expired", dates.slice(0, 1));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("no longer available");
  expect(document.querySelector("select")).toBeNull();
  expect(document.body.textContent).not.toMatch(/undefined|Invalid Date|null/);
  await click("January");
  expect(onChange).toHaveBeenCalledWith("later");
  await render("later", []);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("No upcoming flights");
  expect(buttons()).toHaveLength(0);
});

it("allows removing a selection only on an optional package change", async () => {
  await render("first", dates, true);
  await click("Clear selection");
  expect(onChange).toHaveBeenCalledWith("");
  await render("first");
  expect(document.body.textContent).not.toContain("Clear selection");
});

it("keeps schedule details and selection usable if the photo fails", async () => {
  const flight = { ...dates[0], placesLeft: 1, placesScope: "package" };
  await render("", [flight]);
  await act(async () => { document.querySelector("img")!.dispatchEvent(new Event("error")); });
  expect(document.querySelector("img")).toBeNull();
  expect(document.body.textContent).toContain("1 package place left");
  await click("January");
  expect(onChange).toHaveBeenCalledWith("later");
});

it("never selects or offers a full flight even when it is the last date", async () => {
  const full = { ...dates[0], placesLeft: 0 };
  const selection = bookingSchedule({packageDates:[full]});
  expect(selection.required).toBe(true);
  expect(selection.available).toHaveLength(0);
  expect(selection.valid(full.id)).toBe(false);
  await render("", [full]);
  expect(onChange).not.toHaveBeenCalled();
});
