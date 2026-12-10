import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { LEVELS } from "../src/levels/levelData";

/** Players have learned levels 1–120; retuning (npm run levels:tune) must never touch them. */
const LEVELS_1_120_SHA256 = "a8d60aa342ecca6cc60cdacc961d13675df45e2643a619bffb8be95d3be19e5c";

describe("levels 1–120", () => {
  it("are unchanged", () => {
    const data = JSON.stringify(
      LEVELS.slice(0, 120).map((l) => [l.id, l.shelves.map((s) => [s.id, s.capacity, s.items])]),
    );
    expect(createHash("sha256").update(data).digest("hex")).toBe(LEVELS_1_120_SHA256);
  });
});
