"""Fetch a pinned Hugging Face snapshot, with resumable ranges for large weights."""
import hashlib
import os
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import requests
from huggingface_hub import hf_hub_url, snapshot_download


def download_weight(repo, revision, file, cache, snapshot):
    target = snapshot / file.rfilename
    if target.is_file() and target.stat().st_size == file.size:
        return
    digest = file.lfs.sha256
    parts = cache / (digest + ".parts")
    parts.mkdir(parents=True, exist_ok=True)
    url = hf_hub_url(repo, file.rfilename, revision=revision)
    chunk_size = 8 * 1024 * 1024
    starts = range(0, file.size, chunk_size)

    def fetch(start):
        end = min(start + chunk_size, file.size) - 1
        part = parts / str(start)
        length = end - start + 1
        if part.is_file() and part.stat().st_size == length:
            return
        pending = part.with_suffix(".pending")
        for attempt in range(4):
            try:
                headers = {"Range": f"bytes={start}-{end}", "Accept-Encoding": "identity"}
                with requests.get(url, headers=headers, stream=True, timeout=(20, 90)) as response:
                    response.raise_for_status()
                    if response.headers.get("Content-Range") != f"bytes {start}-{end}/{file.size}":
                        raise ValueError("Unexpected range in model download")
                    with pending.open("wb") as output:
                        for data in response.iter_content(256 * 1024):
                            output.write(data)
                if pending.stat().st_size != length:
                    raise ValueError("Incomplete model download")
                pending.replace(part)
                return
            except (requests.RequestException, ValueError):
                if attempt == 3:
                    raise
                time.sleep(2 ** attempt)

    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(fetch, starts))
    checksum = hashlib.sha256()
    target.parent.mkdir(parents=True, exist_ok=True)
    pending = target.with_suffix(".assembling")
    try:
        with pending.open("wb") as output:
            for start in starts:
                with (parts / str(start)).open("rb") as part:
                    while block := part.read(1024 * 1024):
                        checksum.update(block)
                        output.write(block)
        if checksum.hexdigest() != digest:
            for start in starts:
                (parts / str(start)).unlink(missing_ok=True)
            raise ValueError("The downloaded model failed its SHA-256 check. Please retry.")
        os.replace(pending, target)
    finally:
        pending.unlink(missing_ok=True)
    for start in starts:
        (parts / str(start)).unlink(missing_ok=True)
    parts.rmdir()


def download_snapshot(repo, info, cache):
    files = [f for f in info.siblings if f.lfs and f.size and f.size >= 32 * 1024 * 1024]
    snapshot = cache / info.sha
    snapshot_download(repo, revision=info.sha, local_dir=snapshot,
                      ignore_patterns=[f.rfilename for f in files])
    for file in files:
        download_weight(repo, info.sha, file, cache, snapshot)
    return snapshot
