"""Desktop endpoint: capture, wake word, voice activity and playback."""

import argparse
import asyncio
import logging
import sys
from pathlib import Path

from lares_models import ModelError, default_cache_dir
from lares_satellite.audio import AudioError
from lares_satellite.config import THRESHOLD, ConfigError
from lares_satellite.listen import WavError, run
from lares_satellite.wake import WakeError

log = logging.getLogger(__name__)


def threshold(value: str) -> float:
    number = float(value)
    if not THRESHOLD["min"] <= number <= THRESHOLD["max"]:
        raise argparse.ArgumentTypeError(
            f"must be between {THRESHOLD['min']} and {THRESHOLD['max']}, got {number}"
        )

    return number


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog="lares-satellite")
    subparsers = parser.add_subparsers(dest="command", required=True)

    listen = subparsers.add_parser(
        "listen",
        help="Show wake word scores, to pick a threshold",
        description="Listens on the microphone, or scores recordings if FILE.wav are given.",
    )
    listen.add_argument("files", nargs="*", type=Path, metavar="FILE.wav", help="16 kHz mono WAV")
    listen.add_argument("--config", type=Path, help="satellite.toml (default: ~/.config/lares)")
    listen.add_argument("--threshold", type=threshold, help="wake threshold, 0.01 to 1")
    listen.add_argument(
        "--model",
        help="hey_jarvis or the path to an openWakeWord .onnx head, instead of any personal head",
    )
    listen.add_argument("--personal-head", help="path to a personal head .npz")
    listen.add_argument("--device", help="PipeWire node.name of the microphone")
    listen.add_argument(
        "--cache-dir",
        type=Path,
        default=default_cache_dir(),
        help="where models are stored (default: %(default)s)",
    )

    return parser.parse_args()


def main() -> None:
    args = parse_args()

    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s"
    )

    try:
        asyncio.run(run(args))
    except (ModelError, AudioError, ConfigError, WakeError, WavError) as error:
        log.error("%s", error)
        sys.exit(1)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
