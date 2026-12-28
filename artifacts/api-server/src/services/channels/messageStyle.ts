// Only style known bot copy. Names, free text, references and URLs stay literal.
const styles = {
  "Final Check": "bold",
  "Passport review needed": "bold",
  "Payment verified": "bold",
  "Payment not yet confirmed": "bold",
  "If you’ve paid, please don’t pay again.": "italic",
  "Please review and confirm:": "italic",
} as const;

export function botText(channel: "whatsapp" | "telegram", text: keyof typeof styles) {
  if (channel !== "whatsapp") return text;
  const marker = styles[text] === "bold" ? "*" : "_";
  return marker + text + marker;
}

export function telegramStyles(chunk: string) {
  const entities = [];
  for (const line of chunk.matchAll(/^[^\n]+/gm)) {
    const value = line[0];
    if (Object.hasOwn(styles, value)) {
      entities.push({type: styles[value as keyof typeof styles], offset: line.index, length: value.length});
    } else if (value.startsWith("Final Check") && value.endsWith("Please review and confirm:")) {
      entities.push({ type: "bold", offset: line.index, length: "Final Check".length });
      const label = "Please review and confirm:";
      entities.push({ type: "italic", offset: line.index + value.length - label.length, length: label.length });
    }
  }
  return entities.slice(0, 64);
}
