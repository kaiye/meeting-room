"""Install validated, CPU-only model files into the per-user model cache."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import tarfile
import time
import urllib.request

BASE = "https://github.com/k2-fsa/sherpa-onnx/releases/download/"
FILES = (
    ("asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09.tar.bz2",
     "sense.tar.bz2", 165783878, "7305f7905bfcf77fa0b39388a313f3da35c68d971661a65475b56fb2162c8e63"),
    ("asr-models/silero_vad.onnx",
     "vad.onnx", 643854, "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6"),
    ("speaker-recongition-models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx",
     "campplus.onnx", 28281139, "e6af4d4c444f3dab01d991bb9b7d5af98eb979e329f6c8880a19d5553561ed25"),
)


def save(path, text):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)


def install(manifest, sample=None):
    cache = manifest.with_suffix(".cache")
    cache.mkdir(exist_ok=True, parents=True)
    progress = manifest.with_suffix(".progress")
    total = sum(row[2] for row in FILES)
    done = 0
    last = 0

    def report(force=False):
        nonlocal last
        if force or time.time() - last > 0.5:
            last = time.time()
            save(progress, json.dumps(dict(state="downloading", stage="weights", bytes=done,
                                           total=total, updated=int(last))))

    report(True)
    for url, name, size, digest in FILES:
        dest = cache / name
        for attempt in range(3):
            count = 0
            try:
                if dest.is_file() and dest.stat().st_size == size:
                    with dest.open("rb") as f:
                        if hashlib.file_digest(f, "sha256").hexdigest() == digest:
                            done += size
                            break
                sha = hashlib.sha256()
                with urllib.request.urlopen(BASE + url, timeout=15) as response, dest.open("wb") as f:
                    while block := response.read(262144):
                        count += len(block)
                        if count > size:
                            raise ValueError("Unexpected model size")
                        f.write(block)
                        sha.update(block)
                        done += len(block)
                        report()
                if count != size or sha.hexdigest() != digest:
                    raise ValueError("Model verification failed")
                break
            except (OSError, ValueError):
                if attempt == 2:
                    raise
                done -= count
                time.sleep(1 + attempt)
                report(True)
    report(True)
    archive = cache / FILES[0][1]
    with tarfile.open(archive, "r:bz2") as tar:
        for member in tar:
            name = Path(member.name).name
            if not member.isfile():
                continue
            if name in ("model.int8.onnx", "tokens.txt"):
                target = cache / name
            elif name == "zh.wav" and sample is not None:
                target = sample
            else:
                continue
            with tar.extractfile(member) as src, target.open("wb") as dst:
                shutil.copyfileobj(src, dst)
            report(True)
    for name in ("model.int8.onnx", "tokens.txt", "vad.onnx", "campplus.onnx"):
        if not (cache / name).is_file():
            raise ValueError("Missing " + name)
    archive.unlink()
    save(manifest, str(cache))


if __name__ == "__main__":
    manifest = Path(sys.argv[-1])
    try:
        install(manifest)
    except Exception as exc:
        print(str(exc)[:350])
        sys.exit(1)
    finally:
        manifest.with_suffix(".progress").unlink(missing_ok=True)
