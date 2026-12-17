"""Language detection for short texts, limited to the configured languages."""

import re

from py3langid.langid import MODEL_FILE, LanguageIdentifier

from lares_models import ModelError

# Measured on the replay corpus and short replies: two languages score at least 0.5, and the
# texts that score under 0.55 ("Stop.", "Paris.", "Un instant.") are not told apart reliably.
MIN_CONFIDENCE = 0.55


def primary_language(tag: str | None) -> str | None:
    """Returns the lowercase primary subtag of a language tag like `fr-FR` or `fr_FR`."""
    if not tag:
        return None

    return re.split(r"[-_]", tag.strip().lower())[0] or None


class LanguageDetector:
    """Detects among `languages`. One language needs no detection, so no model loads."""

    def __init__(self, languages: tuple[str, ...]) -> None:
        self.languages = languages
        self._identifier: LanguageIdentifier | None = None
        if len(languages) > 1:
            self._identifier = LanguageIdentifier.from_model_file(MODEL_FILE, norm_probs=True)
            try:
                self._identifier.set_languages(list(languages))
            except ValueError as error:
                raise ModelError(f"Language detection: {error}") from error

    def detect(self, text: str, fallback: str) -> str:
        """Returns the language of `text`, or `fallback` when it is too short to tell."""
        if self._identifier is None:
            return self.languages[0]

        code, confidence = self._identifier.classify(text)

        return code if confidence >= MIN_CONFIDENCE else fallback
