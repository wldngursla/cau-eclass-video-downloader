import { defaultFolder } from "./model.js";

const element = id => document.getElementById(id);
const send = (type, fields = {}) => chrome.runtime.sendMessage({ type, ...fields });
const buttons = { start: element("download"), open: element("open") };
let view;
let busy = false;
let reading = false;
let refreshQueued = false;
let actualDefault;
let previewKey = "";
let filteredOverride;
const rows = new Map();
const candidateRows = new Map();

function byteLabel(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let unit = 0;
  while (bytes >= 1000 && unit < units.length - 1) { bytes /= 1000; unit++; }
  return `${bytes.toLocaleString("ko-KR", { maximumFractionDigits: unit ? 2 : 0 })} ${units[unit]}`;
}

function timeLabel(seconds) {
  if (!Number.isFinite(seconds)) return "계산 중";
  if (seconds < 60) return `${seconds}초`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}분 ${seconds % 60}초`;
  return `${Math.floor(seconds / 3600)}시간 ${Math.floor(seconds % 3600 / 60)}분`;
}

function clockLabel(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "확인 불가";
  const rounded = Math.round(seconds);
  return [Math.floor(rounded / 3600), Math.floor(rounded % 3600 / 60), rounded % 60]
    .map(unit => String(unit).padStart(2, "0")).join(":");
}

function show(message = "", error = false) {
  const node = element("message");
  node.hidden = !message;
  node.textContent = message;
  node.dataset.error = error;
}

async function action(button, type, fields) {
  button.disabled = true;
  show();
  try {
    const result = await send(type, fields);
    if (!result?.ok) show(result?.error || "요청을 처리하지 못했습니다.", true);
  } catch {
    show("확장 프로그램에 연결할 수 없습니다. 팝업을 다시 열어 보세요.", true);
  } finally {
    button.disabled = false;
  }
}

const statusLabel = { starting: "연결 중", downloading: "다운로드 중", cancelling: "취소 중", cancelled: "취소됨", completed: "저장 완료", failed: "실패" };

function createRow(id) {
  const row = document.createElement("article");
  row.className = "job";
  const name = document.createElement("h3");
  const progress = document.createElement("progress");
  progress.max = 100;
  progress.setAttribute("aria-label", "다운로드 진행률");
  const metrics = document.createElement("p");
  metrics.className = "muted";
  const cancel = document.createElement("button");
  cancel.className = "plain cancel";
  cancel.type = "button";
  cancel.textContent = "다운로드 취소";
  cancel.addEventListener("click", async () => { await action(cancel, "cancel", { id }); await refresh(); });
  row.append(name, progress, metrics, cancel);
  rows.set(id, { row, name, progress, metrics, cancel });
  return rows.get(id);
}

function renderJobs(jobs) {
  const ids = new Set(jobs.map(job => job.id));
  for (const [id, { row }] of rows) {
    if (!ids.has(id)) { row.remove(); rows.delete(id); }
  }
  const list = element("jobs");
  jobs.forEach((job, index) => {
    const { row, name, progress, metrics, cancel } = rows.get(job.id) ?? createRow(job.id);
    if (list.children[index] !== row) list.insertBefore(row, list.children[index] ?? null);
    const live = ["starting", "downloading", "cancelling"].includes(job.status);
    name.textContent = job.title;
    const percent = job.total > 0 ? Math.min(99, Math.floor(100 * job.bytes / job.total)) : null;
    progress.hidden = !live;
    if (percent === null) progress.removeAttribute("value");
    else progress.value = percent;
    cancel.hidden = !live;
    cancel.disabled = job.status === "cancelling";
    metrics.classList.toggle("error", job.status === "failed");
    if (live) {
      const amount = job.total > 0 ? `${byteLabel(job.bytes)} / ${byteLabel(job.total)} (${percent}%)` : byteLabel(job.bytes);
      metrics.textContent = `${statusLabel[job.status]} · ${amount}\n${job.speed > 0 ? byteLabel(job.speed) + "/s" : "속도 계산 중"} · 남은 시간 ${timeLabel(job.eta)}`;
    } else {
      metrics.textContent = [statusLabel[job.status], job.error || job.file].filter(Boolean).join(" · ");
    }
  });
  element("transfers").hidden = jobs.length === 0;
}

const kindLabel = { loading: "로딩 영상", loadingGuess: "로딩 영상 추정", lecture: "실제 강의 영상 추정", unknown: "영상 종류 확인 불가" };

function candidateRow(ticket) {
  if (candidateRows.has(ticket)) return candidateRows.get(ticket);
  const row = document.createElement("label");
  row.className = "candidate";
  const radio = document.createElement("input");
  radio.type = "radio";
  radio.name = "video";
  radio.value = ticket;
  radio.addEventListener("change", async () => {
    if (!radio.checked) return;
    busy = true;
    buttons.start.disabled = true;
    try {
      const answer = await send("choose", { ticket, scope: view?.scope });
      show(answer?.ok ? "" : answer?.error || "영상 선택을 저장하지 못했습니다.", !answer?.ok);
    } catch { show("영상 선택을 저장하지 못했습니다.", true); }
    finally { busy = false; await refresh(); }
  });
  const text = document.createElement("div");
  const name = document.createElement("strong");
  const recommendation = document.createElement("span");
  recommendation.className = "recommendation";
  recommendation.textContent = "추천";
  const metrics = document.createElement("p");
  const reason = document.createElement("p");
  metrics.className = reason.className = "muted";
  text.append(name, recommendation, metrics, reason);
  row.append(radio, text);
  const fields = { row, radio, name, recommendation, metrics, reason };
  candidateRows.set(ticket, fields);
  return fields;
}

function renderCandidates() {
  const shown = filteredOverride ?? view.filteredDefault;
  const ids = new Set(view.candidates.map(item => item.ticket));
  for (const [id, item] of candidateRows) if (!ids.has(id)) { item.row.remove(); candidateRows.delete(id); }
  let count = 0;
  let hidden = 0;
  for (const item of view.candidates) {
    const filtered = item.reasons.length > 0;
    const list = element(filtered ? "filtered" : "candidates");
    const index = filtered ? hidden++ : count++;
    const { row, radio, name, recommendation, metrics, reason } = candidateRow(item.ticket);
    if (list.children[index] !== row) list.insertBefore(row, list.children[index] ?? null);
    radio.checked = view.selected === item.ticket;
    radio.disabled = item.blocked;
    name.textContent = item.name;
    recommendation.hidden = view.recommended !== item.ticket;
    const resolution = item.width && item.height ? `${item.width} × ${item.height}` : "해상도 확인 불가";
    metrics.textContent = [clockLabel(item.duration), item.size ? byteLabel(item.size) : "용량 확인 불가", resolution,
      kindLabel[item.kind]].join(" · ");
    const reasons = item.reasons.map(key => ({ loading: kindLabel[item.kind],
      duration: `재생 시간 ${item.duration.toLocaleString("ko-KR", { maximumFractionDigits: 2 })}초`,
      size: `파일 용량 ${byteLabel(item.size)}` })[key]);
    if (item.blocked) reasons.push("다운로드 제한");
    if (item.running) reasons.push("다운로드 중");
    reason.textContent = reasons.join(" · ");
    reason.hidden = reasons.length === 0;
  }
  element("counts").textContent = `전체 ${view.candidates.length}개 · 필터 통과 ${count}개 · 필터링 ${hidden}개`;
  element("filterToggle").hidden = hidden === 0;
  element("showFiltered").checked = shown;
  element("filtered").hidden = !shown || hidden === 0;
  const policy = view.policy;
  element("filterPolicy").textContent = policy.enabled ? `${policy.seconds}초 이하 또는 ${policy.megabytes} MB 이하 제외${policy.excludeLoading ? " · 로딩 영상 제외" : ""}`
    : "영상 필터링 꺼짐";
  return count;
}

function updatePreview(force) {
  const folder = element("folder");
  if (!view.destination) {
    previewKey = "";
    folder.textContent = actualDefault || defaultFolder;
    return;
  }
  const completed = view.jobs.find(job => job.status === "completed")?.id || "";
  const key = JSON.stringify([view.scope, view.destination, completed]);
  if (!force && key === previewKey) return;
  previewKey = key;
  folder.textContent = "확인 중";
  send("preview", { scope: view.scope }).then(reply => {
    if (previewKey !== key) return;
    folder.textContent = reply?.file || reply?.folder || reply?.error || "확인 불가";
  }).catch(() => { if (previewKey === key) folder.textContent = "확인 불가"; });
}

const debugReason = {
  registered: "후보 등록 성공", host: "승인된 영상 서버가 아님", permission: "Chrome 사이트 접근 권한 없음",
  frame: "활성 플레이어의 문서 ID를 확인할 수 없음", origin: "플레이어 또는 요청 출처가 승인된 범위에 없음",
  navigation: "이전 강의에서 시작했거나 탐색 시점이 확인되지 않은 요청", http: "성공한 영상 응답이 아님",
  notMp4: "MP4 응답이 아님", network: "응답 본문을 받기 전에 요청 종료", metadata: "플레이어 메타데이터 대기 중",
};
const filterLabel = { duration: "재생 시간", size: "파일 용량", loading: "로딩 영상" };

function renderDebug(rows) {
  element("debugPanel").hidden = !rows;
  if (!rows) { element("debugOutput").textContent = ""; return; }
  element("debugOutput").textContent = rows.map(row => [
    `${row.name || "파일명 확인 불가"} · ${row.host}`,
    `네트워크 요청 ${row.network ? "관측" : "미관측 (플레이어 소스 확인)"} · HTTP ${row.status || "확인 불가"} · Content-Type ${row.type || "확인 불가"}`,
    `전체 용량 ${row.size ? byteLabel(row.size) : "확인 불가"} · 영상 재생 시간 ${clockLabel(row.duration)}`,
    `접근 권한 ${row.permission === "granted" ? "있음" : "없음"} · 디스크 캐시 ${row.cached === true ? "사용" : row.cached === false ? "미사용" : "확인 불가"}`,
    row.outcome === "registered" ? debugReason.registered : `후보 등록 안 됨 · ${debugReason[row.outcome]}`,
    `필터링 ${row.filters ? (row.filters.map(reason => filterLabel[reason]).join(", ") || "없음") : "미평가"}${row.blocked ? " · 다운로드 제한" : ""}`,
  ].join("\n")).join("\n\n") || "이 강의에서 기록한 영상 응답이나 플레이어 소스가 없습니다.";
}

async function refresh(force = false) {
  if (reading) { refreshQueued ||= force; return; }
  reading = true;
  try {
    const next = await send("state", { refresh: force });
    if (!next || next.error) throw new Error();
    if (next.scope !== view?.scope || next.filteredDefault !== view?.filteredDefault) filteredOverride = undefined;
    view = next;
    renderDebug(view.debug);
    const visibleCount = renderCandidates();
    const selected = view.candidates.find(item => item.ticket === view.selected);
    const badge = element("detection");
    badge.textContent = selected?.blocked ? "다운로드 제한" : selected ? "영상 선택됨" : visibleCount
      ? "영상 후보 감지됨" : view.supported ? "강의 영상 감지 대기" : "지원 사이트 아님";
    badge.dataset.status = selected?.blocked ? "blocked" : selected ? "ready" : "waiting";
    element("course").textContent = [view.course, view.week].filter(Boolean).join(" · ") ||
      (view.supported ? "과목명 확인 중" : "중앙대학교 e-Class");
    element("title").textContent = view.title || (view.supported ? "강의 제목 확인 중" : "강의 탭을 열어 주세요");
    const hint = element("hint");
    hint.textContent = !view.supported ? "중앙대 e-Class 강의 탭을 열어 주세요." : selected?.blocked
      ? "플레이어가 이 영상의 다운로드를 제한합니다." : !selected && !visibleCount
      ? "강의 영상을 재생하면 후보가 추가됩니다." : !selected ? "저장할 영상을 선택하세요."
      : selected.reasons.length ? "선택한 영상은 현재 필터 기준에 해당합니다." : "다운로드가 허용된 강의만 저장하세요.";
    element("lectureDuration").textContent = clockLabel(view.duration);
    element("selection").textContent = selected?.name || "선택 안 됨";
    updatePreview(force);
    buttons.start.disabled = busy || !selected || selected.blocked || selected.running;
    renderJobs(view.jobs);
  } catch {
    buttons.start.disabled = true;
    show("현재 탭의 상태를 불러오지 못했습니다.", true);
  } finally {
    reading = false;
    if (refreshQueued) { refreshQueued = false; void refresh(true); }
  }
}

function confirmDuplicate(result) {
  const dialog = element("duplicateDialog");
  element("duplicateFile").textContent = result.file;
  dialog.returnValue = "cancel";
  return new Promise(resolve => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "rename"), { once: true });
    dialog.showModal();
  });
}

buttons.start.addEventListener("click", async () => {
  const ticket = view?.selected;
  if (busy || !ticket) return;
  busy = true;
  buttons.start.disabled = true;
  show();
  try {
    let result = await send("start", { ticket });
    if (result?.needsConfirmation) {
      if (!(await confirmDuplicate(result))) return;
      result = await send("start", { ticket, approvedPath: result.original });
    }
    if (!result?.ok) show(result?.error || "다운로드를 시작하지 못했습니다. 선택한 영상과 경로를 다시 확인하세요.", true);
  } catch { show("다운로드를 시작하지 못했습니다.", true); }
  finally { busy = false; await refresh(true); }
});
buttons.open.addEventListener("click", () => action(buttons.open, "openFolder"));
element("settings").addEventListener("click", () => chrome.runtime.openOptionsPage());
element("refresh").addEventListener("click", () => refresh(true));
element("copyDebug").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(element("debugOutput").textContent);
    show("디버그 정보를 복사했습니다.");
  } catch { show("디버그 정보를 복사하지 못했습니다.", true); }
});
element("showFiltered").addEventListener("change", event => { filteredOverride = event.target.checked; renderCandidates(); });
chrome.storage.onChanged.addListener((changes, area) => { if (area === "local" && changes.settings) refresh(true); });
send("ping").then(value => { actualDefault = value?.folder; }).catch(() => {});
refresh();
setInterval(refresh, 650);
