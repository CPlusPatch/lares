import argparse
import asyncio
import logging
from collections.abc import Callable
from dataclasses import dataclass

from wyoming.info import Info

from lares_speech.info import stt_info, tts_info
from lares_speech.server import serve


@dataclass(frozen=True)
class Service:
    default_uri: str
    info: Callable[[], Info]


SERVICES = {
    "stt": Service("tcp://127.0.0.1:10300", stt_info),
    "tts": Service("tcp://127.0.0.1:10200", tts_info),
}


def main() -> None:
    parser = argparse.ArgumentParser(prog="lares-speech")
    subparsers = parser.add_subparsers(dest="service", required=True)
    for name, service in SERVICES.items():
        subparser = subparsers.add_parser(name, help=f"Run the {name} service")
        subparser.add_argument(
            "--uri",
            default=service.default_uri,
            help="tcp://host:port or unix://path (default: %(default)s)",
        )
    args = parser.parse_args()

    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s"
    )

    service = SERVICES[args.service]
    try:
        asyncio.run(serve(args.uri, service.info()))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
