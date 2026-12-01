"use client";

import { alignPoints, buildAlignGcode, buildDXF, buildGcode, gcodeProblem } from "./cnc";
import { objBounds, unionBounds } from "./geometry";
import { importDXF } from "./import-dxf";
import { importSVG } from "./import-svg";
import { addObjects, getState, loadProject, makeArtwork, notify, patternStale, projectJSON } from "./store";
import type { Pattern } from "./types";
import { fit, isVisible } from "./view";

export function download(name: string, data: Blob | string, type = "text/plain") {
  const blob = typeof data === "string" ? new Blob([data], { type }) : data;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Opens a file picker and resolves with the chosen files. */
export function pickFiles(accept: string, multiple = false): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.multiple = multiple;
    input.onchange = () => resolve(Array.from(input.files ?? []));
    input.click();
  });
}

export const ART_ACCEPT = ".svg,.dxf,image/svg+xml";

const extension = (file: File) => file.name.toLowerCase().split(".").pop();

/** Imports SVG/DXF artwork files. A project file among them is opened first and the artwork added to it. */
export async function importFiles(files: File[]) {
  const added = [];
  const warnings: string[] = [];
  const [project, ...others] = files.filter((f) => extension(f) === "json");
  let opened = "";
  if (project) {
    try {
      loadProject(await project.text());
      opened = `Opened ${project.name}.`;
    } catch (e) {
      warnings.push(`${project.name}: ${e instanceof Error ? e.message : "could not be read."}`);
    }
    for (const f of others) warnings.push(`${f.name}: only one project can be open at a time.`);
  }
  for (const file of files) {
    const ext = extension(file);
    if (ext === "json") continue;
    try {
      const text = await file.text();
      const result =
        ext === "dxf" ? importDXF(text, getState().units) : ext === "svg" ? importSVG(text) : null;
      if (!result) {
        warnings.push(`${file.name}: only SVG and DXF files can be imported.`);
        continue;
      }
      const art = makeArtwork(file.name.replace(/\.[^.]+$/, ""), result.contours, result.hiddenLayers);
      if (!art) {
        warnings.push(`${file.name}: no shapes found.`);
        continue;
      }
      added.push(art);
      warnings.push(...result.warnings.map((w) => `${file.name}: ${w}`));
    } catch (e) {
      warnings.push(`${file.name}: ${e instanceof Error ? e.message : "could not be read."}`);
    }
  }
  if (added.length) {
    addObjects(added);
    const b = unionBounds(added.map(objBounds))!;
    if (!isVisible(b)) fit(b);
  }
  const message = [opened, ...warnings].filter(Boolean).join(" ");
  if (message) notify(message, added.length || opened ? "info" : "error");
}

export async function openProject() {
  const [file] = await pickFiles(".json,application/json");
  if (!file) return;
  try {
    loadProject(await file.text());
    notify(`Opened ${file.name}`);
  } catch (e) {
    notify(e instanceof Error ? e.message : "Couldn't open that file.", "error");
  }
}

export function saveProject() {
  download("string-art-project.json", projectJSON(), "application/json");
}

/** The pattern to export, or null (after saying why) if there isn't one or it's out of date. */
function exportPattern(): Pattern | null {
  const s = getState();
  if (!s.pattern?.nails.length) {
    notify("Calculate the nail pattern first.", "error");
    return null;
  }
  if (patternStale(s)) {
    notify("The artwork or nail settings changed after the pattern was calculated. Recalculate it before exporting.", "error");
    return null;
  }
  return s.pattern;
}

export async function exportPDF() {
  if (!exportPattern()) return;
  try {
    const { buildPDF } = await import("./pdf");
    download("string-art-template.pdf", buildPDF(getState()));
  } catch (e) {
    notify(e instanceof Error ? e.message : "Couldn't create the PDF.", "error");
  }
}

export function exportGcode() {
  const p = exportPattern();
  if (!p) return;
  const { gcode } = getState();
  const problem = gcodeProblem(gcode);
  if (problem) return notify(problem, "error");
  download("string-art-nails.nc", buildGcode(p, gcode));
}

export function exportAlignGcode() {
  const p = exportPattern();
  if (!p) return;
  const s = getState();
  const problem = gcodeProblem(s.gcode, true);
  if (problem) return notify(problem, "error");
  const points = alignPoints(p, s.gcode, s.objects, s.settings.spacing * 0.45);
  download("string-art-alignment.nc", buildAlignGcode(p, s.gcode, points));
}

export function exportDXF() {
  const p = exportPattern();
  if (!p) return;
  const s = getState();
  download("string-art-nails.dxf", buildDXF(p, s.gcode, s.settings.nailDiameter), "application/dxf");
}
