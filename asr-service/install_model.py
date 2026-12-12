"""Install a publisher snapshot and report progress independently of the web process."""
import fcntl
import json
import os
import sys
import threading
import time
from pathlib import Path
from tempfile import NamedTemporaryFile


def atomic_write(path, value):
    with NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as output:
        output.write(value)
    os.replace(output.name, path)


def install(hub, repo, manifest):
    manifest = Path(manifest)
    manifest.parent.mkdir(parents=True, exist_ok=True)
    with manifest.with_suffix(".lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return  # An existing installer owns this model's status.
        if manifest.exists():
            return
        status_path = manifest.with_suffix(".progress")
        cache = manifest.with_suffix(".cache")
        progress = {"state": "downloading", "stage": "connecting", "bytes": 0, "total": 0}
        guard = threading.Lock()
        done = threading.Event()

        def report(**changes):
            with guard:
                progress.update(changes)
                atomic_write(status_path, json.dumps({**progress, "updated": int(time.time())}))

        def monitor():
            previous = None
            changed = time.monotonic()
            while not done.is_set():
                size = 0
                for directory, _, files in os.walk(cache):
                    for name in files:
                        path = Path(directory) / name
                        try:
                            if not path.is_symlink():
                                size += path.stat().st_size
                        except FileNotFoundError:
                            pass
                sample = (size, progress["stage"])
                if sample != previous:
                    changed = time.monotonic()
                    previous = sample
                idle = time.monotonic() - changed
                if idle > 600:
                    report(state="failed", error="No download progress for 10 minutes.")
                    os._exit(1)
                report(bytes=size, stalled=idle > 45)
                done.wait(2)

        report()
        thread = threading.Thread(target=monitor, daemon=True)
        thread.start()
        try:
            if hub == "huggingface":
                from huggingface_hub import HfApi, snapshot_download
                info = HfApi().model_info(repo, files_metadata=True)
                files = info.siblings
            else:
                from modelscope import snapshot_download
                from modelscope_hub.api import HubApi
                files = HubApi().list_repo_files(repo, "model")
            report(stage="weights", total=sum(f.size or 0 for f in files))
            if hub == "huggingface" and os.environ.get("MEETING_ROOM_DESKTOP"):
                from download_snapshot import download_snapshot
                path = download_snapshot(repo, info, cache)
            else:
                path = snapshot_download(repo, cache_dir=str(cache))
            from modelscope import snapshot_download as download_support
            support = ["iic/speech_fsmn_vad_zh-cn-16k-common-pytorch", "iic/speech_campplus_sv_zh-cn_16k-common"]
            if "paraformer" in repo:
                support.append("iic/punc_ct-transformer_cn-en-common-vocab471067-large")
            for index, dependency in enumerate(support, 1):
                report(stage="dependencies", step=index, steps=len(support))
                support_path = download_support(dependency)
                if os.environ.get("MEETING_ROOM_DESKTOP"):
                    atomic_write(manifest.parent / (dependency.split("/")[-1] + ".path"), str(Path(support_path).resolve()))
            atomic_write(manifest, str(Path(path).resolve()))
        except Exception as error:
            done.set()
            thread.join()
            report(state="failed", error=str(error))
            raise
        finally:
            done.set()
            thread.join()
        report(state="installed")


if __name__ == "__main__":
    try:
        install(*sys.argv[1:])
    except Exception as error:
        print(str(error))
        sys.exit(1)
