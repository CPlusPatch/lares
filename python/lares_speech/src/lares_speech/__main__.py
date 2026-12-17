"""Wyoming services: speech-to-text, text-to-speech, turn detection, speaker identification."""

import argparse
import asyncio
import logging
import re
import sys
from functools import partial
from pathlib import Path

from lares_models import ModelError, default_cache_dir, ensure_model
from lares_speech.idle import IdleModel
from lares_speech.info import stt_info, tts_info
from lares_speech.language import LanguageDetector
from lares_speech.models import PARAKEET_V3, SpeechModel, check_recognized, voices_for
from lares_speech.server import serve
from lares_speech.stt import SherpaRecognizer, SttHandler
from lares_speech.tts import PiperSynthesizer, Synthesizer, TtsHandler, piper_sample_rate

log = logging.getLogger(__name__)

DEFAULT_URIS = {
    "stt": "tcp://127.0.0.1:10300",
    "tts": "tcp://127.0.0.1:10200",
}


def at_least_one(value: str) -> int:
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError(f"must be at least 1, got {number}")

    return number


def not_negative(value: str) -> float:
    number = float(value)
    if number < 0:
        raise argparse.ArgumentTypeError(f"must not be negative, got {number}")

    return number


def language_list(value: str) -> tuple[str, ...]:
    languages = tuple(value.split(","))
    for language in languages:
        if not re.fullmatch(r"[a-z]{2,3}", language):
            raise argparse.ArgumentTypeError(
                f"must be comma-separated lowercase codes like en,fr, got {value!r}"
            )

    if len(set(languages)) != len(languages):
        raise argparse.ArgumentTypeError(f"must not repeat a language, got {value!r}")

    return languages


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog="lares-speech")
    subparsers = parser.add_subparsers(dest="service", required=True)
    for name, default_uri in DEFAULT_URIS.items():
        subparser = subparsers.add_parser(name, help=f"Run the {name} service")
        subparser.add_argument(
            "--uri",
            default=default_uri,
            help="tcp://host:port or unix://path (default: %(default)s)",
        )
        subparser.add_argument(
            "--unload-after",
            type=not_negative,
            default=120,
            help="seconds idle before freeing the model, 0 keeps it (default: %(default)s)",
        )
        subparser.add_argument(
            "--cache-dir",
            type=Path,
            default=default_cache_dir(),
            help="where models are stored (default: %(default)s)",
        )
        subparser.add_argument(
            "--languages",
            type=language_list,
            default=("en",),
            help="comma-separated language codes, the first is the default (default: en)",
        )
        if name == "stt":
            subparser.add_argument(
                "--threads",
                type=at_least_one,
                default=2,
                help="inference threads (default: %(default)s)",
            )

    return parser.parse_args()


async def run_stt(args: argparse.Namespace, model_dir: Path, detector: LanguageDetector) -> None:
    model = IdleModel(lambda: SherpaRecognizer(model_dir, args.threads), args.unload_after)

    await serve(args.uri, partial(SttHandler, stt_info(PARAKEET_V3), model, detector))


async def run_tts(
    args: argparse.Namespace,
    voices: dict[str, SpeechModel],
    model_dirs: dict[str, Path],
    detector: LanguageDetector,
) -> None:
    rates = {
        language: piper_sample_rate(model_dirs[language], voices[language]) for language in voices
    }
    if len(set(rates.values())) > 1:
        raise ModelError(f"Voices must share one sample rate, got {rates}")

    models: dict[str, IdleModel[Synthesizer]] = {
        language: IdleModel(
            partial(PiperSynthesizer, model_dirs[language], voice), args.unload_after
        )
        for language, voice in voices.items()
    }
    handler = partial(
        TtsHandler, tts_info(voices.values()), models, detector, next(iter(rates.values()))
    )

    await serve(args.uri, handler)


def main() -> None:
    args = parse_args()

    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s"
    )

    try:
        if args.service == "stt":
            check_recognized(args.languages)
            detector = LanguageDetector(args.languages)
            model_dir = ensure_model(PARAKEET_V3, args.cache_dir)
            asyncio.run(run_stt(args, model_dir, detector))
        else:
            voices = voices_for(args.languages)
            detector = LanguageDetector(args.languages)
            model_dirs = {
                language: ensure_model(voice, args.cache_dir) for language, voice in voices.items()
            }
            asyncio.run(run_tts(args, voices, model_dirs, detector))
    except ModelError as error:
        log.error("%s", error)
        sys.exit(1)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
