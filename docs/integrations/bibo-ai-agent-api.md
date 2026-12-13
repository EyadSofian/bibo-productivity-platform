# BiBo AI — دليل ربط أي Agent (MCP + REST)

ده كل اللي الـ agent بتاعك محتاجه عشان يسحب تحليل الموظفين من BiBo بشكل دوري.
التحليل بيتجهز مسبقًا على السيرفر، فالطلب بيرجع فورًا ومن غير ما يصرف تكلفة ذكاء اصطناعي جديدة.

## الأساسيات

| البند | القيمة |
|---|---|
| السيرفر | `https://ai-production-293e5171.up.railway.app` |
| MCP | `POST https://ai-production-293e5171.up.railway.app/mcp` (Streamable HTTP، stateless، JSON) |
| REST | `https://ai-production-293e5171.up.railway.app/api/v1/...` |
| المصادقة | هيدر `Authorization: Bearer <KEY>` في كل طلب (نفس المفتاح للـ MCP والـ REST) |
| المفتاح | محفوظ في ملف خاص على جهازك: `deliverables/bibo-agent-api-key.txt` (اسمه `external-agent`) — ما تحطوش في كود أو repo، حطه في متغير بيئة زي `BIBO_AI_KEY` |
| التوقيت | كل الأوقات بتوقيت القاهرة (Africa/Cairo)، والتواريخ `YYYY-MM-DD` |
| اللغة | `language=ar` (الافتراضي) أو `en` |
| السجل | كل طلب بيتسجل في سجل مراجعة (الأداة، المدخلات، الوقت) |

بدون مفتاح أو بمفتاح غلط: `401 {"error":"unauthorized"}`.

`employee` في أي endpoint ممكن يكون: `user_id` (الأدق)، أو الاسم بالعربي أو الإنجليزي، أو الإيميل. لو الاسم يطابق أكتر من شخص بيرجع `409` ومعاه الاختيارات — استخدم `user_id` بعدها.

## REST endpoints

### 1) البحث عن موظف
`GET /api/v1/employees?q=<اسم أو إيميل>`
```json
{"matches":[{"user_id":"…","name":"…","name_ar":"…","job":"…","department":"…","department_path":"…","manager":"…","email":"…","last_seen":"…","match":1.0}]}
```

### 2) الموظف بيعمل إيه دلوقتي
`GET /api/v1/employees/{employee}/now`
```json
{"employee":{…},"now":{"now":"2026-12-09 14:05","online":true,"device_last_seen_minutes_ago":0,
 "last_state":"active","last_app":"Google Chrome","last_window_title":"…","last_site":"chat.engosoft.com",
 "last_page_title":"…","last_app_minutes_ago":0,"last_site_minutes_ago":0}}
```

### 3) تحليل يوم موظف (الأهم)
`GET /api/v1/employees/{employee}/day?date=YYYY-MM-DD&language=ar`
- `date` فاضي = النهارده (بيتحدّث كل ساعتين تقريبًا). الأيام اللي فاتت نهائية.
- `refresh=1` يعيد التحليل فورًا (بيصرف طلب ذكاء اصطناعي ~٠٫٠٠٦$) — ما تستخدمهوش في السحب الدوري.

أهم الحقول:
```json
{
 "employee": {"user_id","name","name_ar","job","department","department_path","manager"},
 "day": "2026-12-09", "final": false, "cached_at": "…",
 "work_hours": {"first_activity":"09:20","last_activity":"19:07","span_hours":9.77,"on_hours":9.67,"active_hours":5.61,
   "idle_hours":2.1,"idle_pct":22,"raw_idle_hours":4.06,"raw_idle_pct":42,"attended_idle_hours":1.96,"away_idle_hours":2.1,
   "engaged_hours":7.57,"attended_idle_contexts":[{"context":"engosoft-pbx.ras.yeastar.com","minutes":70}],
   "background_work_hours":3.0,"background_contexts":[{"process":"Claude Code","kind":"ai_agent","minutes":180}]},
 "input": {"keys":18584,"clicks":4381,"scrolls":14385,"mouse_px":3962274},
 "metrics": {"score":85,"verdict":"good","focus_pct":…,"core_pct":…,"idle_pct":…,"raw_idle_pct":…,"active_hours":…,"engaged_hours":…,"attended_idle_hours":…,"background_work_hours":…,"background_contexts":[…],"basis":"…"},
 "analysis": {"summary":"…","role_fit":"…","highlights":["…"],"concerns":["…"]},
 "work": {
   "tasks":[{"title":"الرد على محادثات العملاء على Chatwoot","detail":"…","minutes":139,"first":"09:37","last":"18:59",
             "relation":"core|supporting|non_work|unclear","confidence":"high|medium|low",
             "evidence":[{"kind":"site","source":"chat.engosoft.com","title":"…","minutes":139,"first":"09:37","last":"18:59","url":"https://…"}]}],
   "ai_assistant_use":[{"tool":"Gemini","topics":["…"]}],
   "expected_work":"…", "match":"matches|partly|does_not_match|not_enough_data", "match_reason":"…"
 },
 "behavior": {
   "pattern":"deep_focus|communicator|fragmented|steady|light_day|mixed",
   "metrics":{"start","end","active_min","idle_pct","focus_blocks","longest_focus_min","deep_work_min","switches_per_hour","communication_pct","production_pct","non_work_pct","longest_idle_min","peak_hour","attended_idle_min","raw_idle_pct","background_work_min"},
   "role_norm":{"skill":"operation","peers":4, …نفس المقاييس} | null,
   "baseline":{"days":10, …نفس المقاييس} | null,
   "insights":[{"kind":"strength|watch|neutral","title":"…","detail":"…"}]
 },
 "apps":[{"name","minutes","label"}], "sites":[{"domain","minutes","label"}],
 "hourly":[{"hour":9,"active_min":40,"idle_min":10,"attended_idle_min":6,"background_work_min":0,"top_app":"…","top_site":"…"}],
 "evidence":[{"source","title","minutes","first","last","kind","url"}],
 "tasks":[{"title","status","seconds"}]
}
```
ملاحظات:
- كل الأرقام محسوبة بالكود من بيانات الجهاز، والذكاء الاصطناعي بيكتب النص بس.
- `work` و`behavior` ممكن يكونوا `null` لو اليوم بياناته قليلة. `role_norm`/`baseline` بيبقوا `null` لحد ما يتجمع ٣ أيام على الأقل.
- `verdict = "insufficient_data"` معناها الموظف ما اشتغلش كفاية على الجهاز اليوم ده.
- **الخمول (تذكرة 165):** `idle_pct` و`idle_hours` بقوا الخمول **غير المبرَّر** بس (وقت بعيد عن أدوات الشغل)، مش أي وقت من غير كيبورد وماوس.
  الوقت اللي من غير إدخال وهو في أدوات وظيفته (مطور بيتابع Claude Code/Codex أو build، تعليم إلكتروني بيراجع درس، مدرب في سيشن لايف، عمليات/مبيعات في مكالمة، أي حد في اجتماع) اسمه `attended_idle_hours` وبيتحسب شغل، بحد أقصى لكل وظيفة (مثلًا ٣٠ دقيقة للمطور، ١٢٠ للمدرب في سيشن) وبشرط إنه يرجع يشتغل بعدها.
  `engaged_hours` = النشاط + الخمول المبرَّر. الأرقام القديمة (كل وقت من غير إدخال) في `raw_idle_hours` و`raw_idle_pct`. نفس المعنى في `behavior.metrics.idle_pct` و`longest_idle_min`.
  التقارير النهائية القديمة بتفضل بالمعنى القديم لحد ما تتعاد (`refresh=1`)، والحقول الجديدة فيها `null`.
- **شغل في الخلفية (تذكرة 168):** لو برنامج شغل معروف كان شغال ويستهلك المعالج والموظف مش بيلمس الكيبورد والماوس
  (وكيل ذكاء اصطناعي زي Claude Code أو Codex أو OpenCode، build أو اختبارات، رندر، مكالمة Zoom/Teams/سوفت فون، تحكم بالصوت)،
  الوقت ده بيتحسب **شغل كامل من غير حد أقصى** ومش خمول: `background_work_hours`، والبرامج في `background_contexts`
  (`kind`: `ai_agent|dev|render|call|voice`، أكتر ٥). `engaged_hours` = النشاط + شغل الخلفية + الخمول المبرَّر،
  و`idle_pct` بيقل بنفس القدر. الحد الأقصى لكل وظيفة بقى على الأدلة الضعيفة بس (اللي كان قدامه قبل ما يقف).
  `behavior.metrics.background_work_min` و`hourly[].background_work_min` بنفس المعنى.

### 4) ملف الموظف (آخر ١٤ يوم)
`GET /api/v1/employees/{employee}/profile?language=ar`  (`refresh=1` لإعادة البناء)
```json
{"employee":{…},"period":{"from","to","days":14},"days_with_data":9,
 "typical_day":{"first_activity":"09:12","last_activity":"17:40"},
 "averages":{"active_hours":5.1,"engaged_hours":6.0,"idle_pct":12,"focus_pct":78,"score":71},
 "top_apps":[{"name","minutes","days","label"}],"top_sites":[{"domain","minutes","days","label"}],
 "recurring_work":[{"theme","detail","days","minutes","relation","examples":["…"]}],
 "behavior_baseline":{…},
 "trend":[{"day","score","verdict","active_hours"}],"built_at":"…"}
```
بيتحدّث كل ليلة.

### 5) الفريق كله في يوم
`GET /api/v1/team/day?date=YYYY-MM-DD&department=<اسم القسم اختياري>`
```json
{"day":"2026-12-09","employees":[{"name","user_id","job","department","score","verdict","active_hours","engaged_hours","attended_idle_hours","background_work_hours","idle_hours","idle_pct","focus_pct","core_pct","first_activity","last_activity","core_hours","non_work_hours"}],
 "average":{"score","active_hours","engaged_hours","attended_idle_hours","background_work_hours","idle_hours","idle_pct","focus_pct","core_pct","core_hours","non_work_hours"}}
```

`idle_pct` هنا = الخمول غير المبرَّر (شوف ملاحظة الخمول في تحليل اليوم).

### الأخطاء
| الكود | المعنى |
|---|---|
| 400 | تاريخ غلط أو في المستقبل، أو `q` فاضي |
| 401 | المفتاح ناقص أو غلط أو اتلغى |
| 404 | مفيش موظف بالاسم ده |
| 409 | الاسم بيطابق أكتر من شخص — الرد فيه الاختيارات |
| 500 | خطأ في السيرفر — حاول تاني بعد شوية |

## MCP (لأي chatbot أو agent بيدعم MCP)

- العنوان: `https://ai-production-293e5171.up.railway.app/mcp`
- النوع: Streamable HTTP (stateless, JSON responses)، والهيدر `Authorization: Bearer <KEY>`.
- الأدوات:

| الأداة | المدخلات | بترجّع |
|---|---|---|
| `bibo_find_employee` | `query` | نفس endpoint البحث |
| `bibo_employee_now` | `employee` | الموظف بيعمل إيه دلوقتي |
| `bibo_employee_day` | `employee`, `date?`, `language?` | تحليل اليوم الكامل (المهام، السلوك، الأدلة) |
| `bibo_employee_period` | `employee`, `start_date`, `end_date` (لحد ٣١ يوم) | مقاييس كل يوم + المتوسط |
| `bibo_employee_profile` | `employee`, `language?`, `refresh?` | ملف الموظف |
| `bibo_team_day` | `date?`, `department?` | الفريق كله في يوم |

كل أداة بتقبل `user_message` اختياري (سؤال المستخدم الأصلي) بيتسجل في السجل للمراجعة.

مثال طلب MCP خام:
```bash
curl -s -X POST https://ai-production-293e5171.up.railway.app/mcp \
  -H "Authorization: Bearer $BIBO_AI_KEY" -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"bibo_team_day","arguments":{}}}'
```

## أمثلة REST
```bash
curl -s -H "Authorization: Bearer $BIBO_AI_KEY" "https://ai-production-293e5171.up.railway.app/api/v1/team/day"
curl -s -H "Authorization: Bearer $BIBO_AI_KEY" "https://ai-production-293e5171.up.railway.app/api/v1/employees/<user_id>/day?date=2026-12-09"
```

## السحب الدوري المقترح للـ agent
1. كل ساعتين في وقت الشغل: `GET /team/day` → قايمة الموظفين وأرقامهم.
2. لكل موظف في القايمة (أو اللي يهمك بس): `GET /employees/{user_id}/day` — جاهز ومش بيصرف تكلفة.
3. مرة في اليوم الصبح: `GET /employees/{user_id}/day?date=<امبارح>` (نهائي) و`/profile`.
4. استخدم `user_id` بدل الأسماء بعد أول بحث. وما تستخدمش `refresh=1` في السحب الدوري.
5. خلي timeout الطلب ١٢٠ ثانية: `/team/day` ممكن ياخد لحد دقيقة لو فيه أرقام محتاجة تتحسب، والباقي غالبًا أقل من ثانية.
6. الحمل: خلي التوازي ٣–٥ طلبات في نفس الوقت كحد أقصى.
7. تحليل النهارده بيتعاد كل ساعتين بس؛ أي طلب قبلها بيرجّع آخر نسخة جاهزة من غير تكلفة.

## إلغاء المفتاح أو عمل مفتاح جديد
على Railway (خدمة `ai`):
```bash
railway ssh -s ai -- sh -c 'cd /app && /app/.venv/bin/python -m bibo_ai.keys list <business_id>'
railway ssh -s ai -- sh -c 'cd /app && /app/.venv/bin/python -m bibo_ai.keys revoke <key_id>'
railway ssh -s ai -- sh -c 'cd /app && /app/.venv/bin/python -m bibo_ai.keys create <business_id> <name>'
```
