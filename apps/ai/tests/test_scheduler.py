from datetime import datetime

from bibo_ai.service import today_needs_rebuild, today_refresh_due

AT = "2026-12-08T10:00:00+00:00"
WITH_TEXT = {"data_received_at": AT, "analysis": {"summary": "s"}, "work": {"tasks": []}, "metrics": {"verdict": "mixed"}}


def test_no_new_data_means_no_rebuild():
    assert not today_needs_rebuild(WITH_TEXT, AT)


def test_new_data_or_no_report_means_rebuild():
    assert today_needs_rebuild(WITH_TEXT, "2026-12-08T10:05:00+00:00")
    assert today_needs_rebuild(None, AT)


def test_a_report_without_text_or_from_before_tasks_is_rebuilt():
    assert today_needs_rebuild({**WITH_TEXT, "analysis": None}, AT)
    assert today_needs_rebuild({k: v for k, v in WITH_TEXT.items() if k != "work"}, AT)
    # Too little data: no text expected, so the same data is not rebuilt.
    assert not today_needs_rebuild({**WITH_TEXT, "analysis": None, "work": None, "metrics": {"verdict": "insufficient_data"}}, AT)


def test_refresh_runs_in_working_hours_at_the_set_interval():
    d = lambda h, m=0: datetime(2026, 12, 8, h, m)  # noqa: E731
    assert today_refresh_due(d(8), None, 120)
    assert not today_refresh_due(d(7, 59), None, 120)
    assert not today_refresh_due(d(23), None, 120)
    assert not today_refresh_due(d(10), d(9), 120)
    assert today_refresh_due(d(11), d(9), 120)


def test_usage_counts_read_langchain_metadata():
    from bibo_ai.usage import counts
    assert counts(None) == {"input_tokens": 0, "cached_tokens": 0, "output_tokens": 0, "reasoning_tokens": 0}
    meta = {"input_tokens": 9000, "output_tokens": 1200, "total_tokens": 10200,
            "input_token_details": {"cache_read": 4000}, "output_token_details": {"reasoning": 300}}
    assert counts(meta) == {"input_tokens": 9000, "cached_tokens": 4000, "output_tokens": 1200, "reasoning_tokens": 300}
