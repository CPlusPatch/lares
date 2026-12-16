"""Single-threaded ONNX Runtime sessions, so the satellite doesn't compete with the desktop."""

from pathlib import Path
from typing import cast

import numpy as np
import onnxruntime as ort


def load_session(path: Path) -> ort.InferenceSession:
    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    options.inter_op_num_threads = 1

    return ort.InferenceSession(str(path), sess_options=options, providers=["CPUExecutionProvider"])


def run(session: ort.InferenceSession, inputs: dict[str, np.ndarray]) -> list[np.ndarray]:
    # onnxruntime's types also allow sparse tensors and lists, which these models never return.
    return cast(list[np.ndarray], session.run(None, inputs))
