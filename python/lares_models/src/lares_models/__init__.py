"""Pinned model files, downloaded and verified by size and SHA-256."""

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
    url: str
    files: tuple[ModelFile, ...]


def default_cache_dir() -> Path:
    cache_home = os.environ.get("XDG_CACHE_HOME")
    base = Path(cache_home) if cache_home else Path.home() / ".cache"

    return base / "lares" / "models"


def model_dir(spec: ModelSpec, cache_dir: Path) -> Path:
    return cache_dir / spec.kind / spec.name


def hugging_face_url(repo: str, revision: str) -> str:
    return f"{HF_URL}/{repo}/resolve/{revision}"


def file_url(spec: ModelSpec, path: str) -> str:
    return f"{spec.url}/{path}"


def is_cached(spec: ModelSpec, cache_dir: Path) -> bool:
    return not _missing(spec, model_dir(spec, cache_dir))


def ensure_model(spec: ModelSpec, cache_dir: Path) -> Path:
    directory = model_dir(spec, cache_dir)
    missing = _missing(spec, directory)
    if not missing:
        return directory

    directory.mkdir(parents=True, exist_ok=True)
    total = sum(file.size for file in missing)
    log.info("Downloading %s (%.0f MB) to %s", spec.name, total / MB, directory)

    for file in missing:
        download_file(file_url(spec, file.path), directory / file.path, file)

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
