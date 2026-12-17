import pytest
from py3langid.langid import LanguageIdentifier

from lares_models import ModelError
from lares_speech.language import LanguageDetector, primary_language

SENTENCES = [
    ("What time is it in Tokyo?", "en"),
    ("Remember that I prefer short answers.", "en"),
    ("Quelle heure est-il à Tokyo ?", "fr"),
    ("Retiens que je préfère les réponses courtes.", "fr"),
]


@pytest.mark.parametrize(("text", "language"), SENTENCES)
def test_detects_each_configured_language_whatever_the_fallback(text: str, language: str) -> None:
    other = "fr" if language == "en" else "en"

    assert LanguageDetector(("en", "fr")).detect(text, other) == language


@pytest.mark.parametrize("fallback", ["en", "fr"])
def test_a_text_too_short_to_tell_gets_the_fallback(fallback: str) -> None:
    assert LanguageDetector(("en", "fr")).detect("Paris.", fallback) == fallback


def test_one_language_is_returned_without_loading_the_model(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fail(*args: object, **kwargs: object) -> None:
        raise AssertionError("model loaded")

    monkeypatch.setattr(LanguageIdentifier, "from_model_file", fail)

    assert LanguageDetector(("fr",)).detect("What time is it?", "fr") == "fr"


def test_a_language_without_a_model_fails_at_construction() -> None:
    with pytest.raises(ModelError, match="xx"):
        LanguageDetector(("en", "xx"))


@pytest.mark.parametrize(
    ("tag", "expected"),
    [("fr", "fr"), ("fr-FR", "fr"), ("fr_FR", "fr"), ("EN_gb", "en"), ("", None), (None, None)],
)
def test_primary_language_takes_the_first_subtag(tag: str | None, expected: str | None) -> None:
    assert primary_language(tag) == expected
