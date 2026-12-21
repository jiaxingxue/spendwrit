# Sealed hold-out: Day 2 commit, reveal after the freeze

**Goal.** Prove the hold-out labels were fixed on Day 2 (Sat 19 Dec) and not changed after policies and Jev prompts were tuned, while the repo is public and agent sessions hold no secrets. Only a hash goes in the repo until the Sun 3 Jan freeze. **Sealed Sun 20 Dec 2026** (Day 2 slipped by one day): 270 items (J1 60, J2 60, J3 60, J4 30, J5 60), every one `sure`, ids `H-<set>-NNN` so they cannot collide with calibration or test ids; hash in `holdout-labels.sha256`, re-read from the mount after the settle wait and matched. Calibration and test items are written after the seal and must not paraphrase hold-out stories; the hold-out author keeps that check at reveal (step 5 below).

## The file

`holdout-labels.jsonl`, UTF-8, LF line endings, no BOM:

- line 1: `{"salt":"<64 lower-case hex>"}` — 32 random bytes, so nobody can confirm a guessed label set against the public hash (label spaces are small);
- then one JSON object per item: `{"id","set","split":"holdout","input","label","sure":true}`, `set` ∈ `J1 | J2 | J3 | J4 | J5`, ~60 items each for J1, J2, J3, J5 and 30 for J4 (30% of the sets in `../rubric/LABELLING.md`).

Inputs are sealed too: an item seen early can be tuned against even without its label.

It lives only in `/mnt/project-files/eval-holdout/` (a network mount), never in a worktree, never in `/tmp` after sealing. The project folder is private to Chris's project, not public. **Access:** only the WS10 evaluator session reads or writes `eval-holdout/`. Its path and contents are never given to any builder, reviewer or policy or Jev-prompt author, and no other workstream's brief names it. Every other session is told to stay out of it; the coordinator checks that rule when briefing. If a session other than WS10 has read the folder, the hold-out is void and is rebuilt, with the reason stated in STATUS.md.

## Day 2 commands (WS10 session)

```sh
set -euo pipefail
D=/mnt/project-files/eval-holdout
mkdir -p "$D"
SALT=$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')
# items.jsonl: the labelled hold-out items, built in a private temp dir outside the repo
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
# ... labelling writes "$W/items.jsonl" ...
{ printf '{"salt":"%s"}\n' "$SALT"; cat "$W/items.jsonl"; } > "$W/holdout-labels.jsonl"
(cd "$W" && sha256sum holdout-labels.jsonl) > "$W/local.sha256"
cp "$W/holdout-labels.jsonl" "$D/holdout-labels.jsonl"
cp "$W/holdout-labels.jsonl" "$D/holdout-labels.copy2.jsonl"   # second copy, same bytes
sync; sleep 10                                                   # network mount: let it settle
(cd "$D" && sha256sum holdout-labels.jsonl) | cmp - "$W/local.sha256"
(cd "$D" && sha256sum holdout-labels.copy2.jsonl | sed 's/copy2\.//') | cmp - "$W/local.sha256"
cd /home/user/wt/ws10-scenarios   # the WS10 worktree on its Day 2 branch
cp "$W/local.sha256" eval/holdout/holdout-labels.sha256
git status --porcelain | grep -v 'eval/holdout/holdout-labels.sha256' && exit 1 || true   # nothing else changed
npm run eval:gate
git add eval/holdout/holdout-labels.sha256
git commit -m "WS10: seal hold-out labels (hash only)"
```

The `eval-gate` check fails without this file from Sun 20 Dec 2026 (America/Los_Angeles). `holdout-labels.sha256` is exactly what `sha256sum` prints: one line, `<64 lower-case hex>  holdout-labels.jsonl` and a newline. The v0 gate already rejects any other shape. After the commit, report the hash and commit SHA in STATUS.md. If the re-read after ~10 s does not match, delete both copies, wait, and repeat from the copy step; never commit a hash that was not re-read.

## Reveal (after the Sun 3 Jan freeze tag `v1.0-rc1`)

```sh
cp /mnt/project-files/eval-holdout/holdout-labels.jsonl eval/holdout/holdout-labels.jsonl
(cd eval/holdout && sha256sum -c holdout-labels.sha256)
node eval/holdout/verify.mjs && git add eval/holdout/holdout-labels.jsonl && git commit -m "WS10: reveal hold-out labels"
```

Then run the Jev sets against the frozen versions and publish hold-out results (Mon 4 Jan).

## `eval/holdout/verify.mjs` (spec; written with the reveal, run by the `eval-gate` CI check whenever the label file exists)

1. Read `holdout-labels.sha256`; it must match `^[0-9a-f]{64}  holdout-labels\.jsonl\n$`.
2. SHA-256 the exact bytes of `holdout-labels.jsonl` (no decoding, no newline normalisation); must equal the committed hash.
3. Line 1 parses to exactly `{ salt }` with 64 lower-case hex. Every other line parses to an object with `id` (unique), `set` ∈ J1–J5, `split: "holdout"`, `input`, `label` valid for its set (rubric label lists), `sure: true`. Counts per set within ±10% of the plan.
4. History, by ancestry, not dates (dates can be forged): `git log --format=%H --follow -- eval/holdout/holdout-labels.sha256` lists exactly one commit `H`; `git merge-base --is-ancestor H v1.0-rc1` succeeds (the hash was committed before the freeze); the reveal commit `R` that adds `holdout-labels.jsonl` satisfies `git merge-base --is-ancestor v1.0-rc1 R` (the labels appear only after it).
5. No `id` also appears in the calibration or test files.
6. Print a one-line summary; exit 1 on any failure. No network.
