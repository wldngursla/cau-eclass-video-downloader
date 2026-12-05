export const defaults = { folder: "", courseFolders: true, inlineButton: false, mediaHosts: [] };
export const defaultFolder = "%USERPROFILE%\\Downloads\\E-Class";
const siteHosts = new Set(["eclass.cau.ac.kr", "eclass2.cau.ac.kr", "eclass3.cau.ac.kr", "ocs.cau.ac.kr"]);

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

export function isMediaHost(value, hosts) {
  const url = secureUrl(value);
  return Boolean(url && (url.hostname.endsWith(".cau.ac.kr") || hosts.includes(url.hostname)));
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

export function readMedia(details) {
  if (details.method !== "GET" || ![200, 206].includes(details.statusCode)) return null;
  const url = secureUrl(details.url);
  if (!url || url.href.length > 12000) return null;
  let name = url.pathname.split("/").pop().toLowerCase();
  try { name = decodeURIComponent(name); } catch { return null; }
  if (name === "preloader.mp4") return null;
  const headers = Object.fromEntries((details.responseHeaders ?? []).map(({ name, value }) => [name.toLowerCase(), value]));
  const type = headers["content-type"]?.split(";")[0].trim().toLowerCase();
  if (!["video/mp4", "application/mp4"].includes(type) &&
      !(name.endsWith(".mp4") && (!type || type === "application/octet-stream" || type === "binary/octet-stream"))) return null;
  const range = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(headers["content-range"] ?? "");
  const size = details.statusCode === 206 ? bytes(range?.[3]) : (headers["content-encoding"] ? 0 : bytes(headers["content-length"]));
  url.hash = "";
  return { url: url.href, size, rank: name === "screen.mp4" ? 2 : 1, frameId: details.frameId,
    documentId: details.documentId, time: details.timeStamp };
}

export function selectMedia(state) {
  return Object.values(state.media).sort((a, b) => b.rank - a.rank || b.time - a.time)[0];
}

export function lectureInfo(state, media) {
  const top = state.metadata[0] ?? {};
  const frame = state.metadata[media?.frameId] ?? {};
  const frames = Object.values(state.metadata).filter(item => item !== top && item !== frame);
  const titles = [top, frame, ...frames].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  return {
    title: titles.find(item => item.title)?.title ?? "",
    course: top.course || frame.course || frames.find(item => item.course)?.course || "",
    blocked: Boolean(frame.blocked || top.blocked),
  };
}
