"""Wake word scoring: openWakeWord's streaming pipeline with a stock or personal head."""

import zipfile
from collections.abc import Mapping
from pathlib import Path
from typing import Protocol

import numpy as np

from lares_satellite.onnx import load_session, run

CONTEXT_SAMPLES = 480
MEL_BINS = 32
MEL_WINDOW = 76
EMBEDDING_SIZE = 96
EMBEDDING_WINDOW = 16
VERIFIER_FROM = 0.5
LAYER_NORM_EPS = 1e-5
LAYERS = ("l1", "n1", "l2", "n2", "l3")


class WakeError(Exception):
    pass


class Head(Protocol):
    def score(self, features: np.ndarray) -> float:
        """Scores a (1, 16, 96) float32 window of embeddings."""
        ...


class OnnxHead:
    def __init__(self, path: Path) -> None:
        try:
            self._session = load_session(path)
        except Exception as error:
            raise WakeError(f"Could not load wake word model {path}: {error}") from error

        self._input = self._session.get_inputs()[0].name

    def score(self, features: np.ndarray) -> float:
        outputs = run(self._session, {self._input: features})

        return float(outputs[0].reshape(-1)[0])


class PersonalHead:
    """A main network and a verifier, both trained on one voice."""

    def __init__(self, path: Path) -> None:
        try:
            with np.load(path, allow_pickle=False) as data:
                self._main = _network(data, "m")
                self._verifier = _network(data, "v")
        except (OSError, ValueError, TypeError, EOFError, KeyError, zipfile.BadZipFile) as error:
            raise WakeError(f"Could not read personal head {path}: {error}") from error

    def score(self, features: np.ndarray) -> float:
        x = features.reshape(-1)
        score = _forward(self._main, x)

        return score if score < VERIFIER_FROM else _forward(self._verifier, x)


def load_head(path: Path) -> Head:
    """Loads a stock `.onnx` head or a personal `.npz` head and checks it takes embeddings."""
    head = PersonalHead(path) if path.suffix == ".npz" else OnnxHead(path)
    probe = np.zeros((1, EMBEDDING_WINDOW, EMBEDDING_SIZE), dtype=np.float32)

    try:
        head.score(probe)
    except Exception as error:
        raise WakeError(
            f"{path} doesn't take (1, {EMBEDDING_WINDOW}, {EMBEDDING_SIZE}) embeddings: {error}"
        ) from error

    return head


class WakeDetector:
    """Scores 80 ms frames of 16 kHz int16 audio, one wake word score per frame."""

    def __init__(self, melspec_path: Path, embedding_path: Path, head: Head) -> None:
        self._melspec = load_session(melspec_path)
        self._embedding = load_session(embedding_path)
        self._head = head
        self.reset()

    def reset(self) -> None:
        self._tail = np.empty(0, dtype=np.float32)
        self._mel = np.ones((MEL_WINDOW, MEL_BINS), dtype=np.float32)
        self._embeddings = np.empty((0, EMBEDDING_SIZE), dtype=np.float32)

    def score(self, frame: np.ndarray) -> float:
        audio = np.concatenate([self._tail, frame.astype(np.float32)])
        self._tail = audio[-CONTEXT_SAMPLES:]
        mel = run(self._melspec, {"input": audio[None]})[0].reshape(-1, MEL_BINS) / 10 + 2
        self._mel = np.concatenate([self._mel, mel])[-MEL_WINDOW:]

        window = self._mel[None, :, :, None]
        embedding = run(self._embedding, {"input_1": window})[0].reshape(1, EMBEDDING_SIZE)
        self._embeddings = np.concatenate([self._embeddings, embedding])[-EMBEDDING_WINDOW:]

        if len(self._embeddings) < EMBEDDING_WINDOW:
            return 0.0

        return self._head.score(self._embeddings[None].astype(np.float32))


def _network(data: Mapping[str, np.ndarray], prefix: str) -> dict[str, np.ndarray]:
    return {
        f"{layer}.{part}": data[f"{prefix}.{layer}.{part}"].astype(np.float32)
        for layer in LAYERS
        for part in ("weight", "bias")
    }


def _layer_norm(x: np.ndarray, weight: np.ndarray, bias: np.ndarray) -> np.ndarray:
    normalized = (x - x.mean(axis=-1, keepdims=True)) / np.sqrt(
        x.var(axis=-1, keepdims=True) + LAYER_NORM_EPS
    )

    return normalized * weight + bias


def _forward(net: dict[str, np.ndarray], x: np.ndarray) -> float:
    h = x @ net["l1.weight"].T + net["l1.bias"]
    h = np.maximum(_layer_norm(h, net["n1.weight"], net["n1.bias"]), 0)
    h = h @ net["l2.weight"].T + net["l2.bias"]
    h = np.maximum(_layer_norm(h, net["n2.weight"], net["n2.bias"]), 0)
    logit = h @ net["l3.weight"].T + net["l3.bias"]

    return float(1 / (1 + np.exp(-logit.reshape(-1)[0])))
