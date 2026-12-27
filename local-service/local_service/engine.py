"""Qwen3-TTS 语音克隆引擎：模型加载 + 合成，无 HTTP 代码。

engine 协议（Task 1 `create_app` 消费）：
`ready -> bool`、`synthesize(text, language, ref_audio_bytes, ref_text) -> WAV bytes`。
"""

from io import BytesIO

import numpy as np
import soundfile as sf
import torch
from qwen_tts import Qwen3TTSModel

DEFAULT_MODEL_ID = "Qwen/Qwen3-TTS-12Hz-1.7B-Base"

# 参考音频统一重采样到 16k 单声道后交给模型
TARGET_SR = 16000


def _resample_linear(samples: np.ndarray, from_rate: int, to_rate: int) -> np.ndarray:
    """线性插值重采样（numpy，思路同 src/offscreen/offscreen.js 的 resampleLinear）。"""
    if from_rate == to_rate:
        return samples
    ratio = from_rate / to_rate
    out_len = max(1, round(len(samples) / ratio))
    pos = np.arange(out_len, dtype=np.float64) * ratio
    i0 = np.clip(pos.astype(np.int64), 0, len(samples) - 1)
    i1 = np.minimum(i0 + 1, len(samples) - 1)
    frac = pos - i0
    return samples[i0] + (samples[i1] - samples[i0]) * frac


class QwenEngine:
    """持有 Qwen3-TTS 模型实例；`load()` 成功后才可合成。"""

    def __init__(
        self,
        model_id: str = DEFAULT_MODEL_ID,
        device: str = "mps",
        dtype: str = "bf16",
    ):
        self.model_id = model_id
        self.device = device
        self.dtype = dtype
        self._model: Qwen3TTSModel | None = None

    @property
    def ready(self) -> bool:
        return self._model is not None

    def load(self) -> None:
        """加载模型并置 ready。阻塞调用，首次运行含约 4.2GB 权重下载。"""
        torch_dtype = torch.bfloat16 if self.dtype == "bf16" else torch.float32
        self._model = Qwen3TTSModel.from_pretrained(
            self.model_id,
            device_map=self.device,
            dtype=torch_dtype,
        )

    def synthesize(
        self, text: str, language: str, ref_audio_bytes: bytes, ref_text: str
    ) -> bytes:
        """参考音频 -> 16k 单声道 -> 克隆合成 -> 16-bit PCM WAV bytes。"""
        if self._model is None:
            raise RuntimeError("engine 未加载：请先调用 load()")

        ref, sr = sf.read(BytesIO(ref_audio_bytes))
        if ref.ndim > 1:  # 立体声取 channel 0
            ref = ref[:, 0]
        if sr != TARGET_SR:
            ref = _resample_linear(ref, sr, TARGET_SR)
        ref = ref.astype(np.float32)

        if language == "zh":  # 其余 language 原样透传给模型
            language = "Chinese"

        wavs, out_sr = self._model.generate_voice_clone(
            text=text,
            language=language,
            ref_audio=(ref, TARGET_SR),
            ref_text=ref_text,
        )

        buf = BytesIO()
        sf.write(buf, wavs[0], out_sr, format="WAV", subtype="PCM_16")
        return buf.getvalue()
