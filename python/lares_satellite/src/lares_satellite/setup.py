"""What `listen` and `run` share: the config with its flags applied, and the models."""

import argparse
from dataclasses import replace
from pathlib import Path

from lares_models import ensure_model
from lares_satellite.config import (
    SatelliteConfig,
    load_config,
    resolve_model,
    resolve_personal_head,
)
from lares_satellite.models import OPENWAKEWORD, SILERO_VAD, STOCK_WAKE_WORDS
from lares_satellite.vad import Endpointer, SileroVad
from lares_satellite.wake import WakeDetector, load_head


def resolve_config(args: argparse.Namespace) -> SatelliteConfig:
    """Loads the config and applies the command line flags on top."""
    config = load_config(args.config)
    wake = config.wake
    base = Path.cwd()

    if args.threshold is not None:
        wake = replace(wake, threshold=args.threshold)
    if args.model is not None:
        model = resolve_model(args.model, base, "--model")
        wake = replace(wake, model=model, personal_head="")
    if args.personal_head is not None:
        head = resolve_personal_head(args.personal_head, base, "--personal-head")
        wake = replace(wake, personal_head=head)

    audio = config.audio
    if args.device is not None:
        audio = replace(audio, capture_device=args.device)

    return replace(config, audio=audio, wake=wake)


def build_detector(config: SatelliteConfig, cache_dir: Path) -> tuple[WakeDetector, str]:
    """Returns the detector, downloading models if needed, and the name of its head."""
    directory = ensure_model(OPENWAKEWORD, cache_dir)
    wake = config.wake

    if wake.personal_head:
        head_path = Path(wake.personal_head)
    elif wake.model in STOCK_WAKE_WORDS:
        head_path = directory / STOCK_WAKE_WORDS[wake.model]
    else:
        head_path = Path(wake.model)

    detector = WakeDetector(
        directory / "melspectrogram.onnx", directory / "embedding_model.onnx", load_head(head_path)
    )

    return detector, head_path.name


def build_endpointer(config: SatelliteConfig, cache_dir: Path) -> Endpointer:
    """Returns the endpointer, downloading the voice activity model if needed."""
    directory = ensure_model(SILERO_VAD, cache_dir)
    vad = config.vad

    return Endpointer(
        SileroVad(directory / "silero_vad.onnx"),
        threshold=vad.threshold,
        silence_s=vad.silence_s,
        start_timeout_s=vad.start_timeout_s,
        max_s=vad.max_s,
    )
