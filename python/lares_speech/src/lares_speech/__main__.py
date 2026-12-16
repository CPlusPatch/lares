"""Wyoming services: speech-to-text, text-to-speech, turn detection, speaker identification."""

import argparse
import asyncio
import logging
import sys
from functools import partial
from pathlib import Path

from lares_speech.idle import IdleModel
from lares_speech.info import stt_info, tts_info
from lares_speech.models import (
    JARVIS_HIGH,
    PARAKEET_V3,
    ModelError,
    default_cache_dir,
    ensure_model,
)
from lares_speech.server import serve
from lares_speech.stt import SherpaRecognizer, SttHandler
from lares_speech.tts import PiperSynthesizer, TtsHandler, piper_sample_rate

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
        if name == "stt":
            subparser.add_argument(
                "--threads",
                type=at_least_one,
                default=2,
                help="inference threads (default: %(default)s)",
            )

    return parser.parse_args()


async def run_stt(args: argparse.Namespace, model_dir: Path) -> None:
    model = IdleModel(lambda: SherpaRecognizer(model_dir, args.threads), args.unload_after)

    await serve(args.uri, partial(SttHandler, stt_info(PARAKEET_V3), model))


async def run_tts(args: argparse.Namespace, model_dir: Path) -> None:
    model = IdleModel(lambda: PiperSynthesizer(model_dir, JARVIS_HIGH), args.unload_after)

    sample_rate = piper_sample_rate(model_dir, JARVIS_HIGH)

    await serve(args.uri, partial(TtsHandler, tts_info(JARVIS_HIGH), model, sample_rate))


def main() -> None:
    args = parse_args()

    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s"
    )

    try:
        if args.service == "stt":
            model_dir = ensure_model(PARAKEET_V3, args.cache_dir)
            asyncio.run(run_stt(args, model_dir))
        else:
            model_dir = ensure_model(JARVIS_HIGH, args.cache_dir)
            asyncio.run(run_tts(args, model_dir))
    except ModelError as error:
        log.error("%s", error)
        sys.exit(1)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
