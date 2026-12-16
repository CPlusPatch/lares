import dataclasses
import hashlib
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from lares_speech.models import ModelError, ModelFile, ModelSpec, ensure_model, model_dir

REPO = "owner/tiny"
REVISION = "abc123"
CONTENTS = {"a.bin": b"first file", "sub/b.txt": b"second"}


def fake_spec(contents: dict[str, bytes] = CONTENTS) -> ModelSpec:
    return ModelSpec(
        name="tiny",
        kind="stt",
        repo=REPO,
        revision=REVISION,
        files=tuple(
            ModelFile(path, hashlib.sha256(data).hexdigest(), len(data))
            for path, data in contents.items()
        ),
        languages=("en",),
    )


class HuggingFace:
    def __init__(self, files: dict[str, bytes]) -> None:
        self.files = files
        self.requests: list[str] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                outer.requests.append(self.path)
                prefix = f"/{REPO}/resolve/{REVISION}/"
                data = outer.files.get(self.path.removeprefix(prefix))
                if not self.path.startswith(prefix) or data is None:
                    self.send_error(404)
                    return

                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, format: str, *args: object) -> None:
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"


@pytest.fixture
def hub() -> Iterator[HuggingFace]:
    hub = HuggingFace(dict(CONTENTS))
    thread = threading.Thread(target=hub.server.serve_forever, daemon=True)
    thread.start()

    yield hub

    hub.server.shutdown()
    hub.server.server_close()
    thread.join()


def test_model_dir_is_grouped_by_kind(tmp_path: Path) -> None:
    spec = dataclasses.replace(fake_spec(), kind="tts")

    assert model_dir(spec, tmp_path) == tmp_path / "tts" / "tiny"


def test_ensure_model_downloads_and_places_files(hub: HuggingFace, tmp_path: Path) -> None:
    directory = ensure_model(fake_spec(), tmp_path, hub.url)

    assert directory == tmp_path / "stt" / "tiny"
    for path, data in CONTENTS.items():
        assert (directory / path).read_bytes() == data
    assert not list(directory.rglob("*.part"))


def test_ensure_model_skips_files_that_exist_with_the_right_size(
    hub: HuggingFace, tmp_path: Path
) -> None:
    ensure_model(fake_spec(), tmp_path, hub.url)
    requests = len(hub.requests)

    ensure_model(fake_spec(), tmp_path, hub.url)

    assert len(hub.requests) == requests


def test_ensure_model_fetches_only_the_missing_file(hub: HuggingFace, tmp_path: Path) -> None:
    directory = ensure_model(fake_spec(), tmp_path, hub.url)
    (directory / "a.bin").unlink()
    hub.requests.clear()

    ensure_model(fake_spec(), tmp_path, hub.url)

    assert hub.requests == [f"/{REPO}/resolve/{REVISION}/a.bin"]


def test_ensure_model_rejects_a_hash_mismatch_and_keeps_nothing(
    hub: HuggingFace, tmp_path: Path
) -> None:
    hub.files["a.bin"] = b"first FILE"  # same size as the pinned bytes

    with pytest.raises(ModelError, match=r"a\.bin"):
        ensure_model(fake_spec(), tmp_path, hub.url)

    directory = tmp_path / "stt" / "tiny"
    assert not (directory / "a.bin").exists()
    assert not list(directory.rglob("*.part"))


def test_ensure_model_rejects_a_missing_file(hub: HuggingFace, tmp_path: Path) -> None:
    del hub.files["sub/b.txt"]

    with pytest.raises(ModelError, match=r"sub/b\.txt"):
        ensure_model(fake_spec(), tmp_path, hub.url)

    assert not list((tmp_path / "stt" / "tiny").rglob("*.part"))


def test_ensure_model_rejects_a_size_mismatch_and_keeps_nothing(
    hub: HuggingFace, tmp_path: Path
) -> None:
    hub.files["a.bin"] = b"short"

    with pytest.raises(ModelError, match=r"a\.bin"):
        ensure_model(fake_spec(), tmp_path, hub.url)

    directory = tmp_path / "stt" / "tiny"
    assert not (directory / "a.bin").exists()
    assert not list(directory.rglob("*.part"))
