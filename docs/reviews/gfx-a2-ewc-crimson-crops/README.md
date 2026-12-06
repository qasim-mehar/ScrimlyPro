# GFX-A2 review crops — ewc-yellow & pmgc-crimson (owner decision input)

**Decision applied (PR #30 follow-up):** the owner granted a named
per-file exception for both skins at **WebP q95** (below). They no
longer serve copy-original; the 40 dB floor and p99.9 limit are
unchanged for every other file. These crops are the evidence reviewed
for that decision and are kept for audit; delete this directory once
the decision is final.

Before that decision: both skins remained **copy-original** after
GFX-A2 — no lossy candidate clears the 40 dB encoder-damage floor, and
the lossless WebP is not smaller than the master (see table).

Each PNG stacks three 100%-zoom panels (1080px-wide compare renders,
magenta separators, labelled strips): decoded lossless reference at
served size, WebP q90, WebP q95. Crops are lossless PNGs of the exact
candidate pixels — nothing re-compressed.

| Skin | Master (4096×6144 JPEG payload) | Lossless WebP (1620×2430) | WebP q90 (1620×2430) | WebP q95 (1620×2430) |
|---|---|---|---|---|
| ewc-yellow/overall | 1,728,838 B | 2,189,916 B | 215,468 B — damage 37.82 dB, p99.9=36, max=90 | 336,410 B — damage 38.13 dB, p99.9=35, max=88 |
| pmgc-crimson/overall | 1,582,858 B | 1,604,012 B | 201,650 B — damage 39.27 dB, p99.9=33, max=71 | 308,978 B — damage 39.56 dB, p99.9=34, max=71 |

Best lossy damage overall (incl. JPEG candidates): ewc-yellow jpegq98
38.48 dB (971,675 B); pmgc-crimson webq98 39.65 dB (421,674 B) — both
still below 40 dB, hence copy-original.

Crop regions (1080-wide compare space):

- `ewc-yellow-title-match-header.png` — full width, y165–435: baked
  OVERALL RANKINGS title, Match # ribbon, RANK/TEAM/WWCD/MATCHES/
  PLACE PTS/ELIMS/TOTAL header band, first rank badges.
- `ewc-yellow-rank-badges.png` — x0–260, y380–640: left-column rank
  badges #1/#2/#3.
- `pmgc-crimson-match-badge.png` — x760–1080, y220–340: gold MATCH #
  badge close-up.
- `pmgc-crimson-header-band.png` — full width, y340–470: silver header
  bar (RANK/TEAM/WWCD/PLACE PTS/ELIMS/TOTAL ×2) and first row.

Review artifacts for PR #30 only — delete this directory once the
per-file decision is made.
