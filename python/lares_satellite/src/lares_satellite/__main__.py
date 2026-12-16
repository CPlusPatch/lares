"""Desktop endpoint: capture, wake word, voice activity and playback."""

import argparse
import asyncio
import logging
import sys
from pathlib import Path

from lares_models import ModelError, default_cache_dir
from lares_satellite.audio import AudioError
from lares_satellite.client import CoreRejected
from lares_satellite.config import THRESHOLD, ConfigError, check_url
from lares_satellite.listen import WavError
from lares_satellite.listen import run as listen_command
from lares_satellite.record import RecordError
from lares_satellite.record import run as record_command
from lares_satellite.run import run as run_command
from lares_satellite.wake import WakeError

log = logging.getLogger(__name__)


def threshold(value: str) -> float:
    number = float(value)
    if not THRESHOLD["min"] <= number <= THRESHOLD["max"]:
        raise argparse.ArgumentTypeError(
            f"must be between {THRESHOLD['min']} and {THRESHOLD['max']}, got {number}"
        )

    return number


def url(value: str) -> str:
    try:
        check_url(value, "it")
    except ConfigError as error:
        raise argparse.ArgumentTypeError(str(error)) from error

    return value


def shared_flags() -> argparse.ArgumentParser:
    """The flags `listen` and `run` have in common."""
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--config", type=Path, help="satellite.toml (default: ~/.config/lares)")
    parser.add_argument("--threshold", type=threshold, help="wake threshold, 0.01 to 1")
    parser.add_argument(
        "--model",
        help="hey_jarvis or the path to an openWakeWord .onnx head, instead of any personal head",
    )
    parser.add_argument("--personal-head", help="path to a personal head .npz")
    parser.add_argument("--device", help="PipeWire node.name of the microphone")
    parser.add_argument(
        "--cache-dir",
        type=Path,
        default=default_cache_dir(),
        help="where models are stored (default: %(default)s)",
    )

    return parser


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog="lares-satellite")
    subparsers = parser.add_subparsers(dest="command", required=True)
    shared = shared_flags()

    listen = subparsers.add_parser(
        "listen",
        parents=[shared],
        help="Show wake word scores, to pick a threshold",
        description="Listens on the microphone, or scores recordings if FILE.wav are given.",
    )
    listen.add_argument("files", nargs="*", type=Path, metavar="FILE.wav", help="16 kHz mono WAV")

    run = subparsers.add_parser(
        "run",
        parents=[shared],
        help="Hold voice conversations with the core",
        description="Listens for the wake word and talks with the core until stopped.",
    )
    run.add_argument("--url", type=url, help="the core's WebSocket URL (default: from the config)")

    record = subparsers.add_parser(
        "record",
        parents=[shared],
        help="Record the utterances a replay corpus names",
        description="Records each WAV that DIR/corpus.toml names and DIR lacks, so it can resume.",
    )
    record.add_argument("directory", type=Path, metavar="DIR", help="holds corpus.toml")

    return parser.parse_args()


def main() -> None:
    args = parse_args()

    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s"
    )

    commands = {"listen": listen_command, "record": record_command, "run": run_command}

    try:
        asyncio.run(commands[args.command](args))
    except (
        ModelError,
        AudioError,
        ConfigError,
        WakeError,
        WavError,
        RecordError,
        CoreRejected,
    ) as error:
        log.error("%s", error)
        sys.exit(1)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
