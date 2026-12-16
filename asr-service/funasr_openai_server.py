"""OpenAI-compatible transcription gateway: FunASR pipeline + optional MOSS backend.

Implements the ``gpt-4o-transcribe-diarize`` protocol. The ``model`` form field
routes between two engines:

- ``gpt-4o-transcribe-diarize`` (default): local FunASR pipeline
  (Paraformer-large ASR + FSMN-VAD + CT-punc + CAM++ diarization)
- ``moss-transcribe-diarize``: proxies to a MOSS-Transcribe-Diarize server
  (``--moss-url``), then replaces its S01/S02 labels via CAM++ voiceprint
  matching against ``known_speaker_references`` — emulating known-speaker
  support on a backend that lacks it.

Common protocol surface:

- ``POST /v1/audio/transcriptions`` (multipart form)
- ``response_format``: ``json`` | ``text`` | ``diarized_json`` | ``verbose_json``
- ``known_speaker_names[]`` + ``known_speaker_references[]``: up to 4 enrolled
  speakers per request (data URLs, raw base64, or file parts); diarized clusters
  are voiceprint-matched via CAM++ and labeled with the given names, otherwise
  ``A``/``B``/``C``... in order of first appearance.
- ``stream=true``: SSE with ``transcript.text.delta`` / ``transcript.text.segment``
  / ``transcript.text.done`` events. Note: the offline pipeline finishes inference
  before events are emitted (protocol-level streaming, not incremental ASR — use
  the websocket 2pass server for true live captions).
- ``chunking_strategy`` accepted and ignored (FSMN-VAD segments natively);
  ``language`` / ``prompt`` / ``temperature`` accepted and ignored (Paraformer
  is a zh/en non-autoregressive model with no decoding temperature).

Run:
  .venv/bin/python funasr_openai_server.py --host 127.0.0.1 --port 8100

Optional: ``--speaker-db speaker_db.json`` (enroll_speaker.py format) matches
every request against pre-enrolled voiceprints even without per-request
``known_speaker_references``.
"""

from __future__ import annotations

import argparse
import base64
import binascii
import hashlib
import io
import importlib.util
import json
import os
import subprocess
import tempfile
import threading
from pathlib import Path
from typing import Any, Iterator

import numpy as np
import soundfile as sf
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, PlainTextResponse, StreamingResponse
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import UploadFile

RESPONSE_FORMATS = {"json", "text", "diarized_json", "verbose_json"}
REF_CACHE_MAX = 128  # cached reference embeddings, keyed by audio content hash
CLUSTER_SAMPLE_SECONDS = 15.0  # audio per cluster fed to the voiceprint model
SENTENCE_PUNCT = "，。？！；,.?!;"
MIN_SUB_SECONDS = 1.0    # shorter clips give unstable CAM++ embeddings
# Clustering speech within a request and assigning an enrolled name are separate decisions.
VOICE_MODEL = "campplus-zh-16k-v1"
VOICE_DIMENSIONS = 192
MIN_VOICEPRINT_SCORE = 0.36
VOICEPRINT_MARGIN = 0.05
CONTINUITY_GAP_MS = 2000
SAME_SPEAKER_THRES = 0.45  # measured: same speaker ~0.65-0.75, different ~0.14-0.26
SAMPLE_RATE = 16000
DEFAULT_QWEN3_MODEL = "mlx-community/Qwen3-ASR-1.7B-8bit"
def installed_model(model_id: str, fallback: str) -> str:
    directory = Path(os.environ.get("MEETING_ROOM_MODEL_DIR", Path.home() / ".cache" / "meeting-room" / "models"))
    manifest = directory / (model_id + ".path")
    return manifest.read_text().strip() if manifest.is_file() else fallback


def support_model(name: str) -> str:
    if not os.environ.get("MEETING_ROOM_DESKTOP"):
        return name
    names = {
        "fsmn-vad": "speech_fsmn_vad_zh-cn-16k-common-pytorch",
        "ct-punc": "punc_ct-transformer_cn-en-common-vocab471067-large",
        "cam++": "speech_campplus_sv_zh-cn_16k-common",
    }
    return installed_model(names.get(name, name.split("/")[-1]), name)


_QWEN3_LANG_MAP = {
    "zh": "Chinese",
    "zh-cn": "Chinese",
    "zh-tw": "Chinese",
    "en": "English",
    "ja": "Japanese",
    "ko": "Korean",
    "yue": "Cantonese",
}

_infer_lock = threading.Lock()
_voice_lock = threading.Lock()


def _mlx_audio_available() -> bool:
    return importlib.util.find_spec("mlx_audio") is not None


def _merge_vad_spans(
    spans: list[list[int]],
    max_gap_ms: int = 1000,
    max_span_ms: int = 25000,
) -> list[tuple[int, int]]:
    """合并间隔很短的相邻 VAD 碎片，为 LLM-ASR 保留完整语义上下文并减少调用开销。"""
    merged: list[tuple[int, int]] = []
    for s_ms, e_ms in spans:
        if e_ms <= s_ms:
            continue
        if merged and (s_ms - merged[-1][1]) <= max_gap_ms and (e_ms - merged[-1][0]) <= max_span_ms:
            merged[-1] = (merged[-1][0], e_ms)
        else:
            merged.append((int(s_ms), int(e_ms)))
    return merged


def _is_hotword_leak(text: str, hotwords: list[str]) -> bool:
    """检测静音/含糊噪声片段是否触发 Qwen3-ASR 复读热词表（Prompt Leaking）。"""
    if not text or len(hotwords) < 4:
        return False
    lower = text.lower()
    hits = [w for w in hotwords if w and w.lower() in lower]
    if len(hits) < min(5, len(hotwords)):
        return False
    # 剔除命中的热词、提示前缀与分隔符后，若几乎不剩有效内容则判定为词表泄漏
    rem = lower.replace("technical terms", "")
    for w in sorted(hits, key=len, reverse=True):
        rem = rem.replace(w.lower(), "")
    for ch in " ,，、。.;；:：!！?？\n\t":
        rem = rem.replace(ch, "")
    return len(rem) <= max(6, int(len(lower) * 0.2))


def _resolve_local_hf_snapshot(repo_id: str) -> str:
    """命中本地 HuggingFace 缓存快照时直接返回路径，避免离线或代理环境下联网阻塞。"""
    p = Path(repo_id)
    if p.exists():
        return str(p)
    try:
        from huggingface_hub import try_to_load_from_cache

        cfg = try_to_load_from_cache(repo_id, "config.json")
        if isinstance(cfg, str):
            snap = Path(cfg).parent
            if list(snap.glob("*.safetensors")):
                return str(snap)
    except Exception:  # noqa: BLE001
        pass
    return repo_id


# --------------------------------------------------------------------------- audio

def ffmpeg_to_16k(src: Path, dst: Path) -> None:
    proc = subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-i", str(src),
         "-ac", "1", "-ar", str(SAMPLE_RATE), str(dst)],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    if proc.returncode != 0:
        raise HTTPException(status_code=400, detail=f"Could not decode audio: {proc.stderr.strip()[:300]}")


def _reference_bytes(value: Any, index: int) -> bytes:
    """Accept a data URL, raw base64 string, or uploaded file part; return audio bytes."""
    if isinstance(value, UploadFile):
        return value.file.read()
    if isinstance(value, str):
        if value.startswith("data:") and "," not in value:
            # curl's -F treats ';' in "data:audio/wav;base64,..." as a content-type
            # separator and silently truncates the value to "data:audio/wav".
            raise HTTPException(
                status_code=400,
                detail=f"known_speaker_references[{index}] is a truncated data URL "
                "(no comma found). If you are using curl, pass this field with "
                "--form-string instead of -F.",
            )
        payload = value.split(",", 1)[1] if value.startswith("data:") else value
        try:
            return base64.b64decode(payload, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise HTTPException(
                status_code=400,
                detail=f"known_speaker_references[{index}] is not a valid data URL, "
                "base64 string, or file part.",
            ) from exc
    raise HTTPException(
        status_code=400,
        detail=f"known_speaker_references[{index}] has unsupported type.",
    )


# --------------------------------------------------------------------------- text

def _is_cjk(ch: str) -> bool:
    code = ord(ch)
    return (
        0x4E00 <= code <= 0x9FFF
        or 0x3400 <= code <= 0x4DBF
        or 0x3000 <= code <= 0x303F
        or 0xFF00 <= code <= 0xFFEF
    )


def join_segment_texts(texts: list[str]) -> str:
    out: list[str] = []
    for text in texts:
        text = text.strip()
        if not text:
            continue
        if out and not (_is_cjk(out[-1][-1]) or _is_cjk(text[0])):
            out.append(" ")
        out.append(text)
    return "".join(out)


# --------------------------------------------------------------------------- engine

def _match_voiceprint(
    scores: dict[str, float], threshold: float, previous: str | None = None,
) -> tuple[str | None, str]:
    """Prefer an adjacent speaker only in a near tie, never below the cutoff."""
    if not scores:
        return None, "no_sample"
    ranked = sorted(scores, key=scores.get, reverse=True)
    best = ranked[0]
    if scores[best] <= threshold:
        return None, "below_threshold"
    if len(ranked) == 1 or scores[best] - scores[ranked[1]] > VOICEPRINT_MARGIN + 1e-9:
        return best, "matched"
    if (previous and scores.get(previous, -1) > threshold
            and scores[best] - scores[previous] <= VOICEPRINT_MARGIN + 1e-9):
        return previous, "continuity"
    return None, "ambiguous"


class Engine:
    """Holds the ASR pipeline and the voiceprint model."""

    def __init__(
        self,
        speaker_db_path: Path | None,
        sv_threshold: float,
        max_known_speakers: int = 4,
        speech_noise_thres: float = 0.2,
        max_end_silence_time: int = 1200,
        qwen3_model_id: str = DEFAULT_QWEN3_MODEL,
    ) -> None:
        from funasr import AutoModel

        self.sv_threshold = max(MIN_VOICEPRINT_SCORE, sv_threshold)
        self.speaker_db_path = speaker_db_path
        self.max_known_speakers = max_known_speakers
        self.qwen3_model_id = qwen3_model_id
        self._ref_cache: dict[str, np.ndarray] = {}
        self._nano = None
        self._asr = None
        self._vad = None
        self._qwen3 = None
        self._vad_kwargs = {
            "max_single_segment_time": 30000,
            "speech_noise_thres": speech_noise_thres,
            "max_end_silence_time": max_end_silence_time,
        }
        self.sv = AutoModel(
            model=support_model("iic/speech_campplus_sv_zh-cn_16k-common"),
            ngpu=0, device="cpu",
            disable_update=True, disable_pbar=True, disable_log=True,
        )

    def embed(self, wav_path: Path) -> np.ndarray:
        with _voice_lock:
            out = self.sv.generate(input=str(wav_path), embedding=True)[0]
        vec = out["spk_embedding"][0].cpu().numpy().astype(np.float64)
        return vec / np.linalg.norm(vec)

    def embed_reference(self, raw: bytes, index: int, tmpdir: Path) -> np.ndarray:
        """Embed a reference clip, caching by content hash (chunked clients resend
        the same references on every request)."""
        key = hashlib.sha256(raw).hexdigest()
        cached = self._ref_cache.get(key)
        if cached is not None:
            return cached
        raw_path = tmpdir / f"ref_{index}_raw"
        raw_path.write_bytes(raw)
        wav_path = tmpdir / f"ref_{index}.wav"
        ffmpeg_to_16k(raw_path, wav_path)
        vec = self.embed(wav_path)
        if len(self._ref_cache) >= REF_CACHE_MAX:
            self._ref_cache.pop(next(iter(self._ref_cache)))
        self._ref_cache[key] = vec
        return vec

    def enrolled_speakers(self) -> dict[str, np.ndarray]:
        if not self.speaker_db_path or not self.speaker_db_path.exists():
            return {}
        db = json.loads(self.speaker_db_path.read_text(encoding="utf-8"))
        out = {}
        for name, emb in db.items():
            vec = np.asarray(emb, dtype=np.float64)
            out[name] = vec / np.linalg.norm(vec)
        return out

    def _asr_model(self):
        """Paraformer pipeline, loaded on first use so a gateway that only serves
        other engines does not pay its ~1.6GB."""
        if self._asr is None:
            from funasr import AutoModel

            print("[paraformer] loading (first request)...", flush=True)
            self._asr = AutoModel(
                model=installed_model("funasr-paraformer-diarize", "paraformer-zh"),
                vad_model=support_model("fsmn-vad"),
                punc_model=support_model("ct-punc"),
                spk_model=support_model("cam++"),
                # FSMN-VAD defaults are tuned for close-mic audio and silently drop
                # quiet far-field speech in meeting rooms — measured ~25% content
                # loss on real recordings. These thresholds keep that speech.
                vad_kwargs=self._vad_kwargs,
                disable_update=True, disable_pbar=True, disable_log=True,
            )
            print("[paraformer] ready", flush=True)
        return self._asr

    def _nano_model(self):
        """Fun-ASR-Nano-2512: SenseVoice encoder + Qwen3-0.6B decoder, ~800M.
        Loaded on first use — it costs ~2GB resident and most requests never need it."""
        if self._nano is None:
            from funasr import AutoModel

            print("[nano] loading Fun-ASR-Nano-2512 (first request)...", flush=True)
            # No punc_model here on purpose: Fun-ASR-Nano emits its own timestamps,
            # and FunASR skips the external punctuation model whenever the ASR
            # result already carries them — loading it would cost ~700MB unused.
            self._nano = AutoModel(
                model=installed_model("fun-asr-nano-diarize", "FunAudioLLM/Fun-ASR-Nano-2512"),
                vad_model=support_model("fsmn-vad"),
                spk_model=support_model("cam++"),
                vad_kwargs=self._vad_kwargs,
                device="cpu", ngpu=0,
                disable_update=True, disable_pbar=True, disable_log=True,
            )
            print("[nano] ready", flush=True)
        return self._nano

    def _vad_model(self):
        """独立 FSMN-VAD 模型，供非 FunASR 解码器（如 Qwen3-ASR MLX）切分语音段与时间戳。"""
        if self._vad is None:
            from funasr import AutoModel

            print("[vad] loading fsmn-vad (first request)...", flush=True)
            self._vad = AutoModel(
                model=support_model("fsmn-vad"),
                device="cpu", ngpu=0,
                disable_update=True, disable_pbar=True, disable_log=True,
                **self._vad_kwargs,
            )
            print("[vad] ready", flush=True)
        return self._vad

    def _qwen3_model(self):
        """Qwen3-ASR-1.7B MLX（Apple Silicon GPU 加速，首次请求时懒加载）。"""
        if self._qwen3 is None:
            if not _mlx_audio_available():
                raise HTTPException(
                    status_code=400,
                    detail="qwen3-asr-diarize 需要 Apple Silicon 环境并安装 mlx-audio（pip install mlx-audio）。",
                )
            from mlx_audio.stt import load as mlx_stt_load

            target = _resolve_local_hf_snapshot(installed_model("qwen3-asr-diarize", self.qwen3_model_id))
            print(f"[qwen3] loading {self.qwen3_model_id} from {target}...", flush=True)
            self._qwen3 = mlx_stt_load(target)
            print("[qwen3] ready", flush=True)
        return self._qwen3

    def transcribe_qwen3(
        self,
        wav_path: Path,
        language: str | None = None,
        hotwords: list[str] | None = None,
    ) -> list[dict[str, Any]]:
        """使用 FSMN-VAD 切分语音段，再用 Qwen3-ASR (MLX) 逐段转写并保留精确时间戳。"""
        import mlx.core as mx

        vad = self._vad_model()
        qwen = self._qwen3_model()
        lang_name = _QWEN3_LANG_MAP.get((language or "").strip().lower())
        base_kwargs: dict[str, Any] = {}
        if lang_name:
            base_kwargs["language"] = lang_name
        gen_kwargs = dict(base_kwargs)
        if hotwords:
            gen_kwargs["system_prompt"] = "Technical terms: " + ", ".join(hotwords)

        audio, sr = sf.read(wav_path, dtype="float32")
        out: list[dict[str, Any]] = []
        with _infer_lock:
            vad_res = vad.generate(input=str(wav_path))
            raw_spans = vad_res[0].get("value", []) if vad_res else []
            spans = _merge_vad_spans(raw_spans)
            for s_ms, e_ms in spans:
                lo = max(0, int(s_ms * sr / 1000))
                hi = min(len(audio), int(e_ms * sr / 1000))
                dur_s = (hi - lo) / sr
                if dur_s < 0.25:
                    continue
                chunk = audio[lo:hi]
                # 过滤极短且能量极低的底噪，减少空段触发热词复读
                if dur_s < 1.2 and float(np.sqrt(np.mean(chunk * chunk))) < 0.006:
                    continue
                res = qwen.generate(chunk, **gen_kwargs)
                text = (getattr(res, "text", None) or "").strip()
                if hotwords and _is_hotword_leak(text, hotwords):
                    # 发生热词表泄漏时，不带热词重试该段以还原真实语音（或滤除纯噪声）
                    res = qwen.generate(chunk, **base_kwargs)
                    text = (getattr(res, "text", None) or "").strip()
                if not text:
                    continue
                out.append({
                    "start": round(s_ms / 1000, 2),
                    "end": round(e_ms / 1000, 2),
                    "cluster": -1,
                    "text": text,
                })
            # 释放长音频推理后的 MLX 临时显存缓存，降低 16GB 统一内存压力
            mx.clear_cache()
        return out

    def transcribe_nano(self, wav_path: Path, hotwords: list[str] | None = None) -> list[dict[str, Any]]:
        model = self._nano_model()
        # Fun-ASR-Nano 读取的是复数 hotwords（list[str]），而非 Paraformer 的单数空格串 hotword
        extra = {"hotwords": hotwords} if hotwords else {}
        with _infer_lock:
            res = model.generate(
                input=str(wav_path), batch_size_s=300, sentence_timestamp=True, **extra,
            )
        return self._to_sentences(res[0].get("sentence_info", []) if res else [])

    @staticmethod
    def _to_sentences(raw: list[dict[str, Any]]) -> list[dict[str, Any]]:
        out = []
        for s in raw:
            # Paraformer uses "text"; Fun-ASR-Nano uses "sentence".
            text = (s.get("text") or s.get("sentence") or "").strip()
            if not text:
                continue
            out.append({
                "start": round(s.get("start", 0) / 1000, 2),
                "end": round(s.get("end", 0) / 1000, 2),
                "cluster": int(s.get("spk", -1)),
                "text": text,
            })
        return out

    def transcribe(self, wav_path: Path, hotwords: list[str] | None = None) -> list[dict[str, Any]]:
        # paraformer-zh resolves to SeACo-Paraformer, which biases decoding
        # toward a space-separated hotword string.
        extra = {"hotword": " ".join(hotwords)} if hotwords else {}
        model = self._asr_model()
        with _infer_lock:
            res = model.generate(
                input=str(wav_path), batch_size_s=300, sentence_timestamp=True, **extra,
            )
        return self._to_sentences(res[0].get("sentence_info", []) if res else [])

    def refine_segments(
        self, sentences: list[dict[str, Any]], wav_path: Path, tmpdir: Path
    ) -> list[dict[str, Any]]:
        """Split VAD-sized segments at punctuation and re-derive speakers per piece.

        Fun-ASR-Nano carries its own timestamps, so FunASR skips the punctuation
        model and can only cluster speakers per VAD segment — a turn change with
        no silence gap gets swallowed. Splitting on punctuation and re-running the
        voiceprint model recovers those turns.
        """
        audio, sr = sf.read(wav_path, dtype="float32")
        pieces: list[dict[str, Any]] = []
        for seg in sentences:
            for sub in _split_on_punctuation(seg):
                pieces.append(sub)

        centroids: list[tuple[np.ndarray, int]] = []
        for i, p in enumerate(pieces):
            lo, hi = int(p["start"] * sr), min(int(p["end"] * sr), len(audio))
            if hi - lo < int(MIN_SUB_SECONDS * sr):
                # too short to identify: inherit the previous piece's speaker
                p["cluster"] = pieces[i - 1]["cluster"] if i else 0
                continue
            clip = tmpdir / f"sub_{i}.wav"
            sf.write(clip, audio[lo:hi], sr)
            vec = self.embed(clip)
            clip.unlink(missing_ok=True)

            best, best_score = -1, -1.0
            for idx, (centroid, _) in enumerate(centroids):
                score = float(np.dot(vec, centroid))
                if score > best_score:
                    best, best_score = idx, score
            if best_score >= SAME_SPEAKER_THRES:
                centroid, n = centroids[best]
                merged = centroid * n + vec
                centroids[best] = (merged / np.linalg.norm(merged), n + 1)
                p["cluster"] = best
            else:
                centroids.append((vec, 1))
                p["cluster"] = len(centroids) - 1
        return pieces

    def label_speakers(
        self,
        sentences: list[dict[str, Any]],
        wav_path: Path,
        known: dict[str, np.ndarray],
        tmpdir: Path,
        previous_speaker: str = "",
        previous_gap_ms: int = 0,
    ) -> list[dict[str, Any]]:
        """Label each cluster once. The prior window can only influence the opening cluster."""
        starts: dict[Any, float] = {}
        for s in sentences:
            starts.setdefault(s["cluster"], s["start"])
        if known:
            audio, sr = sf.read(wav_path, dtype="float32")

        labels: dict[Any, str] = {}
        decisions = []
        for index, (cluster, start) in enumerate(starts.items()):
            letter = chr(ord("A") + index % 26)
            scores = {}
            if known:
                clip = self._cluster_clip(sentences, cluster, audio, sr)
                if clip is not None:
                    clip_path = tmpdir / f"cluster_{cluster}.wav"
                    sf.write(clip_path, clip, sr)
                    emb = self.embed(clip_path)
                    for name, ref in known.items():
                        score = float(np.dot(emb, ref))
                        if np.isfinite(score):
                            scores[name] = score

            adjacent = index == 0 and 0 <= previous_gap_ms + round(start * 1000) <= CONTINUITY_GAP_MS
            name, reason = _match_voiceprint(scores, self.sv_threshold, previous_speaker if adjacent else None)
            labels[cluster] = name or letter
            decisions.append({
                "label": letter, "speaker": labels[cluster], "start": start,
                "reason": reason if known else "no_references",
                "scores": {key: round(score, 6) for key, score in scores.items()},
            })

        for s in sentences:
            s["speaker"] = labels[s["cluster"]]
        return decisions

    @staticmethod
    def _cluster_clip(
        sentences: list[dict[str, Any]], cluster: Any, audio: np.ndarray, sr: int
    ) -> np.ndarray | None:
        # Spans where any OTHER speaker talks: subtracted from candidates so
        # overlapping speech does not pollute the voiceprint embedding.
        others = [
            (s["start"], s["end"]) for s in sentences if s["cluster"] != cluster
        ]

        def clean_subspans(lo: float, hi: float) -> list[tuple[float, float]]:
            spans = [(lo, hi)]
            for a, b in others:
                nxt: list[tuple[float, float]] = []
                for x, y in spans:
                    if b <= x or a >= y:
                        nxt.append((x, y))
                        continue
                    if a > x:
                        nxt.append((x, a))
                    if b < y:
                        nxt.append((b, y))
                spans = nxt
            return spans

        candidates: list[tuple[float, float]] = []
        for s in sentences:
            if s["cluster"] == cluster:
                candidates.extend(clean_subspans(s["start"], s["end"]))
        candidates = [c for c in candidates if c[1] - c[0] >= 0.5]
        candidates.sort(key=lambda c: c[1] - c[0], reverse=True)

        parts, total = [], 0.0
        for lo_s, hi_s in candidates:
            lo, hi = int(lo_s * sr), min(int(hi_s * sr), len(audio))
            if hi <= lo:
                continue
            parts.append(audio[lo:hi])
            total += (hi - lo) / sr
            if total >= CLUSTER_SAMPLE_SECONDS:
                break
        if not parts:
            return None
        return np.concatenate(parts)


def _split_on_punctuation(seg: dict[str, Any]) -> list[dict[str, Any]]:
    """Cut one segment into sentence-sized pieces at punctuation.

    Timing is interpolated by character count — Fun-ASR-Nano's own word
    timestamps are not exposed per sentence, and Chinese speech rate is even
    enough that proportional allocation lands within a few hundred ms.
    """
    text = seg["text"]
    parts, buf = [], []
    for ch in text:
        buf.append(ch)
        if ch in SENTENCE_PUNCT:
            parts.append("".join(buf))
            buf = []
    if buf:
        parts.append("".join(buf))
    parts = [p for p in parts if p.strip()]

    span = seg["end"] - seg["start"]
    if len(parts) <= 1 or span < 2 * MIN_SUB_SECONDS:
        return [seg]

    total = sum(len(p) for p in parts)
    out: list[dict[str, Any]] = []
    cursor = seg["start"]
    for p in parts:
        dur = span * len(p) / total
        piece = {
            "start": round(cursor, 2),
            "end": round(min(cursor + dur, seg["end"]), 2),
            "cluster": seg["cluster"],
            "text": p,
        }
        # fold pieces too short to embed into the previous one
        if out and piece["end"] - piece["start"] < MIN_SUB_SECONDS:
            out[-1]["end"] = piece["end"]
            out[-1]["text"] += piece["text"]
        else:
            out.append(piece)
        cursor += dur
    return out


# --------------------------------------------------------------------------- moss proxy

MOSS_DEFAULT_PROMPT = (
    "请将音频转写为文本，每一段需以起始时间戳和说话人编号"
    "（[S01]、[S02]、[S03]…）开头，正文为对应的语音内容，"
    "并在段末标注结束时间戳，以清晰标明该段语音范围。"
)


def moss_transcribe(
    src_path: Path,
    moss_url: str,
    language: str | None,
    hotwords: list[str] | None = None,
    prompt: str | None = None,
) -> list[dict[str, Any]]:
    """Forward audio to a MOSS server; return sentences with S01/S02 cluster keys."""
    import requests

    data = {"model": "moss-transcribe-diarize", "response_format": "diarized_json"}
    if language:
        data["language"] = language
    # Hotwords ride on MOSS's prompt channel. Always keep the diarization format
    # instruction: dropping it changes the output shape and breaks parsing.
    if prompt:
        data["prompt"] = prompt
    elif hotwords:
        data["prompt"] = f"{MOSS_DEFAULT_PROMPT}热词提示：{', '.join(hotwords)}"
    try:
        with src_path.open("rb") as f:
            resp = requests.post(
                f"{moss_url.rstrip('/')}/v1/audio/transcriptions",
                files={"file": (src_path.name, f)},
                data=data,
                timeout=7200,
            )
    except requests.ConnectionError as exc:
        raise HTTPException(
            status_code=502,
            detail=f"MOSS backend unreachable at {moss_url} — is the MOSS server running?",
        ) from exc
    if resp.status_code != 200:
        raise HTTPException(
            status_code=502,
            detail=f"MOSS backend error {resp.status_code}: {resp.text[:300]}",
        )
    return [
        {
            "start": float(s["start"]),
            "end": float(s["end"]),
            "cluster": str(s["speaker"]),
            "text": s["text"].strip(),
        }
        for s in resp.json().get("segments", [])
        if s["text"].strip()
    ]


# --------------------------------------------------------------------------- protocol

def _usage(duration: float) -> dict[str, Any]:
    return {"type": "duration", "seconds": round(duration, 2)}


def _segment_dict(index: int, seg: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": f"seg_{index:04d}",
        "type": "transcript.text.segment",
        "start": seg["start"],
        "end": seg["end"],
        "speaker": seg["speaker"],
        "text": seg["text"],
    }


def _build_response(
    response_format: str,
    segments: list[dict[str, Any]],
    duration: float,
    language: str | None,
) -> Any:
    text = join_segment_texts([s["text"] for s in segments])
    usage = _usage(duration)
    if response_format == "text":
        return text
    if response_format == "json":
        return {"text": text, "usage": usage}
    if response_format == "diarized_json":
        return {
            "task": "transcribe",
            "duration": duration,
            "text": text,
            "segments": [_segment_dict(i + 1, s) for i, s in enumerate(segments)],
            "usage": usage,
        }
    return {  # verbose_json: Whisper-style with speaker on each segment
        "task": "transcribe",
        "language": language or "zh",
        "duration": duration,
        "text": text,
        "segments": [
            {"id": i, "start": s["start"], "end": s["end"],
             "text": s["text"], "speaker": s["speaker"]}
            for i, s in enumerate(segments)
        ],
        "usage": usage,
    }


def _sse_event(payload: dict[str, Any]) -> str:
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


def _getlist(form, name: str) -> list[Any]:
    return list(form.getlist(f"{name}[]")) + list(form.getlist(name))


def _speaker_vectors(raw: Any, count: int) -> list[np.ndarray | None]:
    """One optional fused vector per name. Null entries use the normal WAV."""
    if raw is None:
        return [None] * count
    try:
        rows = json.loads(str(raw))
        if not isinstance(rows, list) or len(rows) != count:
            raise ValueError
        result = []
        for row in rows:
            if row is None:
                result.append(None)
                continue
            if not isinstance(row, list) or len(row) != VOICE_DIMENSIONS:
                raise ValueError
            vec = np.asarray(row, dtype=np.float64)
            norm = np.linalg.norm(vec)
            if vec.shape != (VOICE_DIMENSIONS,) or not np.isfinite(norm) or norm < 1e-6:
                raise ValueError
            result.append(vec / norm)
        return result
    except (TypeError, ValueError, OverflowError) as exc:
        raise HTTPException(status_code=400, detail="Invalid speaker embeddings") from exc


# --------------------------------------------------------------------------- app

def create_app(engine: Engine, moss_url: str, refine: bool = True) -> FastAPI:
    app = FastAPI(title="funasr-openai-compat")

    @app.get("/v1/models")
    def models():
        if hasattr(engine, "model_id"):
            return {"object": "list", "data": [{"id": engine.model_id, "object": "model", "owned_by": "sherpa-onnx"}]}
        data = [
            {"id": "gpt-4o-transcribe-diarize", "object": "model", "owned_by": "funasr"},
            {"id": "funasr-paraformer-diarize", "object": "model", "owned_by": "funasr"},
            {"id": "fun-asr-nano-diarize", "object": "model", "owned_by": "funaudiollm"},
            {"id": "moss-transcribe-diarize", "object": "model", "owned_by": "openmoss"},
        ]
        if _mlx_audio_available():
            data.insert(0, {"id": "qwen3-asr-diarize", "object": "model", "owned_by": "qwen-mlx"})
        return {
            "object": "list",
            "data": data,
        }

    @app.post("/v1/voiceprints/embedding")
    async def embedding(request: Request):
        # Internal endpoint for the local client. Accept only canonical
        # 2-10 second clips, no paths, arbitrary ffmpeg inputs or names.
        raw = bytearray()
        async for chunk in request.stream():
            raw.extend(chunk)
            if len(raw) > SAMPLE_RATE * 20 + 4096:
                raise HTTPException(status_code=413, detail="Voice clip too large")
        try:
            info = sf.info(io.BytesIO(raw))
            if (info.format != "WAV" or info.subtype != "PCM_16" or info.channels != 1
                    or info.samplerate != SAMPLE_RATE or not 2 <= info.duration <= 10):
                raise ValueError
        except (RuntimeError, ValueError) as exc:
            raise HTTPException(status_code=400, detail="Invalid voice clip") from exc

        def extract():
            with tempfile.TemporaryDirectory() as work:
                path = Path(work) / "voice.wav"
                path.write_bytes(raw)
                vec = engine.embed(path)
                if vec.shape != (VOICE_DIMENSIONS,) or not np.isfinite(vec).all():
                    raise HTTPException(status_code=422, detail="Invalid voiceprint")
                return {"model": getattr(engine, "voice_model", VOICE_MODEL), "embedding": vec.tolist()}

        return await run_in_threadpool(extract)

    @app.post("/v1/audio/transcriptions")
    async def transcriptions(request: Request):
        form = await request.form()

        for field in ("timestamp_granularities", "include"):
            if _getlist(form, field):
                raise HTTPException(
                    status_code=400,
                    detail=f"'{field}' is not supported by gpt-4o-transcribe-diarize.",
                )

        upload = form.get("file")
        if not isinstance(upload, UploadFile):
            raise HTTPException(status_code=400, detail="Field 'file' (audio upload) is required.")

        response_format = str(form.get("response_format") or "json")
        if response_format not in RESPONSE_FORMATS:
            raise HTTPException(
                status_code=400,
                detail=f"Unsupported response_format '{response_format}'. "
                f"Supported: {sorted(RESPONSE_FORMATS)}.",
            )
        stream = str(form.get("stream") or "").lower() in {"1", "true", "yes"}
        model_name = str(form.get("model") or "fun-asr-nano-diarize")
        if hasattr(engine, "model_id") and model_name != engine.model_id:
            raise HTTPException(status_code=400, detail="Unsupported local model")
        language = str(form.get("language")) if form.get("language") else None
        # prompt / temperature / chunking_strategy: accepted for protocol
        # compatibility; Paraformer has no use for them.

        names = [str(n) for n in _getlist(form, "known_speaker_names")]
        references = _getlist(form, "known_speaker_references")
        if len(names) != len(references):
            raise HTTPException(
                status_code=400,
                detail="known_speaker_names and known_speaker_references must have "
                "the same number of entries.",
            )
        if len(names) > engine.max_known_speakers:
            raise HTTPException(
                status_code=400,
                detail=f"At most {engine.max_known_speakers} known speakers are supported.",
            )

        vectors = _speaker_vectors(form.get("speaker_embeddings"), len(names))
        tmpdir = Path(tempfile.mkdtemp(prefix="funasr_api_"))
        suffix = Path(upload.filename or "audio.wav").suffix or ".wav"
        src_path = tmpdir / f"input{suffix}"
        with src_path.open("wb") as f:
            while chunk := await upload.read(1024 * 1024):
                f.write(chunk)
        wav_path = tmpdir / "input_16k.wav"
        await run_in_threadpool(ffmpeg_to_16k, src_path, wav_path)

        ref_bytes = [_reference_bytes(ref, i) for i, ref in enumerate(references)]

        def _prepare_known() -> dict[str, np.ndarray]:
            known = engine.enrolled_speakers()  # server-side DB first, request overrides
            for i, (name, raw) in enumerate(zip(names, ref_bytes)):
                vector = vectors[i]
                known[name] = vector if vector is not None else engine.embed_reference(raw, i, tmpdir)
            return known

        engine_key = model_name.lower()
        use_moss = "moss" in engine_key
        use_qwen3 = "qwen3" in engine_key
        # Nano is the default engine; Paraformer only when explicitly named. The
        # OpenAI-compatible alias "gpt-4o-transcribe-diarize" therefore lands on
        # Nano too, so a client that keeps the official model name does not
        # silently pull in a second 1.6GB pipeline.
        use_nano = not use_moss and not use_qwen3 and "paraformer" not in engine_key
        # Local-only extension: domain terms biasing the decoder. SeACo-Paraformer
        # takes them natively; Qwen3-ASR / Fun-ASR-Nano / MOSS take them via prompt/hotwords.
        raw_hot = str(form.get("hotwords") or "")
        hotwords = [w for w in raw_hot.replace("\n", ",").replace("，", ",").split(",") if w.strip()]
        hotwords = [w.strip() for w in hotwords]
        prompt = str(form.get("prompt") or "") or None

        # Per-request hints from the local client. Never share history between meetings.
        previous = str(form.get("previous_speaker") or "")
        try:
            previous_gap_ms = int(str(form.get("previous_speaker_gap_ms") or "0"))
        except ValueError:
            previous_gap_ms = -1
        if previous not in names or not 0 <= previous_gap_ms <= CONTINUITY_GAP_MS:
            previous = ""
        debug = str(form.get("speaker_debug", "")).lower() == "true"

        def _run() -> tuple[list[dict[str, Any]], float, list[dict[str, Any]]]:
            known = _prepare_known()
            if hasattr(engine, "model_id"):
                sentences = engine.transcribe_cpu(wav_path, language)
                sentences = engine.refine_segments(sentences, wav_path, tmpdir)
            elif use_moss:
                sentences = moss_transcribe(src_path, moss_url, language, hotwords, prompt)
            elif use_qwen3:
                sentences = engine.transcribe_qwen3(wav_path, language, hotwords)
                if refine:
                    sentences = engine.refine_segments(sentences, wav_path, tmpdir)
            elif use_nano:
                sentences = engine.transcribe_nano(wav_path, hotwords)
                if refine:
                    sentences = engine.refine_segments(sentences, wav_path, tmpdir)
            else:
                sentences = engine.transcribe(wav_path, hotwords)
            decisions = engine.label_speakers(sentences, wav_path, known, tmpdir, previous, previous_gap_ms)
            duration = float(sf.info(wav_path).duration)
            return sentences, round(duration, 2), decisions

        def _cleanup() -> None:
            for p in tmpdir.iterdir():
                p.unlink(missing_ok=True)
            tmpdir.rmdir()

        if stream:
            def generate() -> Iterator[str]:
                try:
                    sentences, duration, _ = _run()
                    for i, seg in enumerate(sentences, 1):
                        yield _sse_event({
                            "type": "transcript.text.delta",
                            "delta": seg["text"],
                            "segment_id": f"seg_{i:04d}",
                        })
                        if response_format == "diarized_json":
                            yield _sse_event(_segment_dict(i, seg))
                    yield _sse_event({
                        "type": "transcript.text.done",
                        "text": join_segment_texts([s["text"] for s in sentences]),
                        "usage": _usage(duration),
                    })
                except HTTPException as exc:
                    yield _sse_event({"type": "error", "error": {"message": exc.detail}})
                except Exception as exc:  # noqa: BLE001
                    yield _sse_event({"type": "error", "error": {"message": str(exc)}})
                finally:
                    _cleanup()

            return StreamingResponse(
                generate(),
                media_type="text/event-stream",
                headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
            )

        try:
            sentences, duration, decisions = await run_in_threadpool(_run)
        except HTTPException:
            raise
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=500, detail=str(exc)) from exc
        finally:
            _cleanup()

        payload = _build_response(response_format, sentences, duration, language)
        if response_format == "text":
            return PlainTextResponse(str(payload))
        if debug and response_format == "diarized_json":
            # Do not expose private server-side roster scores, raw audio or embeddings.
            for d in decisions:
                d["scores"] = {k: v for k, v in d["scores"].items() if k in names}
            payload["speakerDebug"] = {
                "threshold": engine.sv_threshold, "margin": VOICEPRINT_MARGIN,
                "maxGapMs": CONTINUITY_GAP_MS, "clusters": decisions,
            }
        return JSONResponse({**payload, "model": model_name})

    return app


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8100)
    parser.add_argument(
        "--speaker-db",
        default=str(Path(__file__).parent / "speaker_db.json"),
        help="enroll_speaker.py JSON db; matched on every request. '' disables.",
    )
    parser.add_argument(
        "--sv-threshold", type=float, default=MIN_VOICEPRINT_SCORE,
        help=f"minimum cosine similarity for an enrolled name (strictly above {MIN_VOICEPRINT_SCORE} or higher)",
    )
    parser.add_argument(
        "--speech-noise-thres", type=float, default=0.2,
        help="FSMN-VAD speech/noise threshold. Lower keeps quiet far-field speech "
        "(FunASR's default drops it); raise toward 0.6 if noise leaks in as text.",
    )
    parser.add_argument(
        "--max-end-silence-time", type=int, default=1200,
        help="ms of silence before VAD closes a segment (FunASR default 800)",
    )
    parser.add_argument(
        "--no-refine-nano", action="store_true",
        help="disable punctuation-level speaker re-attribution for Fun-ASR-Nano "
        "(faster, but a speaker change inside one VAD segment is lost)",
    )
    parser.add_argument(
        "--moss-url", default="http://127.0.0.1:7860",
        help="MOSS-Transcribe-Diarize server for model=moss-transcribe-diarize requests",
    )
    parser.add_argument(
        "--max-known-speakers", type=int, default=4,
        help="max known_speaker_* entries per request. Default 4 mirrors the official "
        "OpenAI limit; raise it only for local-only clients (requests with >4 "
        "speakers will fail on api.openai.com).",
    )
    parser.add_argument(
        "--qwen3-model", default=DEFAULT_QWEN3_MODEL,
        help="HuggingFace repo or local dir for model=qwen3-asr-diarize (MLX)",
    )
    args = parser.parse_args()

    print("[startup] loading FunASR pipeline (paraformer-zh + vad + punc + cam++)...", flush=True)
    engine = Engine(
        speaker_db_path=Path(args.speaker_db) if args.speaker_db else None,
        sv_threshold=args.sv_threshold,
        max_known_speakers=args.max_known_speakers,
        speech_noise_thres=args.speech_noise_thres,
        max_end_silence_time=args.max_end_silence_time,
        qwen3_model_id=args.qwen3_model,
    )
    print("[startup] models ready", flush=True)

    import uvicorn

    uvicorn.run(
        create_app(engine, args.moss_url, not args.no_refine_nano),
        host=args.host, port=args.port, log_level="info",
    )


if __name__ == "__main__":
    main()
