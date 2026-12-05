using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

internal static class NativeHost
{
    private const int MaxMessage = 64 * 1024;
    private const string Referer = "https://ocs.cau.ac.kr/";
    private static readonly Stream Input = Console.OpenStandardInput();
    private static readonly Stream Output = Console.OpenStandardOutput();
    private static readonly object OutputLock = new object();
    private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    private static readonly string Curl = Path.Combine(Environment.SystemDirectory, "curl.exe");
    private static readonly Regex InvalidName = new Regex("[<>:\"/\\\\|?*\\x00-\\x1f]");
    private static readonly Regex DeviceName = new Regex(@"^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    private static void Main()
    {
        Task download = null;
        using (var stop = new CancellationTokenSource())
        {
            try
            {
                Dictionary<string, object> message;
                while ((message = Read()) != null)
                {
                    switch (StringValue(message, "type"))
                    {
                        case "ping":
                            Send(new { ok = File.Exists(Curl), error = File.Exists(Curl) ? null : "Windows curl.exe를 찾지 못했습니다.", folder = DefaultFolder() });
                            break;
                        case "validateFolder":
                            Reply(() => new { ok = true, folder = ResolveFolder(StringValue(message, "folder"), "") });
                            break;
                        case "openFolder":
                            Reply(() => OpenFolder(message));
                            break;
                        case "download":
                            if (download == null)
                            {
                                var request = message;
                                download = Task.Factory.StartNew(() => Download(request, stop.Token));
                            }
                            break;
                        case "cancel":
                            stop.Cancel();
                            break;
                        default:
                            Send(new { ok = false, error = "지원하지 않는 요청입니다." });
                            break;
                    }
                }
            }
            catch (IOException) { }
            catch (ArgumentException) { }
            catch (InvalidOperationException) { }
            finally
            {
                stop.Cancel();
                if (download != null) download.Wait();
            }
        }
    }

    private static object OpenFolder(Dictionary<string, object> message)
    {
        var folder = ResolveFolder(StringValue(message, "folder"), StringValue(message, "course"));
        Directory.CreateDirectory(folder);
        var explorer = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe");
        using (Process.Start(new ProcessStartInfo(explorer, "\"" + folder.TrimEnd('\\') + "\\.\"")
        {
            UseShellExecute = false,
        })) { }
        return new { ok = true, folder };
    }

    private static void Reply(Func<object> action)
    {
        object result;
        try { result = action(); }
        catch (Exception exception) { result = new { ok = false, error = ErrorMessage(exception) }; }
        Send(result);
    }

    private static Dictionary<string, object> Read()
    {
        var prefix = new byte[4];
        if (!ReadExactly(prefix, true)) return null;
        int size = BitConverter.ToInt32(prefix, 0);
        if (size <= 0 || size > MaxMessage) throw new IOException();
        var body = new byte[size];
        ReadExactly(body, false);
        return new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(Utf8.GetString(body));
    }

    private static bool ReadExactly(byte[] buffer, bool allowEof)
    {
        int offset = 0;
        while (offset < buffer.Length)
        {
            int count = Input.Read(buffer, offset, buffer.Length - offset);
            if (count == 0)
            {
                if (offset == 0 && allowEof) return false;
                throw new EndOfStreamException();
            }
            offset += count;
        }
        return true;
    }

    private static void Send(object value)
    {
        var body = Utf8.GetBytes(new JavaScriptSerializer().Serialize(value));
        lock (OutputLock)
        {
            try
            {
                Output.Write(BitConverter.GetBytes(body.Length), 0, 4);
                Output.Write(body, 0, body.Length);
                Output.Flush();
            }
            catch (IOException) { }
        }
    }

    private static string StringValue(Dictionary<string, object> message, string key)
    {
        object value;
        return message.TryGetValue(key, out value) && value is string ? (string)value : "";
    }

    private static long Number(string value)
    {
        long result;
        return long.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out result) && result > 0 ? result : 0;
    }

    private static string DefaultFolder()
    {
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads", "E-Class");
    }

    private static string ResolveFolder(string raw, string course)
    {
        string folder = raw.Trim();
        if (folder.Length == 0) folder = DefaultFolder();
        folder = Environment.ExpandEnvironmentVariables(folder);
        if (!Regex.IsMatch(folder, @"^[a-zA-Z]:[\\/]") || folder.Substring(2).IndexOfAny(new[] { '"', '<', '>', '|', ':', '?', '*' }) >= 0)
            throw new RequestError("저장 경로를 C:\\영상 같은 드라이브 절대 경로로 입력하세요.");
        folder = Path.GetFullPath(folder);
        if (!String.IsNullOrWhiteSpace(course)) folder = Path.Combine(folder, SafeName(course, "과목", 50));
        return folder;
    }

    private static string SafeName(string raw, string fallback, int limit)
    {
        string value = InvalidName.Replace(raw, "_").Trim().TrimEnd('.', ' ');
        if (value.Length > limit)
        {
            if (Char.IsHighSurrogate(value[limit - 1])) limit--;
            value = value.Substring(0, limit).TrimEnd('.', ' ');
        }
        if (value.Length == 0) return fallback;
        return DeviceName.IsMatch(value) ? "_" + value : value;
    }

    private static bool Allowed(Uri uri, HashSet<string> hosts)
    {
#if LOCAL_TEST
        if (uri.IsLoopback && uri.Scheme == Uri.UriSchemeHttp && uri.UserInfo.Length == 0) return true;
#endif
        return uri.Scheme == Uri.UriSchemeHttps && uri.IsDefaultPort && uri.UserInfo.Length == 0 &&
            (uri.IdnHost.EndsWith(".cau.ac.kr", StringComparison.OrdinalIgnoreCase) || hosts.Contains(uri.IdnHost));
    }

    private static void Download(Dictionary<string, object> request, CancellationToken stop)
    {
        string temporaryFolder = null;
        object result;
        try
        {
            if (!File.Exists(Curl)) throw new RequestError("Windows curl.exe를 찾지 못했습니다.");
            string rawUrl = StringValue(request, "url");
            Uri url;
            object value;
            var hosts = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (request.TryGetValue("mediaHosts", out value) && value is System.Collections.IEnumerable)
            {
                foreach (var host in (System.Collections.IEnumerable)value)
                    if (host is string) hosts.Add((string)host);
            }
            if (rawUrl.Length > 12000 || !Uri.TryCreate(rawUrl, UriKind.Absolute, out url) || !Allowed(url, hosts))
                throw new RequestError("허용된 HTTPS 영상 서버의 주소가 필요합니다.");
            var folder = ResolveFolder(StringValue(request, "folder"), StringValue(request, "course"));
            string staging = Path.Combine(folder, ".eclass-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(staging);
            temporaryFolder = staging;
            var part = Path.Combine(staging, "video.part");
            var headers = Path.Combine(staging, "headers.tmp");
            var totalHint = request.TryGetValue("total", out value) ? Number(Convert.ToString(value, CultureInfo.InvariantCulture)) : 0;
            HttpResponse response;
            for (int redirects = 0; ; redirects++)
            {
                stop.ThrowIfCancellationRequested();
                File.Delete(part);
                File.Delete(headers);
                // Retain the original spelling of signed URLs on the wire.
                response = Transfer(rawUrl, staging, part, headers, totalHint, stop);
                if (response.Status != 301 && response.Status != 302 && response.Status != 303 && response.Status != 307 && response.Status != 308) break;
                Uri next;
                if (redirects >= 5 || String.IsNullOrEmpty(response.Location) ||
                    !Uri.TryCreate(url, response.Location, out next) || !Allowed(next, hosts))
                    throw new RequestError("영상 리디렉션 주소를 사용할 수 없습니다. 영상 서버 도메인 설정을 확인하세요.");
                rawUrl = next.AbsoluteUri;
                url = next;
            }
            if (response.Status != 200 && response.Status != 206) throw HttpError(response.Status);
            long length = FileLength(part);
            if (response.Status == 206 && (!response.FullRange || response.Total != length))
                throw new RequestError("서버가 영상의 일부만 반환했습니다. 전체 MP4를 제공하는 주소가 필요합니다.");
            if (!LooksLikeMp4(part))
                throw new RequestError("응답이 MP4 파일이 아닙니다. 로그인 상태와 다운로드 허용 여부를 확인하세요.");
            stop.ThrowIfCancellationRequested();
            string title = StringValue(request, "title").Trim();
            if (title.EndsWith(".mp4", StringComparison.OrdinalIgnoreCase)) title = title.Substring(0, title.Length - 4);
            int titleLimit = Math.Min(135, 242 - folder.Length);
            if (titleLimit < 1) throw new RequestError("저장 경로가 너무 깁니다. 더 짧은 폴더를 선택하세요.");
            var file = SaveWithoutOverwrite(part, folder, SafeName(title, "강의 영상", titleLimit));
            result = new { type = "result", status = "completed", file, bytes = length, total = length };
        }
        catch (OperationCanceledException) { result = new { type = "result", status = "cancelled" }; }
        catch (Exception exception) { result = new { type = "result", status = "failed", error = ErrorMessage(exception) }; }
        finally
        {
            if (temporaryFolder != null)
            {
                try { Directory.Delete(temporaryFolder, true); }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
        }
        Send(result);
    }

    private static HttpResponse Transfer(string url, string directory, string part, string headers, long totalHint, CancellationToken stop)
    {
        var start = new ProcessStartInfo(Curl, "--disable --silent --show-error --connect-timeout 20 --speed-time 60 --speed-limit 1 --globoff --request GET --dump-header headers.tmp --output video.part --config -")
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardError = true,
            WorkingDirectory = directory,
        };
        using (var process = Process.Start(start))
        {
            var clock = Stopwatch.StartNew();
            long lastBytes = 0;
            double lastTime = 0;
            double average = 0;
            var error = process.StandardError;
            var drained = error.ReadToEndAsync();
            try
            {
                var protocol = "=https";
#if LOCAL_TEST
                protocol = "=https,http";
#endif
                using (var input = process.StandardInput)
                {
                    // Pass URL data through a pipe. Chrome cookies, authorization headers and proxy overrides are not copied.
                    input.WriteLine("proto = \"" + protocol + "\"");
                    input.WriteLine("url = \"" + ConfigValue(url) + "\"");
                    input.WriteLine("referer = \"" + Referer + "\"");
                }
                while (!process.WaitForExit(500))
                {
                    stop.ThrowIfCancellationRequested();
                    long received = FileLength(part);
                    double elapsed = clock.Elapsed.TotalSeconds;
                    double speed = Math.Max(0, (received - lastBytes) / (elapsed - lastTime));
                    average = lastTime == 0 ? speed : average * 0.6 + speed * 0.4;
                    lastBytes = received;
                    lastTime = elapsed;
                    var progress = ReadResponse(headers);
                    long total = progress.Total > 0 ? progress.Total : totalHint;
                    Send(new { type = "progress", bytes = received, total, speed = (long)average,
                        eta = total > received && average > 0 ? (long?)Math.Ceiling((total - received) / average) : null });
                }
                stop.ThrowIfCancellationRequested();
                drained.GetAwaiter().GetResult();
                if (process.ExitCode != 0) throw CurlError(process.ExitCode);
                return ReadResponse(headers);
            }
            finally
            {
                if (!process.HasExited)
                {
                    try { process.Kill(); }
                    catch (InvalidOperationException) { }
                    process.WaitForExit();
                }
            }
        }
    }

    private static string ConfigValue(string value)
    {
        if (Regex.IsMatch(value, @"[\x00-\x1f\x7f]")) throw new RequestError("영상 주소에 사용할 수 없는 문자가 있습니다.");
        return value.Replace("\\", "\\\\").Replace("\"", "\\\"");
    }

    private static long FileLength(string file)
    {
        var info = new FileInfo(file);
        return info.Exists ? info.Length : 0;
    }

    private static HttpResponse ReadResponse(string path)
    {
        var response = new HttpResponse();
        if (!File.Exists(path)) return response;
        try
        {
            using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            using (var reader = new StreamReader(stream, Encoding.GetEncoding(28591)))
            {
                string line;
                while ((line = reader.ReadLine()) != null)
                {
                    if (line.StartsWith("HTTP/", StringComparison.Ordinal))
                    {
                        var status = Regex.Match(line, @"^HTTP/\S+\s+(\d{3})(?:\s|$)");
                        response = new HttpResponse { Status = (int)Number(status.Groups[1].Value) };
                    }
                    else if (line.StartsWith("Location:", StringComparison.OrdinalIgnoreCase)) response.Location = line.Substring(9).Trim();
                    else if (line.StartsWith("Content-Length:", StringComparison.OrdinalIgnoreCase) && response.Status == 200)
                        response.Total = Number(line.Substring(15).Trim());
                    else if (line.StartsWith("Content-Range:", StringComparison.OrdinalIgnoreCase) && response.Status == 206)
                    {
                        var range = Regex.Match(line.Substring(14).Trim(), @"^bytes\s+(\d+)-(\d+)/(\d+)$", RegexOptions.IgnoreCase);
                        response.Total = Number(range.Groups[3].Value);
                        response.FullRange = response.Total > 0 && range.Groups[1].Value == "0" &&
                            (response.Total == 1 ? range.Groups[2].Value == "0" : Number(range.Groups[2].Value) == response.Total - 1);
                    }
                }
            }
        }
        catch (IOException) { }
        return response;
    }

    private static bool LooksLikeMp4(string path)
    {
        if (!File.Exists(path)) return false;
        using (var stream = File.OpenRead(path))
        using (var reader = new BinaryReader(stream))
        {
            while (stream.Position + 8 <= stream.Length && stream.Position < 65536)
            {
                long offset = stream.Position;
                var size = reader.ReadBytes(4);
                long length = ((long)size[0] << 24) | ((long)size[1] << 16) | ((long)size[2] << 8) | size[3];
                string kind = Encoding.ASCII.GetString(reader.ReadBytes(4));
                if (length < 8 || offset + length > stream.Length) return false;
                if (kind == "ftyp") return length >= 16;
                if (kind != "free" && kind != "wide" && kind != "skip") return false;
                stream.Position = offset + length;
            }
        }
        return false;
    }

    private static string SaveWithoutOverwrite(string part, string folder, string name)
    {
        for (int copy = 1; copy < 10000; copy++)
        {
            string suffix = copy == 1 ? "" : " (" + copy.ToString(CultureInfo.InvariantCulture) + ")";
            string path = Path.Combine(folder, name + suffix + ".mp4");
            try { File.Move(part, path); return path; }
            catch (IOException) { if (!File.Exists(path) && !Directory.Exists(path)) throw; }
        }
        throw new RequestError("같은 이름의 파일이 너무 많습니다.");
    }

    private static RequestError HttpError(int status)
    {
        if (status == 401 || status == 403) return new RequestError("서버가 다운로드를 거부했습니다 (HTTP " + status + "). 다운로드 권한과 주소 만료 여부를 확인하세요.");
        if (status == 404 || status == 410) return new RequestError("영상 주소를 찾을 수 없습니다 (HTTP " + status + "). 페이지를 새로고침하고 다시 감지하세요.");
        return new RequestError(status == 0 ? "서버의 HTTP 응답을 확인할 수 없습니다." : "서버 응답 오류 (HTTP " + status + ").");
    }

    private static RequestError CurlError(int code)
    {
        string cause;
        switch (code)
        {
            case 5: case 6: cause = "서버 주소를 찾을 수 없습니다."; break;
            case 7: cause = "서버에 연결할 수 없습니다."; break;
            case 18: case 56: cause = "전송이 중간에 끊겼습니다."; break;
            case 23: cause = "파일 쓰기에 실패했습니다. 디스크 공간과 저장 경로를 확인하세요."; break;
            case 28: cause = "서버 응답 시간이 초과되었습니다."; break;
            case 35: case 60: cause = "서버와 HTTPS 연결을 설정할 수 없습니다."; break;
            default: cause = "영상 전송에 실패했습니다."; break;
        }
        return new RequestError(cause + " (curl " + code + ")");
    }

    private static string ErrorMessage(Exception exception)
    {
        if (exception is RequestError) return exception.Message;
        if (exception is UnauthorizedAccessException) return "저장 폴더에 접근할 권한이 없습니다.";
        if (exception is PathTooLongException) return "저장 경로가 너무 깁니다. 더 짧은 폴더를 선택하세요.";
        if (exception is ArgumentException || exception is NotSupportedException) return "Windows에서 사용할 수 없는 저장 경로입니다.";
        if (exception is Win32Exception) return "Windows 프로그램을 실행할 수 없습니다. curl.exe 또는 탐색기를 확인하세요.";
        if (exception is IOException) return "파일을 처리할 수 없습니다. 경로, 디스크 공간 또는 파일 사용 상태를 확인하세요.";
        return "로컬 프로그램에서 오류가 발생했습니다.";
    }

    private sealed class HttpResponse
    {
        public int Status;
        public string Location;
        public long Total;
        public bool FullRange;
    }

    private sealed class RequestError : Exception
    {
        public RequestError(string message) : base(message) { }
    }
}
