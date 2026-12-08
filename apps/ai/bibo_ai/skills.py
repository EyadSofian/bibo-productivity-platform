"""Role skills: a short playbook per role family, given to the day-analysis model.

A small model infers tasks far better when it is told how one job's work shows
up in window and page titles, which tools are the job's own, and what is not a
concern for that job. Each skill here is curated from what the company's
departments actually use (top apps and sites per Odoo department) and kept
compact: it is sent with every analysis call, so every token costs money.

Only the one matching skill is sent (`skill_for` → `Skill.render`). The text is
ours, not employee data, so it travels outside the data block. Each skill also has
a work rhythm (reactive / maker / mixed; ticket 161) that sets the behavior
thresholds and is stated in the role guide, and may take tools out of the
communication list (`not_communication`).
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass

# The company's own systems, as they appear in evidence sources. Shared by every role.
COMPANY_SYSTEMS = (
    "Company systems: engosoft.com = Odoo (CRM, events/courses, attendees, HR, accounting); "
    "chat.engosoft.com = Chatwoot (customer chats); *.yeastar.com = PBX phone; "
    "masar.engosoft.com = the company LMS; qodo-production / engosoft-insights-hub (railway.app) = internal dashboards; "
    "Zoho Mail = company mail. \"Odoo - <person name>\" = that customer, trainee or employee record."
)


# How a job's day is normally worked (`behavior.py` reads it; the model gets the line).
RHYTHMS = {
    "reactive": "Work rhythm: reactive. Frequent switching, much communication and idle during calls are normal; "
    "long unbroken blocks are not expected.",
    "maker": "Work rhythm: maker. Long unbroken blocks in the job's own tools matter; heavy switching or chat cuts into the work.",
    "mixed": "Work rhythm: mixed. Some focused blocks and some communication are both normal.",
}


@dataclass(frozen=True)
class Skill:
    key: str
    name: str
    core_tools: str
    supporting_tools: str
    typical_tasks: str
    not_a_concern: str
    red_flags: str
    task_naming: str
    # "reactive" | "maker" | "mixed": sets the behavior thresholds (`behavior.THRESHOLDS`).
    rhythm: str = "mixed"
    # Communication tools (`behavior.COMMUNICATION`) that are this job's production work,
    # matched like them (lower-case substrings of the app or site name).
    not_communication: tuple[str, ...] = ()

    def render(self) -> str:
        return "\n".join(
            (
                f"Role: {self.name}",
                f"Core tools: {self.core_tools}",
                f"Supporting: {self.supporting_tools}",
                f"Titles → work: {self.typical_tasks}",
                f"Not a concern: {self.not_a_concern}",
                f"Red flags: {self.red_flags}",
                f"Task titles: {self.task_naming}",
            )
        )


def role_guide(skill: Skill) -> str:
    """What the model gets: the company's systems, the one matching skill and its work rhythm."""
    return COMPANY_SYSTEMS + "\n" + skill.render() + "\n" + RHYTHMS[skill.rhythm]


_ENTERTAINMENT = "films/series streaming, games, shopping, sports, personal social feeds"

SKILLS: dict[str, Skill] = {
    s.key: s
    for s in (
        Skill(
            "sales", "Sales (B2C telesales, sales supervisor)",
            "Odoo CRM (leads, pipeline, quotations), Chatwoot, PBX, WhatsApp Web, Telegram Web",
            "Sheets/Excel/OneDrive (lead lists, targets), Zoho Mail, ChatGPT/Gemini (drafting replies), Calculator",
            "\"Odoo - <name>\"/Leads/Pipeline = following up a lead; \"S12345\"/Quotations = a quote or order; "
            "Chatwoot/WhatsApp = prospects; PBX = calls; supervisors: team pipeline, reports",
            "WhatsApp/Telegram Web, many short Odoo records, idle during calls",
            _ENTERTAINMENT,
            "by customer, course or channel: \"متابعة العملاء المحتملين على Odoo\", \"عروض أسعار كورس PMP\"",
            rhythm="reactive",
        ),
        Skill(
            "operation", "Operation (training ops, customer support)",
            "Chatwoot, WhatsApp Web, Odoo (Events, Attendees, certificates), PBX, AnyDesk/Veyon, Zoom",
            "Excel/OneDrive (schedules, reports), Zoho Mail, Outlook, PMI/Autodesk certificate portals, ChatGPT",
            "\"Odoo - Attendees\"/\"Events\" = event attendance follow-up; Chatwoot = customer conversations; "
            "\"*.xlsx\" = that report or schedule; AnyDesk/Veyon = remote help for trainees",
            "WhatsApp Web, PBX, idle during calls and live sessions, many short Odoo records",
            _ENTERTAINMENT,
            "\"متابعة حضور الفعاليات في Odoo\", \"الرد على محادثات العملاء على Chatwoot\"",
            rhythm="reactive",
        ),
        Skill(
            "lms", "LMS / e-learning (instructional design, course building)",
            "masar.engosoft.com (LMS), PowerPoint, Word, Google Docs, iSpring/H5P, Canva/Figma, ChatGPT/Gemini",
            "Drive/OneDrive, Odoo, WhatsApp, VS Code/Codex (site/LMS edits), video player",
            "LMS course/quiz/enrolment pages = building or managing that course; .pptx/.docx names = the material being written; "
            "Docs = storyboard or outline; question bank titles = assessments",
            "heavy AI-assistant use for content, YouTube or video players for lessons",
            _ENTERTAINMENT,
            "by course or module: \"بناء كورس PMP على المنصة\", \"إعداد عرض محاضرة Revit\"",
            rhythm="maker",
        ),
        Skill(
            "instructor", "Instructor / trainer (engineering software, BIM, PMP, office, languages)",
            "Zoom/Teams sessions, the taught software (Revit, AutoCAD, Primavera, ETABS, Excel, Odoo…), PowerPoint, the LMS",
            "WhatsApp trainee groups, Drive/OneDrive, ChatGPT, PDFs and standards sites",
            "taught-software files (.rvt, .xer, .dwg, .xlsx) = preparing or demoing a lesson; meeting window = a live session; "
            "slides = lesson prep; quiz/grades = assessment",
            "long idle during live sessions or calls, subject tutorials on YouTube, evening work",
            "entertainment unrelated to the subject, games, shopping",
            "\"شرح جلسة Revit Structure على Zoom\", \"تحضير محاضرة Primavera P6\"",
            rhythm="mixed",
        ),
        Skill(
            "social_media", "Social media (manager, moderator)",
            "Meta Business Suite, Facebook, Instagram, LinkedIn, TikTok, X, Chatwoot (page inbox), Canva",
            "ChatGPT/Claude (captions), Google Docs/Sheets (content plan), Odoo (passing leads), WhatsApp, Drive",
            "Business Suite inbox/comments = moderating; planner/scheduled posts = publishing; Docs with post names = captions or plan; "
            "Insights = page reporting",
            "Facebook, Instagram, TikTok, LinkedIn, YouTube (the job itself), WhatsApp",
            "films/series streaming, games, shopping, sports",
            "\"الرد على تعليقات ورسائل الصفحة\", \"جدولة منشورات كورس PMP\"",
            rhythm="reactive",
            not_communication=("chat.engosoft.com", "chatwoot", "messenger"),
        ),
        Skill(
            "media_buying", "Media buying (paid ads)",
            "Meta Ads Manager, Google Ads, TikTok Ads, Snapchat/LinkedIn ads, Google Tag Manager, Events Manager, GA4",
            "Sheets/Excel (budget, results), internal insights dashboard, Odoo (lead quality), landing pages, WhatsApp, Zoom, ChatGPT",
            "campaign or ad set names = the campaign worked on; Tag/Events Manager = tracking setup; sheets = performance report",
            "Facebook/Instagram/TikTok/YouTube to preview ads, Ad Library, competitors' sites",
            _ENTERTAINMENT,
            "\"تحسين حملات Meta لكورس PMP\", \"إعداد تتبع التحويلات\", \"تقرير أداء الإعلانات\"",
            rhythm="mixed",
        ),
        Skill(
            "marketing", "Marketing (strategy, performance, content)",
            "plans in Docs/Sheets, ads managers, GA4/Looker Studio, website CMS, Canva, email campaigns, Odoo CRM",
            "social platforms, ChatGPT, Zoho Mail, Zoom/Teams, competitors' sites",
            "campaign or course names = the campaign; dashboards = performance review; Docs = plan or brief",
            "social media, competitors' sites, marketing videos",
            _ENTERTAINMENT,
            "\"خطة حملة إطلاق كورس…\", \"مراجعة أداء الحملات\"",
            rhythm="mixed",
        ),
        Skill(
            "graphic_design", "Graphic design",
            "Illustrator, Photoshop, Figma, Canva, InDesign, magnific.com (AI upscaling), AI image tools",
            "Pinterest, Behance, Freepik/Envato (references, stock), Drive, WhatsApp (briefs, drafts), ChatGPT, Udemy",
            "file or artboard names (.ai, .psd, poster, post, course name) = the design; Pinterest/Behance = references for it; "
            "Drive = delivering files",
            "Pinterest, Behance, Freepik, design tutorials on YouTube, WhatsApp",
            "films/series streaming, games, shopping, sports",
            "by deliverable and campaign: \"تصميم بوستر كورس PMP\", \"تصميمات سوشيال لحملة…\"",
            rhythm="maker",
        ),
        Skill(
            "video_editing", "Video editing",
            "Premiere Pro, After Effects, CapCut, DaVinci Resolve, Audition, Media Encoder",
            "YouTube (references, uploads), stock music/footage sites, Drive/WeTransfer, Photoshop, ChatGPT, the LMS (uploading lessons)",
            "project or sequence names = the video; Media Encoder = exporting; YouTube Studio/LMS = uploading",
            "YouTube, idle while rendering or exporting, stock sites",
            "films/series, games, shopping",
            "\"مونتاج إعلان كورس Revit\", \"تصدير ورفع محاضرات… على المنصة\"",
            rhythm="maker",
        ),
        Skill(
            "hr", "HR (recruitment, HR admin)",
            "Odoo HR (employees, attendance, time off, payroll, recruitment), LinkedIn, WhatsApp, Wuzzuf/Bayt, Excel",
            "Zoho Mail, Google Sheets/Forms, internal dashboards, Zoom/Teams interviews, ChatGPT",
            "\"Odoo - <name>\" = an employee or applicant record; Applications/Job Positions = hiring pipeline; "
            "LinkedIn profiles = sourcing candidates; attendance/payroll sheets = processing them",
            "LinkedIn, WhatsApp, many short profile views, idle during calls or interviews",
            _ENTERTAINMENT,
            "\"فرز مرشحين لوظيفة Telesales على LinkedIn\", \"مراجعة الحضور والانصراف في Odoo\"",
            rhythm="mixed",
        ),
        Skill(
            "finance", "Finance & accounting",
            "Excel, Odoo accounting (journal entries, invoices, payments, reconciliation), bank portals (cibeg, qnb), "
            "payment portals (Kashier, Tamara), Zoho Mail",
            "internal insights dashboard, OneDrive, WhatsApp, Calculator, utility/e-invoice portals",
            "\"Journal Entry\"/account.move = posting entries; bank portal = transfers or statement reconciliation; "
            "Kashier/Tamara = payment settlements; \"*.xlsx\" = that report",
            "bank and payment portals, Calculator, WhatsApp",
            "entertainment, games, shopping, personal trading or crypto",
            "\"تسوية مدفوعات Kashier مع البنك\", \"قيود يومية في Odoo\", \"تقرير التحصيلات\"",
            rhythm="mixed",
        ),
        Skill(
            "quality", "Quality (call and service quality)",
            "PBX call recordings, Chatwoot conversation reviews, Odoo, Excel/Sheets scorecards, WhatsApp",
            "internal dashboards, Zoho Mail, Google Docs, ChatGPT/Gemini/AI Studio",
            "PBX recordings/CDR = auditing calls; Chatwoot = auditing chats; sheet names = scorecard or report; "
            "Odoo records = checking a customer case",
            "long listening to calls with little typing, WhatsApp",
            _ENTERTAINMENT,
            "\"مراجعة جودة مكالمات المبيعات\", \"تقييم محادثات Chatwoot\", \"تقرير الجودة\"",
            rhythm="mixed",
        ),
        Skill(
            "it", "IT (help desk, system admin)",
            "admin consoles (IP-address pages, *.local, firewall, MMC/AD), PowerShell/SSH, AnyDesk, CCTV (iVMS), PBX admin, Railway/GitHub",
            "ChatGPT/Claude (troubleshooting), VS Code, vendor docs, Zoho Mail, WhatsApp, hardware stores",
            "IP addresses or *.local = managing internal devices; CCTV app = camera checks; remote tools = user support; "
            "mail/tickets = help-desk requests",
            "IP-address pages, AI assistants, hardware shopping, idle during on-site support",
            "entertainment, games, personal shopping",
            "\"دعم فني للمستخدمين عن بعد\", \"إعداد جدار الحماية\", \"متابعة كاميرات المراقبة\"",
            rhythm="reactive",
        ),
        Skill(
            "developer", "Software developer",
            "VS Code/IDEs, Codex/Claude Code, terminal, GitHub, localhost, Railway/Vercel, docs sites",
            "ChatGPT/Claude, Stack Overflow, Postman, Figma (specs), Zoho Mail, WhatsApp",
            "repo or file names = the feature or project; localhost = testing the app; PR/issue titles = the change; "
            "deploy consoles = releasing",
            "AI assistants, Stack Overflow, tech tutorials on YouTube, localhost",
            "entertainment, games, shopping",
            "\"تطوير صفحة … في مشروع X\", \"إصلاح خطأ في …\", \"نشر تحديث على Railway\"",
            rhythm="maker",
        ),
        Skill(
            "administration", "Administration / management",
            "Zoho Mail/Outlook, Odoo (approvals, purchases, documents), Excel/Sheets, WhatsApp, calendar, Zoom/Teams, internal dashboards",
            "ChatGPT, Drive/OneDrive, business news",
            "mail threads = correspondence; dashboards = reviewing performance; meetings = coordination; Odoo approvals = sign-offs",
            "long idle (meetings, calls), WhatsApp, brief news reading",
            _ENTERTAINMENT,
            "\"مراجعة تقارير الأداء\", \"مراسلات ومتابعة إدارية\", \"اجتماعات تنسيق\"",
            rhythm="reactive",
        ),
        Skill(
            "general", "General (job not recognised)",
            "the tools the titles show being used for the job",
            "mail, office documents, Odoo, WhatsApp, meetings, AI assistants",
            "file, project, course and customer names in titles name the task",
            "short personal glances; idle may be calls or meetings",
            _ENTERTAINMENT,
            "the work and its object: \"إعداد تقرير…\", \"متابعة عميل…\"",
            rhythm="mixed",
        ),
    )
}

# (family, keywords), highest priority first. Latin keywords match whole words;
# Arabic keywords match anywhere (they take prefixes such as ال and و).
RULES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("instructor", ("instructor", "instructors", "trainer", "tutor", "مدرب", "محاضر", "مدرس")),
    ("lms", ("lms", "instructional", "e learning", "elearning", "lnd", "l d", "learning and development", "website",
             "content developer", "تعليم الكتروني", "تصميم تعليمي")),
    ("video_editing", ("video", "montage", "motion", "مونتاج", "مونتير", "فيديو")),
    ("graphic_design", ("graphic", "graphics", "designer", "ui ux", "ux", "مصمم", "جرافيك")),
    ("social_media", ("social media", "moderator", "community", "سوشيال", "مودريتور")),
    ("media_buying", ("media buyer", "media buying", "media buy", "ميديا باير", "ميديا باينج")),
    ("marketing", ("marketing", "seo", "content", "brand", "growth", "تسويق")),
    ("sales", ("sales", "sale", "telesales", "resale", "مبيعات", "تيلي سيلز")),
    ("operation", ("operation", "operations", "customer success", "customer support", "customer service", "call center",
                   "تشغيل", "عمليات", "خدمه العملاء")),
    ("hr", ("hr", "human resources", "recruitment", "recruiter", "talent", "payroll", "بشريه", "توظيف", "شئون العاملين",
            "شؤون العاملين", "شؤون الموظفين")),
    ("finance", ("finance", "financial", "accountant", "accounting", "accounts", "treasury", "receivable", "payable",
                 "محاسب", "ماليه", "حسابات")),
    ("quality", ("quality", "qa", "qc", "جوده")),
    ("it", ("it", "information technology", "help desk", "helpdesk", "system admin", "sysadmin", "network",
            "دعم فني", "تكنولوجيا المعلومات", "تقنيه المعلومات")),
    ("developer", ("developer", "software", "programmer", "full stack", "fullstack", "front end", "frontend",
                   "back end", "backend", "devops", "ai", "مطور", "مبرمج")),
    ("administration", ("ceo", "chairman", "board", "office manager", "administration", "adminstration", "administrative",
                        "admin", "secretary", "receptionist", "service agent", "general manager", "director",
                        "مدير عام", "رئيس مجلس", "سكرتير", "اداري", "شئون اداريه", "شؤون اداريه")),
)

_AR_FOLD = str.maketrans({"أ": "ا", "إ": "ا", "آ": "ا", "ٱ": "ا", "ة": "ه", "ى": "ي", "ـ": ""})
_AR_MARKS = re.compile("[ً-ٰٟ]")
_ARABIC = re.compile("[؀-ۿ]")


def _norm(text: str) -> str:
    """Lower case, Arabic letter forms folded, punctuation → spaces: "UI/UX" → "ui ux"."""
    text = unicodedata.normalize("NFKC", text or "").lower()
    text = _AR_MARKS.sub("", text).translate(_AR_FOLD)
    return " ".join(re.sub(r"[^\w]+", " ", text).replace("_", " ").split())


def _hits(text: str, keyword: str) -> bool:
    kw = _norm(keyword)
    if _ARABIC.search(kw):
        return kw in text
    return f" {kw} " in f" {text} "


def family_of(text: str) -> str | None:
    """The highest-priority family any keyword of which appears in `text`."""
    t = _norm(text)
    if not t:
        return None
    for family, keywords in RULES:
        if any(_hits(t, k) for k in keywords):
            return family
    return None


# The roots of every department path ("Board / CEO / …") say nothing about the unit.
PATH_ROOTS = {"board", "ceo", "chairman"}


def skill_for(job: str | None, department: str | None = None, department_path: str | None = None) -> Skill:
    """The skill for a person: by job title first, then department, then the department
    path from its most specific part up ("Board / CEO / Marketing Sector / Design" →
    Design, then Marketing Sector), else the general skill. A department that is
    itself "CEO" or "Chairman" still counts; only the path's roots are skipped."""
    candidates = [job or "", department or ""]
    candidates += reversed([p for p in (department_path or "").split("/") if p.strip() and _norm(p) not in PATH_ROOTS])
    for text in candidates:
        family = family_of(text)
        if family:
            return SKILLS[family]
    return SKILLS["general"]
