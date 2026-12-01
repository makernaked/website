import { jsPDF } from "jspdf";
import { emptyBounds, extendBounds, worldContours } from "./geometry";
import { worldEdges } from "./regions";
import { patternStats } from "./pattern";
import type { State } from "./store";
import { coverBar, PAPERS, planTiles, printBounds, tileAt, tileLabel, type TilePlan } from "./tiles";
import type { Bounds, Island, Nail, Pt } from "./types";
import { formatLengthWithUnit, formatLongLength, MM_PER_IN } from "./units";

/** Liang–Barsky segment clipping. */
function clip(x0: number, y0: number, x1: number, y1: number, b: Bounds): [number, number, number, number] | null {
  let t0 = 0;
  let t1 = 1;
  const dx = x1 - x0;
  const dy = y1 - y0;
  const p = [-dx, dx, -dy, dy];
  const q = [x0 - b.minX, b.maxX - x0, y0 - b.minY, b.maxY - y0];
  for (let i = 0; i < 4; i++) {
    if (p[i] === 0) {
      if (q[i] < 0) return null;
    } else {
      const r = q[i] / p[i];
      if (p[i] < 0) {
        if (r > t1) return null;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return null;
        if (r < t1) t1 = r;
      }
    }
  }
  return [x0 + t0 * dx, y0 + t0 * dy, x0 + t1 * dx, y0 + t1 * dy];
}

type RGB = [number, number, number];

interface Label {
  box: Bounds;
  size: number;
}

interface LabelItem {
  /** The nail it belongs to. */
  x: number;
  y: number;
  text: string;
  /** Font sizes to try, largest first. */
  sizes: number[];
  /** A shape tag: bold, with this much room around the text for its dark box. */
  pad?: number;
}

/** Half the width of a registration mark's diamond. */
const MARK = 3;
const TAG_PAD = 0.6;

/** A string's tag: its shape's letter, plus which string if the shape has more than one. */
const islandTag = (isl: Island) => (isl.part ? `${isl.label}·${isl.part.index}` : isl.label);

/**
 * Where each label goes (the text sits on the box's bottom edge, inside any
 * padding): the first spot around its nail clear of outlines, nail marks,
 * blocked areas and labels already placed, trying beside the nail, then a
 * little further out, then smaller text; failing that, the least crowded spot.
 */
function placeLabels(
  doc: jsPDF,
  items: LabelItem[],
  nails: { x: number; y: number }[],
  lines: ArrayLike<number>[],
  nailR: number,
  arm: number,
  blocked: Bounds[] = [],
): Label[] {
  const cell = 5;
  const grid = new Map<string, { segs: number[]; nails: number[]; boxes: Bounds[] }>();
  const at = (i: number, j: number) => {
    const k = `${i},${j}`;
    let c = grid.get(k);
    if (!c) grid.set(k, (c = { segs: [], nails: [], boxes: [] }));
    return c;
  };
  const cells = (b: Bounds, visit: (c: ReturnType<typeof at>) => void) => {
    for (let i = Math.floor(b.minX / cell); i <= Math.floor(b.maxX / cell); i++)
      for (let j = Math.floor(b.minY / cell); j <= Math.floor(b.maxY / cell); j++) visit(at(i, j));
  };
  const segs: number[] = [];
  const addSeg = (x0: number, y0: number, x1: number, y1: number) => {
    const k = segs.length;
    segs.push(x0, y0, x1, y1);
    cells({ minX: Math.min(x0, x1), maxX: Math.max(x0, x1), minY: Math.min(y0, y1), maxY: Math.max(y0, y1) }, (c) => c.segs.push(k));
  };
  for (const l of lines) for (let i = 0; i < l.length; i += 4) addSeg(l[i], l[i + 1], l[i + 2], l[i + 3]);
  nails.forEach((n, k) => {
    addSeg(n.x - arm, n.y, n.x + arm, n.y);
    addSeg(n.x, n.y - arm, n.x, n.y + arm);
    at(Math.floor(n.x / cell), Math.floor(n.y / cell)).nails.push(k);
  });
  for (const b of blocked) cells(b, (c) => c.boxes.push(b));

  const pad = 0.25;
  const hits = (b: Bounds) => {
    const q = { minX: b.minX - pad, maxX: b.maxX + pad, minY: b.minY - pad, maxY: b.maxY + pad };
    let count = 0;
    const seen = new Set<number>();
    cells({ minX: q.minX - nailR, maxX: q.maxX + nailR, minY: q.minY - nailR, maxY: q.maxY + nailR }, (c) => {
      for (const k of c.segs) {
        if (seen.has(k)) continue;
        seen.add(k);
        if (clip(segs[k], segs[k + 1], segs[k + 2], segs[k + 3], q)) count++;
      }
      for (const k of c.nails) {
        const n = nails[k];
        const dx = Math.max(q.minX - n.x, 0, n.x - q.maxX);
        const dy = Math.max(q.minY - n.y, 0, n.y - q.maxY);
        if (Math.hypot(dx, dy) < nailR) count++;
      }
      for (const o of c.boxes) if (o.minX < q.maxX && o.maxX > q.minX && o.minY < q.maxY && o.maxY > q.minY) count += 2;
    });
    return count;
  };

  const placed = items.map((n) => {
    const pad = n.pad ?? 0;
    doc.setFont("helvetica", n.pad === undefined ? "normal" : "bold");
    let best: Label | null = null;
    let bestHits = Infinity;
    search: for (const size of n.sizes) {
      doc.setFontSize(size);
      const w = doc.getTextWidth(n.text) + 2 * pad;
      const h = size * 0.3528 * 0.72 + 2 * pad;
      for (const more of [0, 1.2]) {
        const d = nailR + 0.35 + more;
        const e = arm + 0.35 + more;
        const spots: [number, number][] = [
          [n.x + d, n.y + d],
          [n.x - d - w, n.y + d],
          [n.x + d, n.y - d - h],
          [n.x - d - w, n.y - d - h],
          [n.x + e, n.y - h / 2],
          [n.x - e - w, n.y - h / 2],
          [n.x - w / 2, n.y + e],
          [n.x - w / 2, n.y - e - h],
        ];
        for (const [x, y] of spots) {
          const box = { minX: x, maxX: x + w, minY: y, maxY: y + h };
          const k = hits(box);
          if (k < bestHits) {
            bestHits = k;
            best = { box, size };
          }
          if (!k) break search;
        }
      }
    }
    cells(best!.box, (c) => c.boxes.push(best!.box));
    return best!;
  });
  doc.setFont("helvetica", "normal");
  return placed;
}

/** A shape tag on the page: the letter in white on a dark box (x, y is the box's top-left). */
function drawTag(doc: jsPDF, text: string, size: number, x: number, y: number, w: number, h: number, pad: number) {
  doc.setFillColor(30, 30, 30);
  doc.roundedRect(x, y, w, h, pad, pad, "F");
  doc.setFont("helvetica", "bold");
  doc.setFontSize(size);
  doc.setTextColor(255);
  doc.text(text, x + pad, y + h - pad);
  doc.setFont("helvetica", "normal");
}

/**
 * Registration marks, two along each seam on every page, each slid along its
 * seam to the nearest spot clear of nails, and of outlines where it can be.
 */
function placeMarks(t: TilePlan, vSeams: number[], hSeams: number[], nails: Nail[], lines: ArrayLike<number>[], arm: number): Pt[] {
  // A mark's arms reach half a millimetre short of a nail's crosshair.
  const clear = MARK + 1.5 + arm + 0.5;
  const marks: Pt[] = [];
  const place = (pt: (v: number) => Pt, start: number, lo: number, hi: number) => {
    const a = pt(lo);
    const b = pt(hi);
    const band: Bounds = { minX: a[0] - clear, maxX: b[0] + clear, minY: Math.min(a[1], b[1]) - clear, maxY: Math.max(a[1], b[1]) + clear };
    const inBand = (x: number, y: number) => x >= band.minX && x <= band.maxX && y >= band.minY && y <= band.maxY;
    const near = nails.filter((n) => inBand(n.x, n.y));
    const segs: number[] = [];
    for (const l of lines)
      for (let i = 0; i < l.length; i += 4) {
        if (Math.max(l[i], l[i + 2]) < band.minX || Math.min(l[i], l[i + 2]) > band.maxX) continue;
        if (Math.max(l[i + 1], l[i + 3]) < band.minY || Math.min(l[i + 1], l[i + 3]) > band.maxY) continue;
        segs.push(l[i], l[i + 1], l[i + 2], l[i + 3]);
      }
    let best = start;
    let bestScore = Infinity;
    search: for (let step = 0; step <= hi - lo; step++)
      for (const v of step ? [start + step, start - step] : [start]) {
        if (v < lo || v > hi) continue;
        const [x, y] = pt(v);
        let score = 0;
        for (const n of near) if (Math.hypot(n.x - x, n.y - y) < clear) score += 10;
        const box = { minX: x - MARK, maxX: x + MARK, minY: y - MARK, maxY: y + MARK };
        for (let i = 0; i < segs.length; i += 4) if (clip(segs[i], segs[i + 1], segs[i + 2], segs[i + 3], box)) score++;
        if (score < bestScore) {
          bestScore = score;
          best = v;
        }
        if (!score) break search;
      }
    marks.push(pt(best));
  };
  for (const x of vSeams)
    for (let r = 0; r < t.rows; r++)
      for (const f of [0.25, 0.75]) {
        const top = t.top - r * t.sy;
        place((y) => [x, y], top - t.ah * f, top - t.ah * (f + 0.2), top - t.ah * (f - 0.2));
      }
  for (const y of hSeams)
    for (let c = 0; c < t.cols; c++)
      for (const f of [0.25, 0.75]) {
        const left = t.x0 + c * t.sx;
        place((x) => [x, y], left + t.aw * f, left + t.aw * (f - 0.2), left + t.aw * (f + 0.2));
      }
  return marks;
}

export function buildPDF(s: State): Blob {
  const p = s.pattern;
  const content = printBounds(s);
  if (!p || !content) throw new Error("Calculate the nail pattern first.");
  const ps = s.print;
  const t = planTiles(content, ps);
  const orient = t.pw > t.ph ? "l" : "p";
  const doc = new jsPDF({ unit: "mm", format: [t.pw, t.ph], orientation: orient, compress: true });
  const m = ps.margin;
  const overlap = t.aw - t.sx;
  const nailR = s.settings.nailDiameter / 2;
  const unitsIn = s.units === "in";
  // Drawn this much smaller than life so the printer's enlargement brings it back to true size.
  const fix = 1 / (ps.scale || 1);

  const style = (rgb: RGB, width: number, dash: number[] = []) => {
    doc.setDrawColor(...rgb);
    doc.setLineWidth(width);
    doc.setLineDashPattern(dash, 0);
  };

  // Seams between tiles, in world coordinates.
  const vSeams = Array.from({ length: t.cols - 1 }, (_, i) => t.x0 + (i + 1) * t.sx + overlap / 2);
  const hSeams = Array.from({ length: t.rows - 1 }, (_, i) => t.top - (i + 1) * t.sy - overlap / 2);
  const arm = nailR + 1.2;
  const outlines = s.objects.filter((o) => o.type === "art").map(worldEdges);
  const marks = placeMarks(t, vSeams, hSeams, p.nails, outlines, arm);

  const stats = patternStats(p, s.settings.nailDiameter);
  const pageCount = t.cols * t.rows;

  drawCover(doc, s, t, stats, pageCount);

  // Each string's tag goes by the nail it starts on, so the stringing order can be found on the board.
  const starts = ps.sequence ? p.islands.filter((i) => i.sequence.length > 1) : [];
  const items: LabelItem[] = [
    ...starts.map((isl) => {
      const n = p.nails[isl.sequence[0]];
      return { x: n.x, y: n.y, text: islandTag(isl), sizes: [8, 7], pad: TAG_PAD };
    }),
    ...(ps.labels ? p.nails.map((n) => ({ x: n.x, y: n.y, text: n.label, sizes: [6, 5] })) : []),
  ];
  // Labels keep off the registration marks.
  const markLines = marks.flatMap(([x, y]) => [x - MARK - 1.5, y, x + MARK + 1.5, y, x, y - MARK - 1.5, x, y + MARK + 1.5]);
  const markBoxes = marks.map(([x, y]) => ({ minX: x - MARK, maxX: x + MARK, minY: y - MARK, maxY: y + MARK }));
  const placed = items.length ? placeLabels(doc, items, p.nails, [...outlines, markLines], nailR, arm, markBoxes) : [];
  const tags = placed.slice(0, starts.length);
  const labels = placed.slice(starts.length);

  for (let r = 0; r < t.rows; r++) {
    for (let c = 0; c < t.cols; c++) {
      doc.addPage([t.pw, t.ph], orient);
      const left = t.x0 + c * t.sx;
      const top = t.top - r * t.sy;
      const rect: Bounds = { minX: left, maxX: left + t.aw, minY: top - t.ah, maxY: top };
      // Page positions, drawn smaller (or larger) about the page centre to make up for the printer.
      const PX = (v: number) => t.pw / 2 + (v - t.pw / 2) * fix;
      const PY = (v: number) => t.ph / 2 + (v - t.ph / 2) * fix;
      const X = (x: number) => PX(m + (x - left));
      const Y = (y: number) => PY(m + (top - y));
      const seg = (x0: number, y0: number, x1: number, y1: number) => {
        const k = clip(x0, y0, x1, y1, rect);
        if (k) doc.line(X(k[0]), Y(k[1]), X(k[2]), Y(k[3]));
      };

      if (ps.grid) {
        const step = unitsIn ? MM_PER_IN : 10;
        style([228, 228, 228], 0.1);
        for (let x = Math.ceil(rect.minX / step) * step; x <= rect.maxX; x += step) seg(x, rect.minY, x, rect.maxY);
        for (let y = Math.ceil(rect.minY / step) * step; y <= rect.maxY; y += step) seg(rect.minX, y, rect.maxX, y);
      }

      style([150, 150, 150], 0.2, [3, 2]);
      seg(0, rect.minY, 0, rect.maxY);
      seg(rect.minX, 0, rect.maxX, 0);

      for (const o of s.objects) {
        if (o.type === "ref" ? !ps.refs : !ps.outline) continue;
        if (o.type === "art") {
          style([140, 140, 140], 0.25);
          const segs = worldEdges(o);
          for (let i = 0; i < segs.length; i += 4) seg(segs[i], segs[i + 1], segs[i + 2], segs[i + 3]);
          continue;
        }
        style([90, 160, 220], 0.25, [2, 1.5]);
        for (const ct of worldContours(o)) {
          const n = ct.pts.length;
          for (let i = 0; i < (ct.closed ? n : n - 1); i++) {
            const a = ct.pts[i];
            const b = ct.pts[(i + 1) % n];
            seg(a[0], a[1], b[0], b[1]);
          }
        }
      }

      if (ps.strings) {
        style([205, 205, 205], 0.1);
        for (const isl of p.islands)
          for (let k = 1; k < isl.sequence.length; k++) {
            const a = p.nails[isl.sequence[k - 1]];
            const b = p.nails[isl.sequence[k]];
            seg(a.x, a.y, b.x, b.y);
          }
      }

      const onPage = (n: { x: number; y: number }) =>
        n.x - nailR >= rect.minX && n.x + nailR <= rect.maxX && n.y - nailR >= rect.minY && n.y + nailR <= rect.maxY;
      // Nail numbers, on white so strings don't run through them.
      labels.forEach(({ box, size }, k) => {
        const n = p.nails[k];
        if (!onPage(n)) return;
        // Text is drawn in the fill colour, so set each before use.
        doc.setFillColor(255, 255, 255);
        doc.rect(X(box.minX - 0.2), Y(box.maxY + 0.2), (box.maxX - box.minX + 0.4) * fix, (box.maxY - box.minY + 0.4) * fix, "F");
        doc.setFontSize(size * fix);
        doc.setTextColor(40);
        doc.text(n.label, X(box.minX), Y(box.minY));
      });
      tags.forEach(({ box, size }, k) => {
        if (!onPage(items[k])) return;
        drawTag(doc, items[k].text, size * fix, X(box.minX), Y(box.maxY), (box.maxX - box.minX) * fix, (box.maxY - box.minY) * fix, TAG_PAD * fix);
      });

      // Seams: this page is trimmed on its left/top seams and laid over its neighbours.
      vSeams.forEach((x, i) => {
        if (x < rect.minX || x > rect.maxX) return;
        const cut = i + 1 === c;
        style(cut ? [0, 0, 0] : [150, 150, 150], cut ? 0.25 : 0.15, cut ? [3, 2] : [0.6, 1.2]);
        seg(x, rect.minY, x, rect.maxY);
        doc.setFontSize(6 * fix);
        doc.setTextColor(cut ? 0 : 150);
        doc.text(cut ? "CUT" : "ALIGN", X(x) - fix, PY(m + 12), { angle: 90 });
      });
      hSeams.forEach((y, i) => {
        if (y < rect.minY || y > rect.maxY) return;
        const cut = i + 1 === r;
        style(cut ? [0, 0, 0] : [150, 150, 150], cut ? 0.25 : 0.15, cut ? [3, 2] : [0.6, 1.2]);
        seg(rect.minX, y, rect.maxX, y);
        doc.setFontSize(6 * fix);
        doc.setTextColor(cut ? 0 : 150);
        doc.text(cut ? "CUT" : "ALIGN", PX(m + 4), Y(y) - fix);
      });
      // Registration marks: a diamond with two quarters filled, so they can't be taken for a nail's circle and crosshair.
      style([0, 0, 0], 0.2);
      doc.setFillColor(0, 0, 0);
      for (const [x, y] of marks) {
        if (x < rect.minX - 5 || x > rect.maxX + 5 || y < rect.minY - 5 || y > rect.maxY + 5) continue;
        const d = MARK;
        seg(x - d - 1.5, y, x + d + 1.5, y);
        seg(x, y - d - 1.5, x, y + d + 1.5);
        seg(x - d, y, x, y + d);
        seg(x, y + d, x + d, y);
        seg(x + d, y, x, y - d);
        seg(x, y - d, x - d, y);
        if (x - d >= rect.minX && x + d <= rect.maxX && y - d >= rect.minY && y + d <= rect.maxY) {
          doc.triangle(X(x), Y(y), X(x + d), Y(y), X(x), Y(y + d), "F");
          doc.triangle(X(x), Y(y), X(x - d), Y(y), X(x), Y(y - d), "F");
        }
      }

      // Nails: outline at nail size plus a crosshair for centre-punching.
      style([0, 0, 0], 0.2);
      for (const n of p.nails) {
        if (n.x < rect.minX - arm || n.x > rect.maxX + arm || n.y < rect.minY - arm || n.y > rect.maxY + arm) continue;
        seg(n.x - arm, n.y, n.x + arm, n.y);
        seg(n.x, n.y - arm, n.x, n.y + arm);
        const inside = n.x - nailR >= rect.minX && n.x + nailR <= rect.maxX && n.y - nailR >= rect.minY && n.y + nailR <= rect.maxY;
        if (inside) doc.circle(X(n.x), Y(n.y), Math.max(nailR, 0.3) * fix, "S");
      }

      // Page label and a scale check, bottom right (under the next page's overlap when assembled).
      const bar = unitsIn ? MM_PER_IN : 25;
      const bx = m + t.aw - 2 - bar;
      const by = m + t.ah - 8;
      style([120, 120, 120], 0.3);
      doc.line(PX(bx), PY(by), PX(bx + bar), PY(by));
      doc.line(PX(bx), PY(by - 1), PX(bx), PY(by + 1));
      doc.line(PX(bx + bar), PY(by - 1), PX(bx + bar), PY(by + 1));
      doc.setFontSize(6 * fix);
      doc.setTextColor(120);
      doc.text(unitsIn ? "1 in" : "25 mm", PX(bx + bar / 2), PY(by - 1.2), { align: "center" });
      doc.setFontSize(12 * fix);
      doc.text(tileLabel(r, c), PX(m + t.aw - 2), PY(m + t.ah - 2), { align: "right" });
      doc.setFontSize(6 * fix);
      doc.text(`page ${r * t.cols + c + 1} of ${pageCount}`, PX(m + t.aw - 12), PY(m + t.ah - 2.4), { align: "right" });
    }
  }

  if (ps.sequence) drawSequence(doc, s, t, orient);
  return doc.output("blob");
}

function drawCover(
  doc: jsPDF,
  s: State,
  t: TilePlan,
  stats: ReturnType<typeof patternStats>,
  pageCount: number,
) {
  const p = s.pattern!;
  const u = s.units;
  const x = 15;
  let y = 22;
  doc.setTextColor(20);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(20);
  doc.text("String Art Nail Template", x, y);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(9);
  doc.setTextColor(110);
  y += 6;
  doc.text(`MakerNaked · ${new Date().toLocaleDateString()}`, x, y);

  doc.setTextColor(30);
  doc.setFontSize(10);
  y += 10;
  // Outer edge to outer edge of the nails (the printed area is padded beyond this).
  const nails = emptyBounds();
  for (const n of p.nails) extendBounds(nails, n.x, n.y);
  const W = nails.maxX - nails.minX + s.settings.nailDiameter;
  const H = nails.maxY - nails.minY + s.settings.nailDiameter;
  const info = [
    `Pattern size: ${formatLengthWithUnit(W, u, 1)} × ${formatLengthWithUnit(H, u, 1)}`,
    `Nails: ${stats.nails} in ${stats.shapes} shape${stats.shapes === 1 ? "" : "s"}${stats.strings > stats.shapes ? ` (${stats.strings} strings)` : ""}, spaced ${formatLengthWithUnit(s.settings.spacing, u)}`,
    `Nail diameter: ${formatLengthWithUnit(s.settings.nailDiameter, u)}`,
    `String: ${stats.lines} lines, about ${formatLongLength(stats.estimate, u)}`,
    `Pages: ${pageCount} (${t.rows} row${t.rows === 1 ? "" : "s"} × ${t.cols} column${t.cols === 1 ? "" : "s"}), ${PAPERS[s.print.paper].label}`,
  ];
  for (const line of info) {
    doc.text(line, x, y);
    y += 5.5;
  }

  y += 3;
  doc.setFont("helvetica", "bold");
  doc.text("Printing and assembly", x, y);
  doc.setFont("helvetica", "normal");
  y += 5.5;
  const steps = [
    "1. Print at 100% / Actual size. Turn off any 'Fit to page' scaling.",
    "2. Check the scale bar below with a ruler before assembling.",
    "3. Trim each page along its dashed CUT lines (top and left edges).",
    "4. Lay it over its neighbour so the diamond registration marks line up, then tape.",
    "5. The dashed cross-hair lines are the canvas centre (0, 0).",
  ];
  if (s.print.sequence) steps.push("6. A letter on a dark tag marks the nail each shape's string ties on; see the stringing order.");
  for (const line of steps) {
    doc.text(line, x, y);
    y += 5;
  }

  // Scale check: drawn to make up for the printer, so it should print true.
  y += 3;
  const fix = 1 / (s.print.scale || 1);
  doc.setFontSize(8);
  const note = Math.abs(fix - 1) > 1e-6 ? ` (drawn at ${(fix * 100).toFixed(2)}% for a printer scale of ${(s.print.scale * 100).toFixed(2)}%)` : "";
  const lines: string[] = doc.splitTextToSize(
    `This bar should measure exactly ${u === "in" ? "6 in" : "150 mm"}${note}. If it doesn't, enter what it measures on the Print & CNC tab.`,
    t.pw - 2 * x,
  );
  doc.text(lines, x, y);
  y += 4 * lines.length + 3;
  const bar = coverBar(u) * fix;
  const ticks = u === "in" ? 24 : 15;
  doc.setDrawColor(0);
  doc.setLineWidth(0.3);
  doc.setLineDashPattern([], 0);
  doc.line(x, y, x + bar, y);
  for (let k = 0; k <= ticks; k++) {
    const tx = x + (bar * k) / ticks;
    const major = u === "in" ? k % 4 === 0 : k % 5 === 0;
    doc.line(tx, y, tx, y - (major ? 3 : 1.5));
    if (major) doc.text(String(u === "in" ? k / 4 : k * 10), tx, y + 3.5, { align: "center" });
  }
  y += 3;

  // Tile map with a miniature of the pattern.
  const mapTop = y + 10;
  const mapW = t.pw - 2 * x;
  const mapH = t.ph - mapTop - 15;
  const totalW = t.aw + (t.cols - 1) * t.sx;
  const totalH = t.ah + (t.rows - 1) * t.sy;
  const k = Math.min(mapW / totalW, mapH / totalH);
  const ox = x + (mapW - totalW * k) / 2;
  const oy = mapTop;
  const MX = (wx: number) => ox + (wx - t.x0) * k;
  const MY = (wy: number) => oy + (t.top - wy) * k;

  doc.setDrawColor(150);
  doc.setLineWidth(0.15);
  for (const o of s.objects) {
    if (o.type !== "art") continue;
    const segs = worldEdges(o);
    for (let i = 0; i < segs.length; i += 4) doc.line(MX(segs[i]), MY(segs[i + 1]), MX(segs[i + 2]), MY(segs[i + 3]));
  }
  doc.setFillColor(40, 40, 40);
  const dot = Math.max(0.15, Math.min(0.6, s.settings.spacing * k * 0.2));
  for (const n of p.nails) doc.circle(MX(n.x), MY(n.y), dot, "F");

  doc.setDrawColor(200, 60, 60);
  doc.setLineWidth(0.3);
  doc.setTextColor(200, 60, 60);
  doc.setFontSize(Math.max(6, Math.min(14, t.aw * k * 0.8)));
  for (let r = 0; r < t.rows; r++)
    for (let c = 0; c < t.cols; c++) {
      const l = t.x0 + c * t.sx;
      const tp = t.top - r * t.sy;
      doc.rect(MX(l), MY(tp), t.aw * k, t.ah * k, "S");
      doc.text(tileLabel(r, c), MX(l) + 1.5, MY(tp) + 1.5, { baseline: "top" });
    }
  doc.setTextColor(0);
}

function drawSequence(doc: jsPDF, s: State, t: TilePlan, orient: "l" | "p") {
  const p = s.pattern!;
  const islands = p.islands.filter((i) => i.sequence.length > 1);
  if (!islands.length) return;
  const margin = 14;
  const rowH = 3.6;
  const colW = 24;
  const cols = Math.max(1, Math.floor((t.pw - 2 * margin) / colW));
  let col = 0;
  let y = 0;
  let pageTop = 0;
  const outlines = s.objects.filter((o) => o.type === "art").map(worldEdges);

  const newPage = (title: string) => {
    doc.addPage([t.pw, t.ph], orient);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(12);
    doc.setTextColor(20);
    doc.text(title, margin, margin + 4);
    col = 0;
    pageTop = margin + 12;
    y = pageTop;
  };

  for (const isl of islands) {
    const lines = isl.sequence.length - 1;
    const name = `shape ${isl.label}${isl.part ? ` (string ${isl.part.index} of ${isl.part.of})` : ""}`;
    newPage(`Stringing order: ${name}`);
    // The pages the shape's nails show on once assembled.
    const pages = new Map<number, string>();
    for (const i of isl.nails) {
      const [r, c] = tileAt(t, p.nails[i].x, p.nails[i].y);
      pages.set(r * t.cols + c, tileLabel(r, c));
    }
    const names = [...pages].sort((a, b) => a[0] - b[0]).map(([, l]) => l);
    const first = p.nails[isl.sequence[0]];
    const intro =
      `${isl.nails.length} nails · ${lines} lines · about ${formatLongLength(isl.length * 1.1 + lines * Math.PI * s.settings.nailDiameter, s.units)} of string. ` +
      `Tie on at ${first.label} (tagged ${islandTag(isl)} on page ${tileLabel(...tileAt(t, first.x, first.y))}), then follow the steps in order.` +
      (names.length > 1 ? ` The shape is on pages ${names.slice(0, -1).join(", ")} and ${names.at(-1)}.` : "");
    doc.setFont("helvetica", "normal");
    doc.setFontSize(9);
    doc.setTextColor(80);
    const text: string[] = doc.splitTextToSize(intro, t.pw - 2 * margin);
    doc.text(text, margin, margin + 9);
    const below = margin + 9 + (text.length - 1) * 3.7;
    const shape = drawShape(doc, s, isl, outlines, margin, below + 4, t.pw - 2 * margin, (t.ph - 2 * margin) / 2);
    pageTop = (shape ?? below) + 6;
    y = pageTop;
    doc.setFont("courier", "normal");
    doc.setFontSize(8);
    doc.setTextColor(20);
    isl.sequence.forEach((ni, step) => {
      if (y > t.ph - margin) {
        col++;
        y = pageTop;
        if (col >= cols) {
          newPage(`Stringing order: ${name} (continued)`);
          doc.setFont("courier", "normal");
          doc.setFontSize(8);
          doc.setTextColor(20);
        }
      }
      const cx = margin + col * colW;
      doc.setTextColor(140);
      doc.text(String(step + 1).padStart(4, " "), cx, y);
      doc.setTextColor(20);
      doc.text(p.nails[ni].label, cx + 9, y);
      y += rowH;
    });
  }
}

/**
 * One string's shape with its nail numbers and tag, at actual size if it fits
 * (or down to half size), so it can be picked out on the template. Neighbouring
 * outlines and nails are drawn faintly around it. Returns where it ends on the
 * page, or null when the shape is too big to show.
 */
function drawShape(doc: jsPDF, s: State, isl: Island, outlines: ArrayLike<number>[], left: number, top: number, maxW: number, maxH: number): number | null {
  const p = s.pattern!;
  const nailR = s.settings.nailDiameter / 2;
  const fix = 1 / (s.print.scale || 1);
  const b = emptyBounds();
  for (const i of isl.nails) extendBounds(b, p.nails[i].x, p.nails[i].y);
  // Room around the outside for numbers and a little of what's nearby.
  const room = nailR + 10;
  const win: Bounds = { minX: b.minX - room, minY: b.minY - room, maxX: b.maxX + room, maxY: b.maxY + room };
  const k = Math.min(1, maxW / ((win.maxX - win.minX) * fix), maxH / ((win.maxY - win.minY) * fix));
  if (k < 0.5) return null;
  const z = k * fix;
  const w = (win.maxX - win.minX) * z;
  const h = (win.maxY - win.minY) * z;
  // Picture coordinates: millimetres on the page, Y up from its bottom-left corner.
  const at = (x: number, y: number): Pt => [(x - win.minX) * z, (y - win.minY) * z];
  const PX = (x: number) => left + x;
  const PY = (y: number) => top + h - y;
  const frame: Bounds = { minX: 0, minY: 0, maxX: w, maxY: h };

  const lines: number[] = [];
  for (const l of outlines)
    for (let i = 0; i < l.length; i += 4) {
      const [x0, y0] = at(l[i], l[i + 1]);
      const [x1, y1] = at(l[i + 2], l[i + 3]);
      const c = clip(x0, y0, x1, y1, frame);
      if (c) lines.push(...c);
    }
  // The shape's nails, and neighbours that fit inside the frame.
  const own = new Set(isl.nails);
  const shown: number[] = [];
  p.nails.forEach((n, i) => {
    if (own.has(i) || (n.x - nailR >= win.minX && n.x + nailR <= win.maxX && n.y - nailR >= win.minY && n.y + nailR <= win.maxY)) shown.push(i);
  });
  const pos = new Map(shown.map((i) => [i, at(p.nails[i].x, p.nails[i].y)]));
  const r = Math.max(nailR * z, 0.5);

  doc.setLineDashPattern([], 0);
  doc.setDrawColor(215);
  doc.setLineWidth(0.2);
  doc.rect(left, top, w, h, "S");
  doc.setDrawColor(150);
  doc.setLineWidth(0.25);
  for (let i = 0; i < lines.length; i += 4) doc.line(PX(lines[i]), PY(lines[i + 1]), PX(lines[i + 2]), PY(lines[i + 3]));
  doc.setDrawColor(205);
  doc.setLineWidth(0.1);
  for (let q = 1; q < isl.sequence.length; q++) {
    const [x0, y0] = pos.get(isl.sequence[q - 1])!;
    const [x1, y1] = pos.get(isl.sequence[q])!;
    doc.line(PX(x0), PY(y0), PX(x1), PY(y1));
  }
  for (const i of shown) {
    const [x, y] = pos.get(i)!;
    const mine = own.has(i);
    doc.setDrawColor(mine ? 0 : 185);
    doc.setLineWidth(i === isl.sequence[0] ? 0.6 : 0.2);
    doc.circle(PX(x), PY(y), r, "S");
  }

  const start = pos.get(isl.sequence[0])!;
  const items: LabelItem[] = [
    { x: start[0], y: start[1], text: islandTag(isl), sizes: [8, 7], pad: TAG_PAD },
    ...isl.nails.map((i) => ({ x: pos.get(i)![0], y: pos.get(i)![1], text: p.nails[i].label, sizes: [6, 5] })),
  ];
  const placed = placeLabels(doc, items, shown.map((i) => ({ x: pos.get(i)![0], y: pos.get(i)![1] })), [lines], r, r);
  placed.forEach(({ box, size }, q) => {
    if (!q) return;
    doc.setFillColor(255, 255, 255);
    doc.rect(PX(box.minX - 0.2), PY(box.maxY + 0.2), box.maxX - box.minX + 0.4, box.maxY - box.minY + 0.4, "F");
    doc.setFontSize(size);
    doc.setTextColor(40);
    doc.text(items[q].text, PX(box.minX), PY(box.minY));
  });
  const tag = placed[0];
  drawTag(doc, items[0].text, tag.size, PX(tag.box.minX), PY(tag.box.maxY), tag.box.maxX - tag.box.minX, tag.box.maxY - tag.box.minY, TAG_PAD);

  doc.setFontSize(7);
  doc.setTextColor(120);
  doc.text(k === 1 ? "Actual size" : `Shown at ${Math.round(k * 100)}% of actual size`, left, top + h + 3.5);
  return top + h + 3.5;
}
