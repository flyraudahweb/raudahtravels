type Box = { xmin: number; ymin: number; xmax: number; ymax: number };
export const portraitAspect = 5 / 6;

export function portraitCrop(box: Box | null | undefined, width: number, height: number, document = true) {
  // One coordinate system per rectangle, including edges close to zero.
  let cx = document ? .17 : .5, cy = document ? .39 : .5;
  let h = document ? Math.min(.6 * height, .29 * width / portraitAspect) : .94 * height;
  if (box && Object.values(box).every(Number.isFinite)) {
    const max = Math.max(box.xmax, box.ymax);
    const scale = max <= 1 ? 1 : max <= 100 ? 100 : 1000;
    const x = box.xmin / scale, y = box.ymin / scale;
    const w = box.xmax / scale - x, bh = box.ymax / scale - y;
    if (x >= 0 && y >= 0 && x+w <= 1 && y+bh <= 1 && w >= .025 && w <= .55 && bh >= .04 && bh <= .85) {
      cx = x + w/2;
      cy = y + bh/2;
      h = Math.max(bh * height, w * width / portraitAspect) * 1.06;
    }
  }
  h = Math.min(h, height, width / portraitAspect, document ? width * .52 / portraitAspect : height);
  const w = h * portraitAspect;
  const offset = (center: number, size: number) => Math.max(0, Math.min(1-size, center-size/2))*100;
  return { unit: "%" as const, x: offset(cx, w/width), y: offset(cy, h/height), width: w/width*100, height: h/height*100 };
}

export function portraitUrl(person: { profilePhotoUrl?: string | null; passportCopyUrl?: string | null }) {
  const photo = person.profilePhotoUrl?.trim();
  if (!photo || photo === person.passportCopyUrl || /["<>]/.test(photo)) return "";
  if (/^data:image\/(jpeg|png|webp);base64,/i.test(photo)) return photo;
  try {
    const path = (value: string) => decodeURIComponent(new URL(value, "https://local.invalid").pathname);
    const file = path(photo);
    if (/^(?!https?:)[a-z]+:/i.test(photo) || /(?:^|\/)passports?(?:[-_](?:image|copy))?(?:\/|$)|\.pdf$/i.test(file) ||
        (person.passportCopyUrl && file === path(person.passportCopyUrl))) return "";
    return photo;
  } catch { return ""; }
}

// Don't expose full landscape scans accidentally uploaded in the portrait slot.
export function showPortrait(img: HTMLImageElement) {
  if (img.naturalWidth && img.naturalWidth <= img.naturalHeight * 1.05) img.style.visibility = "visible";
  else img.replaceWith(img.ownerDocument.createTextNode("Photo needed"));
}

export function preparePrintedPortraits(doc: Document) {
  doc.querySelectorAll<HTMLImageElement>("img[data-portrait]").forEach(img => {
    if (img.complete) showPortrait(img);
    else img.onload = img.onerror = () => showPortrait(img);
  });
}
