import { expect, it } from "vitest";
import { analyticsPeriod } from "../src/services/analyticsPeriod";
import { portraitCrop, portraitUrl } from "../../raudah-travels/src/lib/portrait";

it("starts reporting periods on Lagos calendar boundaries", () => {
  const now = new Date("2023-12-31T23:00:00Z");
  for (const period of ["week","month","quarter","year"]) {
    expect(analyticsPeriod(period, undefined, undefined, now)?.start).toEqual(now);
  }
  expect(analyticsPeriod("quarter", undefined, undefined, now)?.end.toISOString()).toBe("2024-03-31T23:00:00.000Z");
  expect(analyticsPeriod("month", "13", "2025")).toBeNull();
  expect(analyticsPeriod("month", "01")).toBeNull();
});

it("never substitutes a shared avatar or a known passport document", () => {
  const person = { profilePhotoUrl: "", user: {avatarUrl: "/photos/parent.jpg"} };
  expect(portraitUrl(person)).toBe("");
  expect(portraitUrl({profilePhotoUrl: "/api/admin/ai-registrations/123/passport-image"})).toBe("");
  expect(portraitUrl({profilePhotoUrl: "/private/passports%2Fscan.png"})).toBe("");
  expect(portraitUrl({profilePhotoUrl: "/file/scan?sig=1", passportCopyUrl: "/file/scan?sig=2"})).toBe("");
  expect(portraitUrl({profilePhotoUrl: "/photos/face.jpg"})).toBe("/photos/face.jpg");
});

it("keeps mixed magnitude coordinates on the same scale", () => {
  const expected = portraitCrop({xmin:.04, ymin:.09, xmax:.30, ymax:.62}, 1200, 800);
  expect(portraitCrop({xmin:40, ymin:90, xmax:300, ymax:620},1200,800)).toEqual(expected);
  expect(portraitCrop({xmin:4, ymin:9, xmax:30, ymax:62},1200,800)).toEqual(expected);
  expect(expected.x + expected.width / 2).toBeCloseTo(17);
  expect(expected.width * 1200 / (expected.height * 800)).toBeCloseTo(5/6);
});

it("rejects a full document crop and bounds portrait crops at image edges", () => {
  expect(portraitCrop({xmin:0,ymin:0,xmax:1,ymax:1}, 800, 600)).toEqual(portraitCrop(null,800,600));
  const crop = portraitCrop({xmin:.8,ymin:.6,xmax:1,ymax:1},800,600);
  expect(crop.x + crop.width).toBeCloseTo(100);
  expect(crop.y + crop.height).toBeCloseTo(100);
});
