import { it, expect } from "vitest";
import {
  passportValidity,
  addMonthsIso,
} from "../src/services/registration/passportValidity";
import { packageDraft } from "../src/services/registration/packageDraft";
it("checks renewal, invalid dates, manual fallback and travel cutoffs", () => {
  const check = (date: string) =>
    passportValidity(date, "2028-01-31", "2028-03-31");
  expect(addMonthsIso("2028-01-31", 1)).toBe("2028-02-29");
  for (const d of ["2028-02-30", "2028-01-31", "2027-03-01", "2028-04-30"])
    expect(check(d)?.blocked).toBe(true);
  expect(check("2028-09-30")?.blocked).toBe(false);
  expect(check("2028-10-01")).toBeNull();
  expect(check("")).toBeNull();
});
it("builds consistent package previews when generation fails or succeeds", () => {
  const facts = {
    name: "Luxury",
    notes: "Near the mosque",
    inclusions: ["Train", "Breakfast"],
    durationDays: "12",
  };
  const other = { name: "Economy", description: "", inclusions: ["Train"] };
  const manual = packageDraft(facts, other, "invalid");
  expect(manual.ai).toBe(false);
  expect(manual.description.split("Compared with")[1]).toContain("Breakfast");
  expect(manual.description.split("Compared with")[1]).not.toContain("Train");
  expect(
    packageDraft(
      facts,
      other,
      JSON.stringify({
        overview: "Relax",
        highlights: ["Train"],
        difference: "Closer",
      }),
    ),
  ).toEqual({
    ai: true,
    description:
      "Relax\n\nWhat’s included\n• Train\n\nCompared with Economy\nCloser",
  });
});
