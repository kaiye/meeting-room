"""Build on Windows x64 from the repository root. No weights or user data."""
import hashlib
import json
import os
from pathlib import Path
import shutil
from subprocess import run
import sys
from zipfile import ZipFile

source = Path("desktop/windows")
out = Path("out").resolve()
app = out / "app"
resources = app / "resources"
asr = resources / "asr"
out.mkdir(exist_ok=True)
assert sys.platform == "win32" and sys.version_info[:2] == (3, 12)
assert not app.exists(), "Build into a clean out directory"


def fetch(url, digest):
    file = out / url.split("/")[-1]
    run(["curl.exe", "--fail", "--location", "--silent", "--show-error", "--retry", "3",
         "--output", file, url], check=True)
    with file.open("rb") as f:
        if hashlib.file_digest(f, "sha256").hexdigest() != digest:
            raise ValueError(f"Unexpected checksum for {file}")
    return file


electron = fetch("https://github.com/electron/electron/releases/download/v45.7.0/electron-v45.7.0-win32-x64.zip",
                 "911cf1d9f6f0af55971f53a3e316b5c22706eaba6c54095f976446932c3cfd82")
with ZipFile(electron) as z:
    z.extractall(app)
exe = app / "Meeting Room.exe"
(app / "electron.exe").rename(exe)
editor = fetch("https://github.com/electron/rcedit/releases/download/v2.0.0/rcedit-x64.exe",
               "3e7801db1a5edbec91b49a24a094aad776cb4515488ea5a4ca2289c400eade2a")
run([editor, exe, "--set-icon", source / "logo.ico", "--set-version-string", "ProductName",
     "Meeting Room", "--set-version-string", "FileDescription", "Meeting Room",
     "--set-product-version", "0.2.2", "--set-file-version", "0.2.2"], check=True)
(resources / "default_app.asar").unlink(missing_ok=True)
host = resources / "app"
host.mkdir()
(host / "package.json").write_text(json.dumps(dict(name="meeting-room", productName="Meeting Room",
                                                   version="0.2.2", main="main.cjs")))
for file in ("preload.cjs", "main.cjs"):
    shutil.copy(source / file, host)
shutil.copy(source / "logo.ico", resources)
shutil.copy("LICENSE", resources / "Meeting-Room-LICENSE.txt")
shutil.copytree("frontend/dist", resources / "web")
shutil.copytree(out / "audio", resources / "bin")
run(["go", "build", "-trimpath", "-ldflags=-s -w", "-o", resources / "bin/mr-server.exe",
     "./cmd/server"], check=True, env={**os.environ, "CGO_ENABLED": "0", "GOAMD64": "v1"})
run([resources / "bin/ffmpeg.exe", "-version"], check=True)

python = fetch("https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip",
               "4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3")
with ZipFile(python) as z:
    z.extractall(asr)
(asr / "python312._pth").write_text("python312.zip\n.\npackages\nimport site\n", encoding="ascii")
run([sys.executable, "-m", "pip", "install", "--no-compile", "--only-binary=:all:",
     "--target", asr / "packages", "-r", source / "requirements.txt"], check=True)
# App-local VC runtime for clean Windows installations without Visual Studio.
redist = Path(os.environ["ProgramFiles"]) / "Microsoft Visual Studio/2022"
crt = sorted(redist.glob("*/VC/Redist/MSVC/*/x64/Microsoft.VC*.CRT"))[-1]
for dll in crt.glob("*.dll"):
    shutil.copy(dll, asr)
for file in ("cpu_asr.py", "storage.py", "install_model.py"):
    shutil.copy(source / file, asr)
shutil.copy("asr-service/funasr_openai_server.py", asr)
run([asr / "python.exe", "-B", "-c", "from cpu_asr import CPUEngine; import sqlite3, multipart"], check=True)
compiler = Path(os.environ["ProgramFiles(x86)"]) / "Inno Setup 6/ISCC.exe"
run([shutil.which("ISCC.exe") or compiler, "/Qp", source / "setup.iss"], check=True)
