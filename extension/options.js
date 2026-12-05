import { defaults, defaultFolder, isDefaultMediaHost, normalizeSettings, secureUrl, validNumber } from "./model.js";

const field = id => document.getElementById(id);
const send = (type, fields = {}) => chrome.runtime.sendMessage({ type, ...fields });
const read = async () => normalizeSettings((await chrome.storage.local.get("settings")).settings);
const toggles = ["courseFolders", "weekFolders", "stripSection", "inlineButton", "filterVideos", "excludeLoading", "showFiltered", "autoRecommend", "debug"];
const numbers = ["minimumSeconds", "minimumMegabytes", "maxConcurrent"];
let windowsFolder = defaultFolder;

function status(id, text, error = false) {
  const node = field(id);
  node.textContent = text;
  node.hidden = !text;
  node.dataset.error = error;
}

async function check() {
  const button = field("check");
  button.disabled = true;
  try {
    const value = await send("ping");
    status("connection", value?.ok ? "로컬 프로그램에 연결되었습니다. Windows curl.exe를 사용할 수 있습니다."
      : value?.error || "연결할 수 없습니다. Install.ps1을 실행하세요.", !value?.ok);
    if (value?.folder) { windowsFolder = value.folder; updateStructure(); }
  } catch {
    status("connection", "확장 프로그램을 다시 로드한 후 연결을 확인하세요.", true);
  } finally {
    button.disabled = false;
  }
}

function renderHosts(hosts) {
  const list = field("hosts");
  list.replaceChildren();
  list.hidden = hosts.length === 0;
  for (const host of hosts) {
    const item = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = host;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "plain";
    remove.textContent = "삭제";
    remove.setAttribute("aria-label", `${host} 삭제`);
    remove.addEventListener("click", async () => {
      try {
        const config = await read();
        config.mediaHosts = config.mediaHosts.filter(value => value !== host);
        await chrome.storage.local.set({ settings: config });
        await chrome.permissions.remove({ origins: [`https://${host}/*`] });
        renderHosts(config.mediaHosts);
        status("hostMessage", "영상 서버를 삭제했습니다.");
      } catch {
        status("hostMessage", "영상 서버 설정을 변경하지 못했습니다.", true);
      }
    });
    item.append(label, remove);
    list.append(item);
  }
}

function updateStructure() {
  const custom = field("folderMode").value === "custom";
  const input = field("folder");
  input.disabled = !custom;
  input.required = custom;
  input.placeholder = custom ? "D:\\강의 영상" : windowsFolder;
  field("folderHelp").textContent = `Windows 동영상 폴더 · ${windowsFolder}`;
  const parts = [custom ? input.value.trim() || "사용자 지정 경로" : windowsFolder];
  if (field("courseFolders").checked) parts.push(field("stripSection").checked ? "과목명" : "과목명 03분반");
  if (field("weekFolders").checked) parts.push("9주차");
  parts.push("강의명.mp4");
  field("structure").textContent = `폴더 구조 예시 · ${parts.map(part => part.replace(/[\\/]+$/, "")).join("\\")}`;
}

function renderPreferences(settings) {
  for (const key of toggles) field(key).checked = settings[key];
  for (const key of [...numbers, "folderMode", "folder", "duplicates"]) field(key).value = settings[key];
  field("applied").textContent = settings.filterVideos
    ? `현재 기준 · ${settings.minimumSeconds}초 이하 또는 ${settings.minimumMegabytes} MB 이하 제외${settings.excludeLoading ? " · 로딩 영상 제외" : ""}`
    : "현재 기준 · 영상 필터링 꺼짐";
  updateStructure();
}

const config = await read();
renderPreferences(config);
renderHosts(config.mediaHosts);
check();
field("check").addEventListener("click", check);
for (const key of ["folderMode", "folder", "courseFolders", "weekFolders", "stripSection"]) {
  field(key).addEventListener("input", updateStructure);
}

field("restoreDefaults").addEventListener("click", async () => {
  try {
    const current = await read();
    const settings = { ...defaults, mediaHosts: current.mediaHosts };
    await chrome.storage.local.set({ settings });
    renderPreferences(settings);
    status("saveMessage", "기본 설정을 복원했습니다.");
  } catch { status("saveMessage", "기본 설정을 복원하지 못했습니다.", true); }
});

field("preferences").addEventListener("submit", async event => {
  event.preventDefault();
  const custom = field("folderMode").value === "custom";
  const raw = custom ? field("folder").value.trim() : "";
  const values = Object.fromEntries(numbers.map(key => [key, field(key).valueAsNumber]));
  if ((custom && !raw) || !validNumber(values.minimumSeconds, 0, 86400) || !validNumber(values.minimumMegabytes, 0, 1000000) ||
    !Number.isInteger(values.maxConcurrent) || !validNumber(values.maxConcurrent, 1, 4)) {
    status("saveMessage", "저장 경로와 입력값의 범위를 확인하세요.", true);
    return;
  }
  const save = field("saveSettings");
  const restore = field("restoreDefaults");
  save.disabled = restore.disabled = true;
  try {
    const validation = raw ? await send("validateFolder", { folder: raw }) : { ok: true };
    if (!validation?.ok) {
      status("saveMessage", validation?.error || "저장 경로를 확인할 수 없습니다.", true);
      return;
    }
    const settings = { ...await read(), ...Object.fromEntries(toggles.map(key => [key, field(key).checked])), ...values,
      folderMode: custom ? "custom" : "default", folder: raw ? validation.folder : "", duplicates: field("duplicates").value };
    await chrome.storage.local.set({ settings });
    renderPreferences(settings);
    status("saveMessage", "설정을 저장했습니다.");
  } catch {
    status("saveMessage", "설정을 저장하지 못했습니다.", true);
  } finally { save.disabled = restore.disabled = false; }
});

field("mediaForm").addEventListener("submit", async event => {
  event.preventDefault();
  const raw = field("host").value.trim().toLowerCase();
  const url = secureUrl(`https://${raw}`);
  if (!url || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(raw) || !raw.includes(".") ||
    /^\d+(\.\d+)*$/.test(raw) || url.hostname !== raw || raw.length > 253 || raw.includes("..")) {
    status("hostMessage", "media.example.edu 형식으로 호스트 이름만 입력하세요.", true);
    return;
  }
  if (isDefaultMediaHost(raw)) {
    status("hostMessage", "이 서버는 기본으로 지원됩니다. Chrome 확장 프로그램의 사이트 액세스를 확인하세요.");
    return;
  }
  try {
    const granted = await chrome.permissions.request({ origins: [`https://${raw}/*`] });
    if (!granted) {
      status("hostMessage", "Chrome 사이트 접근 권한이 필요합니다.", true);
      return;
    }
    const settings = await read();
    settings.mediaHosts = [...new Set([...settings.mediaHosts, raw])];
    await chrome.storage.local.set({ settings });
    renderHosts(settings.mediaHosts);
    field("host").value = "";
    status("hostMessage", "영상 서버를 추가했습니다. 강의 탭을 새로고침하세요.");
  } catch {
    status("hostMessage", "Chrome에서 영상 서버 권한을 설정하지 못했습니다.", true);
  }
});
