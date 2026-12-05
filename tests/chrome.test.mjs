import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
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

function padVideo(video, size) {
  const box = Buffer.alloc(size - video.length);
  box.writeUInt32BE(box.length);
  box.write("free", 4, "ascii");
  return Buffer.concat([video, box]);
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
    const [short, long] = await Promise.all(["short", "lecture"].map(name => readFile(new URL(`fixtures/${name}.mp4`, import.meta.url))));
    const videos = new Map([
      ["/preloader.mp4", padVideo(short, 671950)], ["/short-big.mp4", padVideo(short, 2000000)],
      ["/small-lecture.mp4", padVideo(long, 800000)], ["/browser-media/screen.mp4", padVideo(long, 1800000)],
      ["/chapter/screen.mp4", padVideo(long, 1800000)],
    ]);
    const lectureTitle = "EC_03_20_ENERGY-COENERGY";
    const certificate = spawnSync(openssl, ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=eclass3.cau.ac.kr", "-keyout", "fixture.key", "-out", "fixture.crt"], { cwd: dir, windowsHide: true });
    assert.equal(certificate.status, 0, certificate.stderr.toString());
    const cert = await readFile(path.join(dir, "fixture.crt"));
    const key = await readFile(path.join(dir, "fixture.key"));
    const spki = createHash("sha256").update(new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" })).digest("base64");
    let iframeOrigin;
    const chapterRequests = [];
    server = createServer({ key, cert }, async (request, response) => {
      const filename = new URL(request.url, "https://fixture.invalid").pathname;
      if (filename === "/lecture") {
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        response.end(`<main><nav id="breadcrumbs" aria-label="탐색 경로"><ol><li>에너지변환공학 03분반</li><li>모듈</li>
          <li>9주차</li><li aria-current="page">${lectureTitle}</li></ol></nav>
          <h1>강의 영상</h1><time class="lecture-duration" datetime="PT1M3S">01:03</time><iframe src="${iframeOrigin}/player"></iframe></main>`);
      } else if (filename === "/chapter") {
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        response.end(`<nav id="breadcrumbs"><ol><li>자동제어 03분반</li><li>모듈</li><li>14주차</li><li>Chapter12-1</li></ol></nav>
          <section id="chapterTime"><table><tr><th><span>재생</span><span> 시간</span></th>
          <td id="chapterValue"><b>1시간</b> <span>15분</span> <span>21초</span></td></tr></table></section>`);
      } else if (filename === "/player" || filename === "/other-player") {
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        response.end(`<main><header><h2>${filename === "/player" ? "EM_CH0_00_INTRO" : "EM_CH0_03_INTRO_ENERGY CONVER AND ELECTRIC MACHINE"}</h2></header>
          <video></video></main><script>window.media = file => fetch('/' + file, { headers: { Range: 'bytes=0-19' }, cache: 'no-store' }).then(r => r.arrayBuffer()).then(() => true);</script>`);
      } else if (filename.endsWith(".mp4")) {
        response.setHeader("Access-Control-Allow-Origin", "*");
        if (filename === "/chapter/screen.mp4") {
          chapterRequests.push(Boolean(request.headers["if-none-match"] || request.headers["if-range"] || request.headers["if-modified-since"]));
          response.setHeader("Cache-Control", "public, max-age=3600");
          response.setHeader("ETag", '"fixture-video"');
          if (request.headers["if-none-match"] === '"fixture-video"') { response.writeHead(304).end(); return; }
        }
        if (filename === "/forbidden.mp4") {
          response.writeHead(403, { "Content-Type": "text/html; secret=privateHeaderValue", "Set-Cookie": "privateCookieValue=123" })
            .end("Forbidden");
          return;
        }
        if (filename === "/delayed.mp4") await delay(800);
        const video = videos.get(filename);
        if (!video) {
          response.writeHead(206, { "Content-Type": "video/mp4", "Content-Length": 20,
            "Content-Range": filename === "/unknown.mp4" ? "bytes 0-19/*" : "bytes 0-19/3000000" });
          response.end(Buffer.alloc(20));
          return;
        }
        const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range || "");
        if (!range) {
          response.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": video.length }).end(video);
          return;
        }
        const from = Number(range[1]);
        const to = Math.min(range[2] ? Number(range[2]) : video.length - 1, video.length - 1);
        const part = video.subarray(from, to + 1);
        response.writeHead(206, { "Content-Type": "video/mp4", "Content-Length": part.length,
          "Content-Range": `bytes ${from}-${to}/${video.length}`, "Accept-Ranges": "bytes" }).end(part);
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
    const cdn = "https://cau-cms-object.cdn.gov-ntruss.com";
    const resolver = [site, iframeOrigin, outside, cdn].map(url => `MAP ${new URL(url).hostname} 127.0.0.1:${mediaPort}`).join(",");
    const args = [`--user-data-dir=${path.join(dir, "profile")}`, `--ignore-certificate-errors-spki-list=${spki}`, `--host-resolver-rules=${resolver}`];
    browser = launch(args);
    let send = browser.send;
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

    async function extensionPage(name) {
      const { targetId } = await send("Target.createTarget", { url: `chrome-extension://${id}/${name}.html` });
      const evaluate = await attach(targetId);
      await poll(() => evaluate("location.protocol"), value => value === "chrome-extension:", name);
      return { targetId, evaluate };
    }

    let controls = await extensionPage("popup");
    let evaluate = controls.evaluate;
    const query = (type, fields = {}) => evaluate(`chrome.runtime.sendMessage(${JSON.stringify({ type, ...fields })})`);
    const ping = await query("ping");
    assert.equal(ping.ok, true, JSON.stringify(ping));
    assert.equal(ping.protocol, 2);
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
    await onPlayer("globalThis.media = file => fetch(new URL(file, location.origin), { headers: { Range: 'bytes=0-19' }, cache: 'no-store' }).then(r => r.arrayBuffer()).then(() => true)");
    await onPlayer(`globalThis.video = file => new Promise((resolve, reject) => {
      const node = document.createElement('video');
      node.preload = 'metadata';
      node.dataset.fixture = file;
      node.addEventListener('loadedmetadata', () => resolve(node.duration), { once: true });
      node.addEventListener('error', () => reject(Error('fixture could not load ' + file)), { once: true });
      document.body.append(node);
      node.src = new URL(file, location.origin);
    })`);
    const lectureState = await poll(() => query("state", { refresh: true }), value =>
      value?.title === lectureTitle && value.course === "에너지변환공학" && value.week === "9주차", "breadcrumb title, subject and week");
    assert.equal(lectureState.duration, 63);
    const byName = (state, filename) => state.candidates.find(item => item.name === filename);
    assert.equal(await onPlayer("video('preloader.mp4')"), 4);
    const loaderOnly = await poll(() => query("state"), value => byName(value, "preloader.mp4")?.duration === 4, "loading metadata");
    assert.equal(byName(loaderOnly, "preloader.mp4").size, 671950);
    assert.deepEqual(byName(loaderOnly, "preloader.mp4").reasons, ["loading", "duration", "size"]);
    assert.equal(loaderOnly.selected, undefined);
    await poll(() => evaluate("document.querySelector('#download').disabled && document.querySelector('#candidates').children.length === 0"), Boolean, "loader stays hidden");

    await onPlayer("media('unknown.mp4')");
    const unknown = await poll(() => query("state"), value => byName(value, "unknown.mp4"), "missing metadata");
    assert.deepEqual(byName(unknown, "unknown.mp4").reasons, []);
    assert.equal(byName(unknown, "unknown.mp4").duration, 0);
    assert.equal(byName(unknown, "unknown.mp4").size, 0);
    const externalScreen = cdn + "/browser-media/screen.mp4";
    assert.equal(await onPlayer(`video(${JSON.stringify(externalScreen)})`), 63);
    const lectures = await poll(() => query("state"), value => value.selected && byName(value, "screen.mp4")?.ticket === value.selected, "actual lecture recommendation");
    const screen = byName(lectures, "screen.mp4");
    assert.equal(screen.size, 1800000);
    assert.equal(screen.duration, 63);
    assert.deepEqual([screen.width, screen.height], [32, 24]);
    const preview = await query("preview", { scope: lectures.scope });
    assert.equal(preview.file, path.join(ping.folder, "에너지변환공학", "9주차", lectureTitle + ".mp4"));
    await onPlayer(`Promise.all([media(${JSON.stringify(externalScreen)}), media(${JSON.stringify(externalScreen)})])`);
    assert.equal((await query("state")).candidates.filter(item => item.ticket === screen.ticket).length, 1);
    await poll(() => evaluate("document.getElementById('title').textContent"), title => title === lectureTitle, "popup title");
    assert.equal(await evaluate("document.querySelector('#lectureDuration').textContent"), "00:01:03");

    await onPlayer("video('small-lecture.mp4')");
    const small = await poll(() => query("state"), value => byName(value, "small-lecture.mp4")?.duration === 63, "small real lecture");
    assert.deepEqual(byName(small, "small-lecture.mp4").reasons, ["size"]);
    await evaluate("document.querySelector('#showFiltered').click()");
    const smallTicket = byName(small, "small-lecture.mp4").ticket;
    await poll(() => evaluate(`!!document.querySelector('#filtered input[value="${smallTicket}"]')`), Boolean, "filtered candidate shown");
    await evaluate(`document.querySelector('#filtered input[value="${smallTicket}"]').click()`);
    await poll(() => query("state"), value => value.selected === smallTicket, "manual radio choice");
    const preexisting = path.join(folder.folder, "에너지변환공학", "9주차", `${lectureTitle}.mp4`);
    await mkdir(path.dirname(preexisting), { recursive: true });
    await writeFile(preexisting, "previous loading file");
    await evaluate(`chrome.storage.local.set({ settings: { folderMode: 'custom', folder: ${JSON.stringify(folder.folder)} } })`);
    await poll(() => evaluate("document.querySelector('#folder').textContent"), value => value.endsWith(`${lectureTitle} (2).mp4`), "numbered path preview");
    await evaluate("document.querySelector('#download').click()");
    await poll(() => evaluate("document.querySelector('#duplicateDialog').open"), Boolean, "duplicate confirmation dialog");
    assert.equal(await evaluate("document.querySelector('#duplicateFile').textContent"), path.join(path.dirname(preexisting), `${lectureTitle} (2).mp4`));
    await evaluate("document.querySelector('#duplicateDialog button[value=cancel]').click()");
    assert.equal(await readFile(preexisting, "utf8"), "previous loading file");
    assert.equal((await query("state")).jobs.length, 0);
    await onPlayer("media('short-big.mp4')");
    const beforeMetadata = await poll(() => query("state"), value => byName(value, "short-big.mp4")?.size === 2000000, "short clip before metadata");
    assert.deepEqual(byName(beforeMetadata, "short-big.mp4").reasons, []);
    await send("Target.closeTarget", { targetId: controls.targetId });
    await send("Target.activateTarget", { targetId: lecture });
    await onPlayer("video('short-big.mp4')");
    await onPlayer("media('speaker.mp4')");
    await delay(150);
    controls = await extensionPage("popup");
    evaluate = controls.evaluate;
    await send("Target.activateTarget", { targetId: lecture });
    const reopened = await poll(() => query("state"), value => byName(value, "short-big.mp4")?.duration === 4 &&
      byName(value, "speaker.mp4"), "detected while popup was closed");
    assert.ok(byName(reopened, "short-big.mp4").reasons.includes("duration"));
    assert.ok(!byName(reopened, "short-big.mp4").reasons.includes("size"));
    assert.equal(reopened.selected, smallTicket);
    await evaluate("document.querySelector('#refresh').click()");
    await poll(() => evaluate("document.querySelector('#selection').textContent"), name => name === "small-lecture.mp4", "manual refresh preserves selection");

    const options = (await extensionPage("options")).evaluate;
    await send("Target.activateTarget", { targetId: lecture });
    assert.equal(await options("const value = document.querySelector('#minimumSeconds'); value.value = '-1'; !value.checkValidity()"), true);
    async function saveOptions(fields) {
      await options(`for (const [key, value] of Object.entries(${JSON.stringify(fields)})) {
        const node = document.getElementById(key);
        if (typeof value === 'boolean') node.checked = value;
        else node.value = value;
        node.dispatchEvent(new Event('input', { bubbles: true }));
      } document.getElementById('saveSettings').click()`);
      await poll(() => options("document.querySelector('#saveMessage').textContent"), text => text === "설정을 저장했습니다.", "save settings form");
    }
    await saveOptions({ minimumSeconds: 10, minimumMegabytes: 5, stripSection: false, maxConcurrent: 2 });
    const updated = await poll(() => query("state"), value => byName(value, "screen.mp4")?.reasons.includes("size"), "settings reapply to known candidates");
    assert.equal(updated.selected, smallTicket);
    assert.equal(updated.course, "에너지변환공학 03분반");
    await saveOptions({ filterVideos: false, showFiltered: true, folderMode: "custom", folder: folder.folder });
    const unfiltered = await poll(() => query("state"), value => !value.policy.enabled, "all candidates visible after disabling filters");
    assert.ok(unfiltered.candidates.every(item => item.reasons.length === 0));
    await onPlayer("document.querySelector('[data-fixture=\"small-lecture.mp4\"]').setAttribute('controlslist', 'nodownload')");
    await poll(() => query("state"), value => byName(value, "small-lecture.mp4")?.blocked, "restriction survives filters disabled");
    assert.match((await query("start", { ticket: smallTicket })).error, /다운로드 제한/);

    const { targetId: another } = await send("Target.createTarget", { url: outside + "/lecture" });
    await send("Target.activateTarget", { targetId: another });
    await poll(() => query("state"), value => !value.supported && value.candidates.length === 0, "unrelated site");
    await onPlayer("media('another/screen.mp4')");
    await send("Target.activateTarget", { targetId: lecture });
    assert.equal((await query("state")).candidates.length, unfiltered.candidates.length);
    await onPlayer("void media('delayed.mp4'); true");
    await delay(80);
    await onPage("history.pushState({}, '', '/same-document-lecture')");
    await onPlayer(`media(${JSON.stringify(externalScreen)})`);
    await delay(1000);
    const afterRoute = await query("state");
    assert.ok(afterRoute.candidates.every(item => item.kind === "loading"), JSON.stringify(afterRoute.candidates));
    assert.equal(afterRoute.selected, undefined);
    await onPlayer("media('screen.mp4')");
    await poll(() => query("state"), value => byName(value, "screen.mp4")?.ticket !== screen.ticket && byName(value, "screen.mp4"), "new media after top-level route change");
    await onPage("document.querySelector('iframe').src='https://ocs.cau.ac.kr/other-player'");
    await poll(() => query("state"), value => value.candidates.length === 0, "iframe navigation invalidates previous video");
    await onPage("history.pushState({}, '', '/next-lecture')");
    await poll(() => query("state"), value => value.candidates.length === 0, "top-level route switch");
    assert.equal((await query("start", { ticket: screen.ticket })).ok, false);

    await browser.close();
    browser = launch(args);
    send = browser.send;
    await send("Extensions.loadUnpacked", { path: path.resolve("extension") });
    const restarted = (await extensionPage("options")).evaluate;
    const read = () => restarted("chrome.storage.local.get('settings').then(value => value.settings)");
    const persisted = await read();
    assert.equal(persisted.folder, folder.folder);
    assert.equal(persisted.filterVideos, false);
    assert.equal(persisted.minimumSeconds, 10);
    assert.equal(persisted.minimumMegabytes, 5);
    assert.equal(persisted.maxConcurrent, 2);
    await restarted("document.querySelector('#restoreDefaults').click()");
    const restored = await poll(read, settings => settings.folderMode === "default" && settings.filterVideos, "restored defaults persist");
    assert.equal(restored.minimumSeconds, 5);
    assert.equal(restored.minimumMegabytes, 1);
    assert.equal(restored.duplicates, "confirm");
    assert.equal(restored.debug, false);
    await restarted("document.querySelector('#debug').click(); document.querySelector('#saveSettings').click()");
    await poll(read, settings => settings.debug === true, "enable debug mode in settings");

    async function openChapter() {
      const pane = await extensionPage("popup");
      evaluate = pane.evaluate;
      const { targetId } = await send("Target.createTarget", { url: site + "/chapter" });
      const page = await attach(targetId);
      await send("Target.activateTarget", { targetId });
      await poll(() => query("state", { refresh: true }), state => state.title === "Chapter12-1" && state.duration === 4521,
        "split label and value on Chapter12-1 page");
      return { page, targetId, popup: pane.targetId };
    }

    let chapter = await openChapter();
    for (const [value, seconds] of [["12분 48초", 768], ["1분 3초", 63], ["35초", 35], ["01:15:21", 4521], ["12:48", 768]]) {
      await chapter.page(`document.querySelector('#chapterValue').textContent = ${JSON.stringify(value)}`);
      await poll(() => query("state", { refresh: true }), state => state.duration === seconds, `page duration ${value}`);
    }
    await chapter.page("document.querySelector('#chapterValue').innerHTML = '<b>1시간</b><span>15분</span><span>21초</span>'");
    const chapterVideo = cdn + "/chapter/screen.mp4?token=privateUrlParameter";
    const rangeFetch = `fetch(${JSON.stringify(chapterVideo)}, { headers: { Range: 'bytes=1600000-1600063' } }).then(async r => [r.status, (await r.arrayBuffer()).byteLength])`;
    assert.deepEqual(await chapter.page(rangeFetch), [206, 64]);
    const warm = await poll(() => query("state"), state => state.debug?.some(row => row.name === "screen.mp4" && row.network &&
      row.outcome === "registered"), "external CDN without a custom host entry");
    assert.equal(byName(warm, "screen.mp4").size, 1800000);
    assert.ok(!byName(warm, "screen.mp4").reasons.includes("size"));
    assert.ok(!(await read()).mediaHosts.includes(new URL(cdn).hostname));
    assert.equal((await query("choose", { scope: warm.scope, ticket: byName(warm, "screen.mp4").ticket })).ok, true);
    const chapterPreview = await query("preview", { scope: warm.scope });
    assert.equal(chapterPreview.file, path.join(ping.folder, "자동제어", "14주차", "Chapter12-1.mp4"));

    await chapter.page(`fetch(${JSON.stringify(cdn + "/forbidden.mp4?auth=privateUrlParameter")}).then(r => r.text())`);
    await chapter.page(`const blocked = document.createElement('video'); blocked.preload = 'none';
      blocked.src = ${JSON.stringify(outside + "/unapproved.mp4?token=privateUrlParameter")}; document.body.append(blocked); true`);
    const failed = await poll(() => query("state", { refresh: true }), state => state.debug?.some(row => row.name === "forbidden.mp4" && row.status === 403) &&
      state.debug.some(row => row.name === "unapproved.mp4" && row.permission === "withheld" && !row.network), "diagnostic registration failures");
    assert.equal(byName(failed, "forbidden.mp4"), undefined);
    assert.doesNotMatch(JSON.stringify(failed.debug), /privateUrlParameter|privateHeaderValue|privateCookieValue|https:\/\//);
    await poll(() => evaluate("document.querySelector('#debugOutput').textContent"), text => text.includes("후보 등록 안 됨") && text.includes("HTTP 403"), "debug output in popup");
    const copied = await evaluate(`(async () => {
      Object.defineProperty(navigator.clipboard, 'writeText', { value: async text => { globalThis.copiedDebug = text; } });
      document.querySelector('#debugPanel').open = true;
      document.querySelector('#copyDebug').click();
      return globalThis.copiedDebug;
    })()`);
    assert.match(copied, /forbidden\.mp4/);
    assert.doesNotMatch(copied, /privateUrlParameter|privateHeaderValue|privateCookieValue|https:\/\//);

    const networkRequests = chapterRequests.length;
    await browser.close();
    browser = launch(args);
    send = browser.send;
    await send("Extensions.loadUnpacked", { path: path.resolve("extension") });
    chapter = await openChapter();
    assert.deepEqual(await chapter.page(rangeFetch), [206, 64]);
    const cached = await poll(() => query("state"), state => state.debug?.some(row => row.name === "screen.mp4" && row.cached === true &&
      row.status === 206 && row.outcome === "registered"), "disk cached 206 registered in a new browser process");
    assert.ok(chapterRequests.slice(networkRequests).every(Boolean), "disk-cache reuse can include HTTP revalidation");
    assert.equal(byName(cached, "screen.mp4").size, 1800000);

    await chapter.page(`new Promise((resolve, reject) => {
      const node = document.createElement('video'); node.preload = 'metadata';
      node.addEventListener('loadedmetadata', () => resolve(node.duration), { once: true });
      node.addEventListener('error', () => reject(Error('CDN video did not load')), { once: true });
      document.body.append(node); node.src = ${JSON.stringify(chapterVideo)};
    })`);
    await poll(() => query("state", { refresh: true }), state => byName(state, "screen.mp4")?.duration === 63, "video metadata independent of the page duration");
    await evaluate(`(async () => {
      const [tab] = await chrome.tabs.query({active: true, lastFocusedWindow: true});
      await chrome.storage.session.remove('tab:' + tab.id);
    })()`);
    const playerOnly = await poll(() => query("state", { refresh: true }), state => state.debug?.some(row =>
      row.name === "screen.mp4" && !row.network && row.outcome === "registered"), "discover loaded video without a network response");
    assert.equal(byName(playerOnly, "screen.mp4").duration, 63);
    assert.equal(byName(playerOnly, "screen.mp4").size, 0);
    assert.equal(playerOnly.duration, 4521);
  } finally {
    await browser?.close();
    server?.closeAllConnections();
    server?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});
