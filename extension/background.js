import { defaults, framePage, isMediaHost, isSite, lectureInfo, pageKey, readMedia, selectMedia } from "./model.js";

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
  return { ...defaults, ...(await chrome.storage.local.get("settings")).settings };
}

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
  if (state?.documentId === root.documentId && state.page === pageKey(root.url)) return state;
  return emptyState(root, state?.documentId === root.documentId ? state : null);
}

function emptyState(root, previous) {
  const retired = { ...previous?.retired, ...Object.fromEntries(Object.entries(previous?.media ?? {})
    .map(([id, { documentId, url }]) => [id, { documentId, url }])) };
  return { documentId: root.documentId, page: pageKey(root.url), metadata: {}, media: {}, parents: {}, changed: {}, retired };
}

const saveState = (id, state) => chrome.storage.session.set({ [tabStorage(id)]: state });

function retireMedia(state, frameId, candidate = state.media[frameId]) {
  if (!candidate) return;
  state.retired ??= {};
  state.retired[frameId] = { documentId: candidate.documentId, url: candidate.url };
  delete state.media[frameId];
}

function removeFrame(state, frameId, documentId) {
  const children = Object.keys(state.parents).filter(key => state.parents[key] === frameId);
  for (const key of children) removeFrame(state, Number(key));
  if (state.media[frameId]?.documentId !== documentId || !documentId) delete state.media[frameId];
  if (state.metadata[frameId]?.documentId !== documentId || !documentId) delete state.metadata[frameId];
  delete state.parents[frameId];
  delete state.changed[frameId];
  delete state.retired?.[frameId];
}

chrome.tabs.onRemoved.addListener(id => event(() => chrome.storage.session.remove(tabStorage(id))));
chrome.webNavigation.onTabReplaced.addListener(({ replacedTabId }) => event(() => chrome.storage.session.remove(tabStorage(replacedTabId))));

function navigate(details, inDocument = false) {
  event(async () => {
    const key = tabStorage(details.tabId);
    const live = await frameInfo(details.tabId, details.frameId);
    if (!live || live.documentId !== details.documentId) return;
    const state = (await chrome.storage.session.get(key))[key];
    if (!state) return;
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
    state.changed ??= {};
    if (inDocument && ![state.media[details.frameId], state.metadata[details.frameId]]
      .some(item => item && item.framePage !== framePage(live.url))) return;
    const outdated = state.media[details.frameId];
    removeFrame(state, details.frameId, inDocument ? undefined : details.documentId);
    state.parents[details.frameId] = details.parentFrameId;
    if (inDocument) {
      state.changed[details.frameId] = details.timeStamp;
      retireMedia(state, details.frameId, outdated);
    }
    await saveState(details.tabId, state);
  });
}

chrome.webNavigation.onCommitted.addListener(details => navigate(details));
chrome.webNavigation.onHistoryStateUpdated.addListener(details => navigate(details, true));
chrome.webNavigation.onReferenceFragmentUpdated.addListener(details => navigate(details, true));

const mediaFilter = { urls: ["https://*/*"], types: ["media", "xmlhttprequest", "other"] };
chrome.webRequest.onBeforeRequest.addListener(details => {
  if (details.tabId < 0 || details.method !== "GET" || details.documentLifecycle !== "active") return;
  if (requests.has(details.requestId)) return; // Keep the original tab and time across redirects.
  requests.set(details.requestId, { time: details.timeStamp, active: activeTab().then(tab => tab?.id).catch(() => null) });
  if (requests.size > 1024) requests.delete(requests.keys().next().value);
}, mediaFilter);

chrome.webRequest.onHeadersReceived.addListener(details => {
  if (details.tabId < 0 || details.documentLifecycle !== "active") return;
  const request = requests.get(details.requestId);
  if (![301, 302, 303, 307, 308].includes(details.statusCode)) requests.delete(details.requestId);
  const media = readMedia(details);
  if (!media) return;
  const activeAtResponse = activeTab().catch(() => null);
  event(async () => {
    if ((await activeAtResponse)?.id !== details.tabId || (request && await request.active !== details.tabId)) return;
    const config = await settings();
    if (!isMediaHost(details.url, config.mediaHosts) ||
        !(isSite(details.initiator) || isMediaHost(details.initiator, config.mediaHosts))) return;
    const tab = await activeTab();
    if (tab?.id !== details.tabId) return;
    const state = await getState(tab);
    if (!state) return;
    const frame = await frameInfo(tab.id, media.frameId);
    if (!frame || frame.documentId !== media.documentId || !framePage(frame.url) ||
        (!frame.url.startsWith("about:") && !isMediaHost(frame.url, config.mediaHosts))) return;
    // A 206 that started before a same-document route change can arrive after it.
    const cutoff = Math.max(state.changed?.[0] || 0, state.changed?.[media.frameId] || 0);
    if (cutoff && (!request || request.time < cutoff)) return;
    // The old player can issue fresh Range requests after the route changes.
    const retired = state.retired?.[media.frameId];
    if (retired?.documentId === media.documentId && retired.url === media.url) return;
    const previous = state.media[media.frameId];
    if (previous?.documentId === media.documentId && previous.framePage === framePage(frame.url)) {
      if (previous.rank > media.rank) return;
      if (previous.url === media.url) {
        if (!media.size || previous.size === media.size) return;
        previous.size = media.size;
        await saveState(tab.id, state);
        return;
      }
    }
    state.parents[media.frameId] = frame.parentFrameId;
    state.media[media.frameId] = { ...media, framePage: framePage(frame.url), ticket: crypto.randomUUID() };
    await saveState(tab.id, state);
  });
}, mediaFilter, ["responseHeaders"]);

function metadata(value, frame) {
  const clean = text => typeof text === "string" ? text.trim().slice(0, 240) : "";
  return { title: clean(value?.title), course: clean(value?.course), blocked: value?.blocked === true,
    score: Math.min(100, Math.max(0, Number(value?.score) || 0)), documentId: frame.documentId, framePage: framePage(frame.url) };
}

function readFrameMetadata(tabId, documentId) {
  return chrome.tabs.sendMessage(tabId, { type: "readMetadata" }, { documentId }).catch(() => null);
}

async function storeMetadata(sender, value) {
  const tab = await chrome.tabs.get(sender.tab.id).catch(() => null);
  const state = await getState(tab);
  if (!state) return;
  const frame = await frameInfo(tab.id, sender.frameId);
  if (!frame || frame.documentId !== sender.documentId || framePage(frame.url) !== framePage(sender.url)) return;
  const next = metadata(value, frame);
  const previous = state.metadata[sender.frameId];
  if (previous?.title && next.title && previous.title !== next.title && previous.score >= 70 && next.score >= 70) {
    const affected = sender.frameId === 0 ? Object.keys(state.media) : [sender.frameId];
    for (const id of affected) retireMedia(state, id);
    state.changed ??= {};
    state.changed[sender.frameId] = Date.now();
  }
  state.metadata[sender.frameId] = next;
  state.parents[sender.frameId] = frame.parentFrameId;
  await saveState(tab.id, state);
}

async function current(context = {}) {
  const tab = await activeTab();
  const config = await settings();
  const result = { tab, config, supported: isSite(tab?.url) };
  if (!result.supported || (context.tab && context.tab.id !== tab.id)) return result;
  const state = await getState(tab);
  if (!state || (context.documentId && (context.frameId !== 0 || context.documentId !== state.documentId))) return result;
  for (const candidate of Object.values(state.media)) {
    const frame = await frameInfo(tab.id, candidate.frameId);
    if (!frame || frame.documentId !== candidate.documentId || framePage(frame.url) !== candidate.framePage ||
      !isMediaHost(candidate.url, config.mediaHosts)) delete state.media[candidate.frameId];
  }
  for (const [id, item] of Object.entries(state.metadata)) {
    const frame = await frameInfo(tab.id, Number(id));
    if (!frame || frame.documentId !== item.documentId || framePage(frame.url) !== item.framePage) delete state.metadata[id];
  }
  const media = selectMedia(state);
  if (media) {
    const frames = [[0, state.documentId, tab.url]];
    if (media.frameId !== 0) frames.push([media.frameId, media.documentId, media.framePage]);
    let updated = false;
    for (const [id, documentId, url] of frames) {
      if (state.metadata[id]) continue;
      const value = await readFrameMetadata(tab.id, documentId);
      if (!value) continue;
      state.metadata[id] = metadata(value, { documentId, url });
      updated = true;
    }
    if (updated) await saveState(tab.id, state);
  }
  return { ...result, state, media, ...lectureInfo(state, media) };
}

function localRequest(message) {
  return chrome.runtime.sendNativeMessage(HOST, message).catch(() => ({
    ok: false, error: "로컬 프로그램에 연결할 수 없습니다. Install.ps1 실행 후 Chrome에서 다시 시도하세요."
  }));
}

async function visibleJobs() {
  const { history = [] } = await chrome.storage.session.get("history");
  return [...recent.values(), ...history].slice(0, 12);
}

function snapshot(current, jobs) {
  const { supported, config, media, title, course, blocked } = current;
  return { supported, folder: config.folder, courseFolders: config.courseFolders, title, course, blocked,
    detected: Boolean(media), ticket: media?.ticket, size: media?.size || 0, jobs,
    running: Boolean(media && [...transfers.values()].some(job => job.url === media.url)) };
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

async function start(context, ticket) {
  const view = await current(context);
  const { tab, state, media, config } = view;
  if (!media || media.ticket !== ticket) return { ok: false, error: "강의 페이지가 바뀌었거나 영상을 아직 감지하지 못했습니다." };
  if (context.tab && !config.inlineButton) return { ok: false };

  // Read the live DOM again so a just-opened popup cannot start a stale lecture.
  const frames = [...new Set([0, media.frameId])];
  for (const id of frames) {
    const documentId = id === 0 ? state.documentId : media.documentId;
    const value = await readFrameMetadata(tab.id, documentId);
    if (!value) continue;
    const old = state.metadata[id];
    if (old?.title && value.title && old.title !== value.title && old.score >= 70 && value.score >= 70) {
      const affected = id === 0 ? Object.keys(state.media) : [media.frameId];
      for (const affectedId of affected) retireMedia(state, affectedId);
      state.changed ??= {};
      state.changed[id] = Date.now();
      state.metadata[id] = metadata(value, { documentId, url: id === 0 ? tab.url : media.framePage });
      await saveState(tab.id, state);
      return { ok: false, error: "강의가 바뀌었습니다. 현재 영상을 재생해 다시 감지하세요." };
    }
    state.metadata[id] = metadata(value, { documentId, url: id === 0 ? tab.url : media.framePage });
  }
  const liveTab = await activeTab();
  const liveFrame = await frameInfo(tab.id, media.frameId);
  const liveRoot = await frameInfo(tab.id, 0);
  if (liveTab?.id !== tab.id || !liveFrame || !liveRoot || liveRoot.documentId !== state.documentId ||
      pageKey(liveRoot.url) !== state.page || liveFrame.documentId !== media.documentId || framePage(liveFrame.url) !== media.framePage) {
    return { ok: false, error: "현재 강의가 바뀌었습니다. 다시 감지한 뒤 시도하세요." };
  }
  const { title, course, blocked } = lectureInfo(state, media);
  if (blocked) return { ok: false, error: "플레이어가 다운로드 제한을 표시하고 있습니다." };
  if ([...transfers.values()].some(job => job.url === media.url)) return { ok: false, error: "같은 영상을 이미 다운로드 중입니다." };
  if (transfers.size >= 4) return { ok: false, error: "동시에 최대 4개까지 다운로드할 수 있습니다." };

  const id = crypto.randomUUID();
  const label = title || `강의 영상 ${new Date().toLocaleString("sv-SE").replaceAll(":", "-")}`;
  const port = chrome.runtime.connectNative(HOST);
  const job = { id, url: media.url, port };
  transfers.set(id, job);
  recent.set(id, { id, title: label, course, status: "starting", bytes: 0, total: media.size });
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
    port.postMessage({ type: "download", url: media.url, title: label, course: config.courseFolders ? course : "",
      folder: config.folder, mediaHosts: config.mediaHosts, total: media.size });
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
      return { ready: Boolean(view.config.inlineButton && view.media && !view.blocked &&
        ![...transfers.values()].some(job => job.url === view.media.url)), ticket: view.media?.ticket };
    }
    case "state": if (internal) return snapshot(await current(), await visibleJobs()); break;
    case "start": if (internal || sender.frameId === 0) return start(internal ? {} : sender, message.ticket); break;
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
      return localRequest({ type: "openFolder", folder: view.config.folder, course: view.config.courseFolders ? view.course : "" });
    }
    case "ping": if (internal) return localRequest({ type: "ping" }); break;
    case "validateFolder": if (internal) return localRequest({ type: "validateFolder", folder: message.folder }); break;
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  ordered(() => handle(message, sender)).then(respond, () => respond({ ok: false, error: "요청을 처리하지 못했습니다." }));
  return true;
});
