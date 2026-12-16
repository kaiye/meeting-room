"""Build the x64 WebView2 installer on Windows. No Python or model payload."""
import json
import os
from pathlib import Path
import shutil
from subprocess import run
import sys

source = Path("desktop/windows")
out = Path("out").resolve()
app = out / "app"
resources = app / "resources"
asr = resources / "asr"
bin_dir = resources / "bin"
assert sys.platform == "win32" and not app.exists(), "Build on Windows with a clean out directory"
version = json.loads(Path("frontend/package.json").read_text())["version"]
assert f"AppVersion={version}\n" in (source / "setup.iss").read_text()
shell = out / "shell"
run(["dotnet", "build", source / "MeetingRoom.csproj", "-c", "Release", "-o", shell,
     "-p:Version=" + version, "-p:Platform=x64"], check=True)
asr.mkdir(parents=True)
for pattern in ("Meeting Room.exe", "Meeting Room.exe.config", "*.dll"):
    for file in shell.glob(pattern):
        if file.name not in ("Microsoft.Web.WebView2.Wpf.dll", "WebView2Loader.dll"):
            shutil.copy(file, app)
nuget = Path(os.environ.get("NUGET_PACKAGES", str(Path.home() / ".nuget/packages")))
webview = nuget / "microsoft.web.webview2/1.0.2903.40"
shutil.copy(webview / "runtimes/win-x64/native/WebView2Loader.dll", app)
for package in (webview, nuget / "naudio.wasapi/2.2.1", nuget / "naudio.core/2.2.1"):
    for file in package.iterdir():
        if file.name.lower().startswith("license") and file.is_file():
            shutil.copy(file, resources / (package.parent.name + "-LICENSE.txt"))
shutil.copy("LICENSE", resources / "Meeting-Room-LICENSE.txt")
shutil.copytree("frontend/dist", resources / "web")
shutil.copytree(out / "audio", bin_dir)
run(["go", "build", "-trimpath", "-ldflags=-s -w", "-o", bin_dir / "mr-server.exe",
     "./cmd/server"], check=True, env={**os.environ, "CGO_ENABLED": "0", "GOAMD64": "v1"})
run([bin_dir / "ffmpeg.exe", "-version"], check=True)

# Include Microsoft's small signed bootstrapper. The shell invokes it only
# on systems where the shared Evergreen Runtime is missing.
bootstrap = bin_dir / "MicrosoftEdgeWebview2Setup.exe"
run(["curl.exe", "-fsSL", "--retry", "3", "-o", bootstrap,
     "https://go.microsoft.com/fwlink/p/?LinkId=2124703"], check=True)
# Use the runner's PowerShell edition and let it discover its own security
# module instead of inheriting a different edition's PSModulePath.
env = {k: v for k, v in os.environ.items() if k.upper() != "PSMODULEPATH"}
run([shutil.which("pwsh.exe") or "powershell.exe", "-NoProfile", "-Command",
     "$ErrorActionPreference = 'Stop'; $s = Get-AuthenticodeSignature -LiteralPath $env:BOOTSTRAP; "
     "Write-Output ($s.Status.ToString() + ' ' + $s.SignerCertificate.Subject); "
     "if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -notmatch 'CN=Microsoft Corporation,') "
     "{ throw 'Invalid WebView2 bootstrapper signature' }"],
    env={**env, "BOOTSTRAP": str(bootstrap)}, check=True)
assert bootstrap.stat().st_size < 5 * 2**20

# Keep app-local CRT libraries for Python native extensions on clean Windows.
redist = Path(os.environ["ProgramFiles"]) / "Microsoft Visual Studio/2022"
crt = sorted(redist.glob("*/VC/Redist/MSVC/*/x64/Microsoft.VC*.CRT"))[-1]
for dll in crt.glob("*.dll"):
    shutil.copy(dll, asr)
for file in ("cpu_asr.py", "install_model.py"):
    shutil.copy(source / file, asr)
shutil.copy("asr-service/funasr_openai_server.py", asr)
for name in ("Meeting Room.exe", "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll",
             "NAudio.Core.dll", "NAudio.Wasapi.dll"):
    assert (app / name).is_file(), name
assert not any(app.rglob("python.exe")) and not any(app.rglob("*.onnx"))
compiler = Path(os.environ["ProgramFiles(x86)"]) / "Inno Setup 6/ISCC.exe"
run([shutil.which("ISCC.exe") or compiler, "/Qp", source / "setup.iss"], check=True)
installer = out / "Meeting-Room-Windows-x64-Setup.exe"
print("Installer size", installer.stat().st_size, "bytes")
assert installer.stat().st_size < 25 * 2**20
