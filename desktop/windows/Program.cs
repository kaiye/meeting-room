using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace MeetingRoom
{
    sealed class Desktop : Form
    {
        const string Origin = "http://127.0.0.1:18351";
        const string NameOfApp = "Meeting Room";
        static readonly string Home = Path.Combine(Environment.GetEnvironmentVariable("LOCALAPPDATA"), NameOfApp);
        static readonly string Resources = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "resources");
        static readonly string Bin = Path.Combine(Resources, "bin");
        static readonly string StorageFile = Path.Combine(Home, "storage.json");
        readonly string instance = Guid.NewGuid().ToString("N");
        readonly JavaScriptSerializer json = new JavaScriptSerializer();
        readonly WebView2 view = new WebView2 { Dock = DockStyle.Fill };
        readonly HttpClient http;
        readonly SystemAudio audio;
        Process server;
        Storage storage;
        bool ready, checking, exiting;
        bool chinese = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "zh";
        string Tr(string en, string zh) => chinese ? zh : en;
        sealed class Storage
        {
            public string current { get; set; } = Path.Combine(Home, "Data");
            public string pending { get; set; } = "";
        }

        [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int cmd);
        [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
        [STAThread]
        static void Main()
        {
            using (var mutex = new Mutex(true, @"Local\com.kaiye.meetingroom", out bool first))
            {
                if (!first)
                {
                    var self = Process.GetCurrentProcess();
                    foreach (var p in Process.GetProcessesByName(self.ProcessName))
                    {
                        if (p.Id == self.Id || p.MainWindowHandle == IntPtr.Zero) continue;
                        if (IsIconic(p.MainWindowHandle)) ShowWindow(p.MainWindowHandle, 9);
                        SetForegroundWindow(p.MainWindowHandle);
                    }
                    return;
                }
                Directory.CreateDirectory(Home);
                SetProcessDpiAwarenessContext(new IntPtr(-4));
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                using (var window = new Desktop()) Application.Run(window);
            }
        }

        Desktop()
        {
            Text = NameOfApp;
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            StartPosition = FormStartPosition.CenterScreen;
            var area = Screen.PrimaryScreen.WorkingArea;
            MinimumSize = new Size(Math.Min(850, area.Width), Math.Min(520, area.Height));
            Size = new Size(Math.Min(1460, area.Width), Math.Min(940, area.Height));
            if (area.Width <= Width || area.Height <= Height) WindowState = FormWindowState.Maximized;
            Controls.Add(view);
            var cookies = new CookieContainer();
            cookies.Add(new Uri(Origin), new Cookie("meetingRoom", instance, "/"));
            http = new HttpClient(new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false, CookieContainer = cookies })
                { Timeout = TimeSpan.FromSeconds(3) };
            audio = new SystemAudio(this, Send);
            Shown += async (_, __) => {
                try { await Launch(); }
                catch (Exception error) { Fail(error); }
            };
            FormClosing += BeforeClose;
            FormClosed += (_, __) => {
                exiting = true;
                audio.Dispose();
                if (server != null && !server.HasExited) {
                    server.StandardInput.Close();
                    server.WaitForExit(6000);
                }
                http.Dispose();
            };
        }

        void Fail(Exception error)
        {
            if (exiting) return;
            exiting = true;
            try { File.WriteAllText(Path.Combine(Home, "startup-error.log"), error.ToString()); } catch (IOException) {}
            MessageBox.Show(this, error.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
        }

        ProcessStartInfo Helper(string args)
        {
            var info = new ProcessStartInfo(Path.Combine(Bin, "mr-server.exe"), args) {
                WorkingDirectory = Bin, UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardInput = true, RedirectStandardError = true, StandardErrorEncoding = Encoding.UTF8
            };
            var env = info.EnvironmentVariables;
            foreach (string key in env.Keys.Cast<string>().ToArray())
                if (new[] {"MEETING_ROOM_", "TRANSCRIBE_", "LIVE_CHUNK_", "PYTHON"}.Any(prefix =>
                    key.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))) env.Remove(key);
            env["PATH"] = Bin + ";" + env["PATH"];
            env["MEETING_ROOM_DESKTOP"] = instance;
            env["MEETING_ROOM_ADDR"] = new Uri(Origin).Authority;
            env["MEETING_ROOM_DATA_DIR"] = storage.current;
            env["MEETING_ROOM_WEB_DIR"] = Path.Combine(Resources, "web");
            env["MEETING_ROOM_ASR_DIR"] = Path.Combine(Resources, "asr");
            env["MEETING_ROOM_MODEL_DIR"] = Path.Combine(Home, "Models");
            return info;
        }

        void Save(Storage next)
        {
            var temp = StorageFile + ".tmp";
            File.WriteAllText(temp, json.Serialize(next), new UTF8Encoding(false));
            if (File.Exists(StorageFile)) File.Replace(temp, StorageFile, null);
            else File.Move(temp, StorageFile);
            storage = next;
        }

        async Task PrepareStorage()
        {
            storage = new Storage();
            if (!File.Exists(StorageFile)) return;
            storage = json.Deserialize<Storage>(File.ReadAllText(StorageFile));
            if (!File.Exists(Path.Combine(storage.current, "meetingroom.db")))
                throw new IOException(Tr("Reconnect the drive containing your meetings.", "请重新连接会议数据所在的磁盘。") + "\n" + storage.current);
            if (String.IsNullOrEmpty(storage.pending)) return;
            try {
                var args = "--copy-library \"" + storage.current + "\" \"" + storage.pending + "\"";
                using (var copy = Process.Start(Helper(args))) {
                    string error = await copy.StandardError.ReadToEndAsync();
                    copy.WaitForExit();
                    if (copy.ExitCode != 0) throw new IOException(error);
                }
                Save(new Storage {current = storage.pending});
            } catch (Exception error) {
                Save(new Storage {current = storage.current});
                MessageBox.Show(this, Tr("Copy failed. Using the original folder.", "复制失败，继续使用原目录。") + "\n" + error.Message, Text);
            }
        }

        async Task<bool> Idle()
        {
            using (var reply = await http.GetAsync(Origin + "/healthz?update=1")) {
                if (!reply.IsSuccessStatusCode || !reply.Headers.TryGetValues("X-Meeting-Room-Instance", out var ids)
                    || ids.First() != instance) throw new IOException(Tr("Port 18351 is in use.", "端口 18351 已被占用。"));
                return reply.Headers.Contains("X-Meeting-Room-Idle");
            }
        }

        async void BeforeClose(object sender, FormClosingEventArgs e)
        {
            if (exiting || e.CloseReason == CloseReason.WindowsShutDown) return;
            e.Cancel = true;
            if (checking || !ready) return;
            checking = true;
            try {
                if (!await Idle()) {
                    MessageBox.Show(this, Tr("Stop recording and wait for current tasks to finish before closing Meeting Room.",
                        "请先停止录音，等待当前任务完成后再关闭 Meeting Room。"), Text);
                    return;
                }
                exiting = true;
                BeginInvoke(new Action(Close));
            } catch (Exception error) { Fail(error); }
            finally { checking = false; }
        }

        static bool Trusted(string url) => url != null && url.StartsWith(Origin + "/", StringComparison.Ordinal);
        void Send(object value)
        {
            if (!exiting && Trusted(view.CoreWebView2?.Source)) view.CoreWebView2.PostWebMessageAsJson(json.Serialize(value));
        }

        void Message(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            if (!Trusted(e.Source) || !Trusted(view.CoreWebView2.Source)) return;
            int id = 0;
            try {
                var m = json.Deserialize<Dictionary<string,object>>(e.WebMessageAsJson);
                id = (int)m["id"];
                chinese = (string)m["lang"] == "zh-CN";
                switch ((string)m["action"]) {
                    case "startSystem": audio.Start(id); break;
                    case "stopSystem": audio.Stop(); break;
                    case "storage": break;
                    case "cancelStorage": Save(new Storage {current = storage.current}); break;
                    case "chooseStorage":
                        using (var dialog = new FolderBrowserDialog()) {
                            if (dialog.ShowDialog(this) != DialogResult.OK) break;
                            string pending = Path.Combine(dialog.SelectedPath, "Meeting Room Data");
                            if (Directory.Exists(pending) || File.Exists(pending) ||
                                pending.StartsWith(storage.current.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase))
                                throw new IOException(Tr("Choose a location outside the current folder with no existing Meeting Room Data directory.",
                                    "请选择当前目录以外且没有 Meeting Room Data 文件夹的位置。"));
                            Save(new Storage {current = storage.current, pending = pending});
                        }
                        break;
                    default: throw new ArgumentException("Unknown desktop action");
                }
                Send(new {id, result = storage});
            } catch (Exception error) { Send(new {id, error = error.Message}); }
        }

        async Task Launch()
        {
            try { CoreWebView2Environment.GetAvailableBrowserVersionString(); }
            catch (WebView2RuntimeNotFoundException) {
                using (var setup = Process.Start(new ProcessStartInfo(Path.Combine(Bin, "MicrosoftEdgeWebview2Setup.exe"), "/silent /install") {
                    UseShellExecute = false, CreateNoWindow = true
                })) await Task.Run(() => setup.WaitForExit());
                try { CoreWebView2Environment.GetAvailableBrowserVersionString(); }
                catch (WebView2RuntimeNotFoundException) {
                    throw new IOException(Tr("Connect to the internet to install Microsoft Edge WebView2, then restart.",
                        "请联网安装 Microsoft Edge WebView2 后重启应用。"));
                }
            }
            await PrepareStorage();
            var log = Path.Combine(Home, "server.log");
            File.WriteAllText(log, "");
            server = new Process {StartInfo = Helper(""), EnableRaisingEvents = true, SynchronizingObject = this};
            server.Exited += (_, __) => { if (!exiting) Fail(new IOException(Tr("Local server stopped.", "本地服务已停止。") + "\n" + log)); };
            server.ErrorDataReceived += (_, line) => {
                if (line.Data != null) try { File.AppendAllText(log, line.Data + "\n"); } catch (IOException) {}
            };
            server.Start();
            server.BeginErrorReadLine();
            for (int i=0; ; i++) {
                try { await Idle(); break; }
                catch (HttpRequestException) when (i < 120) { await Task.Delay(200); }
            }

            var options = new CoreWebView2EnvironmentOptions("--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows --autoplay-policy=no-user-gesture-required");
            var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(Home, "WebView2"), options);
            await view.EnsureCoreWebView2Async(env);
            var web = view.CoreWebView2;
            var cookie = web.CookieManager.CreateCookie("meetingRoom", instance, "127.0.0.1", "/");
            cookie.IsHttpOnly = true;
            cookie.IsSecure = false; // The authenticated server only listens on HTTP loopback.
            cookie.SameSite = CoreWebView2CookieSameSiteKind.Strict;
            web.CookieManager.AddOrUpdateCookie(cookie);
            web.Settings.AreHostObjectsAllowed = false;
            web.Settings.AreDevToolsEnabled = false;
            web.Settings.AreBrowserAcceleratorKeysEnabled = false;
            web.Settings.AreDefaultContextMenusEnabled = false;
            web.Settings.IsStatusBarEnabled = false;
            web.PermissionRequested += (_, e) => {
                bool allow = Trusted(e.Uri) && e.PermissionKind == CoreWebView2PermissionKind.Microphone;
                e.State = allow ? CoreWebView2PermissionState.Allow : CoreWebView2PermissionState.Deny;
                e.SavesInProfile = false;
            };
            web.NavigationStarting += (_, e) => {
                e.Cancel = !Trusted(e.Uri);
                if (!e.Cancel) audio.Stop();
            };
            web.FrameNavigationStarting += (_, e) => e.Cancel = true;
            web.NewWindowRequested += (_, e) => {
                e.Handled = true;
                if (Uri.TryCreate(e.Uri, UriKind.Absolute, out var u) && u.Scheme == "https" &&
                    new[] {"github.com","huggingface.co","modelscope.cn"}.Contains(u.Host))
                    Process.Start(new ProcessStartInfo(u.AbsoluteUri) { UseShellExecute = true });
            };
            web.ProcessFailed += (_, e) => {
                if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited ||
                    e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited) audio.Stop();
            };
            await web.AddScriptToExecuteOnDocumentCreatedAsync("if (window === top) window.meetingRoomWindows = true");
            web.WebMessageReceived += Message;
            web.WindowCloseRequested += (_, __) => Close();
            ready = true;
            web.Navigate(Origin + "/");
        }
    }
}
