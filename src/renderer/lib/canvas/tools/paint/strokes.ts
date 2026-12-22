/** Stroke engine — brush/eraser stamps + bucket BFS flood fill. */
import type { Page } from "../../../../types";
import { paintSettings, ensureCleanupCanvas, compositeRegion } from "./shared";
import {
  pressureOpacityScale,
  pressureSizeScale,
} from "./pressure";

const MAX_SAMPLE_STEP = 0.25; // stamps every 25% of brush diameter

// ── Brush sprite (rebuilt when settings change) ──

let _sprite: HTMLCanvasElement | null = null;
let _spriteKey = "";

/** Build a stamp sprite for the current brush style, size, and colors. */
function sprite(
  style: "brush" | "eraser",
): HTMLCanvasElement {
  const s = paintSettings();
  const brushType = style === "brush" ? s.brushType : "round";
  const color = s.color;
  const key = [
    s.size,
    s.hardness,
    s.opacity,
    color,
    brushType,
    style,
  ].join("|");
  if (_sprite && _spriteKey === key) return _sprite;

  const size = s.size;
  const pad = Math.max(1, Math.ceil(size * 0.5));
  const c = document.createElement("canvas");
  c.width = c.height = Math.max(2, Math.ceil(size) + pad * 2);
  const ctx = c.getContext("2d")!;
  const cx = c.width / 2;
  const cy = c.height / 2;
  const radius = size / 2;

  const hard =
    brushType === "airbrush"
      ? 0
      : brushType === "marker"
        ? Math.max(85, s.hardness) / 100
        : brushType === "graphite"
          ? Math.max(75, s.hardness) / 100
          : s.hardness / 100;
  const alpha =
    brushType === "airbrush"
      ? s.opacity * 0.2
      : brushType === "marker"
        ? s.opacity * 0.55
        : s.opacity;
  if (hard >= 1) {
    ctx.fillStyle = "rgba(0,0,0,1)";
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fill();
  } else {
    const inner = radius * hard;
    const g = ctx.createRadialGradient(cx, cy, inner, cx, cy, radius);
    g.addColorStop(0, "rgba(0,0,0,1)");
    g.addColorStop(hard, "rgba(0,0,0,1)");
    g.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, c.width, c.height);
  }

  if (style === "brush") {
    ctx.globalCompositeOperation = "source-in";
    ctx.fillStyle = s.color;
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.globalCompositeOperation = "source-over";
  }

  if (style === "brush" && brushType === "graphite") {
    ctx.globalCompositeOperation = "destination-out";
    let seed = 0x13579bdf;
    const random = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    ctx.lineWidth = Math.max(0.35, size * 0.012);
    for (let i = 0; i < Math.ceil(size * 1.5); i++) {
      const angle = random() * Math.PI * 2;
      const distance = Math.sqrt(random()) * radius;
      const x = cx + Math.cos(angle) * distance;
      const y = cy + Math.sin(angle) * distance;
      const length = 0.5 + random() * Math.max(0.5, size * 0.025);
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + length, y + length * 0.45);
      ctx.stroke();
    }
    ctx.globalCompositeOperation = "source-over";
  }

  if (alpha !== 1) {
    ctx.globalCompositeOperation = "destination-in";
    ctx.globalAlpha = alpha;
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
  }

  _sprite = c;
  _spriteKey = key;
  return c;
}

function clearSprite(): void {
  _sprite = null;
  _spriteKey = "";
}

// ── Brush / eraser stroke ──

export interface StrokePoint {
  x: number;
  y: number;
  pressure?: number;
  gradientProgress?: number;
}

function gradientColorAt(start: string, end: string, progress: number): string {
  const from = hexToRgb(start);
  const to = hexToRgb(end);
  const t = Math.max(0, Math.min(1, progress));
  return `#${from
    .map((channel, index) =>
      Math.round(channel + (to[index] - channel) * t)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

function drawGradientStroke(
  ctx: CanvasRenderingContext2D,
  points: StrokePoint[],
  distanceBeforeStroke: number,
): void {
  const settings = paintSettings();
  const gradientLength = Math.max(120, settings.size * 4);
  let distance = distanceBeforeStroke;
  ctx.save();
  ctx.globalCompositeOperation = "source-over";
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  if (points.length === 1) {
    const point = points[0];
    const pressure = settings.pressure ? (point.pressure ?? 1) : 1;
    ctx.fillStyle = settings.color;
    ctx.globalAlpha =
      settings.opacity * pressureOpacityScale(pressure);
    ctx.beginPath();
    ctx.arc(
      point.x,
      point.y,
      (settings.size * pressureSizeScale(pressure)) / 2,
      0,
      Math.PI * 2,
    );
    ctx.fill();
    ctx.restore();
    return;
  }

  for (let i = 1; i < points.length; i++) {
    const start = points[i - 1];
    const end = points[i];
    const segmentLength = Math.hypot(end.x - start.x, end.y - start.y);
    if (segmentLength === 0) continue;

    const startPressure = settings.pressure ? (start.pressure ?? 1) : 1;
    const endPressure = settings.pressure ? (end.pressure ?? 1) : 1;
    const midPressure = (startPressure + endPressure) / 2;
    const progress = distance / gradientLength;
    const gradient = ctx.createLinearGradient(
      start.x,
      start.y,
      end.x,
      end.y,
    );
    gradient.addColorStop(
      0,
      gradientColorAt(settings.color, settings.secondaryColor, progress),
    );
    gradient.addColorStop(
      1,
      gradientColorAt(
        settings.color,
        settings.secondaryColor,
        (distance + segmentLength) / gradientLength,
      ),
    );
    ctx.strokeStyle = gradient;
    ctx.lineWidth = settings.size * pressureSizeScale(midPressure);
    ctx.globalAlpha =
      settings.opacity * pressureOpacityScale(midPressure);
    ctx.beginPath();
    ctx.moveTo(start.x, start.y);
    ctx.lineTo(end.x, end.y);
    ctx.stroke();
    distance += segmentLength;
  }
  ctx.restore();
}

/** Stamp one sprite at image px with optional tablet pressure. */
function stamp(
  page: Page,
  c: HTMLCanvasElement,
  img: HTMLCanvasElement,
  x: number,
  y: number,
  pressure = 1,
): void {
  void page;
  const ctx = c.getContext("2d")!;
  const pressureScale = pressureSizeScale(pressure);
  const width = img.width * pressureScale;
  const height = img.height * pressureScale;
  ctx.globalAlpha = pressureOpacityScale(pressure);
  ctx.drawImage(
    img,
    Math.round(x - width / 2),
    Math.round(y - height / 2),
    width,
    height,
  );
  ctx.globalAlpha = 1;
}

/** Stamp a line between a and b (image px) — interpolated. */
function stampLine(
  page: Page,
  c: HTMLCanvasElement,
  img: HTMLCanvasElement,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  startPressure = 1,
  endPressure = 1,
): void {
  const dx = bx - ax;
  const dy = by - ay;
  const dist = Math.hypot(dx, dy);
  const step = Math.max(1, paintSettings().size * MAX_SAMPLE_STEP);
  const n = Math.max(1, Math.ceil(dist / step));
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const pressure = startPressure + (endPressure - startPressure) * t;
    stamp(page, c, img, ax + dx * t, ay + dy * t, pressure);
  }
}

/** Paint (or erase) along a polyline path. */
export function applyStroke(
  page: Page,
  points: StrokePoint[],
  mode: "brush" | "eraser",
  gradientDistance = 0,
): void {
  const c = ensureCleanupCanvas(page);
  if (!c || points.length === 0) return;
  const ctx = c.getContext("2d")!;
  const s = paintSettings();
  if (mode === "brush" && s.brushType === "gradient") {
    drawGradientStroke(ctx, points, gradientDistance);
    return;
  }
  const img = sprite(mode);
  if (mode === "eraser") ctx.globalCompositeOperation = "destination-out";
  else ctx.globalCompositeOperation = "source-over";

  const initialPressure = s.pressure ? (points[0].pressure ?? 1) : 1;
  stamp(page, c, img, points[0].x, points[0].y, initialPressure);
  for (let i = 1; i < points.length; i++) {
    stampLine(
      page,
      c,
      img,
      points[i - 1].x,
      points[i - 1].y,
      points[i].x,
      points[i].y,
      s.pressure ? (points[i - 1].pressure ?? 1) : 1,
      s.pressure ? (points[i].pressure ?? 1) : 1,
    );
  }
  ctx.globalCompositeOperation = "source-over";
}

// ── Bucket flood fill (composite-aware) ──

export function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [17, 17, 17];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Compute the fill mask against the composite image. Returns a boolean
 *  array (length w*h) with `match[i]` = pixel inside the fill region. */
export function computeFillMask(
  composite: ImageData,
  seedX: number,
  seedY: number,
  tolerance: number,
  contiguous: boolean,
): Uint8Array {
  const w = composite.width;
  const h = composite.height;
  const d = composite.data;
  const si = (seedY * w + seedX) * 4;
  const sr = d[si],
    sg = d[si + 1],
    sb = d[si + 2];

  const match = new Uint8Array(w * h);
  const inTol = function (i: number): boolean {
    const r = d[i],
      g = d[i + 1],
      b = d[i + 2];
    const dr = r - sr,
      dg = g - sg,
      db = b - sb;
    return dr * dr + dg * dg + db * db <= tolerance * tolerance;
  };

  if (contiguous) {
    // BFS from the seed
    const stack: number[] = [seedY * w + seedX];
    match[seedY * w + seedX] = 1;
    while (stack.length) {
      const idx = stack.pop()!;
      const x = idx % w;
      const y = (idx / w) | 0;
      const nbrs = [
        y > 0 ? idx - w : -1,
        y < h - 1 ? idx + w : -1,
        x > 0 ? idx - 1 : -1,
        x < w - 1 ? idx + 1 : -1,
      ];
      for (const n of nbrs) {
        if (n < 0 || match[n]) continue;
        if (inTol(n * 4)) {
          match[n] = 1;
          stack.push(n);
        }
      }
    }
  } else {
    for (let i = 0; i < w * h; i++) {
      if (inTol(i * 4)) match[i] = 1;
    }
  }
  return match;
}

/** Flood-fill the cleanup layer: matching composite pixels get the paint
 *  color (at paint opacity). Returns the filled region's bounding box
 *  (image px) or null when nothing changed. */
export function applyBucket(
  page: Page,
  seedX: number,
  seedY: number,
): { x: number; y: number; w: number; h: number } | null {
  const c = ensureCleanupCanvas(page);
  if (!c) return null;
  const s = paintSettings();
  const [fr, fg, fb] = hexToRgb(s.color);
  const fa = s.opacity;

  const composite = compositeRegion(
    page,
    0,
    0,
    page.naturalWidth,
    page.naturalHeight,
  )
    .getContext("2d")!
    .getImageData(0, 0, c.width, c.height);

  const w = c.width;
  const h = c.height;
  if (seedX < 0 || seedY < 0 || seedX >= w || seedY >= h) return null;

  const match = computeFillMask(
    composite,
    seedX,
    seedY,
    s.tolerance,
    s.contiguous,
  );

  const ctx = c.getContext("2d")!;
  const cur = ctx.getImageData(0, 0, w, h);
  const out = cur.data;
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  let changed = 0;
  for (let i = 0; i < w * h; i++) {
    if (!match[i]) continue;
    const o = i * 4;
    const a = fa;
    out[o] = fr * a + out[o] * (1 - a);
    out[o + 1] = fg * a + out[o + 1] * (1 - a);
    out[o + 2] = fb * a + out[o + 2] * (1 - a);
    out[o + 3] = Math.max(out[o + 3], 255 * a);
    changed++;
    const px = i % w;
    const py = (i / w) | 0;
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
  }
  if (!changed) return null;
  ctx.putImageData(cur, 0, 0);
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

export { clearSprite };
