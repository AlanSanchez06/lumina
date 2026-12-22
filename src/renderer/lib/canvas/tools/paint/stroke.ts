/** Brush/eraser drag stroke — stamps along pointer path, then commits. */
import type { Page } from "../../../../types";
import { canvas } from "../../index";
import { state } from "../../../state";
import * as i18n from "../../../i18n";
import { ui } from "../../../ui";
import { log } from "../../../logger";
import { history } from "../../../history";
import { sidebar } from "../../../sidebar";
import {
  markSourcesDirty,
  blitCleanupIntoComposite,
  recompositeCleanupRegion,
  recompositeInpaintRegion,
  invalidateComposite,
} from "../../render";
import {
  ensureCleanupMask,
  ensureCleanupCanvas,
  stageToImg,
  paintSettings,
} from "./shared";
import { applyStroke, clearSprite } from "./strokes";
import type { StrokePoint } from "./strokes";
import {
  normalizePaintPressure,
  pressureOpacityScale,
  pressureSizeScale,
} from "./pressure";
import { requireCleanup } from "./guard";
import { commitStrokeTracked } from "./commit";
import { updateCursor } from "./cursor";
import { getEditingMask } from "./mask-edit";
import type { InpaintMask } from "../../../../types";

let _dragging = false;
let _points: StrokePoint[] = [];
let _mode: "brush" | "eraser" | null = null;
let _gradientDistance = 0;
/** Bounding box (image px) of current stroke — blitted per stamped segment. */
let _dirtyRect: { x: number; y: number; w: number; h: number } | null = null;

function selectedInpaintMask(page: Page): InpaintMask | undefined {
  return (
    getEditingMask(page) ??
    page.inpaintMasks.find((mask) => mask.id === page._selectedMaskId)
  );
}

function maskBrushStamp(
  ctx: CanvasRenderingContext2D,
  mask: InpaintMask,
  point: StrokePoint,
  mode: "brush" | "eraser",
  settings: ReturnType<typeof paintSettings>,
): boolean {
  const sx = ctx.canvas.width / mask.bbox.w;
  const sy = ctx.canvas.height / mask.bbox.h;
  const cx = (point.x - mask.bbox.x) * sx;
  const cy = (point.y - mask.bbox.y) * sy;
  const pressure = settings.pressure ? (point.pressure ?? 1) : 1;
  const sizeScale = pressureSizeScale(pressure);
  const rx = (settings.size * sx * sizeScale) / 2;
  const ry = (settings.size * sy * sizeScale) / 2;
  const x0 = Math.max(0, Math.floor(cx - rx));
  const y0 = Math.max(0, Math.floor(cy - ry));
  const x1 = Math.min(ctx.canvas.width, Math.ceil(cx + rx));
  const y1 = Math.min(ctx.canvas.height, Math.ceil(cy + ry));
  if (x1 <= x0 || y1 <= y0) return false;

  const pixels = ctx.getImageData(x0, y0, x1 - x0, y1 - y0);
  const brushType = mode === "brush" ? settings.brushType : "round";
  const color =
    /^#[0-9a-f]{6}$/i.test(settings.color)
      ? [
          parseInt(settings.color.slice(1, 3), 16),
          parseInt(settings.color.slice(3, 5), 16),
          parseInt(settings.color.slice(5, 7), 16),
        ]
      : [17, 17, 17];
  const secondaryColor =
    /^#[0-9a-f]{6}$/i.test(settings.secondaryColor)
      ? [
          parseInt(settings.secondaryColor.slice(1, 3), 16),
          parseInt(settings.secondaryColor.slice(3, 5), 16),
          parseInt(settings.secondaryColor.slice(5, 7), 16),
        ]
      : color;
  const gradientProgress = Math.max(
    0,
    Math.min(1, point.gradientProgress ?? 0),
  );
  const stampColor =
    brushType === "gradient"
      ? color.map((channel, index) =>
          Math.round(
            channel + (secondaryColor[index] - channel) * gradientProgress,
          ),
        )
      : color;
  const brushHardness =
    brushType === "airbrush"
      ? 0
      : brushType === "gradient"
        ? 1
        : brushType === "marker"
          ? Math.max(85, settings.hardness) / 100
          : brushType === "graphite"
            ? Math.max(75, settings.hardness) / 100
            : settings.hardness / 100;
  const brushOpacity =
    brushType === "airbrush"
      ? settings.opacity * 0.2
      : brushType === "marker"
        ? settings.opacity * 0.55
        : settings.opacity;
  let changed = false;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const dx = (x + 0.5 - cx) / rx;
      const dy = (y + 0.5 - cy) / ry;
      const distance = Math.hypot(dx, dy);
      if (distance >= 1) continue;
      const edge =
        distance <= brushHardness || brushHardness >= 1
          ? 1
          : (1 - distance) / Math.max(0.001, 1 - brushHardness);
      const grain =
        brushType === "graphite" &&
        (((x * 73856093) ^ (y * 19349663)) >>> 0) % 13 === 0
          ? 0.45
          : 1;
      const amount = Math.round(
        edge *
          brushOpacity *
          (settings.pressure ? pressureOpacityScale(pressure) : 1) *
          grain *
          255,
      );
      const pixelIndex = ((y - y0) * pixels.width + (x - x0)) * 4;
      const alphaIndex = pixelIndex + 3;
      const prevA = pixels.data[alphaIndex];
      const alpha = prevA / 255;
      const brushAlpha = amount / 255;
      if (mode === "eraser") {
        const nextA = Math.round(alpha * (1 - brushAlpha) * 255);
        if (nextA !== prevA) {
          pixels.data[alphaIndex] = nextA;
          changed = true;
        }
        continue;
      }

      const outAlpha = brushAlpha + alpha * (1 - brushAlpha);
      const nextA = Math.round(outAlpha * 255);
      if (outAlpha > 0) {
        for (let channel = 0; channel < 3; channel++) {
          const nextC = Math.round(
            (stampColor[channel] * brushAlpha +
              pixels.data[pixelIndex + channel] * alpha * (1 - brushAlpha)) /
              outAlpha,
          );
          if (nextC !== pixels.data[pixelIndex + channel]) {
            pixels.data[pixelIndex + channel] = nextC;
            changed = true;
          }
        }
      }
      if (nextA !== prevA) {
        pixels.data[alphaIndex] = nextA;
        changed = true;
      }
    }
  }
  if (changed) ctx.putImageData(pixels, x0, y0);
  return changed;
}

async function handleSelectedMaskStroke(
  page: Page,
  mask: InpaintMask,
  start: StrokePoint,
  mode: "brush" | "eraser",
  pointerId: number,
): Promise<void> {
  const originalImage = mask.image;
  const originalPath = mask.imagePath;
  let released = false;
  const onEarlyUp = (event: PointerEvent): void => {
    if (event.pointerId !== pointerId) return;
    released = true;
    window.removeEventListener("pointerup", onEarlyUp);
    window.removeEventListener("pointercancel", onEarlyUp);
  };
  window.addEventListener("pointerup", onEarlyUp);
  window.addEventListener("pointercancel", onEarlyUp);

  let source = originalImage;
  try {
    if (!source) {
      source = await new Promise<HTMLImageElement>((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error("Could not load selected mask"));
        let path = mask.imagePath.replace(/\\/g, "/");
        if (!path.startsWith("/")) path = "/" + path;
        image.src =
          "file://" + encodeURI(path).replace(/#/g, "%23").replace(/\?/g, "%3F");
      });
    }
  } finally {
    window.removeEventListener("pointerup", onEarlyUp);
    window.removeEventListener("pointercancel", onEarlyUp);
  }
  if (state.getActivePage() !== page) return;

  const width =
    source instanceof HTMLImageElement ? source.naturalWidth : source.width;
  const height =
    source instanceof HTMLImageElement ? source.naturalHeight : source.height;
  const edited = document.createElement("canvas");
  edited.width = width;
  edited.height = height;
  const ctx = edited.getContext("2d");
  if (!ctx) throw new Error("Could not create mask editing canvas");
  ctx.drawImage(source, 0, 0);
  mask.image = edited;
  const settings = { ...paintSettings() };
  let previous: StrokePoint = start;
  let gradientDistance = 0;
  let changed = false;

  const recompositePoint = (a: StrokePoint, b: StrokePoint): void => {
    const pad = settings.size / 2 + 2;
    const minX = Math.min(a.x, b.x) - pad;
    const minY = Math.min(a.y, b.y) - pad;
    const maxX = Math.max(a.x, b.x) + pad;
    const maxY = Math.max(a.y, b.y) + pad;
    if (state._compositeCache) {
      recompositeInpaintRegion(page, {
        x: minX,
        y: minY,
        w: maxX - minX,
        h: maxY - minY,
      });
    } else {
      invalidateComposite(page.fileName);
    }
  };

  const applySegment = (end: StrokePoint): void => {
    const prev = previous;
    const distance = Math.hypot(end.x - prev.x, end.y - prev.y);
    const step = Math.max(1, settings.size * 0.25);
    const steps = Math.max(1, Math.ceil(distance / step));
    let segChanged = false;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const point = {
        x: prev.x + (end.x - prev.x) * t,
        y: prev.y + (end.y - prev.y) * t,
        pressure:
          (prev.pressure ?? 1) +
          ((end.pressure ?? 1) - (prev.pressure ?? 1)) * t,
        gradientProgress:
          (gradientDistance + distance * t) /
          Math.max(120, settings.size * 4),
      };
      if (maskBrushStamp(ctx, mask, point, mode, settings)) {
        segChanged = true;
      }
    }
    gradientDistance += distance;
    previous = end;
    if (segChanged) {
      changed = true;
      recompositePoint(prev, end);
      canvas.scheduleRender();
    }
  };

  if (maskBrushStamp(ctx, mask, start, mode, settings)) {
    changed = true;
    recompositePoint(start, start);
    canvas.render();
  }

  const onMove = (ev: PointerEvent): void => {
    if (ev.pointerId !== pointerId) return;
    const rect = canvas.getStage()!.container().getBoundingClientRect();
    const pressure = normalizePressure(ev);
    const point: StrokePoint = stageToImg(
      ev.clientX - rect.left,
      ev.clientY - rect.top,
    );
    point.pressure = pressure;
    applySegment(point);
    updateCursor(ev.clientX - rect.left, ev.clientY - rect.top);
  };

  const onUp = (event: PointerEvent): void => {
    if (event.pointerId !== pointerId) return;
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onUp);
    if (state.getActivePage() !== page) return;
    if (!changed) {
      mask.image = originalImage;
      return;
    }
    saveEditedMask(page, mask, originalImage, originalPath, edited);
  };

  if (released) {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onUp);
    if (state.getActivePage() !== page) return;
    if (!changed) {
      mask.image = originalImage;
      return;
    }
    saveEditedMask(page, mask, originalImage, originalPath, edited);
    return;
  }

  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onUp);

  function saveEditedMask(
    activePage: Page,
    activeMask: InpaintMask,
    previousImage: InpaintMask["image"],
    previousPath: string,
    editedImage: HTMLCanvasElement,
  ): void {
    void (async () => {
      try {
        const blob = await new Promise<Blob>((resolve, reject) => {
          editedImage.toBlob((result) =>
            result ? resolve(result) : reject(new Error("Could not encode edited mask")),
          );
        });
        const result = await window.lumina.writeTempPng({
          data: new Uint8Array(await blob.arrayBuffer()),
          subdir: "inpaint",
          name: `${activeMask.id}-${Date.now()}`,
        });
        activeMask.imagePath = result.path;
        activeMask.image = editedImage;
        history.snapshot();
        sidebar.render();
      } catch (error) {
        activeMask.image = previousImage;
        activeMask.imagePath = previousPath;
        invalidateComposite(activePage.fileName);
        canvas.render();
        log.error("fe", `Could not save edited mask: ${error}`);
        ui.toast(i18n.t("masks.editFailed"), "error");
      }
    })();
  }
}

export function handleStroke(
  page: Page,
  img: StrokePoint,
  mode: "brush" | "eraser",
  pointerId: number,
): void {
  const selectedMask = selectedInpaintMask(page);
  if (selectedMask) {
    void handleSelectedMaskStroke(page, selectedMask, img, mode, pointerId).catch(
      (error) => {
        log.error("fe", `Could not edit selected mask: ${error}`);
        ui.toast(i18n.t("masks.editFailed"), "error");
      },
    );
    return;
  }
  if (!requireCleanup(page)) return;
  ensureCleanupMask(page);
  ensureCleanupCanvas(page);
  clearSprite();
  _dragging = true;
  _mode = mode;
  _gradientDistance = 0;
  _points = [{ ...img }];
  _dirtyRect = { x: img.x, y: img.y, w: 1, h: 1 };
  applyStroke(page, _points, _mode, _gradientDistance);
  const cc = page.cleanupMask?.cleanupCanvas;
  if (cc) markSourcesDirty([cc]);
  canvas.render();

  const onMove = function (ev: PointerEvent): void {
    if (!_dragging) return;
    if (ev.pointerId !== pointerId) return;
    const rect = canvas.getStage()!.container().getBoundingClientRect();
    const previous = _points[_points.length - 1];
    const p: StrokePoint = stageToImg(
      ev.clientX - rect.left,
      ev.clientY - rect.top,
    );
    p.pressure = normalizePressure(ev);
    _points.push(p);
    applyStroke(page, [previous, p], _mode!, _gradientDistance);
    _gradientDistance += Math.hypot(p.x - previous.x, p.y - previous.y);
    updateCursor(ev.clientX - rect.left, ev.clientY - rect.top);
    // Extend the dirty box and blit the NEWLY painted region into the
    // composite — no full-page re-bake per move.
    if (_dirtyRect) {
      const m = paintSizePx();
      _dirtyRect.x = Math.min(_dirtyRect.x, p.x - m);
      _dirtyRect.y = Math.min(_dirtyRect.y, p.y - m);
      _dirtyRect.w = Math.max(_dirtyRect.w, p.x + m - _dirtyRect.x);
      _dirtyRect.h = Math.max(_dirtyRect.h, p.y + m - _dirtyRect.y);
    }
    // Eraser removes pixels — blit (source-over) can't reflect that, so
    // re-composite bg + inpaint + cleanup for the dirty region instead.
    if (_mode === "eraser") recompositeCleanupRegion(page, _dirtyRect!);
    else blitCleanupIntoComposite(page, _dirtyRect!);
    canvas.scheduleRender();
  };

  const onUp = function (event: PointerEvent): void {
    if (event.pointerId !== pointerId) return;
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onUp);
    if (!_dragging) return;
    _dragging = false;
    const changed = _points.length > 0;
    _mode = null;
    _gradientDistance = 0;
    _points = [];
    _dirtyRect = null;
    void commitStrokeTracked(page, changed);
  };

  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onUp);
}

/** Current brush/eraser diameter in image px (from paint settings). */
function paintSizePx(): number {
  return paintSettings().size;
}

function normalizePressure(event: PointerEvent): number {
  const settings = paintSettings();
  return normalizePaintPressure(
    event.pointerType,
    event.pressure,
    settings.pressure,
  );
}
