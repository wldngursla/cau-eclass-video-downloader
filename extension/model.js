export const defaults = {
  folder: "", folderMode: "default", courseFolders: true, weekFolders: true, stripSection: true, duplicates: "confirm",
  filterVideos: true, minimumSeconds: 5, minimumMegabytes: 1, excludeLoading: true, showFiltered: false, autoRecommend: true,
  maxConcurrent: 4, inlineButton: false, mediaHosts: [], debug: false,
};
export const defaultFolder = "%USERPROFILE%\\Videos";
export const megabyte = 1_000_000;
const siteHosts = new Set(["eclass.cau.ac.kr", "eclass2.cau.ac.kr", "eclass3.cau.ac.kr", "ocs.cau.ac.kr"]);
export const defaultMediaHosts = ["cau-cms-object.cdn.gov-ntruss.com"];

export function validNumber(value, minimum, maximum) {
  return typeof value === "number" && Number.isFinite(value) && value >= minimum && value <= maximum;
}

export function normalizeSettings(stored = {}) {
  const folder = typeof stored.folder === "string" ? stored.folder.trim() : "";
  // The old options page saved explicitly entered paths as absolute paths.
  const legacyDefault = /^%USERPROFILE%[\\/]Downloads[\\/]E-Class[\\/]*$/i.test(folder);
  const custom = folder && stored.folderMode !== "default" && (stored.folderMode === "custom" || !legacyDefault);
  return { ...defaults, ...stored, folder: custom ? folder : "", folderMode: custom ? "custom" : "default",
    minimumSeconds: validNumber(stored.minimumSeconds, 0, 86400) ? stored.minimumSeconds : defaults.minimumSeconds,
    minimumMegabytes: validNumber(stored.minimumMegabytes, 0, 1000000) ? stored.minimumMegabytes : defaults.minimumMegabytes,
    maxConcurrent: Number.isInteger(stored.maxConcurrent) && validNumber(stored.maxConcurrent, 1, 4) ? stored.maxConcurrent : defaults.maxConcurrent,
    duplicates: ["confirm", "rename", "skip"].includes(stored.duplicates) ? stored.duplicates : defaults.duplicates,
  };
}

export function courseLabel(value, stripSection) {
  if (!stripSection) return value;
  return value.replace(/\s*(?:[-–·:]\s*)?(?:\(\s*(?:제\s*)?\d+\s*분반\s*\)|\[\s*(?:제\s*)?\d+\s*분반\s*\]|(?:제\s*)?\d+\s*분반)\s*$/, "").trim();
}

export function secureUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.port && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

export function isSite(value) {
  return siteHosts.has(secureUrl(value)?.hostname);
}

export function isDefaultMediaHost(host) {
  return Boolean(host && (host.endsWith(".cau.ac.kr") || defaultMediaHosts.includes(host)));
}

export function isMediaHost(value, hosts = []) {
  const url = secureUrl(value);
  return Boolean(url && (isDefaultMediaHost(url.hostname) || hosts.includes(url.hostname)));
}

export function pageKey(value) {
  const url = secureUrl(value);
  // Canvas uses route-like fragments in some views. Ignore ordinary scroll anchors.
  return url ? url.origin + url.pathname + url.search + (/^#(?:!|\/)/.test(url.hash) ? url.hash : "") : "";
}

export function framePage(value) {
  return pageKey(value) || (/^about:(?:blank|srcdoc)$/.test(value) ? value : "");
}

function bytes(value) {
  const size = Number(value);
  return Number.isSafeInteger(size) && size > 0 ? size : 0;
}

function filename(path, disposition = "") {
  const encoded = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i.exec(disposition)?.[1];
  const fallback = /(?:^|;)\s*filename\s*=\s*(?:"([^"]+)"|([^;]+))/i.exec(disposition);
  let name;
  try { if (encoded) name = decodeURIComponent(encoded.trim()); } catch { /* try the plain filename */ }
  if (!name) name = fallback?.[1] || fallback?.[2]?.trim() || (/\.mp4$/i.test(path) ? path : "");
  return name?.split(/[/\\]/).pop()?.trim().slice(0, 240) || "";
}

export function loadingName(name) {
  return /^(?:pre[-_ ]?load(?:er|ing)?|loading(?:[-_ ]?(?:screen|video|clip))?|buffering|spinner)(?:[-_. ]\d+)?\.mp4$/i.test(name);
}

export function inspectMedia(details) {
  const url = secureUrl(details.url);
  if (!url || url.href.length > 12000) return {};
  let path = url.pathname.split("/").pop();
  try { path = decodeURIComponent(path); } catch { /* keep the browser's encoded path */ }
  const headers = Object.fromEntries((details.responseHeaders ?? []).map(({ name, value }) => [name.toLowerCase(), value]));
  const name = filename(path, headers["content-disposition"]);
  const type = headers["content-type"]?.split(";")[0].trim().toLowerCase();
  const mp4Name = /\.mp4$/i.test(path) || /\.mp4$/i.test(name);
  const mediaType = ["video/mp4", "application/mp4"].includes(type);
  const mp4Type = mediaType || (mp4Name && (!type || type === "application/octet-stream" || type === "binary/octet-stream"));
  const range = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec((headers["content-range"] ?? "").trim());
  const rangeSize = range && Number(range[1]) <= Number(range[2]) && Number(range[2]) < Number(range[3]) ? bytes(range[3]) : 0;
  const encoding = headers["content-encoding"]?.trim().toLowerCase();
  const fullSize = !encoding || encoding === "identity" ? bytes(headers["content-length"]) : 0;
  const size = details.statusCode === 206 ? rangeSize : (details.statusCode === 200 ? fullSize : 0);
  url.hash = "";
  const reason = ![200, 206].includes(details.statusCode) ? "http" : (!mp4Type ? "notMp4" : "");
  return { url: url.href, host: url.hostname, name, size, type, reason, mp4Name, relevant: mp4Name || mediaType || details.type === "media",
    loading: loadingName(name) || loadingName(path), screen: /^screen\.mp4$/i.test(path) || /^screen\.mp4$/i.test(name) };
}

export function readMedia(details, inspected = inspectMedia(details)) {
  if (details.method !== "GET" || !inspected.url || inspected.reason) return null;
  const { url, name, size, loading, screen } = inspected;
  return { url, name: name || "원본 파일명 확인 불가", size, loading, screen, time: details.timeStamp };
}

export function diagnosticName(name = "") {
  const clean = name.split(/[?#;]|%(?:3f|23|3b)/i, 1)[0].replace(/[\u0000-\u001f\u007f]/g, "").trim();
  // A signed URL can also put an opaque credential in a filename segment.
  return clean.replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+|[a-z\d_-]{32,}/gi, "[가림]").slice(0, 120);
}

export function rankCandidate(candidate, lectureDuration) {
  const { loading, duration, screen } = candidate;
  if (loading) return { kind: "loading", score: 0 };
  if (!duration) return { kind: "unknown", score: 0 };
  if (lectureDuration) {
    const difference = Math.abs(duration - lectureDuration);
    if (difference <= Math.min(15, Math.max(1, lectureDuration * 0.025))) {
      return { kind: "lecture", score: 200 + (screen ? 5 : 0) - Math.min(4, difference) };
    }
    if (duration <= 8 && lectureDuration >= 30) return { kind: "loadingGuess", score: 0 };
    return { kind: "unknown", score: 0 };
  }
  return duration >= 30 ? { kind: "lecture", score: screen ? 110 : 100 } : { kind: "unknown", score: 0 };
}

export function recommend(candidates) {
  const ranked = candidates.filter(item => !item.blocked && !item.reasons?.length && item.score > 0).sort((a, b) => b.score - a.score);
  return ranked[0]?.score > (ranked[1]?.score ?? 0) ? ranked[0] : null;
}

export function filterReasons(candidate, settings) {
  if (!settings.filterVideos) return [];
  const reasons = [];
  if (settings.excludeLoading && ["loading", "loadingGuess"].includes(candidate.kind)) reasons.push("loading");
  if (candidate.duration > 0 && candidate.duration <= settings.minimumSeconds) reasons.push("duration");
  if (candidate.size > 0 && candidate.size <= settings.minimumMegabytes * megabyte) reasons.push("size");
  return reasons;
}

export function lectureInfo(state, frameId = 0) {
  const top = state.metadata[0] ?? {};
  const frame = state.metadata[frameId] ?? {};
  const frames = Object.values(state.metadata).filter(item => item !== top && item !== frame);
  const titles = [top, frame, ...frames].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  return {
    title: titles.find(item => item.title)?.title ?? "",
    course: top.course || frame.course || frames.find(item => item.course)?.course || "",
    week: top.week || frame.week || frames.find(item => item.week)?.week || "",
    duration: top.duration || frame.duration || frames.find(item => item.duration)?.duration || 0,
  };
}
