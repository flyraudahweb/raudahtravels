import { expect, it } from "vitest";
import { interpretCommand } from "../src/services/registration/chatCommands";

it.each([
  ["@new", "/new"],
  ["/new", "/new"],
  ["@ NEW!", "/new"],
  ["@menu", "/menu"],
  ["@status", "/status"],
  ["@bulk 3", "/bulk 3"],
  ["bulk 3", "/bulk 3"],
  ["@verify RDH-aBc123", "/verify RDH-aBc123"],
  ["@payment-help", "/payment_help"],
  ["@special", "/special"],
  ["@stop_reminders", "/stop_reminders"],
  ["@ask Is Cairo available?", "/ask Is Cairo available?"],
  ["@track", "/track"],
  ["@flight", "/flight"],
  ["flight", "/flight"],
  ["schedule", "/schedule"],
  ["@booking RDH-ASd", "/booking RDH-ASd"],
  ["/start pkg_A-3", "/start pkg_A-3"],
  ["@bot", "/bot"],
])("recognizes %s without changing arguments", (text, command) => {
  expect(interpretCommand(text, { whatsapp: true, hub: true })).toEqual({
    command,
  });
});
it.each([
  ["/nwe", "new"],
  ["@neew", "new"],
  ["nwe", "new"],
  ["nw", "new"],
  ["ne", "new"],
  ["neww", "new"],
  ["hlp", "help"],
  ["@hepl", "help"],
  ["menue", "menu"],
  ["trak", "track"],
  ["/staus", "status"],
  ["/verfiy RDH-1234567890", "verify"],
  ["@cancel", "cancel"],
  ["@pay_wallet RDH-1234567890", "pay_wallet"],
  ["pay_wallet RDH-1234567890", "pay_wallet"],
  ["pay_my_wallet RDH-1234567890", "pay_my_wallet"],
  ["approve_wallet RDH-1234567890", "approve_wallet"],
  ["/approve_walet RDH-1234567890", "approve_wallet"],
  ["/ cancel", "cancel"],
])("suggests, never executes %s", (text, name) => {
  const parsed = interpretCommand(text, { agent: true, wallet: true });
  expect(parsed.hint).toContain("Did you mean /" + name + "?");
  expect(parsed.hint).not.toContain("1234567890");
  expect(parsed.command).toBe(text);
});
it.each([
  "Musa Ali",
  "new registration",
  "A12345678",
  "2.",
  "RDH-0123456789",
  "visa price?",
  "passport number is A12345678",
  "now",
  "hi",
  "yes",
  "confirm",
  "agent: Mary",
  "special requests",
  "1",
  "fd_pick:abc",
  "08012345678",
])("leaves %s to the normal flow", (command) => {
  expect(interpretCommand(command, {})).toEqual({ command });
});
it("respects human takeover, notes, roles and Telegram bot identity", () => {
  expect(interpretCommand("@new", { paused: true })).toEqual({
    command: "@new",
  });
  expect(interpretCommand("nwe", { freeText: true })).toEqual({
    command: "nwe",
  });
  expect(interpretCommand("/approve_walet RDH-123", {}).hint).not.toContain(
    "approve_wallet",
  );
  expect(interpretCommand("/new@RaudahBot", { botName: "raudahbot" })).toEqual({
    command: "/new",
  });
  expect(
    interpretCommand("/new@OtherBot", { botName: "raudahbot" }).hint,
  ).toBeTruthy();
});
