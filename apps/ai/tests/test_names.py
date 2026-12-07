from bibo_ai.names import normalize, score


def test_arabic_letter_forms_are_one_name():
    assert normalize("أحمد") == normalize("احمد")
    assert normalize("عبد الرحمن") == normalize("عبدالرحمن")
    assert normalize("مُحَمَّد") == normalize("محمد")


def test_latin_spellings_of_abdel_fold_together():
    assert normalize("Abd El-Rahman") == normalize("Abdelrahman")
    assert normalize("Abdul Rahman") == normalize("abdelrahman")


def test_partial_names_match_full_odoo_names():
    full = "Abdelrahman Ibrahim Abdullah Ahmed"
    assert score("Abdelrahman Ibrahim", full) >= 0.9
    assert score("abdelrahman", full) >= 0.8
    assert score("Mohamed", full) < 0.5


def test_arabic_query_matches_the_stored_arabic_name():
    assert score("عبد الرحمن", "Abdelrahman Ibrahim", "عبد الرحمن إبراهيم") >= 0.8
