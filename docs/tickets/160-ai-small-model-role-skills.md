# 160 — AI: daily analysis on the small model (role skills, compact context, eval)

Status: **Implemented** (not deployed, not committed). Builds on 157. Code in `apps/ai`.

## Why
`analyse_day` ran on `gpt-5.5` (~$5/M in, $30/M out): ~4,500 input / ~950 output
tokens per call, measured in `ai.llm_usage`. `gpt-5.4-mini` costs $0.75/$4.50, but a
small model needs more help: what a job's work looks like in window titles, a shorter
and more ordered prompt, and less noise in the evidence.

## What changed
- **Role skills** (`bibo_ai/skills.py`): 16 compact playbooks (sales, operation, lms,
  instructor, social_media, media_buying, marketing, graphic_design, video_editing, hr,
  finance, quality, it, developer, administration, general), built from the company's
  7-day top apps/sites per Odoo department. Each has core tools, supporting tools, how
  work shows up in titles, what is not a concern, red flags and Arabic task-title
  examples, ≤ 720 characters (~180 tokens). `COMPANY_SYSTEMS` names the company's own
  systems (Odoo at engosoft.com, Chatwoot, Yeastar PBX, the Masar LMS, internal
  dashboards). `skill_for(job, department, department_path)` matches English and Arabic
  keywords (Latin whole words, Arabic substrings, letter forms folded) in a fixed
  priority, job first, then department, then the path from its most specific part
  (the "Board / CEO" roots are skipped). Tested on every real job and department.
- **Context** (`graph.build_context`, pure): only the matched skill, as a
  `<role_guide>` block outside the `<data>` block (our text, not employee data);
  evidence as rows `[id, source, title, minutes]`; items under 60 s dropped unless an
  AI assistant or a core-labelled tool; neutral-labelled items dropped; at most 60 items
  (a few short AI-assistant items kept past the cap); `kind`, `path`, `first`, `last`,
  categories removed; department shortened to its last two path parts; browser names
  removed from day parts. On a full realistic day the data block went from ~14.8k to
  ~4.1k characters. `finish_work` now uses only the items the model was shown.
- **Prompt** (`llm.ANALYSE_SYSTEM`): numbered steps (group evidence into tasks → choose
  relation with the skill → AI-assistant topics → expectation and match → prose),
  rules R1–R7 (ids, no numbers in prose, data only, judge per job, thin evidence,
  names and redactions, skip empty rows), one worked example (~250 tokens), language
  line last. ~4.0k characters (~1k tokens). The output schema `DayInsight` is unchanged.
- **Model settings**: `AI_ANALYSE_MODEL` (default `gpt-5.4-mini`) and
  `AI_ANALYSE_EFFORT` (`minimal|low|medium|high`, default `medium`, anything else →
  `medium`) drive `analyse_day`. `AI_NARRATE_MODEL` is still read (and shown in
  `/healthz`) but no longer used by the analysis. `ai.daily_reports.model` now stores
  the analyse model.
- **Evaluation** (`bibo_ai/evaluate.py`): `python -m bibo_ai.evaluate --day YYYY-MM-DD
  --limit N [--model M] [--effort E] [--ref-model gpt-5.5] [--business ID]
  [--concurrency 3] [--out PATH]`. Takes stored reports of the day with `work` written by
  the reference model, rebuilds the context exactly as the analysis does
  (`DayAnalysis.prepare`: facts, cached labels, skill), calls `analyse_day` with the
  candidate, and prints per day: ok, tasks (cand/ref), evidence coverage (cand/ref),
  invalid ids (unknown + reused), numbers in prose (not counting digits that are part of
  an evidence title), Arabic letter share, match agreement, relation agreement on the
  reference's three biggest tasks (best Jaccard overlap of cited ids), tokens and cost
  (cached input at 10 %). Summary line with averages and the monthly projection
  (60 employees × 7 analyses × 22 days), plus the reference model's measured average
  from `ai.llm_usage` when present. All outputs to `/tmp/eval-<day>.json`. It writes no
  table: labels are read from the cache, usage is kept in memory.

## Run the evaluation on Railway
```bash
railway ssh -s ai -- sh -c 'cd /app && /app/.venv/bin/python -m bibo_ai.evaluate --day 2026-12-07 --limit 10'
railway ssh -s ai -- cat /tmp/eval-2026-12-07.json > eval-2026-12-07.json
```

## Verified
- `uv run --offline pytest -q`: 206 passed (skill matching on every real job and
  department, skill size, context budget and fields, prompt rules/size/order, schema
  unchanged, settings, model recorded in the report, eval metrics, CLI).
- `import bibo_ai.app` and `bibo_ai.evaluate` with dummy env vars: no connection.
- Graph run and `evaluate_one` against a fake database and model: report saved once
  by the graph, nothing written by the evaluation.
- Not yet run against the real model or production data: run the evaluation above
  before switching production.
