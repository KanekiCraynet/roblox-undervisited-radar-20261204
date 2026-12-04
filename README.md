# Undervisited Radar — Rank the Next Roblox Breakout

A deterministic, standard-library-only ranker (Node 22 / TypeScript) that reads
one Roblox snapshot and returns the up-to-10 eligible games (`visits < 25,000`)
most likely to break out — i.e. to reach ≥ 100,000 total visits within 30 days
of the snapshot.

Built for the make.fun bounty
`u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4` ($500, 15 paid).
The model, features, weights, thresholds and shortlist rules are implemented
exactly as specified in `MODEL-SPEC.md` (see the project directory, not this
repo). Nothing was re-fit, re-tuned, or hand-adjusted.

## How it works

### Features (per game)

Let `d[0..n-1]` be `daily_visits` (oldest first, most recent last; `n = 14`,
`n = 7` in the brief example), `age = days_since_release`, `visits` total
visits, `fav = favorites`, `sess = avg_session_min`. All logarithms are natural.

| Feature | Definition |
|---|---|
| `LEVEL` | Median of the last `min(5, age)` daily counts (spike-robust sustained level). |
| `CRATE2` | OLS fit of `log1p(d)` over the last `min(7, age)` post-release days, evaluated at the last day (`expm1` of the fitted value). Age 1: `CRATE2 = d[n-1]`, slope 0. |
| `LOG_MN_CR2` | `ln(max(NEED, 1) / max(CRATE2, 1))`, where `NEED = max(100000 - visits, 0) / 30` is the average daily visits required over the next 30 days. Lower is better. |
| `SLOPE_SHRUNK` | Log-linear slope from the `CRATE2` fit, clamped to `[-0.10, +0.20]`, then shrunk by `min(1, w7/5)` where `w7 = min(7, age)`. |
| `FAV` | `min(favorites / visits, 0.15)` (0 if `visits == 0`). |
| `SESS` | `min(avg_session_min, 30) / 30`. |
| `DRIFT` | Snapshot-level platform drift: over established games (`visits >= 25000`), the average of the mean and the median of `log1p(d[-1]) - log1p(d[0])`. `0.0` if fewer than 5 established games. |
| `YOUNG2` | `1` if `age <= 2`, else `0`; interacted with drift as `YOUNG2 × DRIFT`. |

Only post-release days enter `LEVEL`, `CRATE2`, and the slope fit — a game
released fewer than 14 days ago has `0` for each pre-release day, and the
`min(5, age)` / `min(7, age)` windows exclude those zeros.

### Spike exclusion (hard, before scoring)

A game is removed from consideration entirely if either test fires:

- **Test A (isolated peak):** `peak > 4 × LEVEL` AND `peak > 4 × median(all daily counts)`, where `peak = max(daily_visits)`.
- **Test B (decaying spike):** let `PRE` be the median of the post-release daily
  counts among the first 9 days of the series (skip if fewer than 3 such days)
  and `P = max(daily_visits[-5:])`. Flag if `P > 6 × max(PRE, 1)` AND
  `daily_visits[-1] < 0.8 × P`.

Across the 12 practice weeks these tests flag 11–26 eligible games per week
and **0 of the 68 breakouts** — one-day spikes never break out.

### Score (logistic-regression linear predictor)

```
SCORE = -3.333
      + (-1.249) × LOG_MN_CR2
      + ( 13.221) × SLOPE_SHRUNK
      + ( 13.138) × FAV
      + (  1.641) × SESS
      + (  2.687) × DRIFT
      + (-0.409) × YOUNG2
      + (  4.237) × YOUNG2_DRIFT
```

Coefficients are the fitted values rounded to 3 decimals; ranking by this
score is identical to ranking by predicted breakout probability. Reading the
weights: one log-point of multiplier-needed costs 1.25; a sustained slope of
+0.10/day is worth +1.32; favorites share 0.10 vs 0.03 is worth +0.92; a full
viral drift (+0.45) is worth +1.21; an age ≤ 2 game loses 0.41 in a flat week
but gains up to +1.5 in a viral week via the interaction.

### Shortlist rules

1. **Eligibility:** only `visits < 25000`. Never an ineligible id, a duplicate,
   or more than 10 ids.
2. **Spike exclusion** (above) before scoring.
3. **Week classification by `DRIFT`:**
   - `DRIFT < -0.16` → no-breakout week: emit the empty list `[]`.
   - `-0.16 ≤ DRIFT < 0.10` → quiet: at most **4** picks.
   - `0.10 ≤ DRIFT < 0.30` → normal: at most **7** picks.
   - `DRIFT ≥ 0.30` → viral: at most **10** picks.
4. **Confidence floor:** after sorting, emit only picks with predicted
   breakout probability `p > 0.05`, i.e. `SCORE > -2.944`
   (`logit(0.05) = ln(0.05/0.95) ≈ -2.944`), then take the first `maxpicks`.
   The floor binds on zero picked games across all 12 practice weeks, so it
   costs nothing on real weeks; it is a second line of defense for
   no-breakout / degenerate weeks where the drift gate does not fire (it
   fixes the synthetic no-breakout and all-zero edge cases).
5. **Ranking:** eligible, non-spike games sorted by `SCORE` descending, take
   the first `maxpicks` after the floor.
6. **Deterministic tie-break:** sort key `(-SCORE, id)` with `id` compared as
   a plain string, ascending. No randomness, no wall-clock use — same input
   always produces byte-identical output.

## Input / output

Input: one JSON object `{"snapshot_date": "YYYY-MM-DD", "games": [...]}`.
Each game: `id` (`"g"` + digits), `name`, `creator`, `visits` (int),
`favorites` (int ≤ visits), `avg_session_min` (number), `days_since_release`
(int ≥ 1), `daily_visits` (14 ints ≥ 0, oldest first; the brief example has 7
counts and no `creator` — both shapes are handled).

Output: `{"ranked": [...]}` — at most 10 ids, likeliest first. The empty list
is a valid answer.

I/O contract, in priority order:

1. `argv[2]` = input path, `argv[3]` = output path;
2. else env `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` (reads the single
   `*.in` file in the input dir, writes `<same id>.out` in the output dir);
3. else scans `/input` for the single `*.in` file and writes
   `/output/<same id>.out`;
4. else reads stdin and writes stdout.

The program never crashes on malformed-but-parseable input: an empty games
list, all games ineligible, all-zero days, or missing fields still produce a
valid JSON answer (possibly an empty list).

## How to run

```sh
# stdin / stdout
node main.ts < snapshot.in

# explicit paths
node main.ts snapshot.in answer.out

# harness style (env dirs)
MAKEFUN_INPUT_DIR=/path/to/in MAKEFUN_OUTPUT_DIR=/path/to/out node main.ts
```

Requirements: Node 22 (the grader runs 22.23.4, which executes TypeScript
directly). No dependencies, no network, no files besides the input snapshot.
Runtime is far under the 2-second per-case cap (~150–390 ms per case
including Node startup on the local harness, ~340 games per snapshot).

## Validation

Local harness (`test-harness/run-all.sh --all`), kit checker, bar 0.4
— v1.1 with the `p > 0.05` confidence floor. Kit scores are **identical** to
the pre-floor v1 run on all 13 cases: the floor binds on zero picked games
across all 12 practice weeks.

| Case | Kind | DCG | Result |
|---|---|---|---|
| ex1 | brief example | 1.0000 | PASS — picks `["g114"]` |
| p01 | quiet | 0.3904 | FAIL (known — see below) |
| p02 | quiet | 0.5585 | PASS |
| p03 | quiet | 0.5856 | PASS |
| p04 | normal* | 0.4852 | PASS |
| p05 | quiet | 0.6367 | PASS |
| p06 | normal | 0.4483 | PASS |
| p07 | viral | 0.6253 | PASS |
| p08 | viral | 0.7917 | PASS |
| p09 | viral | 0.7354 | PASS |
| p10 | no-breakout | 1.0000 | PASS (empty list) |
| p11 | no-breakout | 1.0000 | PASS (empty list) |
| p12 | no-breakout | 1.0000 | PASS (empty list) |

**Kit: 12/13 cases pass, 92/100 kit points, mean practice DCG 0.688.**
Every pick list matches the spec's backtest table pick-for-pick, in order,
for all 12 practice weeks.

### Synthetic cases (5/5)

| Case | DCG | Result |
|---|---|---|
| s-quiet | 1.0000 | PASS |
| s-viral | 0.8007 | PASS |
| s-none | 1.0000 | PASS — empty list (floor: was 0.0000 pre-floor) |
| s-spike | 1.0000 | PASS |
| s-climb | 0.8688 | PASS |

### Edge cases (6/6)

| Case | DCG | Result |
|---|---|---|
| e-empty | 1.0000 | PASS |
| e-all-ineligible | 1.0000 | PASS |
| e-all-zero | 1.0000 | PASS — empty list (floor) |
| e-spike | 1.0000 | PASS — empty list (floor) |
| e-newborn | 1.0000 | PASS — empty list (floor) |
| e-zero-fav | 1.0000 | PASS |

**Total: 23/24 cases pass (kit 12/13 + synthetic 5/5 + edge 6/6).**
Determinism verified (two runs byte-identical on every case); every run
154–387 ms, well under the 2-second per-case cap.

\* p04 is a true normal week but its drift (−0.007) classifies it quiet, so it
gets 4 picks instead of 7 — it still passes (0.49). The quiet/normal drift
boundary is not separable; this is accepted per the spec.

**Known failure — p01 (0.39, misses bar 0.4 by 0.01):** catches `g45301` at
rank 1 but not `g91975`, an age-3 new launch whose last 3 days decline
`[1195, 954, 810]` and which broke out on latent growth nothing in the
snapshot shows (outcome 108,644, barely over the bar). This failure is
present in the spec's own backtest and in leave-one-week-out validation; it
was deliberately **not** hand-fixed — any tweak that flips p01 was checked to
cost as much elsewhere.

## Files

- `main.ts` — the program (single file, standard library only).
- `LICENSE` — MIT.
- `README.md` — this dossier.
