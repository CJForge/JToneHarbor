import { expect, it } from "vitest";
import { naturalCut } from "../src/lib/waveform";
import { edgeRange } from "../src/lib/format";

it("aligns both ending auditions and varies only the changed boundary", () => {
  const before = { start: 151.7, end: 181.7 }, after = { start: 151.7, end: 182.2 };
  expect(edgeRange("end", after, before, true)).toEqual({ start: 179.2, end: 181.7 });
  expect(edgeRange("end", after, before, false)).toEqual({ start: 179.2, end: 182.2 });
  expect(edgeRange("end", after)).toEqual({ start: 179.2, end: 182.2 });
});

it("isolates each edge even when both changed on a short clip", () => {
  const before = { start: 2, end: 2.3 }, after = { start: 1.8, end: 2.8 };
  expect(edgeRange("start", after, before, true)).toEqual(before);
  expect(edgeRange("start", after, before, false)).toEqual({ start: 1.8, end: 2.3 });
  expect(edgeRange("end", after, before, true)).toEqual(before);
  expect(edgeRange("end", after, before, false)).toEqual({ start: 2, end: 2.8 });
  expect(edgeRange("start", after)).toEqual(after);
});

it("plays both real endings when a complete lyric extends past the old audition window", () => {
  const before = { start: 10, end: 40 }, after = { start: 10, end: 50.5 };
  expect(edgeRange("end", after, before, true)).toEqual({ start: 37, end: 40 });
  expect(edgeRange("end", after, before, false)).toEqual({ start: 47.5, end: 50.5 });
});

const sel = { start: 2, end: 5 };
function phrase(rate = 1000) {
  const rms = new Float32Array(7 * rate);
  rms.fill(.5, Math.round(1.86 * rate), Math.round(5.24 * rate));
  return rms;
}

it("pads a clipped attack and release at the closest quiet tenth, without repeated drift", () => {
  for (const rate of [100, 1000, 1002]) {
    const rms = phrase(rate);
    const next = naturalCut(rms, 7, sel, false);
    expect(next).toEqual({ start: 1.8, end: 5.3 });
    expect(naturalCut(rms, 7, next, false)).toEqual(next);
  }
});

it("preserves a recommended entry and never trims inward", () => {
  expect(naturalCut(phrase(), 7, sel, true)).toEqual({ start: 2, end: 5.3 });
  expect(naturalCut(phrase(), 7, { start: 0, end: 7 }, false)).toEqual({ start: 0, end: 7 });
  expect(naturalCut(phrase(), 7, { start: 1.5, end: 5.6 }, false)).toEqual({ start: 1.5, end: 5.6 });
});

it("ignores silence, level passages, weak dips and momentary clicks", () => {
  const flat = new Float32Array(7000);
  expect(naturalCut(flat, 7, sel, false)).toEqual(sel);
  flat.fill(.5); flat.fill(.4, 1720, 1930); flat.fill(0, 5195, 5205);
  expect(naturalCut(flat, 7, sel, false)).toEqual(sel);
});

it("respects search limits and avoids crossing an intervening pause into another phrase", () => {
  const rms = new Float32Array(7000).fill(.6, 1600, 5600);
  expect(naturalCut(rms, 7, sel, false)).toEqual(sel);
  rms.fill(0, 1760, 1840); rms.fill(0, 5260, 5340);
  rms.fill(.02, 1860, 1940); rms.fill(.02, 5060, 5140);
  expect(naturalCut(rms, 7, sel, false)).toEqual({ start: 1.9, end: 5.1 });
});
