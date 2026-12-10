/**
 * Retunes 6-per-shelf levels (121–200) one at a time toward a target difficulty score.
 *
 *   npm run levels:tune -- 124              — one level
 *   npm run levels:tune -- 124-131 181      — ranges and lists (default: 121-200)
 *   npm run levels:tune -- 141-200 --dry    — print current score, target and keep/replace only
 *   npm run levels:tune -- 181 --budget=300 — seconds of search per level (default 120)
 *
 * Each level keeps its exact clothes, shelf count and capacity; only the deal changes.
 * The search deals random boards, then hill-climbs from the closest one by swapping
 * pairs of items, and stops at the first board within HIT_TOLERANCE of the target.
 * When the budget runs out it writes the closest board found, unless the existing
 * level is at least as close, in which case the existing level stays.
 * The file is rewritten after every level, so an interrupted run loses nothing.
 */
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ClothingId } from "../src/game/clothing";
import { analyzeLevel } from "../src/game/solver";
import { measureLevel } from "../src/levels/lab/difficulty";
import {
  attemptSeed,
  dealLevel,
  passesStartFilters,
  type LevelSpec,
} from "../src/levels/lab/generator";
import { createRng, randomInt } from "../src/levels/lab/rng";
import { GENERATED_LEVELS } from "../src/levels/generatedLevels";
import type { LevelDefinition } from "../src/levels/levelTypes";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "../src/levels/generatedLevels.ts");

const FIRST_TUNABLE = 121;
const LAST_TUNABLE = 200;
const HIT_TOLERANCE = 0.5;
const KEEP_TOLERANCE = 1.5;
/** Boards bigger than this are slow to analyse and never needed to hit a target. */
const STATE_CAP = 400_000;
const MAX_START_RUN = 2;
/** Share of the budget spent on fresh random deals before hill-climbing. */
const RANDOM_PHASE = 0.35;

type Plan =
  | { kind: "keep"; reason: string }
  | { kind: "tune"; target: number; force: boolean };

/** Levels the developer beat in testing; their difficulty is known to be fair. */
const BEATEN = new Set([121, 122, 123, 129, ...range(132, 140)]);
/** Levels the developer could not beat: always replaced, aimed at nearby beaten levels. */
const FORCED: Readonly<Record<number, number>> = {
  124: 61.5,
  125: 61.5,
  126: 61.5,
  127: 61.5,
  128: 46,
  130: 63.5,
  131: 63.5,
};
const BREATHERS = new Set([134, 148, 154, 165, 175]);
const THEMED = new Set(range(191, 197));

function range(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}

function lerp(n: number, from: number, to: number, a: number, b: number): number {
  return a + ((n - from) / (to - from)) * (b - a);
}

function planFor(n: number): Plan {
  const forced = FORCED[n];
  if (forced !== undefined) return { kind: "tune", target: forced, force: true };
  if (BEATEN.has(n)) return { kind: "keep", reason: "beaten in testing" };
  if (BREATHERS.has(n)) return { kind: "keep", reason: "breather" };
  if (THEMED.has(n)) return { kind: "keep", reason: "themed parade" };
  if (n >= 141 && n <= 160) return { kind: "tune", target: lerp(n, 141, 160, 66, 68.5), force: false };
  if (n >= 161 && n <= 180) return { kind: "tune", target: lerp(n, 161, 180, 68.5, 70), force: false };
  if (n >= 181 && n <= 200) return { kind: "tune", target: lerp(n, 181, 200, 70, 72), force: false };
  return { kind: "keep", reason: "no target" };
}

function levelNumber(id: string): number {
  return Number.parseInt(id.replace("level-", ""), 10);
}

function parseArgs(): { levels: number[]; dry: boolean; budgetSec: number } {
  const args = process.argv.slice(2);
  const dry = args.includes("--dry");
  const budgetArg = args.find((a) => a.startsWith("--budget="));
  const budgetSec = budgetArg ? Number(budgetArg.split("=")[1]) : 120;
  const levels: number[] = [];
  for (const a of args) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(a);
    if (!m) continue;
    const from = Number(m[1]);
    const to = Number(m[2] ?? m[1]);
    levels.push(...range(from, to));
  }
  const picked = levels.length > 0 ? levels : range(FIRST_TUNABLE, LAST_TUNABLE);
  const bad = picked.filter((n) => n < FIRST_TUNABLE || n > LAST_TUNABLE);
  if (bad.length > 0) {
    throw new Error(`levels:tune only changes levels ${FIRST_TUNABLE}-${LAST_TUNABLE} (got ${bad.join(", ")})`);
  }
  if (!Number.isFinite(budgetSec) || budgetSec <= 0) throw new Error("--budget must be a positive number of seconds");
  return { levels: [...new Set(picked)].sort((a, b) => a - b), dry, budgetSec };
}

function existingScore(source: string, n: number, level: LevelDefinition): number {
  const header = new RegExp(`// Level ${n}:[^\\n]*score ([\\d.]+)\\.`).exec(source);
  return header ? Number(header[1]) : measureLevel(level).score;
}

interface Candidate {
  level: LevelDefinition;
  score: number;
  dist: number;
  header: string;
}

function evaluate(level: LevelDefinition, target: number, origin: string): Candidate | null {
  const a = analyzeLevel(level, STATE_CAP);
  if (!a.complete || !a.solvable) return null;
  const fast = a.optimalMoves! + a.avgTrapRate * 40 + a.deadEndRatio * 15;
  // Playouts add between 0 and 20; skip them when the board can't land near the target.
  if (fast > target + HIT_TOLERANCE || fast + 20 < target - HIT_TOLERANCE) {
    return { level, score: fast + 10, dist: Math.max(fast - target, target - fast - 20), header: "" };
  }
  const m = measureLevel(level, a);
  level.solution = a.solution!;
  const types = new Set(level.shelves.flatMap((s) => s.items)).size;
  const header =
    `Level ${levelNumber(level.id)}: ${types} types, ${level.shelves.length} shelves, ${origin}. ` +
    `Optimal ${a.optimalMoves} moves, ${a.reachableStates} states, dead-end ${a.deadEndRatio.toFixed(3)}, ` +
    `avg trap ${a.avgTrapRate.toFixed(3)}, random win ${m.randomWinRate.toFixed(2)}, score ${m.score.toFixed(1)}.`;
  return { level, score: m.score, dist: Math.abs(m.score - target), header };
}

/** Swap two items on different filled shelves (different types), keeping start filters. */
function mutate(level: LevelDefinition, rng: () => number, spec: LevelSpec): LevelDefinition | null {
  const filled = level.shelves.filter((s) => s.items.length > 0);
  for (let tries = 0; tries < 50; tries++) {
    const a = randomInt(rng, filled.length);
    const b = randomInt(rng, filled.length);
    if (a === b) continue;
    const i = randomInt(rng, filled[a]!.items.length);
    const j = randomInt(rng, filled[b]!.items.length);
    if (filled[a]!.items[i] === filled[b]!.items[j]) continue;
    const next: LevelDefinition = {
      id: level.id,
      name: level.name,
      shelves: level.shelves.map((s) => ({ ...s, items: [...s.items] })),
    };
    const nextFilled = next.shelves.filter((s) => s.items.length > 0);
    const tmp = nextFilled[a]!.items[i]!;
    nextFilled[a]!.items[i] = nextFilled[b]!.items[j]!;
    nextFilled[b]!.items[j] = tmp;
    if (passesStartFilters(next, spec)) return next;
  }
  return null;
}

function search(existing: LevelDefinition, target: number, budgetMs: number): { best: Candidate | null; evals: number } {
  const n = levelNumber(existing.id);
  const types = [...new Set(existing.shelves.flatMap((s) => s.items))] as ClothingId[];
  const capacity = existing.shelves[0]!.capacity;
  const spec: LevelSpec = {
    number: n,
    types,
    emptyShelves: existing.shelves.length - types.length,
    capacity,
    maxStartRun: MAX_START_RUN,
    scoreBand: [0, Infinity],
    seed: n,
    attempts: 0,
  };
  const deadline = performance.now() + budgetMs;
  const randomUntil = performance.now() + budgetMs * RANDOM_PHASE;
  const rng = createRng(n * 7919);
  /** Closest fully measured board: the one that gets written. */
  let best: Candidate | null = null;
  /** Board the hill-climb walks from (may only have an estimated score). */
  let current: Candidate | null = null;
  let currentOrigin = "";
  let evals = 0;
  const hit = () => best !== null && best.dist <= HIT_TOLERANCE;
  const record = (c: Candidate) => {
    if (c.header !== "" && (!best || c.dist < best.dist)) best = c;
  };

  for (let attempt = 0; performance.now() < randomUntil && !hit(); attempt++) {
    const seed = attemptSeed(n, attempt);
    const level = dealLevel(spec, seed);
    if (!passesStartFilters(level, spec)) continue;
    const c = evaluate(level, target, `seed ${seed}`);
    evals++;
    if (!c) continue;
    record(c);
    if (!current || c.dist < current.dist) {
      current = c;
      currentOrigin = `seed ${seed}`;
    }
  }

  let swaps = 0;
  while (current && performance.now() < deadline && !hit()) {
    const next = mutate(current.level, rng, spec);
    if (!next) break;
    swaps++;
    const c = evaluate(next, target, `${currentOrigin}, ${swaps} swaps tried`);
    evals++;
    if (!c) continue;
    record(c);
    // Sideways moves keep the climb from stalling on plateaus.
    if (c.dist <= current.dist) current = c;
  }
  return { best, evals };
}

function formatLevel(level: LevelDefinition, header: string): string {
  const shelves = level.shelves
    .map(
      (s) =>
        `      { id: ${JSON.stringify(s.id)}, side: ${JSON.stringify(s.side)}, capacity: ${s.capacity}, items: ${JSON.stringify(s.items)} },`,
    )
    .join("\n");
  const solution = (level.solution ?? [])
    .map((m) => `{ from: ${JSON.stringify(m.from)}, to: ${JSON.stringify(m.to)} }`)
    .join(", ");
  return [
    `  // ${header}`,
    "  {",
    `    id: ${JSON.stringify(level.id)},`,
    `    name: ${JSON.stringify(level.name)},`,
    "    shelves: [",
    shelves,
    "    ],",
    `    solution: [${solution}],`,
    "  },",
  ].join("\n");
}

function replaceBlock(source: string, n: number, block: string): string {
  const start = source.indexOf(`  // Level ${n}:`);
  if (start < 0) throw new Error(`Could not find level ${n} in ${OUT}`);
  const next = source.indexOf(`  // Level ${n + 1}:`, start);
  const end = next >= 0 ? next : source.lastIndexOf("\n];") + 1;
  if (end <= start) throw new Error(`Could not find the end of level ${n}`);
  return `${source.slice(0, start)}${block}\n${source.slice(end)}`;
}

const { levels, dry, budgetSec } = parseArgs();
let source = await readFile(OUT, "utf8");
const byNumber = new Map(GENERATED_LEVELS.map((l) => [levelNumber(l.id), l]));
const summary: string[] = [];

for (const n of levels) {
  const existing = byNumber.get(n);
  if (!existing) throw new Error(`Level ${n} is not in ${OUT}`);
  const before = existingScore(source, n, existing);
  const plan = planFor(n);

  if (plan.kind === "keep") {
    summary.push(`${n}: keep (${plan.reason}), score ${before.toFixed(1)}`);
    console.log(summary.at(-1));
    continue;
  }
  const beforeDist = Math.abs(before - plan.target);
  if (!plan.force && beforeDist <= KEEP_TOLERANCE) {
    summary.push(`${n}: keep (on target ${plan.target.toFixed(1)}), score ${before.toFixed(1)}`);
    console.log(summary.at(-1));
    continue;
  }
  if (dry) {
    summary.push(`${n}: replace, score ${before.toFixed(1)} -> target ${plan.target.toFixed(1)}${plan.force ? " (forced)" : ""}`);
    console.log(summary.at(-1));
    continue;
  }

  const t0 = performance.now();
  const { best, evals } = search(existing, plan.target, budgetSec * 1000);
  const secs = ((performance.now() - t0) / 1000).toFixed(0);
  if (!best || (!plan.force && best.dist >= beforeDist)) {
    summary.push(
      `${n}: kept existing ${before.toFixed(1)} (best new ${best?.score.toFixed(1) ?? "none"}, target ${plan.target.toFixed(1)}, ${evals} boards, ${secs}s)`,
    );
    console.log(summary.at(-1));
    continue;
  }
  source = replaceBlock(source, n, formatLevel(best.level, best.header));
  await writeFile(OUT, source, "utf8");
  summary.push(
    `${n}: ${before.toFixed(1)} -> ${best.score.toFixed(1)} (target ${plan.target.toFixed(1)}, ${evals} boards, ${secs}s)`,
  );
  console.log(summary.at(-1));
}

if (summary.length > 1) console.log(`\nSummary\n${summary.join("\n")}`);
