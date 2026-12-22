import { describe, expect, it } from "vitest";
import {
  normalizePaintPressure,
  pressureOpacityScale,
  pressureSizeScale,
} from "../renderer/lib/canvas/tools/paint/pressure";

describe("paint pressure", () => {
  it("uses full strength for mouse input or when pressure is disabled", () => {
    expect(normalizePaintPressure("mouse", 0.2, true)).toBe(1);
    expect(normalizePaintPressure("pen", 0.2, false)).toBe(1);
  });

  it("preserves pen pressure and gives a usable minimum for zero-pressure events", () => {
    expect(normalizePaintPressure("pen", 0.25, true)).toBe(0.25);
    expect(normalizePaintPressure("pen", 0, true)).toBe(0.5);
    expect(normalizePaintPressure("pen", 2, true)).toBe(1);
  });

  it("varies brush size and opacity with pressure", () => {
    expect(pressureSizeScale(0)).toBe(0.15);
    expect(pressureSizeScale(1)).toBe(1);
    expect(pressureOpacityScale(0)).toBe(0.35);
    expect(pressureOpacityScale(1)).toBe(1);
  });
});
