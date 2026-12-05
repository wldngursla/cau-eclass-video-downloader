(() => {
  let timer;
  let lastMetadata;
  let inline;
  let inlineTimer;
  const top = window === window.top;

  function send(type, fields = {}) {
    return chrome.runtime.sendMessage({ type, ...fields });
  }

  function report(force = false) {
    const value = lectureMetadata.extract();
    const serialized = JSON.stringify(value);
    if (force || serialized !== lastMetadata) {
      lastMetadata = serialized;
      send("metadata", { value }).catch(() => { lastMetadata = undefined; });
    }
    return value;
  }

  function schedule() {
    // At most one pending scan even while the player continuously updates its controls.
    if (timer) return;
    timer = setTimeout(() => { timer = undefined; report(); }, 200);
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || message.type !== "readMetadata") return;
    respond(lectureMetadata.extract());
  });
  new MutationObserver(schedule).observe(document.documentElement, {
    childList: true, subtree: true, characterData: true, attributes: true,
    attributeFilter: ["hidden", "title", "aria-current", "aria-hidden", "controlslist", "data-lecture-title", "data-course-name",
      "data-week", "data-lecture-duration", "data-video-duration", "datetime", "src"]
  });
  for (const type of ["loadedmetadata", "durationchange", "resize", "emptied", "encrypted"]) {
    document.addEventListener(type, () => report(), true);
  }
  window.addEventListener("pageshow", () => report(true));
  window.addEventListener("popstate", () => report(true));
  document.addEventListener("visibilitychange", () => { if (!document.hidden) report(true); });
  report(true);

  if (!top) return;

  async function updateButton() {
    if (!inline || document.hidden) return;
    const button = inline.button;
    const value = await send("inlineState").catch(() => null);
    if (inline?.button !== button) return;
    button.hidden = !value?.ready;
    if (!button.hidden) button.dataset.ticket = value.ticket;
  }

  function toggleButton(enabled) {
    if (!enabled) {
      clearInterval(inlineTimer);
      inline?.container.remove();
      inline = undefined;
      return;
    }
    if (inline) return;
    const container = document.createElement("div");
    const shadow = container.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `:host{position:fixed;bottom:16px;right:16px;z-index:10000}
      button{font:600 13px system-ui;color:white;background:#123756;border:0;border-radius:8px;padding:10px 14px;cursor:pointer}
      button:focus-visible{outline:2px solid #2a8bea;outline-offset:2px}`;
    const button = document.createElement("button");
    button.type = "button";
    button.hidden = true;
    button.textContent = "선택한 영상 다운로드";
    button.addEventListener("click", async event => {
      if (!event.isTrusted || button.disabled) return;
      button.disabled = true;
      let value;
      try { value = await send("start", { ticket: button.dataset.ticket }); } catch { /* extension reloaded */ }
      button.textContent = value?.ok ? "다운로드 요청됨" : "확장 프로그램에서 상태 확인";
      setTimeout(() => { button.disabled = false; button.textContent = "선택한 영상 다운로드"; }, 1800);
    });
    shadow.append(style, button);
    document.documentElement.append(container);
    inline = { container, button };
    inlineTimer = setInterval(updateButton, 1500);
    updateButton();
  }

  chrome.storage.local.get("settings").then(({ settings }) => toggleButton(settings?.inlineButton));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.settings) toggleButton(changes.settings.newValue?.inlineButton);
  });
})();
