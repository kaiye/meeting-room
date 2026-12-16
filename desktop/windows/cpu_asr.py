"""Windows x64 inference. Reuse the desktop API, speaker matching and diagnostics."""
import os
from pathlib import Path
import sys
import threading

import numpy as np
import sherpa_onnx as sherpa
import soundfile as sf
import uvicorn
from fastapi.responses import Response

# Embedded Python uses a private ._pth and ignores the script directory.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from funasr_openai_server import Engine, MIN_VOICEPRINT_SCORE, SAMPLE_RATE, create_app


class CPUEngine(Engine):
    model_id = "sensevoice-int8-diarize"
    voice_model = "campplus-zh-16k-onnx-v1"

    def __init__(self, folder):
        self.sv_threshold = MIN_VOICEPRINT_SCORE
        self.speaker_db_path = None
        self.max_known_speakers = 32
        self._ref_cache = {}
        self.lock = threading.Lock()
        self.folder = folder
        self.recognizer = None
        self._select_language("zh")
        self.vad_config = sherpa.VadModelConfig()
        self.vad_config.silero_vad.model = str(folder / "vad.onnx")
        self.vad_config.silero_vad.min_silence_duration = 0.45
        self.vad_config.silero_vad.min_speech_duration = 0.25
        self.vad_config.silero_vad.max_speech_duration = 15
        self.vad_config.sample_rate = SAMPLE_RATE
        config = sherpa.SpeakerEmbeddingExtractorConfig(
            model=str(folder / "campplus.onnx"), num_threads=1, provider="cpu",
        )
        self.sv = sherpa.SpeakerEmbeddingExtractor(config)
        if self.sv.dim != 192:
            raise ValueError("Incompatible speaker model")

    def _select_language(self, language):
        # Sherpa takes SenseVoice language at model creation. Release the old
        # session first so the 8 GB target never has two recognizers resident.
        lang = language if language in {"en", "zh", "yue", "ja", "ko"} else ""
        if self.recognizer is not None and lang == self.language:
            return
        self.recognizer = None
        self.recognizer = sherpa.OfflineRecognizer.from_sense_voice(
            model=str(self.folder / "model.int8.onnx"), tokens=str(self.folder / "tokens.txt"),
            num_threads=2, use_itn=True, language=lang, provider="cpu",
        )
        self.language = lang

    def embed(self, wav_path):
        samples, sr = sf.read(wav_path, dtype="float32")
        with self.lock:
            stream = self.sv.create_stream()
            stream.accept_waveform(sr, samples)
            stream.input_finished()
            vec = np.asarray(self.sv.compute(stream), dtype=np.float64)
        norm = np.linalg.norm(vec)
        if not np.isfinite(norm) or norm < 1e-6:
            raise ValueError("Invalid embedding")
        return vec / norm

    def transcribe_cpu(self, wav_path, language=None):
        samples, sr = sf.read(wav_path, dtype="float32")
        result = []
        with self.lock:
            self._select_language(language)
            vad = sherpa.VoiceActivityDetector(self.vad_config, buffer_size_in_seconds=30)
            step = self.vad_config.silero_vad.window_size
            previous_end = 0
            for offset in range(0, len(samples), step):
                vad.accept_waveform(samples[offset:offset + step])
                if offset + step >= len(samples):
                    vad.flush()
                while not vad.empty():
                    segment = vad.front
                    # Keep soft initial consonants without transcribing a
                    # neighboring speaker's last words twice.
                    start = max(previous_end, segment.start - int(sr * .40))
                    end = min(len(samples), segment.start + len(segment.samples) + sr // 10)
                    vad.pop()
                    if end - start < sr // 5:
                        continue
                    previous_end = end
                    stream = self.recognizer.create_stream()
                    stream.accept_waveform(sr, samples[start:end])
                    self.recognizer.decode_stream(stream)
                    text = stream.result.text.strip()
                    if text:
                        result.append(dict(start=round(start/sr, 3), end=round(end/sr, 3),
                                           cluster=-1, text=text))
        return result


if __name__ == "__main__":
    def watch_parent():
        sys.stdin.buffer.read()
        os._exit(0)

    threading.Thread(target=watch_parent, daemon=True).start()
    port = int(sys.argv[1])
    folder = Path(os.environ["MEETING_ROOM_MODEL_DIR"]) / (CPUEngine.model_id + ".cache")
    app = create_app(CPUEngine(folder), "", cpu_model=CPUEngine.model_id, voice_model=CPUEngine.voice_model)

    @app.middleware("http")
    async def local_only(request, call_next):
        if request.headers.get("host") != f"127.0.0.1:{port}" or "origin" in request.headers:
            return Response(status_code=403)
        response = await call_next(request)
        if request.url.path == "/v1/models":
            response.headers["X-Meeting-Room-Engine"] = os.environ["MEETING_ROOM_ENGINE_ID"]
        return response

    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning", access_log=False)
