import { expect, it, vi } from "vitest";
import { accountPhone } from "../src/lib/accountPhone";
import { sendSchedulePreview } from "../src/services/channels/schedulePreview";
import { scheduleAvailability } from "../src/services/registration/scheduleAvailability";

it.each([
  ["0803 123 4567", "+2348031234567"],
  ["2348031234567", "+2348031234567"],
  ["00966501234567", "+966501234567"],
  ["+966 50 123 4567", "+966501234567"],
  ["966501234567", "+966501234567"],
  ["123", null],
  ["+234+2348031234567", null],
])("normalizes %s once", (input, expected) =>
  expect(accountPhone(input)).toBe(expected),
);

it("retries a rejected image as text once, never on an ambiguous timeout", async () => {
  const reply = { text: "Flight", schedulePreview: true };
  const send = vi
    .fn()
    .mockRejectedValueOnce(new Error("Telegram send failed: HTTP 400"))
    .mockResolvedValue(undefined);
  await sendSchedulePreview(reply, reply.text, send);
  expect(send.mock.calls).toEqual([
    [expect.stringContaining("/schedules/aircraft.jpg")],
    [],
  ]);
  send.mockClear().mockRejectedValueOnce(new Error("timeout"));
  await expect(sendSchedulePreview(reply, reply.text, send)).rejects.toThrow(
    "timeout",
  );
  expect(send).toHaveBeenCalledTimes(1);
  send.mockClear();
  await sendSchedulePreview(reply, "a".repeat(1025), send);
  await sendSchedulePreview({ text: "menu" }, "menu", send);
  expect(send.mock.calls).toEqual([[], []]);
});

it("caps shared departures at package inventory and distinguishes unknown capacity", async () => {
  const pkg = {
    capacity: 20,
    currentBookings: 16,
    isActive: true,
    status: "active",
  };
  const date = { id: "date", capacity: 10 };
  const db = {
    select: () => db,
    from: () => db,
    where: () => db,
    groupBy: () => [{ id: "date", used: 7 }],
  };
  const enrich = await scheduleAvailability(db as never, [date]);
  expect(enrich(pkg, date)).toMatchObject({
    placesLeft: 3,
    placesScope: "departure",
  });
  expect(enrich({ ...pkg, currentBookings: 19 }, date)).toMatchObject({
    placesLeft: 1,
  });
  expect(enrich(pkg, { id: "other" })).toMatchObject({
    placesLeft: 4,
    placesScope: "package",
  });
  expect(enrich({ ...pkg, isActive: false }, date)).toEqual(date);
});

it.each([
  ["Egypt Air", "egyptair"], ["Ethiopian Airlines", "ethiopian"],
  ["SAUDIA", "saudia"], ["flyadeal", "flyadeal"], ["Unknown", "aircraft"],
  ["Egypt Air + Saudia", "aircraft"], ["../path", "aircraft"],
])("uses a local allowlisted photo for %s", async (scheduleAirline, slug) => {
  const send = vi.fn().mockResolvedValue(undefined);
  await sendSchedulePreview({schedulePreview:true, scheduleAirline, text:"Travel"}, "Travel", send);
  expect(send).toHaveBeenCalledWith(expect.stringContaining("/schedules/"+slug+".jpg"));
});
