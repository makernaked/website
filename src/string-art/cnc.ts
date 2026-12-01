import { artToWorld, distToSegment, pointInPolygon, polygonArea, worldContours } from "./geometry";
import type { AlignPick, Artwork, GcodeSettings, Obj, Pattern, Pt } from "./types";
import { MM_PER_IN } from "./units";

/** Maps a world point to output units, shifted to the chosen origin and by the job move. */
export function cncTransform(p: Pattern, g: GcodeSettings): (x: number, y: number) => Pt {
  let minX = Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const n of p.nails) {
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxY = Math.max(maxY, n.y);
  }
  const ox = g.origin === "center" ? 0 : minX;
  const oy = g.origin === "center" ? 0 : g.origin === "bottom-left" ? minY : maxY;
  const k = g.units === "in" ? 1 / MM_PER_IN : 1;
  return (x, y) => [(x - ox + g.moveX) * k, (y - oy + g.moveY) * k];
}

/** Nail centres in output units, ordered to keep travel short. */
function cncPoints(p: Pattern, g: GcodeSettings): Pt[] {
  if (!p.nails.length) return [];
  const at = cncTransform(p, g);
  return nearestNeighbourOrder(p.nails.map((n) => at(n.x, n.y)));
}

export interface AlignPoint {
  /** Index into the pattern's nails */
  nail: number;
  /** A1, A2, ... in the order the alignment run visits them */
  tag: string;
  why: "far left" | "far top" | "far right" | "far bottom" | "picked";
}

/** The nail an alignment pick is on: the nearest within `within` of where its artwork is now, or -1. */
export function pickedNail(p: Pattern, objects: Obj[], pick: AlignPick, within: number): number {
  let at = pick.at;
  if (pick.art) {
    const a = objects.find((o): o is Artwork => o.id === pick.art && o.type === "art");
    if (!a) return -1;
    at = artToWorld(a, pick.at[0], pick.at[1]);
  }
  let best = -1;
  let bestD = within;
  p.nails.forEach((n, i) => {
    const d = Math.hypot(n.x - at[0], n.y - at[1]);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  });
  return best;
}

/**
 * Nails for the alignment run: the outermost on each side plus any picked (matched to
 * the nearest nail within `within`), in order round the design from the left.
 */
export function alignPoints(p: Pattern, g: GcodeSettings, objects: Obj[], within: number): AlignPoint[] {
  const nails = p.nails;
  if (!nails.length) return [];
  const why = new Map<number, AlignPoint["why"]>();
  const outermost = (score: (x: number, y: number) => number, name: AlignPoint["why"]) => {
    let best = 0;
    nails.forEach((n, i) => {
      if (score(n.x, n.y) > score(nails[best].x, nails[best].y)) best = i;
    });
    if (!why.has(best)) why.set(best, name);
  };
  outermost((x) => -x, "far left");
  outermost((_, y) => y, "far top");
  outermost((x) => x, "far right");
  outermost((_, y) => -y, "far bottom");
  for (const pick of g.alignNails) {
    const best = pickedNail(p, objects, pick, within);
    if (best >= 0 && !why.has(best)) why.set(best, "picked");
  }
  let cx = 0;
  let cy = 0;
  for (const i of why.keys()) {
    cx += nails[i].x / why.size;
    cy += nails[i].y / why.size;
  }
  // Clockwise from the left.
  const turn = (i: number) => (3 * Math.PI - Math.atan2(nails[i].y - cy, nails[i].x - cx)) % (2 * Math.PI);
  return [...why]
    .sort((a, b) => turn(a[0]) - turn(b[0]))
    .map(([nail, reason], k) => ({ nail, tag: `A${k + 1}`, why: reason }));
}

const SIDES = ["right", "top-right", "top", "top-left", "left", "bottom-left", "bottom", "bottom-right"];

/**
 * Measures from a world point to the nearest edge of the largest reference shape,
 * taken to be the board. Null without a reference shape.
 */
export function boardEdge(objects: Obj[]): ((x: number, y: number) => { d: number; inside: boolean; side: string }) | null {
  let board: Pt[] | null = null;
  let area = 0;
  for (const o of objects) {
    if (o.type !== "ref") continue;
    const pts = worldContours(o)[0].pts;
    const a = Math.abs(polygonArea(pts));
    if (a > area) {
      area = a;
      board = pts;
    }
  }
  if (!board) return null;
  const pts = board;
  let cx = 0;
  let cy = 0;
  for (const [x, y] of pts) {
    cx += x / pts.length;
    cy += y / pts.length;
  }
  return (x, y) => {
    let d = Infinity;
    let k = 0;
    pts.forEach((a, i) => {
      const e = distToSegment([x, y], a, pts[(i + 1) % pts.length]);
      if (e < d) {
        d = e;
        k = i;
      }
    });
    const a = pts[k];
    const b = pts[(k + 1) % pts.length];
    const angle = Math.atan2((a[1] + b[1]) / 2 - cy, (a[0] + b[0]) / 2 - cx);
    return { d, inside: pointInPolygon(x, y, pts), side: SIDES[Math.round(angle / (Math.PI / 4)) & 7] };
  };
}

function nearestNeighbourOrder(pts: Pt[]): Pt[] {
  const n = pts.length;
  const out: Pt[] = [];
  let cx = 0;
  let cy = 0;
  // Bucket grid so each lookup only scans nearby points.
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of pts) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  const g = Math.max(1, Math.ceil(Math.sqrt(n)));
  const cw = Math.max((maxX - minX) / g, 1e-9);
  const ch = Math.max((maxY - minY) / g, 1e-9);
  const cells: number[][] = Array.from({ length: g * g }, () => []);
  const cellOf = (x: number, y: number): [number, number] => [
    Math.min(g - 1, Math.max(0, Math.floor((x - minX) / cw))),
    Math.min(g - 1, Math.max(0, Math.floor((y - minY) / ch))),
  ];
  pts.forEach(([x, y], i) => {
    const [i0, j0] = cellOf(x, y);
    cells[j0 * g + i0].push(i);
  });
  let best = -1;
  let bestD = Infinity;
  const scan = (i: number, j: number) => {
    if (i < 0 || j < 0 || i >= g || j >= g) return;
    for (const idx of cells[j * g + i]) {
      const d = (pts[idx][0] - cx) ** 2 + (pts[idx][1] - cy) ** 2;
      if (d < bestD) {
        bestD = d;
        best = idx;
      }
    }
  };
  const cellMin = Math.min(cw, ch);
  for (let step = 0; step < n; step++) {
    const [ci, cj] = cellOf(cx, cy);
    best = -1;
    bestD = Infinity;
    // Search rings of cells outward until no closer point can exist.
    for (let r = 0; r <= g && (best < 0 || (r - 1) * cellMin <= Math.sqrt(bestD)); r++) {
      if (r === 0) scan(ci, cj);
      for (let i = ci - r; i <= ci + r && r > 0; i++) {
        scan(i, cj - r);
        scan(i, cj + r);
      }
      for (let j = cj - r + 1; j <= cj + r - 1 && r > 0; j++) {
        scan(ci - r, j);
        scan(ci + r, j);
      }
    }
    if (best < 0) break;
    const [bi, bj] = cellOf(pts[best][0], pts[best][1]);
    const cell = cells[bj * g + bi];
    cell.splice(cell.indexOf(best), 1);
    out.push(pts[best]);
    [cx, cy] = pts[best];
  }
  return out;
}

/** Lowest safe Z and highest plunge depth the exports accept (mm), so travel never drags across the work. */
export const MIN_SAFE_Z = 1;
export const MAX_DEPTH = -0.1;

/** Why the job (or alignment) file can't be made with these settings, or null if it can. */
export function gcodeProblem(g: GcodeSettings, alignment = false): string | null {
  if (g.mode !== "plunge") return null;
  if (!(g.safeZ >= MIN_SAFE_Z)) return `Safe Z must be at least ${MIN_SAFE_Z} mm above the work.`;
  if (alignment && !(g.alignHeight >= MIN_SAFE_Z)) return `Height above work must be at least ${MIN_SAFE_Z} mm.`;
  if (!alignment && !(g.depth <= MAX_DEPTH)) return "Plunge depth must be below the surface (a negative Z).";
  if (!alignment && g.bit === "drill" && !(g.drillDiameter > 0)) return "Enter the drill's diameter.";
  if (!alignment && g.bit === "drill" && !(g.pointAngle >= 60 && g.pointAngle <= 170)) return "Point angle must be between 60° and 170°.";
  return null;
}

/** How far a drill's point reaches below its full-width hole (mm); 0 for an end mill or V-bit. */
export function pointLength(g: GcodeSettings): number {
  return g.bit === "drill" ? g.drillDiameter / 2 / Math.tan((g.pointAngle * Math.PI) / 360) : 0;
}

/**
 * Z of each peck below the surface (Z0), ending at the bottom of the hole. Z0 is set with the bit's
 * tip, so a drill goes deeper by its point to make the full-width hole the plunge depth.
 */
export function peckDepths(g: GcodeSettings): number[] {
  const bottom = g.depth - pointLength(g);
  const depths: number[] = [];
  if (g.peck > 0) for (let z = -g.peck; z > bottom + 1e-6; z -= g.peck) depths.push(z);
  depths.push(bottom);
  return depths;
}

/**
 * Z near the top of its travel in machine coordinates, as Carbide Create posts it. A job can start
 * wherever the machine was left (over a BitSetter after measuring the tool), so it lifts here and
 * moves over the work before coming down.
 */
function topZ(g: GcodeSettings): string {
  return g.units === "in" ? `G53 G0 Z${(-5 / MM_PER_IN).toFixed(4)}` : "G53 G0 Z-5.000";
}

/** Opening comments and modal codes shared by the job and alignment files. */
function preamble(g: GcodeSettings, title: string, notes: string[]): string[] {
  const inch = g.units === "in";
  const k = inch ? 1 / MM_PER_IN : 1;
  const f = (v: number) => v.toFixed(inch ? 4 : 3);
  const lines = [
    `; MakerNaked String Art: ${title}`,
    `; Origin: ${g.origin === "center" ? "canvas centre" : g.origin}. Units: ${inch ? "inches" : "millimetres"}.`,
  ];
  if (g.moveX || g.moveY) lines.push(`; Job moved X${f(g.moveX * k)} Y${f(g.moveY * k)} from the design.`);
  if (g.mode === "plunge" && g.liftFirst) lines.push(`; Lifts Z to near the top (${topZ(g)}) at the start and end; home the machine first.`);
  return [...lines, ...notes.map((n) => `; ${n}`), inch ? "G20" : "G21", "G90", "G17"];
}

export function buildGcode(p: Pattern, g: GcodeSettings): string {
  const pts = cncPoints(p, g);
  const inch = g.units === "in";
  const k = inch ? 1 / MM_PER_IN : 1;
  const f = (v: number) => v.toFixed(inch ? 4 : 3);
  const depths = peckDepths(g);
  const bottom = depths[depths.length - 1];
  const lines = preamble(g, `${pts.length} nails`, [
    `Mode: ${g.mode === "laser" ? "laser dot (GRBL M3 constant power + dwell)" : g.peck > 0 ? `peck drilling, ${f(g.peck * k)} ${inch ? "in" : "mm"} per peck` : "plunge"}`,
    ...(g.mode === "plunge" && g.spindle <= 0 ? ["Pauses before the first hole for you to switch the router on."] : []),
    ...(g.mode === "plunge" && g.bit === "drill"
      ? [`${f(g.drillDiameter * k)} ${inch ? "in" : "mm"} drill, ${g.pointAngle}° point: the tip goes to Z${f(bottom * k)} so the full-width hole reaches Z${f(g.depth * k)}.`]
      : []),
  ]);
  if (g.mode === "laser") {
    lines.push("M5");
    // GRBL's laser mode ($32=1) keeps the laser off while the motion mode is G0, so a
    // zero-length G1 makes it G1 before the laser is switched on for the dot.
    const feed = `F${f(1000 * k)}`;
    for (const [x, y] of pts) {
      lines.push(`G0 X${f(x)} Y${f(y)}`, `G1 X${f(x)} Y${f(y)} ${feed}`, `M3 S${Math.round(g.laserPower)}`, `G4 P${g.laserDwell.toFixed(3)}`, "M5");
    }
  } else {
    const safe = `G0 Z${f(g.safeZ * k)}`;
    lines.push(g.liftFirst ? topZ(g) : safe);
    // A router switched by hand gets a pause (GRBL holds until cycle start) so it never plunges standing still.
    // Carbide Motion only pauses after running the line that follows M0, so that line is the spin-up wait.
    lines.push(g.spindle > 0 ? `M3 S${Math.round(g.spindle)}` : "M0 (Switch the router on, then press Resume)", "G4 P2");
    pts.forEach(([x, y], n) => {
      lines.push(`G0 X${f(x)} Y${f(y)}`);
      if (n === 0 && g.liftFirst) lines.push(safe);
      depths.forEach((z, i) => {
        // Back down quickly to just above the last peck, then cut the next one.
        if (i > 0) lines.push(`G0 Z${f(Math.min(depths[i - 1] + 0.5, g.safeZ) * k)}`);
        lines.push(`G1 Z${f(z * k)} F${f(g.plungeFeed * k)}`);
        if (i === depths.length - 1 && g.dwell > 0) lines.push(`G4 P${g.dwell.toFixed(3)}`);
        lines.push(safe);
        if (g.liftPause > 0) lines.push(`G4 P${g.liftPause.toFixed(3)}`);
      });
    });
    if (g.spindle > 0) lines.push("M5");
    if (g.liftFirst) lines.push(topZ(g));
  }
  lines.push("G0 X0 Y0", "M2", "");
  return lines.join("\n");
}

/**
 * Visits each alignment nail without cutting, stopping above it so its position
 * can be checked against the board before running the job. Z0 is the top of the work.
 */
export function buildAlignGcode(p: Pattern, g: GcodeSettings, points: AlignPoint[]): string {
  const at = cncTransform(p, g);
  const inch = g.units === "in";
  const k = inch ? 1 / MM_PER_IN : 1;
  const f = (v: number) => v.toFixed(inch ? 4 : 3);
  const laser = g.mode === "laser";
  const pts = points.map((a) => at(p.nails[a.nail].x, p.nails[a.nail].y));
  // A short wait after M0 for Carbide Motion to run before it pauses, so the bit stays put.
  const wait = g.alignPause > 0 ? [`G4 P${g.alignPause.toFixed(3)}`] : ["M0", "G4 P0.5"];
  const lines = preamble(g, `alignment over ${points.length} nails`, [
    laser ? "Nothing is fired: the laser stays off." : "Nothing is cut: the spindle stays off.",
    ...(laser ? [] : [`Zero Z on top of the work. The bit stops ${f(g.alignHeight * k)} ${inch ? "in" : "mm"} above each nail.`]),
    g.alignPause > 0 ? `Waits ${g.alignPause} s over each nail.` : "Pauses over each nail until you press Resume (cycle start).",
    ...points.map((a, i) => `${a.tag}: nail ${p.nails[a.nail].label} (${a.why}) at X${f(pts[i][0])} Y${f(pts[i][1])}`),
  ]);
  if (laser) {
    lines.push("M5");
    for (const [x, y] of pts) lines.push(`G0 X${f(x)} Y${f(y)}`, ...wait);
  } else {
    // Travel at safe Z (or the alignment height if that's higher) and come down slowly over each nail.
    const travel = Math.max(g.safeZ, g.alignHeight);
    const lower = g.alignHeight < travel;
    lines.push("M5", g.liftFirst ? topZ(g) : `G0 Z${f(travel * k)}`);
    pts.forEach(([x, y], n) => {
      lines.push(`G0 X${f(x)} Y${f(y)}`);
      if (n === 0 && g.liftFirst) lines.push(`G0 Z${f(travel * k)}`);
      if (lower) lines.push(`G1 Z${f(g.alignHeight * k)} F${f(g.plungeFeed * k)}`);
      lines.push(...wait);
      if (lower) lines.push(`G0 Z${f(travel * k)}`);
    });
    if (g.liftFirst) lines.push(topZ(g));
  }
  lines.push("G0 X0 Y0", "M2", "");
  return lines.join("\n");
}

/** Minimal R12 DXF: a circle per nail plus a point at each centre, using the CNC units and origin. */
export function buildDXF(p: Pattern, g: GcodeSettings, nailDiameter: number): string {
  const pts = cncPoints(p, g);
  const inch = g.units === "in";
  const r = (nailDiameter / 2) * (inch ? 1 / MM_PER_IN : 1);
  const out: string[] = ["0", "SECTION", "2", "HEADER", "9", "$ACADVER", "1", "AC1009", "9", "$INSUNITS", "70", inch ? "1" : "4", "0", "ENDSEC"];
  out.push("0", "SECTION", "2", "ENTITIES");
  for (const [x, y] of pts) {
    out.push("0", "CIRCLE", "8", "NAILS", "10", x.toFixed(4), "20", y.toFixed(4), "30", "0", "40", r.toFixed(4));
    out.push("0", "POINT", "8", "NAIL_CENTERS", "10", x.toFixed(4), "20", y.toFixed(4), "30", "0");
  }
  out.push("0", "ENDSEC", "0", "EOF", "");
  return out.join("\n");
}
