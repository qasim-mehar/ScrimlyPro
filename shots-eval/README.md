# shots-eval/ — the OCR exam (Phase E)

This directory is the **local-only** eval harness for the OCR pipeline. It is
gitignored **on purpose**: the captures contain real players' in-game names,
which are personal data, and committing them to a public repo is not our call
to make. Everything in here stays on your machine; the repo carries only the
[README](README.md) (this file — workflow doc, not data) and score **counts**
in `lib/eval/` + script output. (Opting into committed labels later is a
deliberate, separate decision.)

```
shots-eval/
  <match-id>/                 e.g. m01, m02 — one dir per match
    screens/                  the JPEGs/PNGs of ONE end-of-match screen, capture order
      01.jpg  02.jpg ...      zero-padded names = the order the pipeline sees
    match.json                OPTIONAL {"teamCount":16} — lobby size (else --teams N)
    expected.draft.json       machine-drafted labels (scripts/eval-draft-labels.mjs)
    expected.json             HUMAN-CORRECTED ground truth — the only graded file
    report-<timestamp>.json   eval-run output (counts + label-derived names only)
```

## Capturing matches

- **10–15 matches**, **12–20 squads** each, from real custom-room lobbies.
- The pipeline scrolls the end-of-match results screen, so capture the full
  list as sequential overlapping screenshots — each squad must be fully
  visible in at least one shot.
- Name files in capture order with zero-padding: `01.jpg`, `02.jpg`, …
  (screens are fed to the model in lexicographic filename order).
- Vary the hard cases on purpose — that is what the exam tests:
  - symbols: `×`, `·`, `|`, `_`, `-`
  - emojis, stylized capitals, mixed case (`TFxMA_SODOR` vs `TF×MAₛOOR`)
  - clan-tag prefixes (`4NM | BROKEN`), spaces vs dots, subscripts
- A match dir needs its lobby size: put `{"teamCount":16}` in `match.json`
  or pass `--teams 16` to every script call.

## Workflow: draft → eyeball → correct → run

```bash
# 1. machine-drafted labels (production pipeline, default model chain)
node --env-file=.env.local scripts/eval-draft-labels.mjs m01

# 2. YOU, now: open every screenshot next to expected.draft.json and fix it
#    - names CHARACTER-FOR-CHARACTER (symbols, ×, ·, |, _, emojis, capitals)
#    - kills, placements, squadTag
#    - add/remove squads until the lobby count matches teamCount
#    then save the corrected copy as m01/expected.json (keep "squads" +
#    "teamCount"; the model metadata can stay or go)

# 3. run the exam (all matches, default chain, or a candidate model)
node --env-file=.env.local scripts/eval-run.mjs
node --env-file=.env.local scripts/eval-run.mjs --model <candidate-model-id>
node --env-file=.env.local scripts/eval-run.mjs --match m01
```

`eval-run` prints per-match + total rows: exact-name %, kills-exact %,
placements, V1–V3 validation, corrective retries, tokens, wall time — and
writes a `report-<timestamp>.json` with the same numbers plus a per-match
name-mismatch list (expected vs actual, from label comparison only).

## Why the human eyeball pass is mandatory

**A model grading itself is a fake test.** `expected.draft.json` is the
model's own output — scoring an extraction against the same model's draft
measures nothing except determinism. Only `expected.json` — read off the
pixels by a human — is ground truth. The scorer also enforces the repo's
hard law: names score by **exact string equality** (no trimming, no case
folding, no symbol normalization). Whitespace-only, case-only, and
single-symbol-swap differences are reported in a separate **near miss**
diagnostic bucket, and still count as wrong. When a pair could fit several
classes the first one wins (whitespace → case → symbol), so case+whitespace
lands in "case" and case+symbol lands in "different" — but every bucket is
diagnostic; none credits the score. Kills score by exact integer;
placements by set equality; squads pair by placement, players by row order.

No default model may change based on anything but a passing grade here.

## Requirements

Node ≥ 22.18 (native TypeScript loading; on 22.10–22.17 pass
`--experimental-strip-types`). The scripts refuse older Node versions with
instructions instead of a cryptic SyntaxError — but only when a real run
starts; `--help` works on any Node version (no key, no network).
