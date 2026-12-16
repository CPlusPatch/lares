"""Pinned model files, downloaded from Hugging Face and verified by size and SHA-256."""

import hashlib
import http.client
import logging
import os
import time
import urllib.request
from dataclasses import dataclass
from pathlib import Path

log = logging.getLogger(__name__)

HF_URL = "https://huggingface.co"
CHUNK_SIZE = 1 << 20
PROGRESS_INTERVAL = 5.0
REQUEST_TIMEOUT = 30.0
MB = 1_000_000


class ModelError(Exception):
    pass


@dataclass(frozen=True)
class ModelFile:
    path: str
    sha256: str
    size: int


@dataclass(frozen=True)
class ModelSpec:
    name: str
    kind: str
    repo: str
    revision: str
    files: tuple[ModelFile, ...]
    languages: tuple[str, ...]


PARAKEET_V3 = ModelSpec(
    name="parakeet-tdt-0.6b-v3-int8",
    kind="stt",
    repo="csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8",
    revision="47ae16ffe8296c615b38407145d645adf5f9e8c0",
    files=(
        ModelFile(
            "encoder.int8.onnx",
            "269c3819b33395c9a85b68afa6378d76cb52ccb2f38cb9e657285c23e0a1ebe8",
            653312901,
        ),
        ModelFile(
            "decoder.int8.onnx",
            "0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5",
            11845274,
        ),
        ModelFile(
            "joiner.int8.onnx",
            "cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98",
            6355277,
        ),
        ModelFile(
            "tokens.txt",
            "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d",
            93939,
        ),
    ),
    languages=(
        *("bg", "cs", "da", "de", "el", "en", "es", "et", "fi", "fr", "hr", "hu", "it"),
        *("lt", "lv", "mt", "nl", "pl", "pt", "ro", "ru", "sk", "sl", "sv", "uk"),
    ),
)

JARVIS_HIGH = ModelSpec(
    name="jarvis-high",
    kind="tts",
    repo="jgkawell/jarvis",
    revision="37f8763122312665f091d1fc760abaf1f79b02cc",
    files=(
        ModelFile(
            "en/en_GB/jarvis/high/jarvis-high.onnx",
            "9791877d9c099fabbf30be2825e011451c39b3431e21e81e866f5b6507e72993",
            114199011,
        ),
        ModelFile(
            "en/en_GB/jarvis/high/jarvis-high.onnx.json",
            "d0b8772d81c1da2fcdfd79e90bff027f46f040450e1deb89b43a9f6b1946c5a7",
            7262,
        ),
    ),
    languages=("en",),
)


def default_cache_dir() -> Path:
    cache_home = os.environ.get("XDG_CACHE_HOME")
    base = Path(cache_home) if cache_home else Path.home() / ".cache"

    return base / "lares" / "models"


def model_dir(spec: ModelSpec, cache_dir: Path) -> Path:
    return cache_dir / spec.kind / spec.name


def file_url(spec: ModelSpec, path: str, base_url: str = HF_URL) -> str:
    return f"{base_url}/{spec.repo}/resolve/{spec.revision}/{path}"


def is_cached(spec: ModelSpec, cache_dir: Path) -> bool:
    return not _missing(spec, model_dir(spec, cache_dir))


def ensure_model(spec: ModelSpec, cache_dir: Path, base_url: str = HF_URL) -> Path:
    directory = model_dir(spec, cache_dir)
    missing = _missing(spec, directory)
    if not missing:
        return directory

    directory.mkdir(parents=True, exist_ok=True)
    total = sum(file.size for file in missing)
    log.info("Downloading %s (%.0f MB) to %s", spec.name, total / MB, directory)

    for file in missing:
        download_file(file_url(spec, file.path, base_url), directory / file.path, file)

    return directory


def download_file(url: str, dest: Path, file: ModelFile) -> None:
    """Fetches `url` to `dest` if its size and SHA-256 match `file`, else raises `ModelError`."""
    part = dest.with_name(dest.name + ".part")
    digest = hashlib.sha256()
    done = 0
    last_log = time.monotonic()
    dest.parent.mkdir(parents=True, exist_ok=True)

    try:
        with (
            urllib.request.urlopen(url, timeout=REQUEST_TIMEOUT) as response,
            part.open("wb") as out,
        ):
            while chunk := response.read(CHUNK_SIZE):
                out.write(chunk)
                digest.update(chunk)
                done += len(chunk)

                if time.monotonic() - last_log >= PROGRESS_INTERVAL:
                    _log_progress(file, done)
                    last_log = time.monotonic()
    except (OSError, http.client.HTTPException) as error:
        part.unlink(missing_ok=True)
        raise ModelError(f"Could not download {file.path} from {url}: {error}") from error

    actual = digest.hexdigest()
    if done != file.size or actual != file.sha256:
        part.unlink(missing_ok=True)
        raise ModelError(
            f"{file.path} is {done} bytes with sha256 {actual}, "
            f"expected {file.size} bytes with sha256 {file.sha256}"
        )

    os.replace(part, dest)
    _log_progress(file, done)


def _missing(spec: ModelSpec, directory: Path) -> list[ModelFile]:
    return [
        file
        for file in spec.files
        if not (directory / file.path).is_file()
        or (directory / file.path).stat().st_size != file.size
    ]


def _log_progress(file: ModelFile, done: int) -> None:
    log.info(
        "%s: %.0f%% (%.0f / %.0f MB)",
        file.path,
        100 * done / file.size,
        done / MB,
        file.size / MB,
    )
