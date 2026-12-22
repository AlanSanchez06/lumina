/** Normalize hardware pressure to a usable brush value. */
export function normalizePaintPressure(
  pointerType: string,
  pressure: number,
  enabled: boolean,
): number {
  if (!enabled || pointerType === "mouse") return 1;
  if (!Number.isFinite(pressure) || pressure <= 0) return 0.5;
  return Math.max(0.05, Math.min(1, pressure));
}

export function pressureSizeScale(pressure: number): number {
  return 0.15 + 0.85 * Math.max(0, Math.min(1, pressure));
}

export function pressureOpacityScale(pressure: number): number {
  return 0.35 + 0.65 * Math.max(0, Math.min(1, pressure));
}
