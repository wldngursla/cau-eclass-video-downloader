import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const chrome = process.env.ECLASS_TEST_CHROME || path.join(process.env.ProgramFiles || "", "Google/Chrome/Application/chrome.exe");
const openssl = process.env.ECLASS_TEST_OPENSSL || path.join(process.env.ProgramFiles || "", "Git/usr/bin/openssl.exe");
const id = "mpobcmadlddhofkhmnmfaijelelbhhen";

function launch(args) {
  const child = spawn(chrome, ["--headless=new", "--remote-debugging-pipe", "--enable-unsafe-extension-debugging",
    "--no-first-run", "--disable-background-networking", "--no-proxy-server", ...args, "about:blank"], {
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], windowsHide: true,
  });
  let id = 0;
  let buffered = "";
  const pending = new Map();
  const exited = new Promise(resolve => child.once("exit", resolve));
  child.stdio[4].setEncoding("utf8");
  child.stdio[4].on("data", chunk => {
    buffered += chunk;
    let end;
    while ((end = buffered.indexOf("\0")) >= 0) {
      const message = JSON.parse(buffered.slice(0, end));
      buffered = buffered.slice(end + 1);
      const item = pending.get(message.id);
      if (!item) continue;
      pending.delete(message.id);
      clearTimeout(item.timer);
      if (message.error) item.reject(new Error(`${item.method}: ${message.error.message}`));
      else item.resolve(message.result);
    }
  });
  child.stdio[3].on("error", () => {});
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const message = { id: ++id, method, params, sessionId };
    const timer = setTimeout(() => { pending.delete(message.id); reject(new Error(`Timed out: ${method}`)); }, 8000);
    pending.set(message.id, { method, resolve, reject, timer });
    child.stdio[3].write(JSON.stringify(message) + "\0");
  });
  return { send, async close() {
    if (child.exitCode === null) {
      await send("Browser.close").catch(() => child.kill());
      await exited;
    }
  } };
}

async function poll(read, accept, label) {
  let value;
  const deadline = Date.now() + 6500;
  while (Date.now() < deadline) {
    value = await read();
    if (accept(value)) return value;
    await delay(80);
  }
  assert.fail(`${label}: ${JSON.stringify(value)}`);
}

test("Chrome MV3 fixture and installed Native Messaging host", {
  skip: process.platform !== "win32" || !existsSync(chrome) || !existsSync(openssl), timeout: 60000,
}, async () => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "eclass-chrome-")));
  let browser;
  let server;
  try {
    const certificate = spawnSync(openssl, ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=eclass3.cau.ac.kr", "-keyout", "fixture.key", "-out", "fixture.crt"], { cwd: dir, windowsHide: true });
    assert.equal(certificate.status, 0, certificate.stderr.toString());
    const cert = await readFile(path.join(dir, "fixture.crt"));
    const key = await readFile(path.join(dir, "fixture.key"));
    const spki = createHash("sha256").update(new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" })).digest("base64");
    let iframeOrigin;
    server = createServer({ key, cert }, async (request, response) => {
      const filename = new URL(request.url, "https://fixture.invalid").pathname;
      if (filename === "/lecture") {
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        response.end(`<main><p class="course-name">에너지변환공학</p><h1>강의 영상</h1><iframe src="${iframeOrigin}/player"></iframe></main>`);
      } else if (filename === "/player" || filename === "/other-player") {
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        response.end(`<main><header><h2>${filename === "/player" ? "EM_CH0_00_INTRO" : "EM_CH0_03_INTRO_ENERGY CONVER AND ELECTRIC MACHINE"}</h2></header>
          <video></video></main><script>window.media = file => fetch('/' + file, { headers: { Range: 'bytes=0-19' }, cache: 'no-store' }).then(r => r.arrayBuffer()).then(() => true);</script>`);
      } else if (filename.endsWith(".mp4")) {
        if (filename === "/delayed.mp4") await delay(800);
        response.writeHead(206, { "Content-Type": "video/mp4", "Content-Length": 20, "Content-Range": "bytes 0-19/50000" });
        response.end(Buffer.alloc(20));
      } else {
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        response.end("<h1>다른 페이지</h1>");
      }
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const mediaPort = server.address().port;
    const site = "https://eclass3.cau.ac.kr";
    iframeOrigin = "https://ocs.cau.ac.kr";
    const outside = "https://outside.example";
    const resolver = [site, iframeOrigin, outside].map(url => `MAP ${new URL(url).hostname} 127.0.0.1:${mediaPort}`).join(",");
    browser = launch([`--user-data-dir=${path.join(dir, "profile")}`, `--ignore-certificate-errors-spki-list=${spki}`,
      `--host-resolver-rules=${resolver}`]);
    const send = browser.send;
    const loaded = await send("Extensions.loadUnpacked", { path: path.resolve("extension") });
    assert.equal(loaded.id, id);

    async function attach(targetId) {
      const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
      const evaluate = async (expression, contextId) => {
        const reply = await send("Runtime.evaluate", { expression, contextId, awaitPromise: true, returnByValue: true }, sessionId);
        if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text);
        return reply.result.value;
      };
      evaluate.cdp = (method, params) => send(method, params, sessionId);
      return evaluate;
    }

    const { targetId: controls } = await send("Target.createTarget", { url: `chrome-extension://${id}/popup.html` });
    const evaluate = await attach(controls);
    await poll(() => evaluate("location.protocol"), value => value === "chrome-extension:", "extension popup");
    const query = (type, fields = {}) => evaluate(`chrome.runtime.sendMessage(${JSON.stringify({ type, ...fields })})`);
    const ping = await query("ping");
    assert.equal(ping.ok, true, JSON.stringify(ping));
    assert.match(ping.folder, /Downloads\\E-Class$/);
    const folder = await query("validateFolder", { folder: path.join(dir, "강의 폴더") });
    assert.equal(folder.ok, true);

    const { targetId: lecture } = await send("Target.createTarget", { url: site + "/lecture" });
    const onPage = await attach(lecture);
    await send("Target.activateTarget", { targetId: lecture });
    const tree = await poll(() => onPage.cdp("Page.getFrameTree"), value =>
      value.frameTree.childFrames?.some(item => item.frame.url === iframeOrigin + "/player"), "cross-origin iframe frame tree");
    const frame = tree.frameTree.childFrames.find(item => item.frame.url === iframeOrigin + "/player").frame;
    const { executionContextId } = await onPage.cdp("Page.createIsolatedWorld", { frameId: frame.id, worldName: "fixture" });
    const onPlayer = expression => onPage(expression, executionContextId);
    await onPlayer("globalThis.media = file => fetch('/' + file, { headers: { Range: 'bytes=0-19' }, cache: 'no-store' }).then(r => r.arrayBuffer()).then(() => true)");
    await poll(() => query("state"), value => value?.title === "EM_CH0_00_INTRO" && value.course === "에너지변환공학", "live DOM title and subject");
    await onPlayer("media('preloader.mp4')");
    assert.equal((await query("state")).detected, false);
    await onPlayer("media('speaker.mp4')");
    const alternate = await poll(() => query("state"), value => value.detected, "alternate MP4");
    await onPlayer("document.querySelector('video').src = '/browser-media/screen.mp4'; true");
    const screen = await poll(() => query("state"), value => value.ticket && value.ticket !== alternate.ticket, "screen.mp4 priority");
    assert.equal(screen.size, 50000);
    await onPlayer("Promise.all([media('browser-media/screen.mp4'), media('browser-media/screen.mp4'), media('speaker.mp4')])");
    assert.equal((await query("state")).ticket, screen.ticket);
    await poll(() => evaluate("document.getElementById('title').textContent"), title => title === "EM_CH0_00_INTRO", "popup title");

    await onPlayer("document.querySelector('video').setAttribute('controlslist', 'nodownload')");
    await poll(() => query("state"), value => value.blocked, "player download restriction");
    assert.equal((await query("start", { ticket: screen.ticket })).ok, false);

    const { targetId: another } = await send("Target.createTarget", { url: outside + "/lecture" });
    await send("Target.activateTarget", { targetId: another });
    await poll(() => query("state"), value => !value.supported && !value.detected, "unrelated site");
    await onPlayer("media('another/screen.mp4')");
    await send("Target.activateTarget", { targetId: lecture });
    assert.equal((await query("state")).ticket, screen.ticket);
    await onPlayer("void media('delayed.mp4'); true");
    await delay(80);
    await onPage("history.pushState({}, '', '/same-document-lecture')");
    await onPlayer("media('browser-media/screen.mp4')");
    await delay(1000);
    const afterRoute = await query("state");
    assert.equal(afterRoute.detected, false, JSON.stringify(await evaluate("chrome.storage.session.get()")));
    await onPlayer("media('screen.mp4')");
    await poll(() => query("state"), value => value.detected && value.ticket !== screen.ticket, "new media after top-level route change");
    await onPage("document.querySelector('iframe').src='https://ocs.cau.ac.kr/other-player'");
    await poll(() => query("state"), value => !value.detected && value.title?.includes("EM_CH0_03"), "iframe navigation invalidates previous video");
    await onPage("history.pushState({}, '', '/next-lecture')");
    await poll(() => query("state"), value => !value.detected, "top-level route switch");
    assert.equal((await query("start", { ticket: screen.ticket })).ok, false);
  } finally {
    await browser?.close();
    server?.closeAllConnections();
    server?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});
