"""CPU-only smoke test on the upstream Chinese sample, never user recordings."""
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import time

import numpy as np
import psutil
import soundfile as sf

sys.path.append(str(Path(__file__).resolve().parents[2] / "asr-service"))
from cpu_asr import CPUEngine
from install_model import install

root = Path("out/Meeting Room 测试").resolve()
root.mkdir(parents=True, exist_ok=True)
sample = root / "zh.wav"
manifest = root / (CPUEngine.model_id + ".path")
if not sample.exists() or not manifest.exists():
    install(manifest, sample)
samples, sr = sf.read(sample, dtype="float32")
wav = root / "minute.wav"
sf.write(wav, np.resize(np.r_[samples, np.zeros(sr // 2)], sr * 60), sr)
process = psutil.Process()
if sys.platform == "win32":
    process.cpu_affinity(process.cpu_affinity()[:2])
start = time.perf_counter()
model = CPUEngine(manifest.with_suffix(".cache"))
known = {"Test": model.embed(sample)}
print(f"Load + reference {time.perf_counter()-start:.2f}s")
for i in range(5):
    start = time.perf_counter()
    with TemporaryDirectory() as work:
        segments = model.refine_segments(model.transcribe_cpu(wav, "zh"), wav, Path(work))
        decisions = model.label_speakers(segments, wav, known, Path(work))
        assert segments and any(d["speaker"] == "Test" for d in decisions), decisions
    elapsed = time.perf_counter() - start
    mem = process.memory_info()
    print(f"60s audio {i+1}: {elapsed:.2f}s, RTF {elapsed/60:.3f}, "
          f"RSS {mem.rss/2**20:.0f} MiB, peak working set {getattr(mem, 'peak_wset', 0)/2**20:.0f} MiB",
          segments[0], flush=True)
