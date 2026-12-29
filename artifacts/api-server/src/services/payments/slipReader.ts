import { createRequire } from "node:module";
import { authorizedSlipCheck } from "./receiptPdf";
import { imageMime, MAX_MEDIA_BYTES } from "../channels/media";

export type Slip = { id: string } | { reference: string } | { help: true };
const uuid =
  /RDH-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i;
const booking = /RDH-[a-z0-9]{4,20}/i;

export function textCheck(input: string): Slip | null {
  const command = input.match(/^\/?verify(?:\s+(.+))?$/i);
  const ref = (command?.[1] ?? input).trim();
  if (uuid.exec(ref)?.[0] === ref)
    return { reference: "RDH-" + ref.slice(4).toLowerCase() };
  if (booking.exec(ref)?.[0] === ref) return { reference: ref.toUpperCase() };
  if (command)
    return /^[\w.=-]{4,128}$/.test(ref) && command[1]
      ? { reference: ref }
      : { help: true };
  return null;
}

export function readReferences(text: string): Slip | null {
  const normalized = text.replace(/\s*[-–]\s*/g, "-");
  const values = [
    ...new Set(
      normalized.match(/\bRDH-[a-z0-9-]+/gi)?.map((v) => v.toUpperCase()) ?? [],
    ),
  ];
  const transactions = values.filter((v) => uuid.test(v));
  if (transactions.length === 1 && values.length <= 2)
    return textCheck(transactions[0]) ?? { help: true };
  if (values.length === 1) return textCheck(values[0]) ?? { help: true };
  return values.length ||
    /\b(payment|transaction|paystack|receipt|transfer|credited|debited|booking slip)\b/i.test(
      text,
    )
    ? { help: true }
    : null;
}

export function readCode(data: string): Slip | null {
  if (!data.includes("/api/payments/receipts/check")) return null;
  try {
    const url = new URL(data);
    const id = authorizedSlipCheck(Object.fromEntries(url.searchParams));
    return id ? { id } : { help: true };
  } catch {
    return { help: true };
  }
}

// One local OCR task at a time per process, queued sequentially up to a small bound.
// Never send financial images to a remote OCR endpoint.
const MAX_OCR_QUEUE_WAITERS = 8;
let ocrTail: Promise<void> = Promise.resolve();
let ocrWaiting = 0;

async function runOcrWorker(input: Buffer): Promise<string> {
  const { createWorker } = await import("tesseract.js");
  const { langPath } = createRequire(import.meta.url)(
    "@tesseract.js-data/eng",
  );
  const worker = await createWorker("eng", 1, {
    langPath,
    cacheMethod: "none",
    errorHandler: () => {},
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      worker.recognize(input).then((r) => r.data.text),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve(""), 9000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

async function recognize(input: Buffer) {
  if (ocrWaiting >= MAX_OCR_QUEUE_WAITERS) return "";
  ocrWaiting++;
  const previous = ocrTail;
  let release!: () => void;
  ocrTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await previous;
    ocrWaiting--;
    return await runOcrWorker(input);
  } finally {
    release();
  }
}

export async function inspectMedia(
  buffer: Buffer,
): Promise<Slip | "unclear" | null> {
  if (buffer.length > MAX_MEDIA_BYTES) return { help: true };
  if (buffer.toString("ascii", 0, 5) === "%PDF-") {
    const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = getDocument({
      data: new Uint8Array(buffer),
      useSystemFonts: false,
      disableFontFace: true,
      maxImageSize: 4000000,
    });
    try {
      const page = await (await task.promise).getPage(1);
      for (const link of await page.getAnnotations()) {
        const signed = typeof link.url === "string" && readCode(link.url);
        if (signed) return signed;
      }
      const text = (await page.getTextContent()).items
        .map((i) => ("str" in i ? i.str : ""))
        .join(" ");
      return readReferences(text) ?? { help: true };
    } finally {
      await task.destroy();
    }
  }
  imageMime(buffer);
  const { default: sharp } = await import("sharp");
  const { default: decode } = await import("jsqr");
  const source = sharp(buffer, { limitInputPixels: 25000000 })
    .rotate()
    .resize(1500, 1800, { fit: "inside", withoutEnlargement: true })
    .toColourspace("srgb")
    .ensureAlpha();
  const { data, info } = await source
    .clone()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const code = decode(
    new Uint8ClampedArray(data.buffer, data.byteOffset, data.length),
    info.width,
    info.height,
    { inversionAttempts: "dontInvert" },
  );
  const signed = code && readCode(code.data);
  if (signed) return signed;
  const text = await recognize(await source.greyscale().png().toBuffer()).catch(
    () => "",
  );
  return (
    readReferences(text) ??
    (/passport|passeport|nationality|surname|place of birth|P<[A-Z]{3}/i.test(
      text,
    )
      ? null
      : "unclear")
  );
}
