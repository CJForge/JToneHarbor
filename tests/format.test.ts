import { describe, expect, it } from "vitest";
import {
  clampSelection,
  markSelection,
  codecLabel,
  fileStem,
  formatClock,
  parseClock,
  round1,
  seconds1,
} from "../src/lib/format";
import { PRESETS, exportDuration, outputRange, isFullTrack } from "../src/lib/presets";

it('allows stream copy only for the full track at editor precision',()=>{
  expect(isFullTrack({start:0,end:16.4},16.37)).toBe(true);
  expect(isFullTrack({start:0,end:16.3},16.37)).toBe(false);
  expect(isFullTrack({start:.1,end:16.4},16.37)).toBe(false);
  expect(isFullTrack({start:3,end:8},150)).toBe(false);
});

describe("output range without destructive edits", () => {
  it("keeps the 50 second selection across preset changes", () => {
    const selection = Object.freeze({ start: 44, end: 94 });
    expect(outputRange(selection, "m4r")).toEqual({ duration: 40, end: 84, excluded: 10 });
    expect(outputRange(selection, "amr")).toEqual({ duration: 30, end: 74, excluded: 20 });
    expect(outputRange(selection, "mp3")).toEqual({ duration: 50, end: 94, excluded: 0 });
  });
  it("does not show a false overflow at fractional boundaries", () => {
    expect(outputRange({ start: 42.9, end: 82.9 }, "m4r").excluded).toBe(0);
    expect(outputRange({ start: 42.9, end: 83 }, "m4r").excluded).toBe(0.1);
  });
});

describe("clock formatting and parsing", () => {
  it("formats minutes and tenths", () => {
    expect(formatClock(0)).toBe("00:00.0");
    expect(formatClock(52.4)).toBe("00:52.4");
    expect(formatClock(82.8)).toBe("01:22.8");
    expect(formatClock(269, 0)).toBe("04:29");
    expect(formatClock(3601, 0)).toBe("60:01");
    expect(formatClock(Number.NaN)).toBe("00:00.0");
    expect(formatClock(-3)).toBe("00:00.0");
    expect(formatClock(59.96)).toBe("01:00.0");
  });

  it("parses user input in several shapes", () => {
    expect(parseClock("01:22.8")).toBeCloseTo(82.8, 5);
    expect(parseClock("1:05")).toBe(65);
    expect(parseClock("01：22.8")).toBeCloseTo(82.8, 5);
    expect(parseClock("30.4")).toBeCloseTo(30.4, 5);
    expect(parseClock(" 0:00.0 ")).toBe(0);
    expect(parseClock("1:75")).toBeNull();
    expect(parseClock("abc")).toBeNull();
    expect(parseClock("")).toBeNull();
    expect(parseClock("-2")).toBeNull();
  });

  it("round-trips formatted tenths", () => {
    for (const t of [0, 0.1, 4.9, 59.9, 60, 123.4]) {
      expect(parseClock(formatClock(t))).toBeCloseTo(round1(t), 5);
    }
  });
});

describe("playhead marks", () => {
  const sel = { start: 44, end: 94 };
  it("keeps the opposite edge unless the playhead crosses it", () => {
    expect(markSelection(sel, "start", 50.56, 150)).toEqual({ start: 50.6, end: 94 });
    expect(markSelection(sel, "end", 52.34, 150)).toEqual({ start: 44, end: 52.3 });
    expect(markSelection(sel, "start", 102, 150)).toEqual({ start: 102, end: 150 });
    expect(markSelection(sel, "end", 12, 150)).toEqual({ start: 0, end: 12 });
  });
  it("never produces a zero-length mark at track limits", () => {
    expect(markSelection(sel, "start", 150, 150)).toEqual({ start: 149.8, end: 150 });
    expect(markSelection(sel, "end", 0, 150)).toEqual({ start: 0, end: 0.2 });
  });
});

describe("selection clamping", () => {
  it("preserves fractional drag coordinates until commit", () => {
    expect(clampSelection(10.041, 40.062, 120, false)).toEqual({start: 10.041, end: 40.062});
    expect(clampSelection(119.98, 121, 120, false)).toEqual({start: 119.8, end: 120});
  });

  it("keeps valid ranges and rounds to tenths", () => {
    expect(clampSelection(10.04, 40.06, 120)).toEqual({ start: 10, end: 40.1 });
  });

  it("enforces minimum length and bounds", () => {
    expect(clampSelection(119.95, 120, 120)).toEqual({ start: 119.8, end: 120 });
    expect(clampSelection(-5, 200, 120)).toEqual({ start: 0, end: 120 });
    expect(clampSelection(5, 5.01, 120)).toEqual({ start: 5, end: 5.2 });
    expect(clampSelection(0, 1, 0)).toEqual({ start: 0, end: 0 });
  });
});

describe("labels and presets", () => {
  it("derives file stems and codec labels", () => {
    expect(fileStem("示例.mp3")).toBe("示例");
    expect(fileStem("song.final.m4a")).toBe("song.final");
    expect(fileStem("noext")).toBe("noext");
    expect(codecLabel({ codec: "pcm_s16le" })).toBe("PCM");
    expect(codecLabel({ codec: "vorbis" })).toBe("VORBIS");
    expect(codecLabel({ codec: "mp3" })).toBe("MP3");
  });

  it("caps export duration only for presets with a device limit", () => {
    expect(exportDuration(52.3, PRESETS.m4r)).toBe(40);
    expect(exportDuration(52.3, PRESETS.amr)).toBe(30);
    expect(exportDuration(52.3, PRESETS.mp3)).toBe(52.3);
    expect(exportDuration(12.3, PRESETS.m4r)).toBe(12.3);
    expect(exportDuration(30.1, PRESETS.amr)).toBe(30);
    expect(PRESETS.amr.forceMono).toBe(true);
    expect(PRESETS.m4r.bitrates).toContain(256);
    expect(seconds1(9.96)).toBe("10.0");
    expect(seconds1(0)).toBe("0.0");
  });
});
