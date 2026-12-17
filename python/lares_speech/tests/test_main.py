import argparse
import logging

import pytest

from lares_models import ModelError
from lares_speech import __main__ as main
from lares_speech.models import PARAKEET_V3, SIWIS_MEDIUM, VOICES, check_recognized, voices_for


def test_languages_are_parsed_in_order() -> None:
    assert main.language_list("en,fr") == ("en", "fr")
    assert main.language_list("en") == ("en",)


@pytest.mark.parametrize("value", ["", "en,", "en,en", "EN", "en fr", "english"])
def test_a_bad_language_list_is_rejected(value: str) -> None:
    with pytest.raises(argparse.ArgumentTypeError):
        main.language_list(value)


@pytest.mark.parametrize("service", ["stt", "tts"])
def test_languages_default_to_english(monkeypatch: pytest.MonkeyPatch, service: str) -> None:
    monkeypatch.setattr("sys.argv", ["lares-speech", service])

    assert main.parse_args().languages == ("en",)


def test_languages_are_read_from_the_command_line(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("sys.argv", ["lares-speech", "tts", "--languages", "fr,en"])

    assert main.parse_args().languages == ("fr", "en")


def test_every_voice_language_has_a_voice() -> None:
    assert voices_for(("en", "fr"))["fr"] is SIWIS_MEDIUM
    assert all(language in PARAKEET_V3.languages for language in VOICES)


def test_a_language_without_a_voice_is_an_error() -> None:
    with pytest.raises(ModelError, match="No voice for de"):
        voices_for(("en", "de"))


def test_a_language_the_recognizer_lacks_is_an_error() -> None:
    check_recognized(("en", "fr"))

    with pytest.raises(ModelError, match="does not support ja"):
        check_recognized(("en", "ja"))


@pytest.mark.parametrize(
    ("service", "languages"), [("tts", "en,de"), ("stt", "en,ja"), ("tts", "en,xx")]
)
def test_an_unsupported_language_exits_before_downloading(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    service: str,
    languages: str,
) -> None:
    def download(*args: object, **kwargs: object) -> None:
        raise AssertionError("downloaded")

    monkeypatch.setattr(main, "ensure_model", download)
    monkeypatch.setattr("sys.argv", ["lares-speech", service, "--languages", languages])

    with caplog.at_level(logging.ERROR), pytest.raises(SystemExit) as exit_info:
        main.main()

    assert exit_info.value.code == 1
    assert caplog.records
