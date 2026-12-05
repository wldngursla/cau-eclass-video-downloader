import { defaultFolder } from "./model.js";

const element = id => document.getElementById(id);
const send = (type, fields = {}) => chrome.runtime.sendMessage({ type, ...fields });
const buttons = { start: element("download"), open: element("open") };
let ticket;
let busy = false;
let reading = false;
let actualDefault;
const rows = new Map();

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

async function refresh() {
  if (reading) return;
  reading = true;
  try {
    const view = await send("state");
    if (!view || view.error) throw new Error();
    ticket = view.ticket;
    const badge = element("detection");
    badge.textContent = view.blocked ? "다운로드 제한" : view.detected ? "영상 감지됨" : view.supported ? "영상 대기 중" : "지원 사이트 아님";
    badge.dataset.status = view.blocked ? "blocked" : view.detected ? "ready" : "waiting";
    element("course").textContent = view.course || (view.supported ? "과목명 확인 중" : "중앙대학교 e-Class");
    element("title").textContent = view.title || (view.supported ? "강의 제목 확인 중" : "강의 탭을 열어 주세요");
    const hint = element("hint");
    hint.textContent = !view.supported ? "중앙대 e-Class 강의 탭에서 영상을 감지합니다." : view.blocked
      ? "이 플레이어에서 다운로드 제한을 표시하고 있습니다." : !view.detected
      ? "강의 영상을 재생하면 다운로드 주소를 감지합니다." : !view.title
      ? "제목을 찾지 못하면 날짜와 시각으로 파일 이름을 지정합니다." : "다운로드가 허용된 강의만 저장하세요.";
    element("size").textContent = view.size ? byteLabel(view.size) : "확인되지 않음";
    element("folder").textContent = view.folder || actualDefault || defaultFolder;
    element("courseFolder").textContent = view.course || "";
    element("courseFolder").hidden = element("courseFolderLabel").hidden = !view.courseFolders || !view.course;
    buttons.start.disabled = busy || !view.detected || view.blocked || view.running;
    renderJobs(view.jobs);
  } catch {
    buttons.start.disabled = true;
    show("현재 탭의 상태를 불러오지 못했습니다.", true);
  } finally {
    reading = false;
  }
}

buttons.start.addEventListener("click", async () => {
  busy = true;
  await action(buttons.start, "start", { ticket });
  busy = false;
  await refresh();
});
buttons.open.addEventListener("click", () => action(buttons.open, "openFolder"));
element("settings").addEventListener("click", () => chrome.runtime.openOptionsPage());
send("ping").then(value => { actualDefault = value?.folder; }).catch(() => {});
refresh();
setInterval(refresh, 850);
