import assert from "node:assert/strict";
import test from "node:test";
import { isMediaHost, isSite, lectureInfo, pageKey, readMedia, selectMedia } from "../extension/model.js";

const request = (url, headers = [], statusCode = 206) => ({
  url, method: "GET", statusCode, frameId: 3, documentId: "frame", timeStamp: 10,
  responseHeaders: headers.map(([name, value]) => ({ name, value })),
});

test("MP4 detection prefers screen and reads complete size from range headers", () => {
  const media = readMedia(request("https://media.cau.ac.kr/lecture/screen.mp4?sign=one", [
    ["CONTENT-TYPE", "video/mp4; charset=binary"], ["Content-Length", "100"], ["Content-Range", "bytes 100-199/1000"],
  ]));
  assert.equal(media.size, 1000);
  assert.equal(selectMedia({ media: { 3: media, 4: { rank: 1, time: 15 } } }), media);
  assert.equal(readMedia(request("https://media.cau.ac.kr/lecture/screen.mp4", [["Content-Length", "100"]])).size, 0);
});

test("preloader and non-video responses are ignored", () => {
  for (const name of ["PRELOADER.MP4", "%70reloader.mp4", "playlist.m3u8", "video.webm"]) {
    assert.equal(readMedia(request(`https://example.edu/${name}?a=1`)), null);
  }
  assert.equal(readMedia(request("https://example.edu/screen.mp4", [["Content-Type", "text/html"]], 200)), null);
  assert.equal(readMedia(request("https://example.edu/watch", [["Content-Type", "video/mp4"]], 403)), null);
  assert.equal(readMedia(request("http://example.edu/video.mp4")), null);
  assert.equal(readMedia(request("https://example.edu/watch", [["Content-Type", "video/mp4"], ["Content-Length", "100"]], 200)).size, 100);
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

test("iframe metadata can supply the lecture title and download restriction", () => {
  const info = lectureInfo({ metadata: { 0: { title: "수업 개요", course: "자동제어", score: 70 },
    3: { title: "EM_CH0_00_INTRO", score: 100, blocked: true } } }, { frameId: 3 });
  assert.deepEqual(info, { title: "EM_CH0_00_INTRO", course: "자동제어", blocked: true });
});
