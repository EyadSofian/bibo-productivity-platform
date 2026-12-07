"""Name matching that works for Arabic and English spellings of the same person."""

from __future__ import annotations

import re
import unicodedata

_AR_FORMS = str.maketrans({"أ": "ا", "إ": "ا", "آ": "ا", "ٱ": "ا", "ة": "ه", "ى": "ي", "ؤ": "و", "ئ": "ي", "ـ": ""})
_DIACRITICS = re.compile(r"[ً-ٰٟۖ-ۭ]")
# "Abdel Rahman", "Abd El-Rahman", "Abdulrahman" and "Abdelrahman" are one name.
_LATIN_FOLDS = [
    (re.compile(r"\babd\s*[ -]?\s*(el|al|ul|ol)\s*[ -]?\s*"), "abdel"),
    (re.compile(r"\b(el|al)[ -]"), "el"),
    (re.compile(r"ou"), "o"),
    (re.compile(r"ee"), "i"),
    (re.compile(r"oo"), "o"),
]


def normalize(text: str) -> str:
    text = unicodedata.normalize("NFKC", text or "").lower()
    text = _DIACRITICS.sub("", text).translate(_AR_FORMS)
    # "عبد الرحمن" / "عبدالرحمن"
    text = re.sub(r"عبد\s+ال", "عبدال", text)
    for pattern, repl in _LATIN_FOLDS:
        text = pattern.sub(repl, text)
    text = re.sub(r"[^\w\s@.]", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def score(query: str, *candidates: str) -> float:
    """0..1: how well `query` names the person known by `candidates`."""
    q = normalize(query)
    if not q:
        return 0.0
    q_tokens = q.split()
    best = 0.0
    for candidate in candidates:
        c = normalize(candidate)
        if not c:
            continue
        if q == c:
            return 1.0
        c_tokens = c.split()
        # Every query word starts some word of the name: "abdel ibrahim" finds
        # "Abdelrahman Ibrahim Abdullah Ahmed".
        hits = sum(1 for t in q_tokens if any(ct.startswith(t) for ct in c_tokens))
        if hits == len(q_tokens):
            first = 0.1 if c_tokens and c_tokens[0].startswith(q_tokens[0]) else 0.0
            best = max(best, 0.8 + first)
        elif q in c:
            best = max(best, 0.6)
        elif hits:
            best = max(best, 0.4 * hits / len(q_tokens))
    return best
