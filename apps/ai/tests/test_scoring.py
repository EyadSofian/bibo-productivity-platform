from bibo_ai.scoring import compute, units


def facts(active_s=6 * 3600, idle_s=3600, apps=None, domains=None):
    return {
        "active_s": active_s,
        "idle_s": idle_s,
        "span_s": active_s + idle_s,
        "first_activity": "09:00",
        "last_activity": "17:00",
        "browser_unattributed_s": 0,
        "apps": apps if apps is not None else [
            {"name": "Adobe Photoshop", "seconds": 4 * 3600, "browser": False, "titles": ["poster.psd"]},
            {"name": "Google Chrome", "seconds": 2 * 3600, "browser": True, "titles": []},
        ],
        "domains": domains if domains is not None else [
            {"domain": "behance.net", "seconds": 3600, "titles": []},
            {"domain": "netflix.com", "seconds": 3600, "titles": []},
        ],
    }


LABELS = {
    ("app", "Adobe Photoshop"): {"label": "core", "category": "design tool"},
    ("domain", "behance.net"): {"label": "supporting", "category": "design inspiration"},
    ("domain", "netflix.com"): {"label": "non_work", "category": "video streaming"},
}


def test_browsers_are_split_into_sites_not_labelled_as_apps():
    names = [(u["kind"], u["name"]) for u in units(facts())]
    assert ("app", "Google Chrome") not in names
    assert ("domain", "netflix.com") in names


def test_score_follows_the_stated_formula():
    m = compute(facts(), LABELS, target_active_hours=6)
    focus = 5 / 6  # 4h core + 1h supporting out of 6h labelled
    idle = 1 / 7
    assert m["focus_pct"] == round(100 * focus)
    assert m["idle_pct"] == round(100 * idle)
    assert m["score"] == round(100 * (0.6 * focus + 0.25 * (1 - idle) + 0.15 * 1))
    assert m["verdict"] == "on_track"
    assert m["non_work_hours"] == 1.0
    assert m["top_work"][0]["name"] == "Adobe Photoshop"


def test_neutral_time_is_left_out_of_focus():
    labels = dict(LABELS)
    labels[("domain", "netflix.com")] = {"label": "neutral", "category": "x"}
    m = compute(facts(), labels, 6)
    assert m["focus_pct"] == 100


def test_too_little_activity_is_not_scored():
    m = compute(facts(active_s=20 * 60), LABELS, 6)
    assert m["score"] is None
    assert m["verdict"] == "insufficient_data"


def test_unlabelled_items_are_reported_not_guessed():
    m = compute(facts(), {}, 6)
    assert m["focus_pct"] is None
    assert m["verdict"] == "insufficient_data"
    assert m["unlabelled_hours"] == 6.0


def test_a_mostly_non_work_day_is_off_track():
    labels = {("app", "Adobe Photoshop"): {"label": "non_work", "category": "x"}, **{k: v for k, v in LABELS.items() if k[0] == "domain"}}
    m = compute(facts(), labels, 6)
    assert m["verdict"] == "off_track"


def test_basis_is_returned_in_the_requested_language():
    assert "التركيز" in compute(facts(), LABELS, 6, "ar")["basis"]
    assert "focus" in compute(facts(), LABELS, 6, "en")["basis"]


def test_core_share_is_stricter_than_focus():
    m = compute(facts(), LABELS, 6)
    assert m["core_pct"] == round(100 * 4 / 6)
    assert m["core_pct"] < m["focus_pct"]


def test_the_tracker_and_lock_screen_are_always_neutral():
    from bibo_ai.graph import is_system_surface

    assert is_system_surface("Bebo Productivity")
    assert is_system_surface("LockApp.exe")
    assert not is_system_surface("Adobe Photoshop")
