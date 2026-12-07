import { describe, expect, it } from "vitest";
import { businessToday } from "./businessDate";

describe("businessToday", () => {
  it("stays on the Pacific date after 4 pm PST, when UTC has rolled over", () => {
    // 2026-12-07 17:30 PST = 2026-12-08 01:30 UTC.
    expect(businessToday(new Date("2026-12-08T01:30:00Z"))).toBe("2026-12-07");
  });

  it("stays on the Pacific date after 5 pm PDT", () => {
    // 2026-07-01 18:00 PDT = 2026-07-02 01:00 UTC.
    expect(businessToday(new Date("2026-07-02T01:00:00Z"))).toBe("2026-07-01");
  });

  it("matches the UTC date in the morning", () => {
    expect(businessToday(new Date("2026-12-07T16:00:00Z"))).toBe("2026-12-07");
  });

  it("zero-pads month and day", () => {
    expect(businessToday(new Date("2026-03-05T20:00:00Z"))).toBe("2026-03-05");
  });
});
