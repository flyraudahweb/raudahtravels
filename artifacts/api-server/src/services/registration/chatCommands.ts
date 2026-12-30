// Understand typed commands only. Button IDs, numeric choices and free-form
// answers belong to the existing registration state machine.
const common = [
  "new",
  "start",
  "menu",
  "single",
  "bulk",
  "bulk_custom",
  "help",
  "status",
  "my",
  "recent",
  "track",
  "verify",
  "human",
  "support",
  "help_human",
  "booking_help",
  "payment_help",
  "bot",
  "resume_bot",
  "ask",
  "back",
  "cancel",
  "special",
  "special_req",
  "flight",
  "date",
  "schedule",
  "passport_photo",
  "manual_review",
  "stop_reminders",
  "resume_reminders",
  "link",
  "whoami",
  "logout",
  "unlink",
  "resume",
  "restart",
];
const hub = ["booking", "find", "visa", "passport", "handoff", "note"];
const staff = ["for_agent", "direct", "pay_link"];
const agent = [
  "pay_link",
  "pay_my_wallet",
  "approvals",
  "approve_wallet",
  "decline_wallet",
  "revoke_wallet",
];
const wallet = ["request_wallet", "pay_wallet", "approvals"];
const known = new Set([
  ...common,
  ...staff,
  ...agent,
  ...wallet,
  ...hub,
  "agent",
]);
const withArgs = new Set([
  "ask",
  "verify",
  "link",
  "start",
  "bulk",
  "agent",
  "for_agent",
  ...hub,
  ...wallet,
  ...agent,
]);
const sensitive = new Set([
  "cancel",
  "restart",
  "unlink",
  "logout",
  "link",
  "agent",
  "manual_review",
  "pay_link",
  "pay_my_wallet",
  "pay_wallet",
  "approve_wallet",
  "decline_wallet",
  "revoke_wallet",
  "request_wallet",
  "visa",
  "passport",
  "note",
  "handoff",
  "direct",
  "for_agent",
]);
const aliases = new Map([
  ["commands", "help"],
  ["options", "menu"],
  ["tracking", "track"],
  ["progress", "status"],
  ["register", "new"],
  ["special_requests", "special"],
  ["special_request", "special"],
]);
type Context = {
  staff?: boolean;
  agent?: boolean;
  hub?: boolean;
  wallet?: boolean;
  whatsapp?: boolean;
  freeText?: boolean;
  paused?: boolean;
  expired?: boolean;
  botName?: string;
};
type Result = { command: string; hint?: string };

function near(a: string, b: string) {
  if (Math.abs(a.length - b.length) > 1 || a === b) return false;
  if (a.length > b.length) return near(b, a);
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length < b.length) return a.slice(i) === b.slice(i + 1);
  return (
    a.slice(i + 1) === b.slice(i + 1) ||
    (a[i] === b[i + 1] &&
      a[i + 1] === b[i] &&
      a.slice(i + 2) === b.slice(i + 2))
  );
}

function suggestion(command: string, name: string, args: string): Result {
  const detail = args ? " followed by the same details" : "";
  return {
    command,
    hint:
      "Did you mean /" +
      name +
      "? Send /" +
      name +
      detail +
      " to use it. Your booking hasn’t changed.",
  };
}

export function interpretCommand(text: string, ctx: Context): Result {
  const unchanged = { command: text };
  const unknown = {
    command: text,
    hint: "I didn't recognize that command. Send /help to see available commands, or continue your registration.",
  };
  const match =
    /^([/@]?)[ \t]*([a-z][a-z0-9_-]{0,39})(?:@([a-z0-9_]{3,64}))?([.!?]?)(\s[\s\S]*)?$/i.exec(
      text,
    );
  if (!match || text.length > 1500)
    return text.startsWith("/") || (text.startsWith("@") && !ctx.freeText)
      ? unknown
      : unchanged;
  const [, prefix, word, mention, punctuation, args = ""] = match;
  if (
    mention &&
    (!prefix ||
      ctx.whatsapp ||
      mention.toLowerCase() !== ctx.botName?.toLowerCase())
  ) {
    return prefix ? unknown : unchanged;
  }
  const key = word.toLowerCase().replace(/-/g, "_");
  // Consent commands apply in a human conversation or free-text step too.
  if (!args && !punctuation && ["stop","stop_reminders","resume_reminders"].includes(key))
    return { command: key === "stop" ? key : "/" + key };
  if (
    ctx.paused &&
    (!["bot", "resume_bot"].includes(key) || args || punctuation)
  )
    return unchanged;
  // Legacy handlers also recognize bare financial commands. Stop before
  // free-text and backwards-compatible spelling shortcuts can reach them.
  if (key.includes("wallet") && sensitive.has(key) && prefix !== "/")
    return suggestion(text, key, args);
  // When a free-text modal (/special, /for_agent, /note) is active, bare
  // destructive commands must not bypass the sensitive confirmation guard
  // and hit legacy optional-slash handlers.
  if (
    ctx.freeText &&
    !prefix &&
    !args &&
    ["cancel", "unlink", "logout", "direct"].includes(key)
  ) {
    return suggestion(text, key, args);
  }
  if (ctx.freeText && (!prefix || (prefix === "@" && !known.has(key))))
    return unchanged;
  if (key === "stop" && !args) return { command: "stop" };

  // Keep state-specific answers and multi-word edits with their existing parsers.
  if (["edit", "change", "add", "register"].includes(key) && args)
    return prefix === "@" ? { command: word + args } : unchanged;
  if (
    [
      "next",
      "prev",
      "previous",
      "skip",
      "n",
      "p",
      "staff",
      "done",
      "finish",
      "finished",
      "clear",
      "reset",
      "sr_done",
      "sr_clear",
      "ok",
      "okay",
      "continue",
      "none",
      "yes",
      "no",
      "confirm",
      "y",
    ].includes(key)
  )
    return prefix === "@" ? unknown : unchanged;

  const name = aliases.get(key) ?? key;
  if (known.has(name)) {
    if (!prefix) {
      // Preserve legacy bare commands, natural questions and inline corrections.
      if (punctuation === "?" && !["help", "status", "menu"].includes(name))
        return unchanged;
      if (args && !withArgs.has(name)) return unchanged;
      if (key === "register")
        return unchanged;
      if (
        [...hub, "agent", "link"].includes(name) &&
        !/^\s+(?:RDH-|LINK-)/i.test(args)
      )
        return unchanged;
      if (name === "bulk" && args && !/^\s+\d+$/.test(args)) return unchanged;
      if (
        word.toLowerCase() === name &&
        !punctuation &&
        ![
          "human",
          "support",
          "help_human",
          "payment_help",
          "booking_help",
          "bulk",
          "flight",
          "schedule",
          "date",
          "manual_review",
          "passport_photo",
          "stop_reminders",
          "resume_reminders",
          "link",
          "agent",
          ...hub,
        ].includes(name)
      )
        return unchanged;
    }
    if (
      args &&
      !withArgs.has(name) &&
      !(name === "new" && /^ registration$/i.test(args))
    )
      return unknown;
    if (args && name === "start" && !/^\s+(?:pkg_|LINK-)/i.test(args))
      return prefix ? unknown : unchanged;
    if (
      (sensitive.has(name) || (name === "start" && /^\s+LINK-/i.test(args))) &&
      (prefix !== "/" ||
        text.slice(1).toLowerCase() !== name + args.toLowerCase())
    )
      return suggestion(text, name, args);
    return { command: "/" + name + args };
  }

  // Never infer a command from a sentence, identifier or menu shortcut.
  if (
    !prefix &&
    (args ||
      punctuation ||
      (word.length < 3 && !["ne", "nw"].includes(key)) ||
      !/^[a-z_]+$/i.test(word) ||
      [
        "now",
        "yes",
        "no",
        "hey",
        "hi",
        "ok",
        "one",
        "next",
        "done",
        "exit",
        "none",
        "skip",
        "man",
        "may",
        "ask",
        "how",
        "not",
        "why",
        "you",
        "bye",
        "fee",
      ].includes(key))
  )
    return unchanged;
  const candidates = ctx.expired
    ? ["resume", "restart", "help", "menu"]
    : [
        ...common.filter((c) => !["resume", "restart"].includes(c)),
        ...(ctx.whatsapp ? ["agent"] : []),
        ...(ctx.staff ? staff : []),
        ...(ctx.agent ? agent : []),
        ...(ctx.wallet ? wallet : []),
        ...(ctx.hub ? hub : []),
      ];
  const matches = [...new Set(candidates)].filter(
    (c) =>
      (!args || withArgs.has(c)) &&
      near(key, c) &&
      (prefix ||
        (c === "new" && ["ne","nw"].includes(key)) ||
        c.length >= 5 ||
        (c.length === 4 && c[0] === key[0]) ||
        (key.length === c.length &&
          [...key].sort().join("") === [...c].sort().join("")) ||
        key.startsWith(c)),
  );
  if (matches.length === 1) return suggestion(text, matches[0], args);
  return prefix ? unknown : unchanged;
}
