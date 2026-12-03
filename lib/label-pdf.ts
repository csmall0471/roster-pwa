// Turns Shippo shipping labels into pages for the printer you have: a 4×6
// thermal label printer (one upright 4×6 page per label) or a regular printer
// (one label per letter page, turned sideways in the top half, actual size).
//
// Labels arrive in two shapes: native 4×6 pages (bought as PDF_4x6) and
// Shippo's letter pages (bought as "PDF"), where the label is one big image
// turned sideways in the top half. For the second kind the label image is
// found in the page's drawing commands, cut out and turned upright.

import {
  PDFDocument,
  PDFName,
  PDFRawStream,
  PDFStream,
  PDFArray,
  PDFDict,
  StandardFonts,
  decodePDFRawStream,
  degrees,
  type PDFPage,
} from "pdf-lib";

export type PrintSize = "4x6" | "letter";

type Box = { left: number; bottom: number; right: number; top: number };
/** Which way the top of the label points, in the page's own coordinates. */
type Dir = "right" | "up" | "left" | "down";
const ANGLE: Record<Dir, number> = { right: 0, up: 90, left: 180, down: 270 };

const PT = 72;
const LABEL_W = 4 * PT;
const LABEL_H = 6 * PT;
const LETTER_W = 8.5 * PT;
const LETTER_H = 11 * PT;

type Matrix = [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** m × n in PDF's row-vector convention (what `cm` does: CTM' = m × CTM). */
function multiply(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}

function pageContent(page: PDFPage): string {
  const contents = page.node.Contents();
  if (!contents) return "";
  const streams =
    contents instanceof PDFArray
      ? contents.asArray().map((r) => page.doc.context.lookup(r))
      : [contents];
  const parts: string[] = [];
  for (const s of streams) {
    if (s instanceof PDFRawStream) parts.push(Buffer.from(decodePDFRawStream(s).decode()).toString("latin1"));
    else if (s instanceof PDFStream) parts.push(Buffer.from(s.getContents()).toString("latin1"));
  }
  return parts.join("\n");
}

const DELIM = new Set(["(", ")", "<", ">", "[", "]", "{", "}", "/", "%"]);
const isSpace = (c: string) => c === " " || c === "\n" || c === "\r" || c === "\t" || c === "\f" || c === "\0";

type Placed = { name: string; ctm: Matrix };

/** Every XObject the page draws (`/Name Do`) with the transform in force at that moment. */
function placedXObjects(content: string): Placed[] {
  const out: Placed[] = [];
  const stack: Matrix[] = [];
  let ctm: Matrix = IDENTITY;
  let operands: (number | string)[] = [];
  let i = 0;
  const n = content.length;
  while (i < n) {
    const c = content[i];
    if (isSpace(c)) {
      i++;
    } else if (c === "%") {
      while (i < n && content[i] !== "\n" && content[i] !== "\r") i++;
    } else if (c === "(") {
      let depth = 0;
      for (; i < n; i++) {
        if (content[i] === "\\") i++;
        else if (content[i] === "(") depth++;
        else if (content[i] === ")" && --depth === 0) break;
      }
      i++;
      operands.push("(str)");
    } else if (c === "<" && content[i + 1] === "<") {
      i += 2;
    } else if (c === ">" && content[i + 1] === ">") {
      i += 2;
    } else if (c === "<") {
      const end = content.indexOf(">", i);
      i = end < 0 ? n : end + 1;
      operands.push("(hex)");
    } else if (c === "/") {
      let j = i + 1;
      while (j < n && !isSpace(content[j]) && !DELIM.has(content[j])) j++;
      operands.push(content.slice(i, j));
      i = j;
    } else if (DELIM.has(c)) {
      i++;
    } else {
      let j = i;
      while (j < n && !isSpace(content[j]) && !DELIM.has(content[j])) j++;
      const tok = content.slice(i, j);
      i = j;
      if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(tok)) {
        operands.push(Number(tok));
        continue;
      }
      if (tok === "q") stack.push(ctm);
      else if (tok === "Q") ctm = stack.pop() ?? IDENTITY;
      else if (tok === "cm") {
        const m = operands.slice(-6);
        if (m.length === 6 && m.every((x) => typeof x === "number")) ctm = multiply(m as Matrix, ctm);
      } else if (tok === "Do") {
        const name = operands[operands.length - 1];
        if (typeof name === "string" && name.startsWith("/")) out.push({ name: name.slice(1), ctm });
      } else if (tok === "BI") {
        // Inline image: binary data runs to "EI"; nothing in it matters here.
        const end = content.slice(i).search(/\sEI(\s|$)/);
        i = end < 0 ? n : i + end + 3;
      }
      operands = [];
    }
  }
  return out;
}

/** The biggest image on the page that is shaped like a shipping label, and which way its top points. */
function labelImage(page: PDFPage): { box: Box; up: Dir } | null {
  let placed: Placed[];
  try {
    placed = placedXObjects(pageContent(page));
  } catch {
    return null;
  }
  const xobjects = page.node.Resources()?.lookup(PDFName.of("XObject"));
  if (!(xobjects instanceof PDFDict)) return null;

  let best: { box: Box; up: Dir; area: number } | null = null;
  for (const p of placed) {
    const obj = page.doc.context.lookup(xobjects.get(PDFName.of(p.name)));
    const subtype = obj instanceof PDFStream ? obj.dict.get(PDFName.of("Subtype")) : undefined;
    if (subtype?.toString() !== "/Image") continue;
    const [a, b, c, d, e, f] = p.ctm;
    // An image fills the unit square; its top row sits at v = 1.
    const xs = [e, a + e, c + e, a + c + e];
    const ys = [f, b + f, d + f, b + d + f];
    const box = { left: Math.min(...xs), right: Math.max(...xs), bottom: Math.min(...ys), top: Math.max(...ys) };
    const w = box.right - box.left;
    const h = box.top - box.bottom;
    const long = Math.max(w, h);
    const short = Math.min(w, h);
    // About 4×6: at least 5 in long, 3.3 in short, ratio 1.3–1.7.
    if (long < 5 * PT || short < 3.3 * PT || long / short < 1.3 || long / short > 1.7) continue;
    const up: Dir = Math.abs(d) >= Math.abs(c) ? (d > 0 ? "up" : "down") : c > 0 ? "right" : "left";
    if (!best || w * h > best.area) best = { box, up, area: w * h };
  }
  return best && { box: best.box, up: best.up };
}

function fullPage(page: PDFPage): Box {
  const mb = page.getMediaBox();
  return { left: mb.x, bottom: mb.y, right: mb.x + mb.width, top: mb.y + mb.height };
}

/** A page that is already about 4×6 (either way round). */
function isLabelSized(page: PDFPage): boolean {
  const { width, height } = page.getSize();
  const long = Math.max(width, height);
  const short = Math.min(width, height);
  return Math.abs(long - LABEL_H) < 0.5 * PT && Math.abs(short - LABEL_W) < 0.5 * PT;
}

/** Where the label is on a source page and which way is up, in the page's own coordinates. */
function findLabel(page: PDFPage): { box: Box; up: Dir; whole: boolean } {
  const rotation = ((page.getRotation().angle % 360) + 360) % 360;
  // Shown upright → in the page's own coordinates "up" is turned back by /Rotate.
  const shownUp = (ANGLE.up + rotation) % 360;
  const toDir = (deg: number): Dir => (["right", "up", "left", "down"] as Dir[])[Math.round(deg / 90) % 4];

  if (isLabelSized(page)) {
    const { width, height } = page.getSize();
    const portrait = rotation % 180 === 0 ? height >= width : width >= height;
    if (portrait) return { box: fullPage(page), up: toDir(shownUp), whole: true };
    // A sideways 4×6 page: trust the label image's direction when there is one.
    const img = labelImage(page);
    return { box: fullPage(page), up: img?.up ?? toDir((shownUp + 90) % 360), whole: true };
  }
  const img = labelImage(page);
  if (img) return { ...img, whole: false };
  return { box: fullPage(page), up: toDir(shownUp), whole: true };
}

/** Draws `box` of `src` into the target rect, turned so the label's top points `target`. */
async function place(
  out: PDFDocument,
  dest: PDFPage,
  src: PDFPage,
  label: { box: Box; up: Dir },
  target: Dir,
  rect: { x: number; y: number; width: number; height: number },
  maxScale = Infinity,
) {
  const embedded = await out.embedPage(src, label.box);
  const rot = (((ANGLE[target] - ANGLE[label.up]) % 360) + 360) % 360;
  const turned = rot === 90 || rot === 270;
  const w = embedded.width;
  const h = embedded.height;
  const s = Math.min(maxScale, rect.width / (turned ? h : w), rect.height / (turned ? w : h));
  const sw = w * s;
  const sh = h * s;
  const fw = turned ? sh : sw;
  const fh = turned ? sw : sh;
  // Lower-left of the turned footprint, centred in the rect.
  const x0 = rect.x + (rect.width - fw) / 2;
  const y0 = rect.y + (rect.height - fh) / 2;
  const origin =
    rot === 0 ? [x0, y0] : rot === 90 ? [x0 + sh, y0] : rot === 180 ? [x0 + sw, y0 + sh] : [x0, y0 + sw];
  dest.drawPage(embedded, { x: origin[0], y: origin[1], xScale: s, yScale: s, rotate: degrees(rot) });
}

/** Adds one Shippo label PDF to `out` as print-ready pages. Throws if the PDF can't be read. */
export async function appendLabel(out: PDFDocument, bytes: Uint8Array, size: PrintSize): Promise<void> {
  const src = await PDFDocument.load(bytes);
  for (const page of src.getPages()) {
    const label = findLabel(page);
    if (size === "4x6") {
      const dest = out.addPage([LABEL_W, LABEL_H]);
      await place(out, dest, page, label, "up", { x: 0, y: 0, width: LABEL_W, height: LABEL_H });
    } else if (!isLabelSized(page)) {
      // Already a full sheet (Shippo's letter layout): print it as it is.
      const [copy] = await out.copyPages(src, [src.getPages().indexOf(page)]);
      out.addPage(copy);
    } else {
      // A 4×6 label on letter paper: sideways in the top half, actual size,
      // top of the label to the left (how Shippo lays out its letter labels).
      const dest = out.addPage([LETTER_W, LETTER_H]);
      const margin = 0.5 * PT;
      await place(
        out,
        dest,
        page,
        label,
        "left",
        { x: margin, y: LETTER_H / 2, width: LETTER_W - 2 * margin, height: LETTER_H / 2 - margin },
        LABEL_H / Math.max(label.box.right - label.box.left, label.box.top - label.box.bottom),
      );
    }
  }
}

/** A first page that says which labels couldn't be fetched, sized for the printer. */
export async function addMissingNotice(out: PDFDocument, missing: string[], size: PrintSize) {
  const font = await out.embedFont(StandardFonts.HelveticaBold);
  const body = await out.embedFont(StandardFonts.Helvetica);
  const [w, h] = size === "4x6" ? [LABEL_W, LABEL_H] : [LETTER_W, LETTER_H];
  const page = out.insertPage(0, [w, h]);
  const x = size === "4x6" ? 20 : 54;
  page.drawText(`${missing.length} label${missing.length === 1 ? "" : "s"} missing`, { x, y: h - 40, size: 18, font });
  page.drawText("Couldn't download from Shippo. Try printing these again:", { x, y: h - 66, size: 9, font: body });
  missing.slice(0, 24).forEach((name, i) => {
    // The built-in font only covers Latin-1.
    const safe = name.slice(0, 40).replace(/[^\x20-\x7E -ÿ]/g, "?");
    page.drawText(`- ${safe}`, { x, y: h - 88 - i * 13, size: 10, font: body });
  });
}
