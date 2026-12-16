"""Run on a disposable Windows runner with a synthetic mic and public speech."""
from pathlib import Path
from http.server import BaseHTTPRequestHandler, HTTPServer
from threading import Thread
import os
import subprocess
import time
import psutil
from playwright.sync_api import sync_playwright

out = Path("out").resolve()
install = out / "Installed 测试"
home = out / "Profile 测试"
assert not home.exists()
home.mkdir()
subprocess.run([out / "Meeting-Room-Windows-x64-Setup.exe", "/VERYSILENT", "/NORESTART",
                "/SP-", "/SUPPRESSMSGBOXES", f"/DIR={install}"], check=True, timeout=180)
exe = install / "Meeting Room.exe"
assert exe.exists()
sample = out / "zh.wav"
assert sample.is_file()
# Keep non-system Python installations and FFmpeg out of the test's PATH.
env = {**os.environ, "LOCALAPPDATA": str(home), "PATH": r"C:\Windows\System32;C:\Windows"}
assert not list(install.rglob("python.exe"))
env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = (
    '--remote-debugging-port=19827 --use-fake-device-for-media-stream --use-fake-ui-for-media-stream '
    f'--use-file-for-fake-audio-capture="{sample}"'
)
proc = subprocess.Popen([exe], env=env, cwd=install)
root = psutil.Process(proc.pid)
peak = 0


def memory():
    global peak
    total = 0
    for item in [root] + root.children(recursive=True):
        try:
            total += item.memory_info().rss
        except psutil.NoSuchProcess:
            pass
    peak = max(peak, total)
    return round(total / 2**20)


def api(path, method='GET', body=None):
    return page.evaluate("""async ([path,method,body]) => {
        const r=await fetch('/api/v1/'+path,{method, body:body?JSON.stringify(body):undefined});
        if (!r.ok) throw new Error(await r.text());
        return r.json()
    }""", [path,method,body])


class Provider(BaseHTTPRequestHandler):
    def respond(self, data):
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.respond(b'{"data":[]}')

    def do_POST(self):
        data = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if self.path != "/v1/audio/transcriptions" or b'filename=' not in data:
            return self.send_error(400)
        self.respond(b'{"segments":[{"start":0,"end":0.9,"speaker":"A","text":"Remote test"}]}')


def import_audio(file):
    with page.expect_file_chooser() as fc:
        page.evaluate("""() => { const f=document.createElement("input"); f.type="file";
                          f.id="test-import"; document.body.append(f); f.click() }""")
    fc.value.set_files(str(file))
    return page.evaluate("""async () => {
        const f=document.querySelector('#test-import');
        const data=new FormData(); data.set('file',f.files[0]); f.remove();
        const r=await fetch('/api/v1/meetings/import',{method:'POST',body:data});
        return (await r.json()).meeting.id
    }""")


def completed(mid):
    row = api("meetings/"+mid)
    assert row["meeting"]["status"] != "failed" and row.get("job",{}).get("status") != "failed", row
    return row["meeting"]["status"] == "completed"


def until(check, timeout=60):
    start = time.time()
    while time.time()-start < timeout:
        memory()
        result = check()
        if result:
            return result
        time.sleep(.4)
    raise TimeoutError(check)


def exercise(pw):
    global page
    for i in range(150):
        try:
            browser = pw.chromium.connect_over_cdp("http://127.0.0.1:19827", timeout=3000)
            break
        except Exception:
            if i == 149 or proc.poll() is not None or (home / "Meeting Room/startup-error.log").exists():
                raise
            time.sleep(.5)
    context = browser.contexts[0]
    # The shell navigates to the local origin after checking server identity.
    page = context.pages[0] if context.pages else context.wait_for_event("page", timeout=45000)
    page.on("pageerror", lambda err: print("Renderer error", err, flush=True))
    page.wait_for_url("http://127.0.0.1:18351/**", timeout=45000)
    page.set_viewport_size({"width":1366, "height":685})
    page.set_default_timeout(15000)
    page.locator(".mr-pass-cta").wait_for()
    page.get_by_text("Mic + system audio", exact=True).first.wait_for()
    assert page.evaluate("window.meetingRoomWindows === true && !window.require && !window.process")
    assert not list(home.rglob("python.exe")), "launch eagerly fetched Python"
    print("Window loaded", memory(), "MiB", page.locator("body").inner_text()[:300], flush=True)
    for width, height in [(1093, 539), (1366, 685)]:
        page.set_viewport_size({"width":width, "height":height})
        page.wait_for_timeout(400)
        assert page.locator(".mr-pass-cta").evaluate("""el => {
          const b=el.getBoundingClientRect()
          return b.bottom<=window.innerHeight && el.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2))
        }""")
        page.screenshot(path=str(out / f"home-{width}.png"))
    model = "sensevoice-int8-diarize"
    assert api("settings")["transcribe"]["model"] == model
    row, = api("asr/models")
    assert row["available"] and row["state"] != "installed", row
    # Exercise the shipped app before any model/runtime download. The fake
    # OpenAI endpoint is on loopback and receives only a public sample.
    local = api("settings")["transcribe"]
    with HTTPServer(("127.0.0.1", 0), Provider) as stub:
        Thread(target=stub.serve_forever, daemon=True).start()
        try:
            api("settings/transcribe", "PUT", {
                "mode":"remote", "model":"test-diarize", "baseUrl":f"http://127.0.0.1:{stub.server_port}/v1"
            })
            remote_id = import_audio(sample)
            until(lambda: completed(remote_id))
            assert api(f"meetings/{remote_id}/transcript")
            assert not list(home.rglob("python.exe"))
            print("Remote transcription without Python passed", flush=True)
        finally:
            stub.shutdown()
    api(f"asr/models/{model}/install", "POST")
    stages = set()

    def installed():
        row, = api("asr/models")
        assert row["state"] != "failed", row
        if row.get("stage"): stages.add(row["stage"])
        return row["state"] == "installed"

    until(installed, 300)
    assert "runtime" in stages and list(home.rglob("python.exe")), stages
    api("settings/transcribe", "PUT", local)
    print("Downloaded and verified", api("asr/models"), flush=True)
    # Import 10 minutes through the normal multipart and background job path.
    long = out / "long.m4a"
    subprocess.run([install / "resources/bin/ffmpeg.exe", "-loglevel", "error", "-stream_loop", "-1",
                    "-i", sample, "-t", "600", "-c:a", "aac", long], check=True, timeout=60)
    start = time.monotonic()
    mid = import_audio(long)
    until(lambda: completed(mid), 300)
    segs = api(f"meetings/{mid}/transcript")
    assert len(segs) > 20, segs[:2]
    print("600s import + CPU transcription", round(time.monotonic()-start, 1), "s",
          len(segs), "segments", "max sampled sum of working sets", round(peak/2**20), "MiB", flush=True)
    assert page.evaluate("""id => new Promise(resolve => {
        const a=new Audio('/api/v1/meetings/'+id+'/audio');
        a.oncanplay=()=>resolve(a.duration>599); a.onerror=()=>resolve(false)
    })""", mid)
    page.locator(".mr-pass-cta").click()
    page.get_by_role("button", name="Pause recording", exact=True).first.wait_for()
    time.sleep(5)
    page.get_by_role("button", name="Pause recording", exact=True).first.click()
    page.get_by_role("button", name="Keep recording", exact=True).first.click()
    time.sleep(13)
    page.screenshot(path=str(out / "live.png"))
    page.get_by_role("button", name="Finish and generate notes", exact=True).first.click()
    live = until(lambda: next((m for m in api("meetings") if m["source"]=="live"), None))
    until(lambda: completed(live["id"]))
    assert api("meetings/"+live["id"]+"/transcript")
    print("Live microphone, pause, resume, stop, transcription and audio playback passed", flush=True)
    assert not api("asr/stop","POST")["running"]
    assert api("asr/start","POST")["running"]
    print("Local engine restarted successfully", flush=True)
    import ctypes
    hwnd = ctypes.windll.user32.FindWindowW(None, "Meeting Room")
    assert hwnd
    ctypes.windll.user32.PostMessageW(hwnd, 0x10, 0, 0)
    proc.wait(25)
    old = home / "Meeting Room/Data"
    new = home / "新目录"
    subprocess.run([install / "resources/bin/mr-server.exe", "--copy-library", old, new],
                   check=True, env={**env, "MEETING_ROOM_DESKTOP":"test"}, timeout=60)
    assert (new / "meetingroom.db").exists() and (old / "meetingroom.db").exists()
    for row_id in (mid, remote_id, live["id"]):
        src = old / "meetings" / row_id
        dest = new / "meetings" / row_id
        original = next(src.glob("original.*"))
        assert (dest / original.name).read_bytes() == original.read_bytes()
    print("Windows library copy retained all recordings", flush=True)


try:
    with sync_playwright() as pw:
        try:
            exercise(pw)
        except Exception:
            if "page" in globals() and not page.is_closed():
                print(page.locator("body").inner_text()[:1500])
                page.screenshot(path=str(out / "failed.png"))
            raise
finally:
    failure = home / "Meeting Room/startup-error.log"
    if failure.exists():
        print(failure.read_text(encoding="utf-8"))
    log = home / "Meeting Room/server.log"
    if log.exists():
        print(log.read_text(encoding="utf-8", errors="replace")[-3000:])
    if proc.poll() is None:
        proc.terminate()
