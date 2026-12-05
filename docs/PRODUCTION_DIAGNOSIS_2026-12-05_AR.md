# تشخيص الإنتاج — 2026-12-05

المصدر: `railway logs` لخدمة `web` في مشروع `bibo-productivity-platform` (production)، deployment `ed317ccb` (2026-12-04 01:32، كود `37d03c4` / Sora 1.6.5)، مع قراءة الكود في `video-first-integration` (فرع `feat/enterprise-managed-ldap`، آخر commit `0816222` = Bebo Productivity 1.6.6).

الجهاز: `cbbc57a4-ca23-4ad5-9217-4f874ba4a48a`، والموظف: `a7f16044-7d19-4908-a501-cb643e2fd31f`، والشركة: `1f0b8270-…`.

## 1. ما حدث على الجهاز (UTC، والقاهرة = +2)

| الوقت | الحدث |
|---|---|
| 15:58:02 | `POST /v1/auth/register-employee` 201، أي إنشاء الموظف |
| 15:59:38 و16:00:26 | `POST /v1/auth/login` 401 مرتين (كلمة مرور غلط) |
| 16:00:36 | `POST /v1/auth/login` 200، دخول ناجح |
| 16:00:37 و16:00:39 | `GET /v1/agent/commands/stream` 403، ثم نجح بعد ثوانٍ (سباق تسجيل الجهاز) |
| 16:03:01 → 16:03:09 | محاولة بث مباشر أولى: الجلسة `ca108901…` اتقفلت بعد 8 ثوانٍ |
| 16:06:03 → 16:06:09 | محاولة بث مباشر ثانية: الجلسة `7a772898…`، بنفس النمط بالظبط |
| 16:04 → 17:29 | `sync/batch` كل 5 دقائق، و`sync/screenshots` كل 10 دقائق، والنشاط وصل |
| كل الـ batches | **`browser=0`** في كل سطر `sync batch accepted` |

مجموع النهارده: activity=64، keystrokes=12، **browser=0**.

## 2. ليه مفيش URLs

**الـ backend مش هو السبب.** `handlers/sync.go` بيقبل كل عنصر في `req.Browser` من غير فلترة، والرقم `browser=0` في اللوج هو عدد الصفوف اللي الجهاز بعتها فعلًا. يعني الجهاز ما سجّلش ولا URL محليًا.

**موافقة Windows (consent) مش هي السبب.** `count_keystrokes` و`capture_screenshots` مربوطين بنفس شرط `consent_ok` اللي عليه `capture_browser_urls` (`settings/mod.rs:217-232`). وطالما keystrokes>0 والـ screenshots بتوصل، فالموافقة موجودة.

**مصادر الـ URL على Windows اتنين بس، والاتنين واقعين:**

1. **ملحق Chrome/Edge مش متسطّب.**
   - المثبّت ما بيحطّش أي policy من نوع `ExtensionInstallForcelist`.
   - دليل IT 1.6.6 بيقول بنفسه: «لا يوجد في هذه الحزمة رابط ملحق مُعتمد ومتحقَّق من نشره».
   - ومن غير الملحق، ما فيش ولا طلب على `/ingest`.
2. **القراءة الاحتياطية بـ UI Automation فاشلة بصمت.**
   - الكود: `trackers/mod.rs:525-560` و`platform/windows.rs:98-250`.
   - أي فشل فيها بيرجّع `None` من غير ما يسجّل حاجة. اللوج بيروح لـ stderr، والـ release مبني بـ `windows_subsystem="windows"`، فالـ stderr مش بيروح لأي مكان.
   - احتمالات الفشل:
     - شجرة الـ accessibility في Chrome متاحة جزئيًا بس.
     - المتصفح بواجهة عربي، والعلامات اللي بندوّر بيها إنجليزي، فبنعتمد على اسم الـ class `OmniboxViewViews` بس.
     - الـ thread بيقف نهائيًا لو UIA فشل يبدأ.
     - عناوين داخلية من غير نقطة (زي `intranet/…`) بتترمي.
     - أول تسجيل بيستنى 90 ثانية، وبعدين بيتسجّل على دفعات كل دقيقة، والمزامنة كل 5 دقائق.

**أسباب تانية لازم تتستبعد من على الجهاز أو من قاعدة البيانات:**
- الـ monitoring profile المعيّن للجهاز ممكن يكون مقفّل `websites` أو محدّد له ساعات معيّنة. الافتراضي `true` طول اليوم UTC.
- الموظف ممكن يكون قفل "Browser URLs" محليًا. `/v1/policy` ما يقدرش يرجّعها تاني.

**على الجهاز:**
- `%APPDATA%\com.briannguyen.bibotracking\settings.json`: شوف قيمة `capture_browser_urls`.
- `data.db`: نفّذ `SELECT count(*), max(ts) FROM browser_visit;`.
- اتأكد إن الملحق موجود في Chrome/Edge، وشوف لغة واجهة المتصفح.

## 3. ليه مفيش فيديو

### 3.1 البث المباشر (Live) بيفشل بعد ~7 ثواني

| الطلب | الوقت | المعنى |
|---|---|---|
| `POST /devices/:id/media/live` | 201 | الأدمن طلب البث |
| `viewer-token` | 200 | |
| `publisher-token` | 200 | الجهاز استلم الجلسة وشغّل `media-publisher.exe`، يعني الـ sidecar موجود والـ capture مش مقفول |
| `agent/.../state` | **204** | ده `metrics` (الـ ticker الأول بعد ثانيتين) |
| `agent/.../state` | **200** | حالة واحدة بس |
| `media/sessions/:id/stop` | بعد ~0.9 ثانية | الـ viewer قفل الجلسة |

نمط حالة واحدة بس بعدها stop على طول بيطابق سيناريو من اتنين:

- **أ. (الأرجح)** الـ sidecar فشل يتصل بـ LiveKit Cloud (`wss://tracking-2wjurqar.livekit.cloud`):
  - `Room::connect` أو `publish_track` بيرجّع خطأ.
  - الـ sidecar بيبعت `Fatal connection_failed`، والـ agent بيترجمه لـ `failed / ICE_FAILED`.
  - الـ heartbeat بتاع الـ viewer بيشوف `failed`، فبيعمل `failFromSession` ثم `stop`.
- **ب.** الجهاز وصل لمرحلة `publishing` (اتترجمت لـ `negotiating`)، لكن **متصفح الأدمن** هو اللي فشل يتصل بـ LiveKit، فطلع `TRANSPORT_FAILED` وبعدين `stop`.

الاتنين معناهم نفس الحاجة: **WebRTC لـ LiveKit Cloud مش بيعدّي من الشبكة.** دليل IT بيطلب فتح `web-production-25e92.up.railway.app:443` بس، وما ذكرش خالص:
- `*.livekit.cloud` على 443 (WSS + TURN/TLS)
- UDP 3478 و50000–60000
- أو TURN

ده متوقّع جدًا يتقفل في شبكة شركة.

**عشان نحسم بين أ و ب** (قراءة فقط):

```sql
SELECT id, state, failure_code, publisher_metrics
FROM media_sessions
WHERE id IN ('ca108901-d93d-4830-8db5-5c63755c6c61','7a772898-d494-4e24-b1a2-a9257bfb0b27');
```

- لو `failure_code = ICE_FAILED`، يبقى السيناريو أ (شبكة الجهاز).
- لو `state = ended` من غير failure، يبقى السيناريو ب (متصفح الأدمن).
- ومن الـ Console في المتصفح وقت الضغط على Live هتبان رسالة الخطأ.

### 3.2 التسجيل (Recording) مقفول افتراضيًا

- `store/monitoring_profile.go:482-487`: `recording=false` افتراضيًا (opt-in).
- `openScheduledRecording` بيرجّع NotFound، فالـ `GET /v1/media/agent/session` بيرجّع 204 طول اليوم، ومفيش أي جلسة recording اتفتحت للجهاز ده.
- لو مطلوب تسجيل، لازم profile فيه `recording=true` وجدول مواعيد بالـ timezone الصح، ومتعيّن على الشركة أو الموظف.

## 4. مشاكل تانية ظاهرة في اللوج

1. **Polling مجنون من الـ media supervisor (bug):**
   - 4,128 طلب `GET /v1/media/agent/session` من جهاز **واحد** في 17 دقيقة، يعني ~4–5 طلب في الثانية.
   - 4,071 منهم `existing_only=true`، يعني الـ capture كان blocked (الأغلب الشاشة مقفولة بالليل).
   - السبب في `media/mod.rs:512-520`: حلقة الانتظار بتعمل `break` فورًا لما `capture_block` يرجّع قيمة، فمفيش sleep خالص.
   - على 100 جهاز ده ~1.5 مليون طلب في الساعة. لازم يتصلّح قبل التوسّع.
2. **حذف التسجيلات القديمة فاشل كل دقيقة:**
   - `recording retention delete failed … s3store: delete returned HTTP 403` لنفس الـ 10 تسجيلات كل دقيقة.
   - مفاتيح `RECORDING_S3_*` ما عندهاش صلاحية Delete على bucket `screen-recordings`.
   - النتيجة: سياسة الاحتفاظ مش متطبّقة (مشكلة خصوصية)، واللوج مليان.
3. **مفيش أي رؤية لأعطال الجهاز:**
   - سبب فشل الـ sidecar بيتبعت بس لو كان slug نظيف.
   - الـ UIA fallback ما بيسجّلش حاجة.
   - اللوج المحلي بيروح لـ stderr مقفول وSentry.
   - محتاجين `capture_health` في heartbeat الـ presence يوضّح: هل الملحق شغال، هل الـ fallback شغال، آخر URL كان إمتى، وآخر خطأ فيديو.
4. **`agent/commands/stream` بيرجّع 403 على طول بعد الدخول:** سباق بين login وتسجيل الجهاز. بيتعالج لوحده، لكن مكتوب كـ 403.
5. **فرق نسخ:** الـ backend المنشور هو `37d03c4` (1.6.5)، والـ desktop المسلّم 1.6.6 (`0816222`، rename بس). مش سبب للمشكلة، لكن لازم يتوثّق.

## 5. ترتيب الإصلاح المقترح

1. توزيع ملحق Chrome/Edge بـ GPO (`ExtensionInstallForcelist`)، أو إضافته في المثبّت كـ policy.
2. إضافة `*.livekit.cloud` (TCP 443 + UDP 3478/50000-60000) لدليل IT، وتأكيد TURN/TLS على LiveKit Cloud.
3. إصلاح حلقة الـ polling في `media/mod.rs`.
4. إضافة صلاحية `s3:DeleteObject` لمفاتيح الـ bucket.
5. إضافة تشخيص (capture_health) للـ heartbeat، ولوج ملف محلي على Windows.
6. قرار منتج: هل التسجيل لازم يكون مفعّل للشركة؟ لو آه، يتظبط الـ profile.

## 6. حالة الإصلاح في 1.6.7 (ticket 149)

| المشكلة | الحالة |
|---|---|
| مفيش URLs من غير ملحق | **اتصلّحت في الكود.** القارئ الأصلي على Windows بقى هو المصدر الأساسي: بيتعرف على شريط العنوان من الـ class وبالعربي، وفيه fallback هيكلي، وكاش، ومحاولات إعادة. شاشة Browser ما بقتش تطلب ملحق. |
| مش عارفين ليه الـ URLs مش بتتسجل | **اتصلّحت.** الـ heartbeat بيبعت `capture_health`، والسيرفر بيسجّل `device capture health` لكل جهاز. |
| Polling مجنون (5 طلب/ث) | **اتصلّحت.** 3 ثواني وهو blocked، وpoll فوري لما يتفك. |
| سبب فشل الفيديو مجهول | **اتصلّحت.** `signal_unreachable` / `media_path_blocked` بتظهر للأدمن، وكمان في `capture_health`. |
| مفيش لوج على الجهاز | **اتصلّحت.** `%LOCALAPPDATA%\BiBoTracking\agent.log`. |
| حذف التسجيلات 403 كل دقيقة وبيسدّ الطابور | **اتصلّح في الكود** (backoff + كود خطأ S3). **صلاحية الحذف على الـ bucket لسه محتاجة تتظبط في الإعدادات.** |
| LiveKit مقفول في شبكة الشركة | **إعدادات شبكة:** لازم IT يفتح `*.livekit.cloud`. |
| التسجيل مقفول افتراضيًا | **قرار منتج:** يتفعّل من الـ monitoring profile. |
