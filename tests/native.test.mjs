import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

function host(executable) {
  const child = spawn(executable, [], { windowsHide: true });
  let buffered = Buffer.alloc(0);
  const messages = [];
  let check = () => {};
  child.stdout.on("data", chunk => {
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= 4 && buffered.length >= buffered.readUInt32LE() + 4) {
      const length = buffered.readUInt32LE();
      messages.push(JSON.parse(buffered.subarray(4, 4 + length).toString("utf8")));
      buffered = buffered.subarray(4 + length);
    }
    check();
  });
  child.stderr.on("data", chunk => process.stderr.write(chunk));
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  return {
    send(message) {
      const data = Buffer.from(JSON.stringify(message));
      const size = Buffer.alloc(4);
      size.writeUInt32LE(data.length);
      child.stdin.write(Buffer.concat([size, data]));
    },
    async wait(predicate) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out: ${JSON.stringify(messages)}`)), 12000);
        check = () => {
          const message = messages.find(predicate);
          if (!message) return;
          clearTimeout(timer);
          resolve(message);
        };
        exited.then(() => { clearTimeout(timer); reject(new Error(`Host exited: ${JSON.stringify(messages)}`)); }, reject);
        check();
      });
    },
    close() { child.stdin.end(); return exited; },
  };
}

test("Windows native host framing, curl responses, cancellation, and file handling", { skip: process.platform !== "win32" }, async t => {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), "eclass-test-")));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const framework = ["Framework64", "Framework"].map(name => path.join(process.env.WINDIR, "Microsoft.NET", name, "v4.0.30319"))
    .find(directory => existsSync(path.join(directory, "csc.exe")));
  const executable = path.join(temp, "HostTest.exe");
  const result = spawnSync(path.join(framework, "csc.exe"), ["/nologo", "/codepage:65001", "/define:LOCAL_TEST",
    "/out:" + executable, "/reference:" + path.join(framework, "System.Web.Extensions.dll"), path.resolve("native/NativeHost.cs")]);
  assert.equal(result.status, 0, result.stdout.toString());
  const ftyp = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");
  const video = Buffer.concat([ftyp, Buffer.alloc(512000, 20)]);
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.headers);
    if (req.url === "/redirect") { res.writeHead(302, { Location: "/screen.mp4?case=redirect" }).end(); return; }
    if (req.url === "/blocked-redirect") { res.writeHead(302, { Location: "https://disallowed.example/screen.mp4" }).end(); return; }
    if (req.url === "/403") { res.writeHead(403).end(); return; }
    if (req.url === "/html") { res.writeHead(200).end("<html>Login</html>"); return; }
    if (req.url === "/partial") { res.writeHead(206, { "Content-Range": `bytes 0-23/${video.length}` }).end(ftyp); return; }
    if (req.url === "/full-range") {
      res.writeHead(206, { "Content-Range": `bytes 0-${video.length - 1}/${video.length}` }).end(video);
      return;
    }
    res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": video.length });
    if (req.url === "/slow") {
      let offset = 0;
      const timer = setInterval(() => {
        const part = video.subarray(offset, offset + 16384);
        offset += part.length;
        if (!part.length) { clearInterval(timer); res.end(); return; }
        res.write(part);
      }, 100);
      res.once("close", () => clearInterval(timer));
      return;
    }
    res.end(video);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const folder = path.join(temp, "이클래스 영상");
  const course = "에너지변환공학";
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = { type: "download", title: "EM_CH0_03_INTRO_ENERGY CONVER AND ELECTRIC MACHINE", course, folder, total: video.length };

  async function run(url, options = {}) {
    const session = host(executable);
    try {
      session.send({ ...request, ...options, url: base + url });
      return await session.wait(message => message.type === "result");
    } finally { await session.close(); }
  }

  async function inspect(message) {
    const session = host(executable);
    try { session.send(message); return await session.wait(reply => typeof reply.ok === "boolean"); }
    finally { await session.close(); }
  }

  await t.test("ping and folder validation", async () => {
    const session = host(executable);
    try {
      session.send({ type: "ping" });
      const registered = spawnSync("powershell.exe", ["-NoProfile", "-Command",
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); [Environment]::GetFolderPath([Environment+SpecialFolder]::MyVideos,[Environment+SpecialFolderOption]::DoNotVerify)"],
      { encoding: "utf8", windowsHide: true });
      const ping = await session.wait(message => message.folder);
      assert.equal(ping.ok, true);
      assert.equal(ping.protocol, 2);
      assert.equal(registered.status, 0);
      assert.equal(ping.folder, registered.stdout.trim());
      session.send({ type: "validateFolder", folder: "relative\\path" });
      assert.equal((await session.wait(message => !message.ok)).ok, false);
    } finally { await session.close(); }
  });
  await t.test("parallel saves retain exact bytes and never overwrite existing files", async () => {
    const [first, second] = await Promise.all([run("/redirect"), run("/screen.mp4")]);
    assert.equal(first.status, "completed", JSON.stringify(first));
    assert.equal(second.status, "completed", JSON.stringify(second));
    assert.deepEqual([first.file, second.file].sort(), [path.join(folder, course, request.title + " (2).mp4"),
      path.join(folder, course, request.title + ".mp4")]);
    assert.ok((await readFile(first.file)).equals(video));
    assert.ok((await readFile(second.file)).equals(video));
    assert.ok(requests.every(headers => headers.referer === "https://ocs.cau.ac.kr/" && !headers.range && !headers.cookie));
  });
  await t.test("Windows filenames and full 206", async () => {
    const complete = await run("/full-range", { title: "CON.mp4", course: "ASIC:설계" });
    assert.equal(complete.status, "completed", JSON.stringify(complete));
    assert.equal(complete.file, path.join(folder, "ASIC_설계", "_CON.mp4"));
    assert.ok((await readFile(complete.file)).equals(video));
  });
  await t.test("course and week folders, miscellaneous week, and exact path preview", async () => {
    const target = { ...request, courseFolders: true, weekFolders: true, week: "9주차", title: "EC_03_20_ENERGY-COENERGY" };
    const expected = path.join(folder, course, "9주차", target.title + ".mp4");
    const preview = await inspect({ ...target, type: "preview" });
    assert.equal(preview.file, expected);
    assert.equal(preview.collision, false);
    assert.equal((await run("/screen.mp4", target)).file, expected);
    const unknown = await run("/screen.mp4", { ...target, week: "", title: "강의 이름" });
    assert.equal(unknown.file, path.join(folder, course, "기타", "강의 이름.mp4"));
    assert.equal((await inspect({ ...target, type: "preview", courseFolders: false, weekFolders: false })).file,
      path.join(folder, target.title + ".mp4"));
  });
  await t.test("confirmation, rename, and skip preserve a previously saved loading file", async () => {
    const target = { ...request, courseFolders: true, weekFolders: true, week: "2주차", title: "EM_CH0_00_INTRO", duplicates: "confirm" };
    const directory = path.join(folder, course, target.week);
    const original = path.join(directory, target.title + ".mp4");
    const preloader = Buffer.from("previous loading file");
    await mkdir(directory, { recursive: true });
    await writeFile(original, preloader);
    const preview = await inspect({ ...target, type: "preview" });
    assert.equal(preview.collision, true);
    assert.equal(preview.original, original);
    assert.equal(preview.file, path.join(directory, target.title + " (2).mp4"));
    const calls = requests.length;
    assert.match((await run("/screen.mp4", target)).error, /번호를 붙여/);
    assert.match((await run("/screen.mp4", { ...target, duplicates: "skip" })).error, /건너뛰었습니다/);
    assert.equal(requests.length, calls);
    const approved = await run("/screen.mp4", { ...target, duplicateApproved: true });
    assert.equal(approved.file, preview.file);
    const automatic = await run("/screen.mp4", { ...target, duplicates: "rename" });
    assert.equal(automatic.file, path.join(directory, target.title + " (3).mp4"));
    assert.deepEqual(await readFile(original), preloader);
    assert.deepEqual(await readFile(approved.file), video);
  });
  await t.test("rejected redirect, forbidden response, login page, and incomplete MP4", async () => {
    for (const [url, error] of [["/blocked-redirect", /리디렉션/], ["/403", /HTTP 403/], ["/html", /MP4 파일이 아닙니다/], ["/partial", /일부만/]]) {
      const reply = await run(url);
      assert.equal(reply.status, "failed", JSON.stringify(reply));
      assert.match(reply.error, error);
    }
    assert.equal((await readdir(path.join(folder, course))).filter(item => item.endsWith(".mp4")).length, 2);
  });
  await t.test("transfer reports bytes, speed and ETA, and cancelling cleans up temporary files", async () => {
    const session = host(executable);
    try {
      session.send({ ...request, url: base + "/slow" });
      const live = await session.wait(message => message.type === "progress" && message.bytes > 0);
      assert.equal(live.total, video.length);
      assert.ok(live.speed > 0 && live.eta > 0);
      session.send({ type: "cancel" });
      assert.equal((await session.wait(message => message.type === "result")).status, "cancelled");
    } finally { await session.close(); }
    assert.equal((await readdir(path.join(folder, course))).filter(item => item.endsWith(".mp4")).length, 2);
  });
});
