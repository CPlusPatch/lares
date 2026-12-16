"""The wake word and voice activity models the satellite pins."""

from lares_models import ModelFile, ModelSpec, hugging_face_url

OPENWAKEWORD = ModelSpec(
    name="openwakeword-v0.5.1",
    kind="wake",
    url="https://github.com/dscripka/openWakeWord/releases/download/v0.5.1",
    files=(
        ModelFile(
            "melspectrogram.onnx",
            "ba2b0e0f8b7b875369a2c89cb13360ff53bac436f2895cced9f479fa65eb176f",
            1087958,
        ),
        ModelFile(
            "embedding_model.onnx",
            "70d164290c1d095d1d4ee149bc5e00543250a7316b59f31d056cff7bd3075c1f",
            1326578,
        ),
        ModelFile(
            "hey_jarvis_v0.1.onnx",
            "94a13cfe60075b132f6a472e7e462e8123ee70861bc3fb58434a73712ee0d2cb",
            1271370,
        ),
    ),
)

SILERO_VAD = ModelSpec(
    name="silero-vad-v6.2",
    kind="vad",
    url=hugging_face_url("istupakov/silero-vad-onnx", "b3e3ee3cce4c11ceb63b1a0b229d916069c1ddf6"),
    files=(
        ModelFile(
            "silero_vad.onnx",
            "1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3",
            2327524,
        ),
    ),
)

STOCK_WAKE_WORDS = {"hey_jarvis": "hey_jarvis_v0.1.onnx"}
