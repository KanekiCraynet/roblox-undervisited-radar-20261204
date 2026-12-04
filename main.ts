// Undervisited Radar: Rank the Next Roblox Breakout
// Logistic-regression ranker, implemented exactly per MODEL-SPEC.md.
// Node 22, TypeScript, standard library only. No network, no randomness,
// no wall-clock use. Deterministic: same input -> byte-identical output.
//
// I/O contract (priority order):
//   1. argv[2] = input path, argv[3] = output path
//   2. env MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR (single *.in -> <id>.out)
//   3. scan /input for the single *.in file, write /output/<id>.out
//   4. stdin -> stdout
// Never crashes on malformed-but-parseable input: always emits valid JSON.

import * as fs from "node:fs";
import * as path from "node:path";

interface Game {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  days_since_release: number;
  daily_visits: number[];
}

interface Snapshot {
  games: Game[];
}

// ---------- helpers ----------

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function num(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

// ---------- spike tests (MODEL-SPEC §2.4 / §3.9) ----------

function isSpike(g: Game, level: number): boolean {
  const d = g.daily_visits;
  const n = d.length;
  if (n === 0) return false;
  const peak = Math.max(...d);

  // TEST A: isolated peak
  if (peak > 4 * level && peak > 4 * median(d)) return true;

  // TEST B: decaying spike
  // PRE = median of post-release daily counts among the first min(9, n) days.
  const preEnd = Math.min(9, n);
  const pre: number[] = [];
  for (let t = 0; t < preEnd; t++) {
    if (t >= n - g.days_since_release) pre.push(d[t]);
  }
  if (pre.length >= 3) {
    const preMed = median(pre);
    const last5 = d.slice(-5);
    const p = Math.max(...last5);
    if (p > 6 * Math.max(preMed, 1) && d[n - 1] < 0.8 * p) return true;
  }
  return false;
}

// ---------- scoring (MODEL-SPEC §3 / §4) ----------

interface Scored {
  id: string;
  score: number;
}

function scoreGame(g: Game, drift: number): Scored {
  const d = g.daily_visits;
  const n = d.length;
  const age = Math.max(1, Math.floor(g.days_since_release));

  // §3.1 LEVEL: median of the last min(5, age) days
  const w = Math.min(5, age);
  const levelDays = n > 0 ? d.slice(Math.max(0, n - w)) : [];
  const level = median(levelDays);

  // §3.2 CRATE2 + slope: OLS on log1p over the last min(7, age) days
  const w7 = Math.min(7, age);
  let crate2: number;
  let slope: number;
  if (w7 <= 1) {
    crate2 = n > 0 ? d[n - 1] : 0;
    slope = 0;
  } else {
    const ys = d.slice(Math.max(0, n - w7)).map((x) => Math.log1p(x));
    // ys length should equal w7 (series has >= age >= w7 days); guard anyway.
    const m = ys.length;
    const meanX = (m - 1) / 2;
    const meanY = mean(ys);
    let numSum = 0;
    let denSum = 0;
    for (let i = 0; i < m; i++) {
      const dx = i - meanX;
      numSum += dx * (ys[i] - meanY);
      denSum += dx * dx;
    }
    slope = denSum === 0 ? 0 : numSum / denSum;
    const a = meanY - slope * meanX;
    crate2 = Math.expm1(a + slope * (m - 1));
  }

  // §3.3 LOG_MN_CR2
  const need = Math.max(100000 - g.visits, 0) / 30;
  const logMnCr2 = Math.log(Math.max(need, 1) / Math.max(crate2, 1));

  // §3.4 SLOPE_SHRUNK
  const slopeShrunk = clamp(slope, -0.1, 0.2) * Math.min(1, w7 / 5);

  // §3.5 FAV
  const fav = g.visits === 0 ? 0 : Math.min(g.favorites / g.visits, 0.15);

  // §3.6 SESS
  const sess = Math.min(g.avg_session_min, 30) / 30;

  // §3.8 YOUNG2
  const young2 = age <= 2 ? 1 : 0;

  // §4 score (rounded 3-decimal coefficients, exactly as fitted)
  const score =
    -3.333 +
    -1.249 * logMnCr2 +
    13.221 * slopeShrunk +
    13.138 * fav +
    1.641 * sess +
    2.687 * drift +
    -0.409 * young2 +
    4.237 * young2 * drift;

  return { id: g.id, score };
}

// ---------- ranking (MODEL-SPEC §5) ----------

function rank(snapshot: Snapshot): string[] {
  const games = snapshot.games;

  // §3.7 DRIFT over established games (visits >= 25000)
  const established = games.filter((g) => g.visits >= 25000);
  let drift = 0.0;
  if (established.length >= 5) {
    const gs = established.map(
      (g) =>
        Math.log1p(g.daily_visits.length > 0 ? g.daily_visits[g.daily_visits.length - 1] : 0) -
        Math.log1p(g.daily_visits.length > 0 ? g.daily_visits[0] : 0),
    );
    drift = (mean(gs) + median(gs)) / 2;
  }

  // Drift gate: no-breakout week -> empty list
  if (drift < -0.16) return [];

  const maxPicks = drift < 0.1 ? 4 : drift < 0.3 ? 7 : 10;

  const scored: Scored[] = [];
  for (const g of games) {
    if (g.visits >= 25000) continue; // eligibility
    const d = g.daily_visits;
    const n = d.length;
    const age = Math.max(1, Math.floor(g.days_since_release));
    const w = Math.min(5, age);
    const level = median(n > 0 ? d.slice(Math.max(0, n - w)) : []);
    if (isSpike(g, level)) continue; // spike exclusion, before scoring
    scored.push(scoreGame(g, drift));
  }

  // Deterministic tie-break: (-SCORE, id lexicographic)
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  // Floor: emit only picks with p > 0.05.
  const floored = scored.filter((s) => s.score > -2.944);
  return floored.slice(0, maxPicks).map((s) => s.id);
}

// ---------- parsing ----------

function parseSnapshot(text: string): Snapshot {
  const raw: unknown = JSON.parse(text);
  const gamesRaw: unknown[] =
    raw !== null && typeof raw === "object" && Array.isArray((raw as { games?: unknown }).games)
      ? ((raw as { games: unknown[] }).games as unknown[])
      : [];
  const games: Game[] = [];
  const seen = new Set<string>();
  for (const item of gamesRaw) {
    if (item === null || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const id = typeof o.id === "string" ? o.id : "";
    if (id === "" || seen.has(id)) continue;
    seen.add(id);
    const dvRaw = Array.isArray(o.daily_visits) ? o.daily_visits : [];
    const daily_visits = dvRaw.map((v) => num(v, 0));
    games.push({
      id,
      visits: num(o.visits, 0),
      favorites: num(o.favorites, 0),
      avg_session_min: num(o.avg_session_min, 0),
      days_since_release: Math.max(1, Math.floor(num(o.days_since_release, 1))),
      daily_visits,
    });
  }
  return { games };
}

function answerJson(text: string): string {
  let ranked: string[];
  try {
    ranked = rank(parseSnapshot(text));
  } catch {
    ranked = [];
  }
  return JSON.stringify({ ranked }) + "\n";
}

// ---------- I/O contract ----------

function readSingleIn(dir: string): { id: string; text: string } | null {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir).filter((f) => f.endsWith(".in")).sort();
  } catch {
    return null;
  }
  if (entries.length === 0) return null;
  const file = entries[0];
  return { id: file.slice(0, -3), text: fs.readFileSync(path.join(dir, file), "utf8") };
}

function main(): void {
  // (1) argv paths
  const argvIn = process.argv[2];
  const argvOut = process.argv[3];
  if (argvIn && argvOut) {
    const text = fs.readFileSync(argvIn, "utf8");
    fs.mkdirSync(path.dirname(argvOut), { recursive: true });
    fs.writeFileSync(argvOut, answerJson(text));
    return;
  }

  // (2) env dirs
  const envIn = process.env.MAKEFUN_INPUT_DIR;
  const envOut = process.env.MAKEFUN_OUTPUT_DIR;
  if (envIn && envOut) {
    const found = readSingleIn(envIn);
    if (found) {
      fs.mkdirSync(envOut, { recursive: true });
      fs.writeFileSync(path.join(envOut, found.id + ".out"), answerJson(found.text));
      return;
    }
    // No input file found: still write nothing / fall through to stdin.
  }

  // (3) /input scan
  if (fs.existsSync("/input")) {
    const found = readSingleIn("/input");
    if (found) {
      fs.mkdirSync("/output", { recursive: true });
      fs.writeFileSync(path.join("/output", found.id + ".out"), answerJson(found.text));
      return;
    }
  }

  // (4) stdin -> stdout
  const text = fs.readFileSync(0, "utf8");
  process.stdout.write(answerJson(text));
}

main();
