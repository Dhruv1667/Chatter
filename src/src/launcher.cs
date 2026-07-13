using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Diagnostics;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Web.WebView2.Core;

class Program
{
    public static HiddenChatCapturer? Capturer;

    [STAThread]
    static void Main()
    {
        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        System.Net.ServicePointManager.SecurityProtocol = System.Net.SecurityProtocolType.Tls12;

        string rootPath = FindProjectRoot();
        var server = new FileServer(rootPath);
        try
        {
            int port = server.Start();
            Application.Run(new ChatterForm(port));
        }
        finally
        {
            server.Stop();
        }
    }

    public static string FindProjectRoot()
    {
        string dir = AppDomain.CurrentDomain.BaseDirectory;
        while (dir != null)
        {
            if (File.Exists(Path.Combine(dir, "index.html")))
                return dir;
            dir = Path.GetDirectoryName(dir);
        }
        return AppDomain.CurrentDomain.BaseDirectory;
    }
}

// Encrypts config.json at rest using Windows DPAPI, bound to the current user
// account. The plaintext JSON only ever lives in memory; on disk it is the
// DPAPI ciphertext prefixed with a 4-byte magic so encrypted files can be told
// apart from legacy plaintext ones (auto-migrated on first save). This protects
// the Twitch client ID, YouTube API keys, and OAuth tokens from plaintext theft.
static class ConfigCrypto
{
    private static readonly byte[] Magic = { (byte)'C', (byte)'H', (byte)'T', (byte)'R' };

    public static byte[] Encrypt(string plainJson)
    {
        byte[] plain = Encoding.UTF8.GetBytes(plainJson);
        byte[] cipher = ProtectedData.Protect(plain, null, DataProtectionScope.CurrentUser);
        byte[] outBuf = new byte[Magic.Length + cipher.Length];
        Buffer.BlockCopy(Magic, 0, outBuf, 0, Magic.Length);
        Buffer.BlockCopy(cipher, 0, outBuf, Magic.Length, cipher.Length);
        return outBuf;
    }

    public static string Decrypt(byte[] data)
    {
        if (data != null && data.Length >= Magic.Length &&
            data[0] == Magic[0] && data[1] == Magic[1] && data[2] == Magic[2] && data[3] == Magic[3])
        {
            byte[] cipher = new byte[data.Length - Magic.Length];
            Buffer.BlockCopy(data, Magic.Length, cipher, 0, cipher.Length);
            byte[] plain = ProtectedData.Unprotect(cipher, null, DataProtectionScope.CurrentUser);
            return Encoding.UTF8.GetString(plain);
        }
        // Legacy plaintext (pre-encryption file) — return as-is; re-encrypted on next save.
        return Encoding.UTF8.GetString(data ?? Array.Empty<byte>());
    }
}

class ChatterForm : Form
{
    private readonly WebView2 _webView = new();
    private readonly int _port;
    private HiddenChatCapturer? _ytCapturer;

    // Used for titlebar drag via JS bridge
    private const int WM_NCLBUTTONDOWN = 0xA1;
    private const int HT_CAPTION = 0x2;
    [DllImport("user32.dll")]
    private static extern int SendMessage(IntPtr hWnd, int Msg, int wParam, int lParam);
    [DllImport("user32.dll")]
    private static extern bool ReleaseCapture();

    private Rectangle _resizeStartBounds;
    private const int GRIP = 8;

    private const int WM_NCCALCSIZE = 0x83;
    private const int WS_SIZEBOX = 0x00040000;
    private const int WS_MAXIMIZEBOX = 0x00010000;
    private const int WS_MINIMIZEBOX = 0x00020000;

    public ChatterForm(int port)
    {
        _port = port;
        Text = "Chatter";
        Icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.CenterScreen;
        Size = new Size(1280, 800);
        MinimumSize = new Size(400, 300);
        ShowInTaskbar = true;
        _webView.Dock = DockStyle.Fill;
        Controls.Add(_webView);
        _webView.CoreWebView2InitializationCompleted += OnWebViewReady;
        _webView.EnsureCoreWebView2Async();
    }

    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            cp.Style |= WS_SIZEBOX | WS_MAXIMIZEBOX | WS_MINIMIZEBOX;
            return cp;
        }
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WM_NCCALCSIZE)
        {
            // Tell Windows the client area covers the entire window
            // (no non-client sizing border visible)
            m.Result = IntPtr.Zero;
            return;
        }
        base.WndProc(ref m);
    }

    private async void OnWebViewReady(object? sender, EventArgs e)
    {
        var core = _webView.CoreWebView2;
        core.Settings.AreBrowserAcceleratorKeysEnabled = false;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.IsScriptEnabled = true;
        core.Settings.IsWebMessageEnabled = true;

        await core.AddScriptToExecuteOnDocumentCreatedAsync(@"
const GRIP = 8;

// Edge cursor hints
let resizeState = null;
let resizeStart = { screenX: 0, screenY: 0 };
let bodyCursor = '';

document.addEventListener('mousemove', (e) => {
    if (resizeState) {
        const dx = e.screenX - resizeStart.screenX;
        const dy = e.screenY - resizeStart.screenY;
        window.chrome.webview.postMessage(JSON.stringify({
            command: 'resize', dx, dy, dir: resizeState
        }));
        return;
    }

    // Show edge cursors when not resizing
    const left = e.clientX <= GRIP;
    const right = e.clientX >= window.innerWidth - GRIP;
    const top = e.clientY <= GRIP;
    const bottom = e.clientY >= window.innerHeight - GRIP;

    let cur = '';
    if (top && left) cur = 'nwse-resize';
    else if (top && right) cur = 'nesw-resize';
    else if (bottom && left) cur = 'nesw-resize';
    else if (bottom && right) cur = 'nwse-resize';
    else if (left || right) cur = 'ew-resize';
    else if (top || bottom) cur = 'ns-resize';

    if (cur !== bodyCursor) {
        bodyCursor = cur;
        document.body.style.cursor = cur;
    }
});

document.addEventListener('mousedown', (e) => {
    const left = e.clientX <= GRIP;
    const right = e.clientX >= window.innerWidth - GRIP;
    const top = e.clientY <= GRIP;
    const bottom = e.clientY >= window.innerHeight - GRIP;
    if (!left && !right && !top && !bottom) return;

    const dir = (top ? 'n' : '') + (bottom ? 's' : '') + (left ? 'w' : '') + (right ? 'e' : '');
    resizeState = dir;
    resizeStart.screenX = e.screenX;
    resizeStart.screenY = e.screenY;
    window.chrome.webview.postMessage(JSON.stringify({ command: 'resizeStart' }));
    e.preventDefault();
    e.stopPropagation();
}, true);

document.addEventListener('mouseup', () => {
    if (resizeState) {
        resizeState = null;
        document.body.style.cursor = bodyCursor = '';
        window.chrome.webview.postMessage(JSON.stringify({ command: 'resizeEnd' }));
    }
});

window.electronAPI = {
    maximize: () => window.chrome.webview.postMessage(JSON.stringify({ command: 'maximize' })),
    minimize: () => window.chrome.webview.postMessage(JSON.stringify({ command: 'minimize' })),
    close:    () => window.chrome.webview.postMessage(JSON.stringify({ command: 'close' })),
};

document.addEventListener('DOMContentLoaded', () => {
    const tb = document.querySelector('.titlebar');
    if (tb) {
        tb.addEventListener('mousedown', (e) => {
            if (e.target.closest('button,input,select,textarea')) return;
            window.chrome.webview.postMessage(JSON.stringify({ command: 'drag' }));
        });
    }
});
");

        core.WebMessageReceived += OnMessage;
        core.Navigate($"http://localhost:{_port}/index.html");

        // Hidden WebView2 used only to obtain the initial YouTube live-chat
        // continuation token (YouTube loads chat client-side, so no static HTML
        // contains it). Once captured, the server-side YtMemberPoller takes over.
        _ytCapturer = new HiddenChatCapturer();
        _ytCapturer.TokenCaptured += (videoId, apiKey, clientVersion, continuation) =>
        {
            YtMemberPoller.Start(videoId, apiKey, clientVersion, continuation);
        };
        _ytCapturer.Init(this);
        Program.Capturer = _ytCapturer;
    }

    private void OnMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        try
        {
            using var doc = JsonDocument.Parse(e.TryGetWebMessageAsString());
            var cmd = doc.RootElement.GetProperty("command").GetString();
            switch (cmd)
            {
                case "maximize":
                    BeginInvoke(() => WindowState = WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized);
                    break;
                case "minimize":
                    BeginInvoke(() => WindowState = FormWindowState.Minimized);
                    break;
                case "close":
                    BeginInvoke(Close);
                    break;
                case "openExternal":
                    var extUrl = doc.RootElement.GetProperty("url").GetString()!;
                    OpenInDefaultBrowser(extUrl);
                    break;
                case "reset":
                    BeginInvoke(async () => {
                        try
                        {
                            var core2 = _webView.CoreWebView2;
                            if (core2?.Profile != null)
                                await core2.Profile.ClearBrowsingDataAsync();
                        }
                        catch (Exception ex) { Console.WriteLine("ClearBrowsingData failed: " + ex.Message); }

                        string root = Program.FindProjectRoot();
                        try { File.Delete(Path.Combine(root, "config.json")); } catch { }
                        try { File.Delete(Path.Combine(root, "app-log.txt")); } catch { }

                        if (_webView.CoreWebView2 != null)
                            _webView.CoreWebView2.Navigate($"http://localhost:{_port}/index.html");
                    });
                    break;
                case "drag":
                    BeginInvoke(() => { ReleaseCapture(); SendMessage(Handle, WM_NCLBUTTONDOWN, HT_CAPTION, 0); });
                    break;
                case "resizeStart":
                    BeginInvoke(() => _resizeStartBounds = Bounds);
                    break;
                case "resize":
                    var rDx = doc.RootElement.GetProperty("dx").GetInt32();
                    var rDy = doc.RootElement.GetProperty("dy").GetInt32();
                    var rDir = doc.RootElement.GetProperty("dir").GetString()!;
                    BeginInvoke(() =>
                    {
                        int l = _resizeStartBounds.Left, t = _resizeStartBounds.Top;
                        int w = _resizeStartBounds.Width, h = _resizeStartBounds.Height;
                        if (rDir.Contains('e')) w = _resizeStartBounds.Width + rDx;
                        if (rDir.Contains('w')) { w = _resizeStartBounds.Width - rDx; l = _resizeStartBounds.Left + rDx; }
                        if (rDir.Contains('s')) h = _resizeStartBounds.Height + rDy;
                        if (rDir.Contains('n')) { h = _resizeStartBounds.Height - rDy; t = _resizeStartBounds.Top + rDy; }
                        if (w >= MinimumSize.Width && h >= MinimumSize.Height)
                            Bounds = new Rectangle(l, t, w, h);
                    });
                    break;
                case "resizeEnd":
                    break;
                case "yt-token":
                    var vid = doc.RootElement.GetProperty("videoId").GetString()!;
                    var key = doc.RootElement.GetProperty("apiKey").GetString()!;
                    var cv = doc.RootElement.GetProperty("clientVersion").GetString()!;
                    var cont = doc.RootElement.GetProperty("continuation").GetString()!;
                    YtMemberPoller.Start(vid, key, cv, cont);
                    break;
            }
        }
        catch { }
    }

    // Launch a URL in the user's default browser instead of inside the embedded WebView2.
    private static void OpenInDefaultBrowser(string url)
    {
        if (string.IsNullOrEmpty(url)) return;
        try
        {
            Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
        }
        catch (Exception ex)
        {
            Console.WriteLine("Failed to open external browser: " + ex.Message);
        }
    }
}

class FileServer
{
    private readonly string _rootPath;
    private HttpListener? _listener;
    private Thread? _serverThread;
    private volatile bool _running;

    // Captured YouTube OAuth result. The authorization page is opened in the user's
    // default browser (not the embedded WebView2), so Google's redirect back to
    // http://localhost:8890 lands in a *different* browser context. We capture the
    // code here server-side and let the WebView2 app pick it up via /api/yt-oauth-result.
    private static readonly object _ytOAuthLock = new();
    private static string? _ytOAuthCode;
    private static string? _ytOAuthState;
    private static string? _ytOAuthError;

    // Fixed port so the YouTube OAuth redirect URI (http://localhost:8890)
    // is deterministic and can be pre-registered in Google Cloud Console.
    private const int ServerPort = 8890;

    private static readonly Dictionary<string, string> MimeMap = new(StringComparer.OrdinalIgnoreCase)
    {
        { ".html", "text/html; charset=utf-8" },
        { ".css",  "text/css; charset=utf-8" },
        { ".js",   "application/javascript; charset=utf-8" },
        { ".json", "application/json; charset=utf-8" },
        { ".png",  "image/png" },
        { ".jpg",  "image/jpeg" },
        { ".jpeg", "image/jpeg" },
        { ".gif",  "image/gif" },
        { ".svg",  "image/svg+xml" },
        { ".ico",  "image/x-icon" },
        { ".woff", "font/woff" },
        { ".woff2","font/woff2" },
        { ".ttf",  "font/ttf" },
        { ".webp", "image/webp" }
    };

    public FileServer(string rootPath)
    {
        _rootPath = rootPath;
    }

    public int Start()
    {
        int port = ServerPort;

        _listener = new HttpListener();
        _listener.Prefixes.Add("http://localhost:" + port + "/");
        _listener.Start();

        _running = true;
        _serverThread = new Thread(ServerLoop) { IsBackground = true };
        _serverThread.Start();

        return port;
    }

    void ServerLoop()
    {
        while (_running)
        {
            try
            {
                var ctx = _listener!.GetContext();
                ProcessRequest(ctx);
            }
            catch (HttpListenerException) { break; }
            catch (ObjectDisposedException) { break; }
        }
    }

    void ProcessRequest(HttpListenerContext ctx)
    {
        var request = ctx.Request;
        var response = ctx.Response;

        try
        {
            string path = request.Url!.AbsolutePath.TrimStart('/');

            if (request.HttpMethod == "GET" && path == "api/config")
            {
                string configPath = Path.Combine(_rootPath, "config.json");
                if (!File.Exists(configPath))
                    File.WriteAllText(configPath, "{}", Encoding.UTF8);
                byte[] raw = File.ReadAllBytes(configPath);
                string json = ConfigCrypto.Decrypt(raw);
                byte[] data = Encoding.UTF8.GetBytes(json);
                response.ContentType = "application/json; charset=utf-8";
                response.ContentLength64 = data.Length;
                response.OutputStream.Write(data, 0, data.Length);
                return;
            }

            if (request.HttpMethod == "POST" && path == "api/config")
            {
                using var reader = new StreamReader(request.InputStream, request.ContentEncoding ?? Encoding.UTF8);
                string body = reader.ReadToEnd();
                string configPath = Path.Combine(_rootPath, "config.json");
                File.WriteAllBytes(configPath, ConfigCrypto.Encrypt(body));
                response.StatusCode = 200;
                byte[] ok = Encoding.UTF8.GetBytes("{\"saved\":true}");
                response.ContentLength64 = ok.Length;
                response.OutputStream.Write(ok, 0, ok.Length);
                return;
            }

            if (request.HttpMethod == "POST" && path == "api/log")
            {
                using var reader = new StreamReader(request.InputStream, request.ContentEncoding ?? Encoding.UTF8);
                string body = reader.ReadToEnd();
                string logPath = Path.Combine(_rootPath, "app-log.txt");
                string line = DateTime.Now.ToString("HH:mm:ss.fff") + " " + body + Environment.NewLine;
                File.AppendAllText(logPath, line, Encoding.UTF8);
                response.StatusCode = 200;
                byte[] ok = Encoding.UTF8.GetBytes("{\"saved\":true}");
                response.ContentLength64 = ok.Length;
                response.OutputStream.Write(ok, 0, ok.Length);
                return;
            }

            if ((request.HttpMethod == "GET" || request.HttpMethod == "POST") && path == "api/proxy")
            {
                string targetUrl = request.QueryString["url"];
                if (!string.IsNullOrEmpty(targetUrl))
                {
                    try
                    {
                        string? postBody = null;
                        if (request.HttpMethod == "POST")
                        {
                            using var reader = new StreamReader(request.InputStream, request.ContentEncoding ?? Encoding.UTF8);
                            postBody = reader.ReadToEnd();
                        }

                        var webReq = (HttpWebRequest)WebRequest.Create(targetUrl);
                        webReq.Method = request.HttpMethod;
                        webReq.UserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
                        webReq.AllowAutoRedirect = true;
                        webReq.KeepAlive = false;
                        webReq.Accept = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

                        if (postBody != null)
                        {
                            webReq.ContentType = request.ContentType ?? "application/json";
                            byte[] postData = Encoding.UTF8.GetBytes(postBody);
                            webReq.ContentLength = postData.Length;
                            using var stream = webReq.GetRequestStream();
                            stream.Write(postData, 0, postData.Length);
                        }

                        using var webResp = (HttpWebResponse)webReq.GetResponse();
                        using var respStream = webResp.GetResponseStream();
                        response.ContentType = webResp.ContentType ?? "application/octet-stream";
                        using var memStream = new MemoryStream();
                        byte[] buffer = new byte[65536];
                        int bytesRead;
                        while ((bytesRead = respStream.Read(buffer, 0, buffer.Length)) > 0)
                            memStream.Write(buffer, 0, bytesRead);
                        byte[] data = memStream.ToArray();
                        response.ContentLength64 = data.Length;
                        response.OutputStream.Write(data, 0, data.Length);
                        return;
                    }
                    catch (Exception ex)
                    {
                        response.StatusCode = 502;
                        byte[] err = Encoding.UTF8.GetBytes("Proxy error: " + ex.Message);
                        response.ContentLength64 = err.Length;
                        response.OutputStream.Write(err, 0, err.Length);
                        return;
                    }
                }
                Return404(response);
                return;
            }

            if (request.HttpMethod == "GET" && path == "api/yt-member-badges")
            {
                string json = YtMemberPoller.GetBadgesJson();
                byte[] data = Encoding.UTF8.GetBytes(json);
                response.ContentType = "application/json; charset=utf-8";
                response.Headers.Add("Access-Control-Allow-Origin", "*");
                response.ContentLength64 = data.Length;
                response.OutputStream.Write(data, 0, data.Length);
                return;
            }

            if (request.HttpMethod == "POST" && path == "api/yt-capture")
            {
                using var reader = new StreamReader(request.InputStream, request.ContentEncoding ?? Encoding.UTF8);
                string body = reader.ReadToEnd();
                string? videoId = null;
                try { using var doc = JsonDocument.Parse(body); videoId = doc.RootElement.GetProperty("videoId").GetString(); } catch { }
                if (!string.IsNullOrEmpty(videoId))
                    Program.Capturer?.LoadVideo(videoId);
                byte[] ok = Encoding.UTF8.GetBytes("{\"ok\":true}");
                response.ContentType = "application/json; charset=utf-8";
                response.ContentLength64 = ok.Length;
                response.OutputStream.Write(ok, 0, ok.Length);
                return;
            }

            if (string.IsNullOrEmpty(path))
                path = "index.html";

            // YouTube OAuth redirect (redirect_uri = http://localhost:8890) lands here when the
            // user authorizes in their default external browser. Capture the result server-side
            // so the WebView2 app can retrieve it via /api/yt-oauth-result, then show a simple
            // page telling the user they can close the tab.
            if (request.HttpMethod == "GET" && (path == "" || path == "index.html"))
            {
                string? cbCode = request.QueryString["code"];
                string? cbError = request.QueryString["error"];
                if (!string.IsNullOrEmpty(cbCode) || !string.IsNullOrEmpty(cbError))
                {
                    lock (_ytOAuthLock)
                    {
                        _ytOAuthCode = cbCode;
                        _ytOAuthState = request.QueryString["state"];
                        _ytOAuthError = cbError;
                    }
                    byte[] page = Encoding.UTF8.GetBytes(YtOAuthResultPage());
                    response.ContentType = "text/html; charset=utf-8";
                    response.Headers.Add("Access-Control-Allow-Origin", "*");
                    response.ContentLength64 = page.Length;
                    response.OutputStream.Write(page, 0, page.Length);
                    return;
                }
            }

            // Returns (and clears) the captured YouTube OAuth result, or an empty object.
            if (request.HttpMethod == "GET" && path == "api/yt-oauth-result")
            {
                string json;
                lock (_ytOAuthLock)
                {
                    json = JsonSerializer.Serialize(new Dictionary<string, object?>
                    {
                        ["code"] = _ytOAuthCode,
                        ["state"] = _ytOAuthState,
                        ["error"] = _ytOAuthError
                    });
                    _ytOAuthCode = _ytOAuthState = _ytOAuthError = null;
                }
                byte[] data = Encoding.UTF8.GetBytes(json);
                response.ContentType = "application/json; charset=utf-8";
                response.Headers.Add("Access-Control-Allow-Origin", "*");
                response.ContentLength64 = data.Length;
                response.OutputStream.Write(data, 0, data.Length);
                return;
            }

            string filePath = Path.GetFullPath(Path.Combine(_rootPath, path));
            if (!filePath.StartsWith(_rootPath, StringComparison.OrdinalIgnoreCase))
            {
                Return404(response);
                return;
            }

            if (!File.Exists(filePath))
            {
                Return404(response);
                return;
            }

            string ext = Path.GetExtension(filePath);
            if (MimeMap.TryGetValue(ext, out string? contentType))
                response.ContentType = contentType;
            else
                response.ContentType = "application/octet-stream";

            response.Headers.Add("Access-Control-Allow-Origin", "*");

            byte[] fileData = File.ReadAllBytes(filePath);
            response.ContentLength64 = fileData.Length;
            response.OutputStream.Write(fileData, 0, fileData.Length);
        }
        catch (Exception ex)
        {
            try
            {
                response.StatusCode = 500;
                byte[] err = Encoding.UTF8.GetBytes("Internal Server Error: " + ex.Message);
                response.ContentLength64 = err.Length;
                response.OutputStream.Write(err, 0, err.Length);
            }
            catch { }
        }
        finally
        {
            try { response.OutputStream.Close(); } catch { }
        }
    }

    void Return404(HttpListenerResponse response)
    {
        response.StatusCode = 404;
        byte[] data = Encoding.UTF8.GetBytes("Not Found");
        response.ContentLength64 = data.Length;
        response.OutputStream.Write(data, 0, data.Length);
    }

    // Shown in the user's default browser after a successful YouTube OAuth redirect.
    static string YtOAuthResultPage()
    {
        return "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>YouTube Authorization</title>" +
            "<style>body{margin:0;display:flex;align-items:center;justify-content:center;min-height:100vh;" +
            "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#1a1a2e;" +
            "color:#fff;text-align:center;}div{max-width:420px;padding:32px;}h2{color:#2ed573;margin:0 0 8px;}" +
            "p{color:#888;font-size:14px;}</style></head><body><div>" +
            "<h2>\u2713 YouTube authorized</h2>" +
            "<p>You can close this tab and return to Chatter.</p></div></body></html>";
    }

    public void Stop()
    {
        _running = false;
        try { if (_listener != null) _listener.Stop(); } catch { }
        try { if (_listener != null) _listener.Close(); } catch { }
    }
}

// Polls YouTube's InnerTube live_chat endpoint (server-side, no CORS) to collect
// real membership badges keyed by author display name. The connector reads the
// current map via the /api/yt-member-badges endpoint.
static class YtMemberPoller
{
    private static readonly HttpClient _http = new(new HttpClientHandler
    {
        AllowAutoRedirect = true,
        UseCookies = true,
        CookieContainer = new CookieContainer()
    });
    private static readonly object _lock = new();
    private static readonly Dictionary<string, YtBadge> _badges = new(StringComparer.OrdinalIgnoreCase);
    private static bool _running;
    private static string _videoId = "";
    private static string _apiKey = "";
    private static string _clientVersion = "";
    private static string _continuation = "";
    private static int _timeoutMs = 5000;

    // Diagnostics (surfaced via /api/yt-member-badges to help debug why badges are missing)
    private static bool _tokenCaptured;
    private static int _pollCount;
    private static int _actionCount;
    private static int _authorBadgeSeen;
    private static int _membershipFound;
    private static string _lastError = "";
    private static int _lastActionsInPoll;

    static YtMemberPoller()
    {
        _http.DefaultRequestHeaders.UserAgent.ParseAdd("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36");
        _http.DefaultRequestHeaders.AcceptLanguage.ParseAdd("en-US,en;q=0.9");
    }

    public static void Start(string videoId, string apiKey, string clientVersion, string continuation)
    {
        lock (_lock)
        {
            if (_running && _videoId == videoId && !string.IsNullOrEmpty(continuation)) return;
            _videoId = videoId;
            if (!string.IsNullOrEmpty(apiKey)) _apiKey = apiKey;
            if (!string.IsNullOrEmpty(clientVersion)) _clientVersion = clientVersion;
            _continuation = continuation;
            _running = true;
            _tokenCaptured = !string.IsNullOrEmpty(continuation);
        }
        Task.Run(() => Loop());
    }

    public static void Stop()
    {
        lock (_lock) { _running = false; _badges.Clear(); }
    }

    public static string GetBadgesJson()
    {
        lock (_lock)
        {
            Dictionary<string, YtBadge> snapshot;
            lock (_badges) { snapshot = new Dictionary<string, YtBadge>(_badges); }
            var payload = new Dictionary<string, object>
            {
                ["videoId"] = _videoId,
                ["active"] = _running,
                ["badges"] = snapshot,
                ["debug"] = new Dictionary<string, object>
                {
                    ["tokenCaptured"] = _tokenCaptured,
                    ["apiKey"] = string.IsNullOrEmpty(_apiKey) ? "" : "set",
                    ["clientVersion"] = _clientVersion,
                    ["pollCount"] = _pollCount,
                    ["actionsSeen"] = _actionCount,
                    ["lastActionsInPoll"] = _lastActionsInPoll,
                    ["authorBadgesSeen"] = _authorBadgeSeen,
                    ["membershipFound"] = _membershipFound,
                    ["badgeMapSize"] = snapshot.Count,
                    ["lastError"] = _lastError,
                    ["cap"] = new Dictionary<string, object?>
                    {
                        ["coreReady"] = Program.Capturer?.CoreReady ?? false,
                        ["loadVideoCalls"] = Program.Capturer?.LoadVideoCalls ?? 0,
                        ["lastVideoId"] = Program.Capturer?.LastVideoId ?? "",
                        ["navCompleted"] = Program.Capturer?.NavCompletedCount ?? 0,
                        ["lastNavUrl"] = Program.Capturer?.LastNavUrl ?? "",
                        ["note"] = Program.Capturer?.LastCapNote ?? ""
                    }
                }
            };
            return JsonSerializer.Serialize(payload);
        }
    }

    static async Task Loop()
    {
        while (true)
        {
            string cont;
            lock (_lock) { if (!_running || string.IsNullOrEmpty(_continuation) || string.IsNullOrEmpty(_apiKey)) return; cont = _continuation; }
            try
            {
                var url = $"https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?key={_apiKey}&prettyPrint=false";
                var body = new Dictionary<string, object>
                {
                    ["context"] = new Dictionary<string, object>
                    {
                        ["client"] = new Dictionary<string, object>
                        {
                            ["clientName"] = "WEB",
                            ["clientVersion"] = _clientVersion,
                            ["hl"] = "en"
                        }
                    },
                    ["continuation"] = cont
                };
                _pollCount++;
                var resp = await _http.PostAsync(url, new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json"));
                if (!resp.IsSuccessStatusCode) { _lastError = "HTTP " + (int)resp.StatusCode; await Task.Delay(5000); continue; }
                using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync());
                var root = doc.RootElement;
                if (!root.TryGetProperty("continuationContents", out var cc) ||
                    !cc.TryGetProperty("liveChatContinuation", out var lcc)) { _lastError = "no continuationContents"; await Task.Delay(5000); continue; }
                _lastError = "";

                if (lcc.TryGetProperty("actions", out var actions) && actions.ValueKind == JsonValueKind.Array)
                {
                    _lastActionsInPoll = actions.GetArrayLength();
                    foreach (var a in actions.EnumerateArray())
                    {
                        if (!a.TryGetProperty("addChatItemAction", out var add)) continue;
                        if (!add.TryGetProperty("item", out var item)) continue;
                        JsonElement? r = null;
                        foreach (var key in new[] { "liveChatTextMessageRenderer", "liveChatPaidMessageRenderer", "liveChatMembershipItemRenderer", "liveChatPaidStickerRenderer" })
                        {
                            if (item.TryGetProperty(key, out var rr)) { r = rr; break; }
                        }
                        if (r == null) continue;
                        _actionCount++;
                        if (r.Value.TryGetProperty("authorBadges", out _)) _authorBadgeSeen++;
                        string? name = GetAuthorName(r.Value);
                        if (string.IsNullOrEmpty(name)) continue;
                        var badge = ExtractBadge(r.Value);
                        if (badge != null) { _membershipFound++; lock (_badges) { _badges[name!] = badge; } }
                    }
                }

                if (lcc.TryGetProperty("continuations", out var conts) && conts.ValueKind == JsonValueKind.Array)
                {
                    foreach (var c in conts.EnumerateArray())
                    {
                        string? next = null;
                        foreach (var key in new[] { "invalidationContinuationData", "timedContinuationData", "liveChatContinuationData", "reloadContinuationData" })
                        {
                            if (c.TryGetProperty(key, out var cd) && cd.TryGetProperty("continuation", out var ccont))
                            { next = ccont.GetString(); break; }
                        }
                        if (next != null)
                        {
                            lock (_lock) { _continuation = next; }
                            if (c.TryGetProperty("timedContinuationData", out var tcd) && tcd.TryGetProperty("timeoutMs", out var tm))
                            { int to = tm.GetInt32(); if (to > 0) _timeoutMs = to; }
                            break;
                        }
                    }
                }
                await Task.Delay(Math.Min(Math.Max(_timeoutMs, 2000), 8000));
            }
            catch (Exception ex)
            {
                _lastError = "ex: " + ex.Message;
                await Task.Delay(5000);
            }
        }
    }

    static string? GetAuthorName(JsonElement r)
    {
        if (r.TryGetProperty("authorName", out var an))
        {
            if (an.TryGetProperty("simpleText", out var st)) return st.GetString();
            if (an.TryGetProperty("runs", out var runs) && runs.ValueKind == JsonValueKind.Array)
            {
                var sb = new StringBuilder();
                foreach (var run in runs.EnumerateArray())
                    if (run.TryGetProperty("text", out var t)) sb.Append(t.GetString());
                return sb.ToString();
            }
        }
        return null;
    }

    static YtBadge? ExtractBadge(JsonElement r)
    {
        if (!r.TryGetProperty("authorBadges", out var badges) || badges.ValueKind != JsonValueKind.Array) return null;
        foreach (var b in badges.EnumerateArray())
        {
            if (!b.TryGetProperty("liveChatAuthorBadgeRenderer", out var rb)) continue;

            // A member badge is identified in one of two ways:
            //  - Custom badges (with an uploaded image) have a `customThumbnail` and NO `icon`.
            //  - The default (image-less) member badge has `icon.iconType == "MEMBERSHIP"`.
            // Non-member author badges (MODERATOR / OWNER / VERIFIED) only have an `icon` with a
            // different iconType and must be skipped. The previous code required an `icon` with
            // MEMBERSHIP, which skipped every custom badge (the ones that actually have images).
            JsonElement thumbs = default;
            bool hasCustom = rb.TryGetProperty("customThumbnail", out var ct)
                && ct.TryGetProperty("thumbnails", out thumbs)
                && thumbs.ValueKind == JsonValueKind.Array;

            string? iconType = null;
            if (rb.TryGetProperty("icon", out var icon) && icon.TryGetProperty("iconType", out var it))
                iconType = it.GetString();

            bool isMember = hasCustom || iconType == "MEMBERSHIP";
            if (!isMember) continue;

            string url = "";
            if (hasCustom)
            {
                foreach (var t in thumbs.EnumerateArray())
                    if (t.TryGetProperty("url", out var u)) url = u.GetString() ?? "";
            }
            if (url.StartsWith("//")) url = "https:" + url;
            string title = "";
            if (rb.TryGetProperty("tooltip", out var tt)) title = tt.GetString() ?? "";
            int months = 0;
            var m = System.Text.RegularExpressions.Regex.Match(title, @"(\d+)\s*month", System.Text.RegularExpressions.RegexOptions.IgnoreCase);
            if (m.Success) months = int.Parse(m.Groups[1].Value);
            var y = System.Text.RegularExpressions.Regex.Match(title, @"(\d+)\s*year", System.Text.RegularExpressions.RegexOptions.IgnoreCase);
            if (y.Success) months += int.Parse(y.Groups[1].Value) * 12;
            return new YtBadge { url = url, title = title, months = months };
        }
        return null;
    }
}

class YtBadge
{
    public string url { get; set; } = "";
    public string title { get; set; } = "";
    public int months { get; set; }
}

// Loads the YouTube live-chat popout in a hidden WebView2 and captures the very
// first get_live_chat continuation token (YouTube only generates it client-side).
class HiddenChatCapturer
{
    public event Action<string, string, string, string>? TokenCaptured;
    private WebView2? _view;
    private string _pendingVideoId = "";

    // Diagnostics surfaced via /api/yt-member-badges
    public volatile bool CoreReady;
    public int LoadVideoCalls;
    public string LastVideoId = "";
    public int NavCompletedCount;
    public string LastNavUrl = "";
    public string LastCapNote = "";

    public void Init(Form parent)
    {
        // WebView2 only completes CoreWebView2 initialization once it is parented to a
        // window with a handle. A control with Visible=false never gets a handle, so the
        // capturer must live in the form's control tree. We keep it a 1x1 control sent to
        // the back, fully covered by the main Dock=Fill WebView, so it stays invisible
        // while still running JS (the fetch/XHR hook that grabs the chat continuation).
        _view = new WebView2
        {
            Size = new Size(1, 1),
            Location = new System.Drawing.Point(0, 0),
            TabStop = false
        };
        _view.CoreWebView2InitializationCompleted += OnReady;
        parent.Controls.Add(_view);
        _view.SendToBack();
        try { _view.EnsureCoreWebView2Async(); } catch { }
    }

    private void OnReady(object? sender, EventArgs e)
    {
        var core = _view?.CoreWebView2;
        if (core == null) { LastCapNote = "core null on ready"; return; }
        CoreReady = true;
        LastCapNote = "core ready";
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.IsScriptEnabled = true;
        core.Settings.IsWebMessageEnabled = true;
        core.WebMessageReceived += OnMessage;
        core.NavigationCompleted += OnNavCompleted;

        if (!string.IsNullOrEmpty(_pendingVideoId))
            LoadVideo(_pendingVideoId);

        // Hook fetch/XHR to grab the first get_live_chat request body (contains the continuation).
        core.AddScriptToExecuteOnDocumentCreatedAsync(@"
(function(){
  if (window.__chatterCaptured) return;
  function grab(body){
    try {
      var obj = typeof body === 'string' ? JSON.parse(body) : body;
      if (obj && obj.continuation) {
        var key = (window.ytcfg && ytcfg.get('INNERTUBE_API_KEY')) || '';
        var cv = (window.ytcfg && ytcfg.get('INNERTUBE_CONTEXT_CLIENT_VERSION')) || '';
        window.__chatterCaptured = true;
        window.chrome.webview.postMessage(JSON.stringify({
          command:'yt-token',
          videoId: window.__chatterVideoId || '',
          apiKey: key,
          clientVersion: cv,
          continuation: obj.continuation
        }));
      }
    } catch(e){}
  }
  var origFetch = window.fetch;
  window.fetch = function(u, o){
    var p = origFetch.apply(this, arguments);
    if (u && u.indexOf('get_live_chat') > -1 && o && o.body) { try { grab(o.body); } catch(e){} }
    return p;
  };
  var origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(m, u){
    this.__u = u; return origOpen.apply(this, arguments);
  };
  var origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function(b){
    if (this.__u && this.__u.indexOf('get_live_chat') > -1) { try { grab(b); } catch(e){} }
    return origSend.apply(this, arguments);
  };
})();
");
    }

    public void LoadVideo(string videoId)
    {
        LoadVideoCalls++;
        LastVideoId = videoId;
        _pendingVideoId = videoId;

        var v = _view;
        if (v == null) { LastCapNote = "view null"; return; }

        // /api/yt-capture arrives on the HTTP listener thread, but WebView2 must be
        // driven from the UI thread — marshal there or Navigate() throws silently.
        if (v.InvokeRequired)
        {
            try { v.BeginInvoke(new Action(() => NavigateOnUi(videoId))); }
            catch (Exception ex) { LastCapNote = "invoke fail: " + ex.Message; }
            return;
        }
        NavigateOnUi(videoId);
    }

    private void NavigateOnUi(string videoId)
    {
        var core = _view?.CoreWebView2;
        if (core != null)
        {
            LastCapNote = "navigating";
            core.ExecuteScriptAsync($"window.__chatterVideoId = {JsonSerializer.Serialize(videoId)};");
            core.Navigate($"https://www.youtube.com/live_chat?is_popout=1&v={videoId}");
        }
        else
        {
            LastCapNote = "core not ready, pending";
        }
    }

    // After the popout finishes loading, read the continuation straight from
    // window.ytInitialData (present in the rendered page) — more reliable than
    // racing to intercept the first get_live_chat fetch.
    private async void OnNavCompleted(object? sender, CoreWebView2NavigationCompletedEventArgs e)
    {
        NavCompletedCount++;
        var core = _view?.CoreWebView2;
        if (core == null) return;
        LastNavUrl = core.Source ?? "";
        // If YouTube redirected us to a consent / login wall, note it.
        if (LastNavUrl.Contains("consent.youtube") || LastNavUrl.Contains("consent.google") || LastNavUrl.Contains("/sorry/"))
        {
            LastCapNote = "consent/login wall: " + LastNavUrl;
        }
        try
        {
            var script = @"(function(){
  try {
    var cont='';
    var d = window.ytInitialData;
    var lcr = d && d.contents && d.contents.liveChatRenderer;
    if (lcr && lcr.continuations && lcr.continuations.length){
      var c = lcr.continuations[0];
      var k = c.invalidationContinuationData||c.timedContinuationData||c.reloadContinuationData||c.liveChatContinuationData||c.liveChatReplayContinuationData;
      if (k) cont = k.continuation||'';
    }
    var key = (window.ytcfg && ytcfg.get('INNERTUBE_API_KEY'))||'';
    var cv = (window.ytcfg && ytcfg.get('INNERTUBE_CONTEXT_CLIENT_VERSION'))||'';
    return JSON.stringify({cont:cont,key:key,cv:cv,hasData:!!d,hasLcr:!!lcr,url:location.href});
  } catch(e){ return JSON.stringify({err:String(e),url:location.href}); }
})();";
            string raw = await core.ExecuteScriptAsync(script);
            // ExecuteScriptAsync returns a JSON-encoded string; decode the outer layer.
            string inner = JsonSerializer.Deserialize<string>(raw) ?? "";
            using var doc = JsonDocument.Parse(inner);
            var root = doc.RootElement;
            string cont = root.TryGetProperty("cont", out var pc) ? (pc.GetString() ?? "") : "";
            string key = root.TryGetProperty("key", out var pk) ? (pk.GetString() ?? "") : "";
            string cv = root.TryGetProperty("cv", out var pv) ? (pv.GetString() ?? "") : "";
            bool hasData = root.TryGetProperty("hasData", out var hd) && hd.ValueKind == JsonValueKind.True;
            bool hasLcr = root.TryGetProperty("hasLcr", out var hl) && hl.ValueKind == JsonValueKind.True;
            if (!string.IsNullOrEmpty(cont))
            {
                LastCapNote = "captured via ytInitialData";
                TokenCaptured?.Invoke(_pendingVideoId, key, cv, cont);
            }
            else
            {
                LastCapNote = $"no cont (hasData={hasData} hasLcr={hasLcr}) url={LastNavUrl}";
            }
        }
        catch (Exception ex)
        {
            LastCapNote = "nav-read ex: " + ex.Message;
        }
    }

    private void OnMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        try
        {
            using var doc = JsonDocument.Parse(e.TryGetWebMessageAsString());
            if (!doc.RootElement.TryGetProperty("command", out var cmd) || cmd.GetString() != "yt-token") return;
            string vid = doc.RootElement.GetProperty("videoId").GetString() ?? _pendingVideoId;
            string key = doc.RootElement.GetProperty("apiKey").GetString() ?? "";
            string cv = doc.RootElement.GetProperty("clientVersion").GetString() ?? "";
            string cont = doc.RootElement.GetProperty("continuation").GetString() ?? "";
            if (!string.IsNullOrEmpty(cont))
                TokenCaptured?.Invoke(vid, key, cv, cont);
        }
        catch { }
    }
}
