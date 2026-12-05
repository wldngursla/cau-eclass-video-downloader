import assert from "node:assert/strict";
import test from "node:test";
import { courseLabel, defaults, diagnosticName, filterReasons, inspectMedia, isMediaHost, isSite, lectureInfo, normalizeSettings, pageKey, rankCandidate,
  readMedia, recommend } from "../extension/model.js";

const request = (url, headers = [], statusCode = 206) => ({
  url, method: "GET", statusCode, frameId: 3, documentId: "frame", timeStamp: 10,
  responseHeaders: headers.map(([name, value]) => ({ name, value })),
});

test("MP4 detection prefers screen and reads complete size from range headers", () => {
  const media = readMedia(request("https://media.cau.ac.kr/lecture/screen.mp4?sign=one", [
    ["CONTENT-TYPE", "video/mp4; charset=binary"], ["Content-Length", "100"], ["Content-Range", "bytes 100-199/1000"],
  ]));
  assert.equal(media.size, 1000);
  assert.ok(media.screen);
  assert.equal(readMedia(request("https://media.cau.ac.kr/lecture/screen.mp4", [["Content-Length", "100"]])).size, 0);
});

test("the CAU CDN's cached 206 reports the full size, never the body length", () => {
  const url = "https://cau-cms-object.cdn.gov-ntruss.com/assets/screen.mp4?token=sample";
  const headers = [["Content-Type", "video/mp4"], ["Content-Length", "625389948"],
    ["Content-Range", "bytes 3145728-628535675/628535676"], ["Accept-Ranges", "bytes"]];
  const details = { ...request(url, headers), fromCache: true };
  assert.ok(isMediaHost(url));
  assert.ok(!isMediaHost("https://another.cdn.gov-ntruss.com/asset.mp4"));
  assert.ok(!isMediaHost("https://cau-cms-object.cdn.gov-ntruss.com.example.org/asset.mp4"));
  assert.equal(readMedia(details).name, "screen.mp4");
  assert.equal(readMedia(details).size, 628535676);
  assert.deepEqual(filterReasons(readMedia(details), defaults), []);
  assert.equal(readMedia(request(url, headers.filter(([name]) => name !== "Content-Range"))).size, 0);
  assert.equal(inspectMedia({ ...details, statusCode: 403 }).reason, "http");
  assert.equal(diagnosticName("screen.mp4?token=sample"), "screen.mp4");
  assert.equal(diagnosticName("screen.mp4%3Ftoken%3Dsample"), "screen.mp4");
  assert.equal(diagnosticName("eyJsample.HeaderSample.PayloadSample.mp4"), "[가림].mp4");
});

test("named loaders remain candidates and non-video or restricted responses are ignored", () => {
  for (const name of ["PRELOADER.MP4", "%70reloader.mp4", "loading-screen.mp4"]) {
    assert.ok(readMedia(request(`https://example.edu/${name}?a=1`)).loading);
  }
  for (const name of ["playlist.m3u8", "video.webm"]) {
    assert.equal(readMedia(request(`https://example.edu/${name}?a=1`)), null);
  }
  assert.equal(readMedia(request("https://example.edu/screen.mp4", [["Content-Type", "text/html"]], 200)), null);
  assert.equal(readMedia(request("https://example.edu/watch", [["Content-Type", "video/mp4"]], 403)), null);
  assert.equal(readMedia(request("http://example.edu/video.mp4")), null);
  assert.equal(readMedia(request("https://example.edu/watch", [["Content-Type", "video/mp4"], ["Content-Length", "100"]], 200)).size, 100);
  assert.equal(readMedia(request("https://example.edu/video", [["Content-Type", "application/octet-stream"],
    ["Content-Disposition", "attachment; filename*=UTF-8''Lecture%20One.mp4"]], 200)).name, "Lecture One.mp4");
});

test("CAU page scope, optional media origin, and in-page navigation keys", () => {
  assert.ok(isSite("https://eclass3.cau.ac.kr/courses/1"));
  assert.ok(!isSite("https://eclass3.cau.ac.kr.evil.example/courses/1"));
  assert.ok(!isSite("https://eclass3.cau.ac.kr:1234/courses/1"));
  assert.ok(!isSite("https://name@eclass3.cau.ac.kr/"));
  assert.ok(isMediaHost("https://media.example.edu/video", ["media.example.edu"]));
  assert.ok(!isMediaHost("https://sub.media.example.edu/video", ["media.example.edu"]));
  assert.equal(pageKey("https://ocs.cau.ac.kr/view#player"), "https://ocs.cau.ac.kr/view");
  assert.equal(pageKey("https://ocs.cau.ac.kr/view#/another"), "https://ocs.cau.ac.kr/view#/another");
});

test("iframe metadata can supply a title while the page provides subject, week and duration", () => {
  const info = lectureInfo({ metadata: { 0: { title: "수업 개요", course: "자동제어", score: 70 },
    3: { title: "EM_CH0_00_INTRO", score: 100, week: "2주차", duration: 63 } } }, 3);
  assert.deepEqual(info, { title: "EM_CH0_00_INTRO", course: "자동제어", week: "2주차", duration: 63 });
  assert.equal(courseLabel("에너지변환공학 03분반", true), "에너지변환공학");
  assert.equal(courseLabel("에너지변환공학 (제 03분반)", true), "에너지변환공학");
  assert.equal(courseLabel("에너지변환공학 03분반", false), "에너지변환공학 03분반");
});

test("duration and size thresholds are inclusive and independent of unknown metadata", () => {
  const reasons = (duration, size, kind = "unknown", settings = defaults) => filterReasons({ duration, size, kind }, settings);
  assert.deepEqual(reasons(5, 1200000), ["duration"]);
  assert.deepEqual(reasons(20, 1000000), ["size"]);
  assert.deepEqual(reasons(5, 1000000), ["duration", "size"]);
  assert.deepEqual(reasons(5.01, 1000001), []);
  assert.deepEqual(reasons(0, 0), []);
  assert.deepEqual(reasons(0, 671950), ["size"]);
  assert.deepEqual(reasons(3.4, 0), ["duration"]);
  assert.deepEqual(reasons(0, 0, "loading"), ["loading"]);
  assert.deepEqual(reasons(3.4, 671950, "loading", { ...defaults, filterVideos: false }), []);
  assert.deepEqual(reasons(11, 4000000, "unknown", { ...defaults, minimumSeconds: 10, minimumMegabytes: 5 }), ["size"]);
});

test("recommendation uses measured duration, respects filtering, and leaves ties unselected", () => {
  const loading = rankCandidate({ loading: true, duration: 3, screen: true }, 63);
  const unidentified = rankCandidate({ screen: true }, 63);
  const smallLecture = { ...rankCandidate({ duration: 4 }, 4), size: 800000, duration: 4 };
  const screen = rankCandidate({ duration: 63, screen: true }, 63);
  assert.equal(loading.kind, "loading");
  assert.equal(unidentified.kind, "unknown");
  assert.equal(smallLecture.kind, "lecture");
  assert.equal(recommend([{ ...smallLecture, reasons: filterReasons(smallLecture, defaults) }]), null);
  assert.equal(recommend([smallLecture]), smallLecture);
  assert.equal(recommend([screen, { ...screen }]), null);
  assert.equal(recommend([{ ...screen, blocked: true }, loading]), null);
  assert.equal(recommend([screen, unidentified, loading]), screen);
});

test("default folder migrates and explicit paths and valid settings are preserved", () => {
  assert.equal(normalizeSettings().folderMode, "default");
  assert.equal(normalizeSettings({ folder: "%USERPROFILE%\\Downloads\\E-Class\\" }).folder, "");
  assert.equal(normalizeSettings({ folderMode: "default", folder: "C:\\Old\\Downloads\\E-Class" }).folder, "");
  assert.equal(normalizeSettings({ folder: "C:\\Users\\test\\Downloads\\E-Class" }).folderMode, "custom");
  assert.equal(normalizeSettings({ folder: "D:\\강의" }).folder, "D:\\강의");
  assert.equal(normalizeSettings({ minimumSeconds: 10, minimumMegabytes: 5, maxConcurrent: 2 }).maxConcurrent, 2);
  assert.equal(normalizeSettings({ minimumSeconds: -5, maxConcurrent: 99 }).minimumSeconds, 5);
  assert.equal(normalizeSettings({ minimumMegabytes: -1, maxConcurrent: 99 }).maxConcurrent, 4);
});
