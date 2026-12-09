# 167 — AI: AI tools are work, and moving between work tools is not lost focus

Status: **Implemented** (not deployed). Builds on 160/161/165. Code in `apps/ai`, tile in `apps/web-admin`.

## Why
The owner reported two wrong readings on a developer's day:
- «وجدت فترات انشغال خارج الأدوات الإنتاجية الأساسية، خاصة في ChatGPT وYouTube، من دون توضيح كافٍ لارتباطها المباشر بالعمل»
- «التبديل العالي بين Code وبيئات المعاينة والصفحات الداخلية قد يقلل من عمق التركيز في المهام الكبيرة»

Everyone at the company works through ChatGPT, Claude, Codex and Gemini (prompting is the work), and a
developer's normal loop is editor → terminal → AI agent → localhost → internal pages. Both readings
are wrong, for every department.

## Causes
1. AI assistants were labelled per job by the classifier and cached; nothing stopped a label of
   `non_work`/`neutral`, and the analysis prompt had no rule that AI use is never a concern.
2. The prompt let the model raise a concern from a *missing* link to work ("without clear link").
3. `switches_per_hour` counts every change of app or site, so a developer's edit/preview loop read as
   "high switching", and the model turned it into a focus warning.

## Changes
- **Labels** (`graph.with_ai_tools_as_work`, used by `label` and `prepare`): an AI assistant
  (`graph.AI_ASSISTANTS`) labelled `non_work` or `neutral` is raised to `supporting`; `core` stays.
  Applies to labels already cached, so focus and score are corrected on the next build.
  `CLASSIFY_SYSTEM` says AI tools are never neutral/non_work (core for jobs that build with them).
- **Interruptions** (`behavior.interruptions`, metric `interruptions_per_hour`): switches that leave the
  work — into a non-work item, or into chat/mail/calls for a job that is not reactive. A move between
  two of the job's tools or through a neutral surface is not one. `switches_per_hour` stays as a raw
  figure.
  - `fragmented` now needs `interruptions_per_hour` ≥ 10 (reactive) / 20 (mixed) / 12 (maker) with no
    focus stretch of 20 min; a day stored before this ticket keeps the old raw-switch rule.
  - The model's `behavior.today.switching` is replaced by `breaks_from_work` (few / some / frequent /
    very frequent, from interruptions); comparisons with peers/usual read interruptions (absent until
    stored days have the metric).
- **Prompt** (`ANALYSE_SYSTEM`): R10 AI tools are work in every job, never a concern; R11 a concern
  needs evidence of a problem (non-work title, away idle, unusual behavior), and an unclear link is
  "limited evidence", not a concern; video sites are judged by their titles; R12 moving between the
  job's own tools is one workflow. `SYSTEM_BUDGET_CHARS` 4400 → 5200.
- **Guard** (`graph.drop_ai_blame`): a concern or a `watch` insight that names an AI tool (English
  names or Arabic «الذكاء الاصطناعي», «شات جي بي تي», «كلود»…) is dropped before saving, in case the
  small model ignores R10. Highlights and strengths are kept.
- **Switching guard** (`graph.drop_switch_blame`): after the first rebuild, 3 of 4 switching warnings
  were on days with 0–6 breaks an hour (Zoho↔Odoo, CRM loops). A concern or `watch` reading about
  switching or missing long blocks is now dropped unless the day is `fragmented` or has ≥ 10 breaks out
  of work an hour (`SWITCH_BLAME_MIN`). Days stored before this ticket are left as they are.
- **Dashboard tile**: "Switching" shows *Breaks out of work per hour* (lower is better) first and raw
  switches as neutral (no good/bad colour). Old reports without the metric show raw switches only.
- MCP `bibo_employee_day` description mentions the new metric.

## Tests
`apps/ai/tests/test_work_tools.py`: a developer's two-hour edit/terminal/preview/internal-page/ChatGPT
loop has 200+ raw switches, 0 interruptions, reads `deep_focus` and "few" breaks; WhatsApp and YouTube
count for a developer, only YouTube for sales; the CRM↔Chatwoot loop of operation has none; fragmented
rule old and new; labels raised; the guard on Arabic and English text; the `write` step end to end.
Web: tile test updated (raw switching chip is neutral, breaks chip is coloured).

## Rollout notes
- Today's reports are rebuilt by the scheduler; **past final days keep their old text** until rebuilt
  with `refresh=1`.
- Peer/usual medians gain `interruptions_per_hour` as days are stored with it (about two weeks).
- The guard drops a concern that names an AI tool even if it were about personal use of it — the
  owner's call: AI use is not judged.
