import pytest

from bibo_ai.skills import COMPANY_SYSTEMS, RULES, SKILLS, family_of, role_guide, skill_for

# Every job in the company's Odoo, by department (7-day snapshot), with the family it must get.
REAL_JOBS = {
    "Instructor Department": {
        "instructor": [
            "Advanced Excel Instructor - B2b", "AI Instructor", "Architecture & Interior Design Instructor", "Automotive",
            "Automotive instructor (KSA)", "BIM Architecture Instructor", "BMS instructor", "CAMA", "CFM Instructor",
            "Civil Instructor", "CMRP Instructor", "cyber security instructor", "Data Analyst", "Desalination",
            "Digital marketing instructor", "Digital Marketing Instructor", "ELC Pilot Instructor", "Electrical Engineer",
            "English Instructor", "Hydrauilc systems design", "Instructor", "Interior Design Instructor", "Mechanical Instructor",
            "Microsoft Office Instructor", "Native English Instructor", "Odoo Instructor", "OSHA Instructor", "PMP",
            "PMP Instructor", "PRIMAVERA  Instructor", "PRIMAVERA  & PMP", "PRIMAVERA & PMP Instructor", "Programming For Kids",
            "Revit electrical", "Revit structure", "Senior Interior Design Instructor", "Solar Energy",
            "Steel Structural Instructor", "TOT Instructor KSA",
        ],
    },
    "Sales B2C Department": {
        "sales": ["Re-Sale Agent", "Sales Admin", "Sales Operation Manager", "Sales Specialist", "Sales Supervisor",
                  "Sales Team Leader", "Senior Sales", "Telesales"],
    },
    "Operation Department": {
        "operation": ["Commercial Operations Manager", "Customer Success & Certification Teamleader", "Operation Specialist",
                      "Operation Supervisor", "Operation Team Leader", "Senior Customer success", "Senior Operation Specialist",
                      "Training Manager"],
    },
    "LMS Department": {
        "developer": ["Front End Developer"],
        "lms": ["Instructional Designer", "LMS Manager", "Senior Instructional Designer", "Senior LND", "Website Operation"],
        "video_editing": ["Video Editor"],
    },
    "Adminstration Department": {"administration": ["CEO Office Manager", "Service Agent"]},
    "Social Media Department": {"social_media": ["Social Media Manager", "Social Media Moderator"]},
    "Human Resources Department": {"hr": ["HR Manager", "Recruitment specialist", "Senior HR Admin", "Senior Talent Acquisition"]},
    "Finance & Account Department": {"finance": ["Accountant", "Accounting Manager", "Receivable Accountant", "Treasury Accountant"]},
    "Information Technology Department": {"it": ["Help Desk Specialist", "IT Specialist", "Senior System Admin"]},
    "Marketing Sector": {"marketing": ["Marketing Director", "Marketing Performance Manager"], "graphic_design": ["UI/UX Developer"]},
    "Quality Management Department": {"quality": ["Quality Control Specialist", "Quality Manager"]},
    "Media Buying Department": {"media_buying": ["Media Buyer", "Senior Media Buyer"]},
    "Video Editor Department": {"video_editing": ["Video Editor"]},
    "AI Department": {"developer": ["AI"]},
    "CEO": {"administration": ["CEO"]},
    "CHAIRMAN": {"administration": ["Chairman"]},
}

CASES = [(job, dept, family) for dept, families in REAL_JOBS.items() for family, jobs in families.items() for job in jobs]


@pytest.mark.parametrize("job,department,family", CASES)
def test_every_real_job_gets_its_family(job, department, family):
    assert skill_for(job, department, f"Board / CEO / {department}").key == family


@pytest.mark.parametrize(
    "department,family",
    [
        ("Instructor Department", "instructor"), ("Sales B2C Department", "sales"), ("Sales B2B Department", "sales"),
        ("Operation Department", "operation"), ("LMS Department", "lms"), ("Adminstration Department", "administration"),
        ("Social Media Department", "social_media"), ("Human Resources Department", "hr"),
        ("Finance & Account Department", "finance"), ("Information Technology Department", "it"),
        ("Marketing Sector", "marketing"), ("Quality Management Department", "quality"),
        ("Media Buying Department", "media_buying"), ("Video Editor Department", "video_editing"),
        ("Graphic Designer Department", "graphic_design"), ("Full Stack Department", "developer"),
        ("AI Department", "developer"), ("CEO", "administration"), ("CHAIRMAN", "administration"),
    ],
)
def test_every_real_department_alone_gets_its_family(department, family):
    assert skill_for("", department, "").key == family


def test_the_job_title_wins_over_the_department():
    assert skill_for("Video Editor", "LMS Department").key == "video_editing"
    assert skill_for("Digital Marketing Instructor", "Marketing Sector").key == "instructor"
    assert skill_for("Sales Operation Manager", "Operation Department").key == "sales"


def test_the_path_is_read_from_its_most_specific_part():
    path = "Board / CEO / Marketing Sector / Graphic Designer Department"
    assert skill_for("", "", path).key == "graphic_design"
    assert skill_for("", "", "Board / CEO / Sales Operation Sector / Operation Department").key == "operation"
    # The roots of every path are not a department.
    assert skill_for("Driver", "Logistics", "Board / CEO / Logistics").key == "general"
    assert skill_for("", "CEO", "Board / CEO").key == "administration"


def test_arabic_titles_and_letter_forms():
    assert skill_for("مندوب مبيعات").key == "sales"
    assert skill_for("مصمم جرافيك").key == "graphic_design"
    assert skill_for("أخصائي خدمة العملاء").key == "operation"
    assert skill_for("محاسب أول").key == "finance"
    assert skill_for("مدرب ريفيت").key == "instructor"
    assert skill_for("", "إدارة الموارد البشرية").key == "hr"
    assert skill_for("مونتير").key == "video_editing"


def test_whole_words_only_for_latin_keywords():
    # "it" inside "Quality", "ai" inside "Maintenance", "sale" inside "Wholesale": not words.
    assert family_of("Quality") == "quality"
    assert family_of("Maintenance") is None
    assert family_of("Wholesale") is None
    assert skill_for("SALES SUPERVISOR").key == "sales"


def test_unknown_or_empty_falls_back_to_general():
    assert skill_for(None, None, None).key == "general"
    assert skill_for("Driver", "Logistics", "Board / Logistics").key == "general"


def test_matching_is_deterministic_and_every_family_has_a_skill():
    assert {family for family, _ in RULES} <= set(SKILLS)
    assert "general" in SKILLS
    assert [skill_for("Sales Operation Manager").key for _ in range(5)] == ["sales"] * 5


@pytest.mark.parametrize("key", sorted(SKILLS))
def test_each_skill_is_compact_and_complete(key):
    text = SKILLS[key].render()
    assert len(text) <= 720, f"{key}: {len(text)} chars (~{len(text) // 4} tokens)"
    for heading in ("Role:", "Core tools:", "Supporting:", "Titles → work:", "Not a concern:", "Red flags:", "Task titles:"):
        assert heading in text


def test_the_guide_is_the_company_systems_and_one_skill():
    guide = role_guide(SKILLS["operation"])
    assert guide.startswith(COMPANY_SYSTEMS)
    assert guide.count("Role:") == 1 and "Chatwoot" in guide
    assert len(COMPANY_SYSTEMS) <= 400
