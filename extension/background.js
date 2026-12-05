import { courseLabel, defaultMediaHosts, diagnosticName, filterReasons, framePage, inspectMedia, isMediaHost, isSite,
  lectureInfo, normalizeSettings, pageKey, rankCandidate, readMedia, recommend, secureUrl } from "./model.js";

const HOST = "com.cau.eclass_downloader";
const tabStorage = id => `tab:${id}`;
const recent = new Map();
const transfers = new Map();
const requests = new Map();
let queue = Promise.resolve();

// Navigation and network events share tab state even after the worker sleeps.
function ordered(work) {
  const result = queue.then(work);
  queue = result.catch(() => {});
  return result;
}

function event(work) {
  ordered(work).catch(() => {});
}

async function settings() {
  return normalizeSettings((await chrome.storage.local.get("settings")).settings);
}

chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "update") event(async () => chrome.storage.local.set({ settings: await settings() }));
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.settings?.oldValue?.debug || changes.settings.newValue?.debug) return;
  event(async () => {
    const states = await chrome.storage.session.get(null);
    const updated = Object.fromEntries(Object.entries(states).filter(([key, value]) => key.startsWith("tab:") && value.diagnostics?.length)
      .map(([key, value]) => [key, { ...value, diagnostics: [] }]));
    if (Object.keys(updated).length) await chrome.storage.session.set(updated);
  });
});

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab;
}

async function frameInfo(tabId, frameId) {
  return chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => null);
}

async function getState(tab) {
  if (!isSite(tab?.url) || (tab.pendingUrl && pageKey(tab.pendingUrl) !== pageKey(tab.url))) return null;
  const root = await frameInfo(tab.id, 0);
  if (!root || root.errorOccurred || pageKey(root.url) !== pageKey(tab.url)) return null;
  const key = tabStorage(tab.id);
  const state = (await chrome.storage.session.get(key))[key];
  if (state?.scope && state.documentId === root.documentId && state.page === pageKey(root.url)) return state;
  const fresh = emptyState(root, state?.scope && state.documentId === root.documentId ? state : null);
  await saveState(tab.id, fresh);
  return fresh;
}

function emptyState(root, previous) {
  if (previous) {
    previous.retired = {};
    retireMedia(previous, () => true);
  }
  return { scope: crypto.randomUUID(), documentId: root.documentId, page: pageKey(root.url), manual: null,
    fallbackTitle: `강의 영상 ${new Date().toLocaleString("sv-SE").replaceAll(":", "-")}`,
    metadata: {}, media: {}, parents: {}, changed: {}, retired: previous?.retired ?? {}, denied: {}, diagnostics: [] };
}

const saveState = (id, state) => chrome.storage.session.set({ [tabStorage(id)]: state });

function removeSources(state, matches, retire = false) {
  for (const candidate of Object.values(state.media)) {
    for (const source of Object.values(candidate.sources)) {
      if (!matches(source)) continue;
      if (retire && !candidate.loading) {
        const previous = state.retired[source.frameId];
        const urls = previous?.documentId === source.documentId ? previous.urls : [];
        state.retired[source.frameId] = { documentId: source.documentId,
          urls: [...new Set([...urls, candidate.url, source.alias].filter(Boolean))] };
      }
      delete candidate.sources[source.frameId];
    }
    if (!Object.keys(candidate.sources).length) delete state.media[candidate.ticket];
  }
}

function retireMedia(state, matches) {
  removeSources(state, matches, true);
  if (!state.media[state.manual]) state.manual = null;
}

function removeFrame(state, frameId, documentId, retire) {
  const children = Object.keys(state.parents).filter(key => state.parents[key] === frameId);
  for (const key of children) removeFrame(state, Number(key), null, retire);
  removeSources(state, source => source.frameId === frameId && source.documentId !== documentId, retire);
  if (state.metadata[frameId]?.documentId !== documentId || !documentId) delete state.metadata[frameId];
  delete state.changed[frameId];
  if (!retire) delete state.retired[frameId];
  delete state.parents[frameId];
}

chrome.tabs.onRemoved.addListener(id => event(() => chrome.storage.session.remove(tabStorage(id))));
chrome.webNavigation.onTabReplaced.addListener(({ replacedTabId }) => event(() => chrome.storage.session.remove(tabStorage(replacedTabId))));

function navigate(details, inDocument = false) {
  event(async () => {
    const key = tabStorage(details.tabId);
    const live = await frameInfo(details.tabId, details.frameId);
    if (!live || live.documentId !== details.documentId) return;
    const state = (await chrome.storage.session.get(key))[key];
    if (!state?.scope) return;
    if (details.frameId === 0) {
      if (state.documentId !== details.documentId) {
        await chrome.storage.session.remove(key);
      } else if (state.page !== pageKey(live.url)) {
        const fresh = emptyState(live, state);
        fresh.changed[0] = details.timeStamp;
        await saveState(details.tabId, fresh);
      }
      return;
    }
    const sources = Object.values(state.media).map(item => item.sources[details.frameId]);
    if (inDocument && ![...sources, state.metadata[details.frameId]]
      .some(item => item && item.framePage !== framePage(live.url))) return;
    removeFrame(state, details.frameId, inDocument ? null : details.documentId, inDocument);
    state.parents[details.frameId] = details.parentFrameId;
    if (inDocument) state.changed[details.frameId] = details.timeStamp;
    if (!state.media[state.manual]) state.manual = null;
    await saveState(details.tabId, state);
  });
}

chrome.webNavigation.onCommitted.addListener(details => navigate(details));
chrome.webNavigation.onHistoryStateUpdated.addListener(details => navigate(details, true));
chrome.webNavigation.onReferenceFragmentUpdated.addListener(details => navigate(details, true));

const mediaFilter = { urls: ["https://*/*"], types: ["media", "xmlhttprequest", "other"] };
chrome.webRequest.onBeforeRequest.addListener(details => {
  if (details.tabId < 0 || details.method !== "GET" || (details.documentLifecycle && details.documentLifecycle !== "active")) return;
  if (requests.has(details.requestId)) return; // Keep the original tab and time across redirects.
  const documentId = details.documentId || frameInfo(details.tabId, details.frameId).then(frame => frame?.documentId);
  requests.set(details.requestId, { time: details.timeStamp, url: details.url, frameId: details.frameId, documentId,
    active: activeTab().then(tab => tab?.id).catch(() => null) });
  if (requests.size > 1024) requests.delete(requests.keys().next().value);
}, mediaFilter);

function logDetection(state, config, media, outcome, fields = {}) {
  if (!config.debug) return false;
  const item = { host: media.host, name: diagnosticName(media.name), type: /^[\w.+-]+\/[\w.+-]+$/.test(media.type) ? media.type : "",
    size: media.size || 0, outcome, ...fields };
  const key = JSON.stringify(item);
  const items = (state.diagnostics ?? []).filter(row => JSON.stringify(row) !== key);
  state.diagnostics = [item, ...items].slice(0, 32);
  return true;
}

function retiredMedia(state, source, url) {
  const retired = state.retired[source.frameId];
  return retired?.documentId === source.documentId && retired.urls.some(item => item === url || item === source.alias);
}

function addMedia(state, media, source, fromResponse) {
  const { url, name, size, loading, screen, time } = media;
  const previous = Object.values(state.media).find(item => item.url === url || (source.alias &&
    (((!item.fromResponse && item.url === source.alias) || item.sources[source.frameId]?.alias === source.alias) &&
      item.loading === loading && item.name.toLowerCase() === name.toLowerCase() && (!size || !item.size || item.size === size))));
  if (previous?.fromResponse && !fromResponse) return { ticket: previous.ticket, changed: false };
  const old = previous?.sources[source.frameId];
  if (previous?.url === url && (previous.size === size || !size) && old?.documentId === source.documentId &&
      old.framePage === source.framePage && old.alias === source.alias && Boolean(previous.fromResponse) === fromResponse) {
    return { ticket: previous.ticket, changed: false };
  }
  const ticket = previous?.ticket ?? crypto.randomUUID();
  state.media[ticket] = { ticket, url, name, size: size || previous?.size || 0, loading, screen, fromResponse,
    time: previous?.time ?? time, sources: { ...previous?.sources, [source.frameId]: source } };
  return { ticket, changed: true };
}

function watchResponse(details, failed = false) {
  if (details.tabId < 0 || details.method !== "GET") return;
  const request = requests.get(details.requestId);
  if (failed && requests.delete(details.requestId) && request.responded) return;
  const inspected = inspectMedia(details);
  if (!inspected.relevant) return;
  if (request) request.responded = true;
  const activeAtResponse = request ? null : activeTab().catch(() => null);
  event(async () => {
    const activeId = request ? await request.active : (await activeAtResponse)?.id;
    if (activeId !== details.tabId) return;
    const config = await settings();
    const tab = await chrome.tabs.get(details.tabId).catch(() => null);
    const state = await getState(tab);
    if (!state) return;
    const fields = { network: true, status: details.statusCode || 0, cached: details.fromCache ?? null, permission: "granted" };
    const reject = async outcome => {
      if (logDetection(state, config, inspected, outcome, fields)) await saveState(tab.id, state);
    };
    if (!isMediaHost(details.url, config.mediaHosts)) return reject("host");
    const frame = await frameInfo(tab.id, details.frameId);
    const observed = details.documentId || (request?.frameId === details.frameId ? await request.documentId : null);
    if (!observed || frame?.documentId !== observed || (details.documentLifecycle && details.documentLifecycle !== "active") ||
        (frame.documentLifecycle && frame.documentLifecycle !== "active") || !framePage(frame.url)) return reject("frame");
    const page = framePage(frame.url);
    const initiator = details.initiator;
    const frameUrl = page.startsWith("about:") ? (await frameInfo(tab.id, frame.parentFrameId))?.url : frame.url;
    if (!isMediaHost(frameUrl, config.mediaHosts) ||
        (initiator && !(initiator === "null" && page.startsWith("about:")) && !isMediaHost(initiator, config.mediaHosts))) return reject("origin");
    // A 206 that started before a same-document route change can arrive after it.
    const cutoff = Math.max(state.changed[0] || 0, state.changed[details.frameId] || 0);
    if (cutoff && (!request || request.time < cutoff)) return reject("navigation");
    const aliasUrl = isMediaHost(request?.url, config.mediaHosts) ? new URL(request.url) : null;
    if (aliasUrl) aliasUrl.hash = "";
    const alias = aliasUrl?.href !== inspected.url ? aliasUrl?.href : undefined;
    const source = { frameId: details.frameId, documentId: observed, framePage: page, alias };
    if (retiredMedia(state, source, inspected.url)) return reject("navigation");
    const media = failed ? null : readMedia(details, inspected);
    state.denied ??= {};
    if (!media) {
      if ([401, 403].includes(details.statusCode)) {
        state.denied[inspected.url] = true;
        if (alias) state.denied[alias] = true;
        await saveState(tab.id, state);
      }
      return reject(failed ? "network" : inspected.reason);
    }
    const wasDenied = state.denied[media.url] || (alias && state.denied[alias]);
    delete state.denied[media.url];
    if (alias) delete state.denied[alias];
    state.parents[details.frameId] = frame.parentFrameId;
    const { ticket, changed } = addMedia(state, media, source, true);
    const logged = logDetection(state, config, inspected, "registered", { ...fields, ticket });
    if (changed || wasDenied || logged) await saveState(tab.id, state);
  });
}

chrome.webRequest.onResponseStarted.addListener(details => watchResponse(details), mediaFilter, ["responseHeaders"]);
chrome.webRequest.onCompleted.addListener(details => requests.delete(details.requestId), mediaFilter);
chrome.webRequest.onErrorOccurred.addListener(details => watchResponse(details, true), mediaFilter);

function metadata(value, frame) {
  const clean = text => typeof text === "string" ? text.trim().slice(0, 240) : "";
  const positive = number => Number.isFinite(number) && number > 0 ? number : 0;
  const videos = {};
  for (const video of value?.videos ?? []) {
    const url = secureUrl(video.url)?.href;
    if (url && url.length <= 12000) videos[url] = { duration: positive(video.duration), width: positive(video.width),
      height: positive(video.height), loaded: video.loaded === true, blocked: video.blocked === true };
  }
  return { title: clean(value?.title), course: clean(value?.course), blocked: value?.blocked === true,
    week: /^(?:[1-9]\d{0,2})주차$/.test(value?.week) ? value.week : "", duration: positive(value?.duration), videos,
    score: Math.min(110, Math.max(0, Number(value?.score) || 0)), documentId: frame.documentId, framePage: framePage(frame.url) };
}

function readFrameMetadata(tabId, documentId) {
  return chrome.tabs.sendMessage(tabId, { type: "readMetadata" }, { documentId }).catch(() => null);
}

function originPermission(host) {
  return chrome.permissions.contains({ origins: [`https://${host}/*`] }).catch(() => false);
}

async function recordPlayerMedia(state, config, frame, item) {
  let changed = false;
  for (const [url, video] of Object.entries(item.videos)) {
    const inspected = inspectMedia({ url });
    if (!inspected.mp4Name || (!video.loaded && !config.debug)) continue;
    const source = { frameId: frame.frameId, documentId: frame.documentId, framePage: item.framePage };
    if (Object.values(state.media).some(candidate => candidate.url === url || candidate.sources[frame.frameId]?.alias === url) ||
        retiredMedia(state, source, url)) continue;
    const granted = await originPermission(inspected.host);
    const fields = { network: false, status: 0, cached: null, duration: video.duration, permission: granted ? "granted" : "withheld" };
    const reason = !isMediaHost(url, config.mediaHosts) ? "host" : !granted ? "permission" :
      state.denied?.[url] ? "http" : !video.loaded ? "metadata" : "";
    if (reason) {
      if (logDetection(state, config, inspected, reason, fields)) changed = true;
      continue;
    }
    const candidate = addMedia(state, { ...inspected, time: Date.now() }, source, false);
    state.parents[frame.frameId] = frame.parentFrameId;
    logDetection(state, config, inspected, "registered", { ...fields, ticket: candidate.ticket });
    changed ||= candidate.changed;
  }
  return changed;
}

async function storeMetadata(sender, value) {
  const tab = await chrome.tabs.get(sender.tab.id).catch(() => null);
  const state = await getState(tab);
  if (!state) return;
  const frame = await frameInfo(tab.id, sender.frameId);
  if (!frame || frame.documentId !== sender.documentId || framePage(frame.url) !== framePage(sender.url)) return;
  const item = metadata(value, frame);
  mergeMetadata(state, sender.frameId, item);
  state.parents[sender.frameId] = frame.parentFrameId;
  if (Object.keys(item.videos).length && (await activeTab())?.id === tab.id) {
    await recordPlayerMedia(state, await settings(), { ...frame, frameId: sender.frameId }, item);
  }
  await saveState(tab.id, state);
}

function mergeMetadata(state, frameId, next) {
  const previous = state.metadata[frameId];
  const sameDocument = previous?.documentId === next.documentId && previous.framePage === next.framePage;
  const changed = sameDocument && ((previous.title && next.title && previous.title !== next.title && previous.score >= 70 && previous.score === next.score) ||
    (previous.week && next.week && previous.week !== next.week) || (previous.course && next.course && previous.course !== next.course));
  if (changed) {
    retireMedia(state, source => frameId === 0 || source.frameId === frameId);
    state.changed[frameId] = Date.now();
    if (frameId === 0) state.scope = crypto.randomUUID();
  } else if (sameDocument) {
    const videos = { ...previous.videos };
    for (const [url, video] of Object.entries(next.videos)) {
      const old = videos[url];
      videos[url] = { duration: video.duration || old?.duration || 0, width: video.width || old?.width || 0,
        height: video.height || old?.height || 0, loaded: video.loaded, blocked: video.blocked || old?.blocked || false };
    }
    state.metadata[frameId] = { ...next, videos };
    return;
  }
  state.metadata[frameId] = next;
}

function candidateDetails(state, candidate, config) {
  const top = state.metadata[0];
  const sources = Object.values(candidate.sources).map(source => {
    const frame = state.metadata[source.frameId];
    const videos = [frame?.videos?.[candidate.url], frame?.videos?.[source.alias], top?.videos?.[candidate.url], top?.videos?.[source.alias]];
    const measured = videos.find(video => video?.duration) ?? videos.find(video => video?.width);
    return { ...source, measured, blocked: Boolean(top?.blocked || frame?.blocked || state.denied?.[candidate.url] ||
      state.denied?.[source.alias] || videos.some(video => video?.blocked)) };
  });
  const source = sources.find(item => item.measured?.duration) ?? sources.find(item => item.measured?.width) ?? sources[0];
  const info = lectureInfo(state, source.frameId);
  const item = { ...candidate, info, source, duration: source.measured?.duration || 0, width: source.measured?.width || 0,
    height: source.measured?.height || 0, blocked: sources.some(item => item.blocked) ||
      Object.values(state.metadata).some(frame => frame.videos?.[candidate.url]?.blocked),
    running: [...transfers.values()].some(job => job.url === candidate.url) };
  const classified = { ...item, ...rankCandidate(item, info.duration) };
  return { ...classified, reasons: filterReasons(classified, config) };
}

async function current(context = {}, refresh = false) {
  const tab = await activeTab();
  const config = await settings();
  const result = { tab, config, supported: isSite(tab?.url) };
  if (!result.supported || (context.tab && context.tab.id !== tab.id)) return result;
  const state = await getState(tab);
  if (!state || (context.documentId && (context.frameId !== 0 || context.documentId !== state.documentId))) return result;
  const liveFrames = new Map((await chrome.webNavigation.getAllFrames({ tabId: tab.id }) ?? []).map(frame => [frame.frameId, frame]));
  if (liveFrames.get(0)?.documentId !== state.documentId || pageKey(liveFrames.get(0)?.url) !== state.page) return result;
  const live = (id, item) => {
    const frame = liveFrames.get(id);
    return frame?.documentId === item.documentId && framePage(frame.url) === item.framePage;
  };
  for (const candidate of Object.values(state.media)) {
    if (!isMediaHost(candidate.url, config.mediaHosts)) { delete state.media[candidate.ticket]; continue; }
    for (const source of Object.values(candidate.sources)) {
      if (!live(source.frameId, source)) delete candidate.sources[source.frameId];
    }
    if (!Object.keys(candidate.sources).length) delete state.media[candidate.ticket];
  }
  for (const [id, item] of Object.entries(state.metadata)) if (!live(Number(id), item)) delete state.metadata[id];
  const frames = new Set([0]);
  for (const item of Object.values(state.media)) for (const id of Object.keys(item.sources)) frames.add(Number(id));
  const readings = await Promise.all([...frames].filter(id => refresh || !state.metadata[id]).map(async id => {
    const frame = liveFrames.get(id);
    const value = frame && await readFrameMetadata(tab.id, frame.documentId);
    return [id, frame, value];
  }));
  for (const [id, frame, value] of readings) {
    if (!value) continue;
    const item = metadata(value, frame);
    mergeMetadata(state, id, item);
    await recordPlayerMedia(state, config, { ...frame, frameId: id }, item);
  }
  if (readings.some(([, , value]) => value)) await saveState(tab.id, state);
  const candidates = Object.values(state.media).map(item => candidateDetails(state, item, config)).sort((a, b) => a.time - b.time);
  const recommended = config.autoRecommend ? recommend(candidates) : null;
  const selected = state.manual ? candidates.find(item => item.ticket === state.manual) : recommended;
  const info = selected?.info ?? lectureInfo(state);
  return { ...result, ...info, course: courseLabel(info.course, config.stripSection), state, candidates, recommended, selected };
}

function localRequest(message) {
  return chrome.runtime.sendNativeMessage(HOST, message).catch(() => ({
    ok: false, error: "로컬 프로그램에 연결할 수 없습니다. Install.ps1 실행 후 Chrome에서 다시 시도하세요."
  }));
}

async function pathPreview(target) {
  const reply = await localRequest({ type: "preview", ...target });
  if (reply?.protocol === 2) return reply;
  return { ok: false, error: reply?.error === "지원하지 않는 요청입니다."
    ? "Install.ps1을 다시 실행해 로컬 프로그램을 업데이트하세요." : reply?.error || "저장 경로를 확인할 수 없습니다." };
}

function destination(view) {
  const { config, selected, state, title, course, week } = view;
  const useOriginal = selected && ["loading", "loadingGuess"].includes(selected.kind) && /\.mp4$/i.test(selected.name);
  return { folder: config.folder, course: course || "", week: week || "", courseFolders: config.courseFolders,
    weekFolders: config.weekFolders, duplicates: config.duplicates,
    title: selected ? (useOriginal ? selected.name : title || state?.fallbackTitle) : "" };
}

async function visibleJobs() {
  const { history = [] } = await chrome.storage.session.get("history");
  return [...recent.values(), ...history].slice(0, 12);
}

function snapshot(view, jobs) {
  const { supported, config, title, course, week, duration, state, selected, recommended, candidates = [] } = view;
  const target = destination(view);
  const debug = config.debug ? (state?.diagnostics ?? []).map(({ ticket, ...row }) => {
    const candidate = candidates.find(item => item.ticket === ticket);
    return { ...row, size: row.size || candidate?.size || 0, duration: candidate?.duration || row.duration || 0,
      filters: candidate?.reasons ?? null, blocked: candidate?.blocked ?? null };
  }) : null;
  return { supported, title, course, week, duration, jobs, scope: state?.scope, selected: selected?.ticket, recommended: recommended?.ticket,
    debug,
    filteredDefault: config.showFiltered, policy: { enabled: config.filterVideos, seconds: config.minimumSeconds,
      megabytes: config.minimumMegabytes, excludeLoading: config.excludeLoading },
    destination: supported && state ? JSON.stringify(target) : "",
    candidates: candidates.map(({ ticket, name, size, duration, width, height, kind, reasons, blocked, running }) =>
      ({ ticket, name, size, duration, width, height, kind, reasons, blocked, running })) };
}

async function end(job, result) {
  if (!transfers.has(job.id)) return;
  transfers.delete(job.id);
  const item = { ...recent.get(job.id), ...result };
  recent.delete(job.id);
  job.port?.disconnect();
  const { history = [] } = await chrome.storage.session.get("history");
  await chrome.storage.session.set({ history: [item, ...history].slice(0, 12) });
}

async function start(context, ticket, approvedPath) {
  const view = await current(context, true);
  const { config, selected: media } = view;
  if (context.tab && !config.inlineButton) return { ok: false };
  if (!media || media.ticket !== ticket) return { ok: false, error: "현재 강의에서 다운로드할 영상을 선택하세요." };
  if (media.blocked) return { ok: false, error: "플레이어가 다운로드 제한을 표시하고 있습니다." };
  if (media.running) return { ok: false, error: "같은 영상을 이미 다운로드 중입니다." };
  if (transfers.size >= config.maxConcurrent) return { ok: false, error: `동시에 최대 ${config.maxConcurrent}개까지 다운로드할 수 있습니다.` };

  const target = destination(view);
  const preview = await pathPreview(target);
  if (!preview.ok) return preview;
  if (preview.collision && config.duplicates === "skip") return { ok: false, error: "같은 이름의 파일이 있어 다운로드를 건너뛰었습니다." };
  const duplicateApproved = !context.tab && approvedPath === preview.original;
  if (preview.collision && config.duplicates === "confirm" && !duplicateApproved) {
    return { ok: false, needsConfirmation: true, original: preview.original, file: preview.file };
  }
  const live = await current(context, true);
  if (live.state?.scope !== view.state.scope || live.selected?.ticket !== ticket || live.selected.blocked ||
      JSON.stringify(destination(live)) !== JSON.stringify(target)) {
    return { ok: false, error: "강의 또는 다운로드 상태가 바뀌었습니다. 선택한 영상을 확인하세요." };
  }
  const permittedHosts = [...new Set([...defaultMediaHosts, ...config.mediaHosts])];
  const grants = await Promise.all(permittedHosts.map(originPermission));
  const downloadHost = secureUrl(live.selected.url)?.hostname;
  if (!downloadHost || !(await originPermission(downloadHost))) {
    return { ok: false, error: "Chrome에서 이 영상 서버에 대한 접근 권한을 허용하세요." };
  }
  const source = live.selected.source;
  const [focused, root, frame] = await Promise.all([activeTab(), frameInfo(live.tab.id, 0), frameInfo(live.tab.id, source.frameId)]);
  if (focused?.id !== live.tab.id || root?.documentId !== live.state.documentId || pageKey(root.url) !== live.state.page ||
      frame?.documentId !== source.documentId || framePage(frame.url) !== source.framePage) {
    return { ok: false, error: "강의 탭이 바뀌었습니다. 현재 후보를 다시 확인하세요." };
  }

  const id = crypto.randomUUID();
  const port = chrome.runtime.connectNative(HOST);
  const job = { id, url: live.selected.url, port };
  transfers.set(id, job);
  recent.set(id, { id, title: target.title, course: target.course, status: "starting", bytes: 0, total: live.selected.size });
  port.onMessage.addListener(message => event(async () => {
    if (!transfers.has(id)) return;
    if (message.type === "progress") {
      const item = recent.get(id);
      recent.set(id, { ...item, ...message, status: item.status === "cancelling" ? item.status : "downloading" });
    } else if (message.type === "result") {
      await end(job, message);
    }
  }));
  port.onDisconnect.addListener(() => {
    const disconnected = chrome.runtime.lastError?.message;
    event(() => end(job, { status: "failed", error: disconnected && recent.get(id)?.status === "starting"
      ? "로컬 프로그램을 시작할 수 없습니다. Install.ps1 설치 상태를 확인하세요."
      : "로컬 프로그램과 연결이 끊겼습니다." }));
  });
  try {
    port.postMessage({ type: "download", ...target, url: live.selected.url, duplicateApproved,
      mediaHosts: permittedHosts.filter((_, index) => grants[index]), total: live.selected.size });
  } catch {
    await end(job, { status: "failed", error: "로컬 프로그램에 다운로드 요청을 전달하지 못했습니다." });
    return { ok: false, error: "로컬 프로그램 설치 상태를 확인하세요." };
  }
  return { ok: true };
}

async function handle(message, sender) {
  const internal = sender.url?.startsWith(chrome.runtime.getURL(""));
  const content = sender.tab && (isSite(sender.url) || (sender.url?.startsWith("about:") && isSite(sender.origin))) &&
    sender.documentLifecycle === "active";
  if (!internal && !content) return;
  switch (message.type) {
    case "metadata": if (content) return storeMetadata(sender, message.value); break;
    case "inlineState": {
      if (!content) break;
      const view = await current(sender);
      return { ready: Boolean(view.config.inlineButton && view.selected && !view.selected.blocked && !view.selected.running),
        ticket: view.selected?.ticket };
    }
    case "state": if (internal) return snapshot(await current({}, message.refresh === true), await visibleJobs()); break;
    case "choose": {
      if (!internal) break;
      const view = await current();
      const candidate = view.candidates?.find(item => item.ticket === message.ticket);
      if (!candidate || view.state.scope !== message.scope) return { ok: false, error: "현재 강의의 후보를 다시 확인하세요." };
      if (candidate.blocked) return { ok: false, error: "플레이어가 다운로드 제한을 표시하고 있습니다." };
      view.state.manual = candidate.ticket;
      await saveState(view.tab.id, view.state);
      return { ok: true };
    }
    case "preview": {
      if (!internal) break;
      const view = await current();
      if (!view.state || view.state.scope !== message.scope) return { ok: false, error: "현재 강의의 저장 경로를 다시 확인하세요." };
      return pathPreview(destination(view));
    }
    case "start": if (internal || sender.frameId === 0) return start(internal ? {} : sender, message.ticket, message.approvedPath); break;
    case "cancel": {
      if (!internal) break;
      const job = transfers.get(message.id);
      if (!job) return { ok: false, error: "다운로드가 이미 종료되었습니다." };
      try {
        job.port.postMessage({ type: "cancel" });
        recent.get(job.id).status = "cancelling";
        return { ok: true };
      } catch {
        return { ok: false, error: "취소 요청을 전달하지 못했습니다." };
      }
    }
    case "openFolder": {
      if (!internal) break;
      const view = await current();
      const target = view.state ? destination(view) : { folder: view.config.folder };
      const preview = await pathPreview({ ...target, title: "" });
      if (!preview.ok) return preview;
      return localRequest({ type: "openFolder", ...target });
    }
    case "ping": {
      if (!internal) break;
      const reply = await localRequest({ type: "ping" });
      return reply?.ok && reply.protocol !== 2 ? { ok: false, error: "Install.ps1을 다시 실행해 로컬 프로그램을 업데이트하세요." } : reply;
    }
    case "validateFolder": if (internal) return localRequest({ type: "validateFolder", folder: message.folder }); break;
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  ordered(() => handle(message, sender)).then(respond, () => respond({ ok: false, error: "요청을 처리하지 못했습니다." }));
  return true;
});
