from pathlib import Path
from typing import Any

import numpy as np
import pytest

from lares_satellite.wake import PersonalHead, WakeError, load_head

ZEROS = np.zeros((1, 16, 96), dtype=np.float32)


# `Any`: pyright checks **arrays against savez's own bool parameter.
def network(prefix: str, final_bias: float, inputs: int = 1536) -> dict[str, Any]:
    """With all-zero features, the layers give [0, 1], then [0, 1], so the logit is 2 + bias."""
    return {
        f"{prefix}.l1.weight": np.ones((2, inputs)),
        f"{prefix}.l1.bias": np.array([1.0, 3.0]),
        f"{prefix}.n1.weight": np.ones(2),
        f"{prefix}.n1.bias": np.zeros(2),
        f"{prefix}.l2.weight": np.array([[1.0, 2.0], [3.0, 4.0]]),
        f"{prefix}.l2.bias": np.zeros(2),
        f"{prefix}.n2.weight": np.ones(2),
        f"{prefix}.n2.bias": np.zeros(2),
        f"{prefix}.l3.weight": np.array([[0.0, 2.0]]),
        f"{prefix}.l3.bias": np.array([final_bias]),
    }


def save(path: Path, main_bias: float, verifier_bias: float, inputs: int = 1536) -> Path:
    np.savez(path, **network("m", main_bias, inputs), **network("v", verifier_bias, inputs))

    return path


def sigmoid(x: float) -> float:
    return 1 / (1 + np.exp(-x))


def test_main_score_at_or_above_half_defers_to_the_verifier(tmp_path: Path) -> None:
    head = PersonalHead(save(tmp_path / "me.npz", main_bias=-1.0, verifier_bias=-3.0))

    assert head.score(ZEROS) == pytest.approx(sigmoid(-1), abs=1e-3)


def test_main_score_below_half_is_returned_as_is(tmp_path: Path) -> None:
    head = PersonalHead(save(tmp_path / "me.npz", main_bias=-3.0, verifier_bias=5.0))

    assert head.score(ZEROS) == pytest.approx(sigmoid(-1), abs=1e-3)


def test_a_missing_file_names_it(tmp_path: Path) -> None:
    with pytest.raises(WakeError, match=r"nope\.npz"):
        load_head(tmp_path / "nope.npz")


def test_a_file_that_is_not_an_npz_names_it(tmp_path: Path) -> None:
    path = tmp_path / "bad.npz"
    path.write_text("not an archive")

    with pytest.raises(WakeError, match=r"bad\.npz"):
        load_head(path)


def test_a_plain_npy_array_names_the_file(tmp_path: Path) -> None:
    path = tmp_path / "array.npz"
    with path.open("wb") as file:
        np.save(file, np.zeros(3))

    with pytest.raises(WakeError, match=r"array\.npz"):
        load_head(path)


def test_missing_weights_name_the_file_and_the_key(tmp_path: Path) -> None:
    weights = {**network("m", 0.0), **network("v", 0.0)}
    del weights["v.l3.bias"]
    path = tmp_path / "partial.npz"
    np.savez(path, **weights)

    with pytest.raises(WakeError, match=r"partial\.npz.*v\.l3\.bias"):
        load_head(path)


def test_weights_for_other_inputs_are_rejected(tmp_path: Path) -> None:
    path = save(tmp_path / "small.npz", 0.0, 0.0, inputs=10)

    with pytest.raises(WakeError, match=r"small.npz doesn't take \(1, 16, 96\)"):
        load_head(path)


def test_a_valid_file_loads(tmp_path: Path) -> None:
    head = load_head(save(tmp_path / "me.npz", 0.0, 0.0))

    assert isinstance(head, PersonalHead)
