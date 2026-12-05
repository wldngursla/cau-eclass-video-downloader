import { defaults, defaultFolder, secureUrl } from "./model.js";

const field = id => document.getElementById(id);
const send = (type, fields = {}) => chrome.runtime.sendMessage({ type, ...fields });
const read = async () => ({ ...defaults, ...(await chrome.storage.local.get("settings")).settings });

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
    if (value?.folder) field("folder").placeholder = value.folder;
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

field("folder").placeholder = defaultFolder;
field("folder").setAttribute("aria-describedby", "folderHelp");
const config = await read();
field("folder").value = config.folder;
field("courseFolders").checked = config.courseFolders;
field("inlineButton").checked = config.inlineButton;
renderHosts(config.mediaHosts);
check();
field("check").addEventListener("click", check);

field("preferences").addEventListener("submit", async event => {
  event.preventDefault();
  const raw = field("folder").value.trim();
  try {
    const validation = raw ? await send("validateFolder", { folder: raw }) : { ok: true };
    if (!validation?.ok) {
      status("saveMessage", validation?.error || "저장 경로를 확인할 수 없습니다.", true);
      return;
    }
    const settings = { ...await read(), folder: raw ? validation.folder : "", courseFolders: field("courseFolders").checked,
      inlineButton: field("inlineButton").checked };
    await chrome.storage.local.set({ settings });
    field("folder").value = settings.folder;
    status("saveMessage", "설정을 저장했습니다.");
  } catch {
    status("saveMessage", "설정을 저장하지 못했습니다.", true);
  }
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
  if (raw.endsWith(".cau.ac.kr")) {
    status("hostMessage", "중앙대 도메인은 기본으로 지원됩니다.");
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
