const lectureMetadata = (() => {
  const generic = /^(?:중앙대학교(?:\s*(?:e-?class|이클래스))?|e-?class|canvas|x-?learning|학습관리시스템|강의\s*(?:콘텐츠|영상|보기|목록|제목|재생)|동영상(?:\s*(?:강의|플레이어))?|주차\s*학습|학습하기|학습\s*목차|과목\s*탐색|홈|로그인|dashboard|home|course (?:modules|navigation)|screen(?:\.mp4)?|preloader(?:\.mp4)?)$/i;
  const durationLabel = /^(?:동?영상\s*(?:길이|시간)|(?:동?영상\s*)?재생\s*시간)\s*[:：]?\s*/;
  const playerControls = "video, .video-js, .vjs-control-bar, [role=slider]";
  const encrypted = new WeakMap();
  document.addEventListener("encrypted", event => {
    if (event.target instanceof HTMLVideoElement) encrypted.set(event.target, event.target.currentSrc || event.target.src);
  }, true);

  function clean(value) {
    const text = String(value ?? "").replace(/\s+/g, " ").trim()
      .replace(/\s+[|:]\s+(?:중앙대학교.*|e-?class|canvas)$/i, "").trim();
    return text.length >= 2 && text.length <= 240 && !generic.test(text) ? text : "";
  }

  function visible(node) {
    return node && !node.closest('[hidden], [aria-hidden="true"]') &&
      node.getClientRects().length && getComputedStyle(node).visibility === "visible";
  }

  function find(selectors, read) {
    for (const selector of selectors) {
      for (const node of document.querySelectorAll(selector)) {
        if (!visible(node)) continue;
        const value = clean(read(node));
        if (value) return value;
      }
    }
    return "";
  }

  function weekName(value) {
    const match = /^(?:제\s*)?0*(\d{1,3})\s*주\s*차(?:\b|$|[\s:–—-]|[([（])/.exec(value);
    return match && Number(match[1]) > 0 ? `${Number(match[1])}주차` : "";
  }

  function breadcrumb() {
    for (const node of document.querySelectorAll('#breadcrumbs, .breadcrumb, nav[aria-label*="breadcrumb" i], [aria-label*="탐색 경로"]')) {
      if (!visible(node)) continue;
      const items = [...node.querySelectorAll("li, [role=listitem], .breadcrumb-item")];
      const links = [...node.querySelectorAll('a, [aria-current="page"]')];
      const pieces = text => String(text ?? "").split(/\s*[>›»]\s*/).map(clean).filter(Boolean);
      const crumbs = items.length ? items.flatMap(item => pieces(item.textContent)) : pieces(node.innerText);
      if (crumbs.length < 2) crumbs.push(...links.flatMap(item => pieces(item.textContent)));
      const moduleIndex = crumbs.findIndex(item => /^(?:모듈|modules?)$/i.test(item));
      const weekIndex = crumbs.findIndex(item => weekName(item));
      const start = Math.max(moduleIndex, weekIndex);
      const course = (moduleIndex > 0 ? crumbs[moduleIndex - 1] : weekIndex > 0 ? crumbs[weekIndex - 1] : "") || "";
      const title = start >= 0 ? crumbs.slice(start + 1).filter(item => !weekName(item)).at(-1) || "" : "";
      if (course || title || weekIndex >= 0) return { course, title, week: weekIndex >= 0 ? weekName(crumbs[weekIndex]) : "" };
    }
    return {};
  }

  function duration(text, numeric = false) {
    const value = String(text ?? "").trim();
    const label = value.replace(durationLabel, "");
    if (numeric && /^\d+(?:\.\d+)?$/.test(label)) return Number(label);
    if (/^(?:\d{1,3}:)?\d{1,3}:[0-5]\d$/.test(label)) {
      const parts = label.split(":").map(Number);
      if (parts.length === 3 && parts[1] > 59) return 0;
      return parts.reduce((seconds, unit) => seconds * 60 + unit, 0);
    }
    const iso = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i.exec(label);
    const korean = /^(?:(\d+)\s*시간\s*)?(?:(\d+)\s*분\s*)?(?:(\d+(?:\.\d+)?)\s*초)?$/.exec(label);
    const units = iso || korean;
    return units ? Number(units[1] || 0) * 3600 + Number(units[2] || 0) * 60 + Number(units[3] || 0) : 0;
  }

  function labeledDuration(node) {
    const label = node.textContent.trim();
    if (label.length > 80 || !durationLabel.test(label) || !visible(node) || node.closest(playerControls)) return 0;
    const inline = duration(label);
    if (inline || label.replace(durationLabel, "")) return inline;
    // Label and value can live in sibling wrappers, a table row or a definition list.
    for (let current = node, level = 0; current && level < 3; current = current.parentElement, level++) {
      if (current.textContent.trim() !== label) break;
      const sibling = current.nextElementSibling;
      if (!visible(sibling) || sibling.closest(playerControls)) continue;
      const time = sibling.matches("time[datetime]") ? sibling : sibling.querySelector("time[datetime]");
      const seconds = duration(time?.getAttribute("datetime")) || duration(sibling.textContent);
      if (seconds) return seconds;
    }
    return 0;
  }

  function pageDuration() {
    for (const node of document.querySelectorAll('[data-lecture-duration], [data-video-duration], .lecture-duration, .video-duration, .content-duration, [itemtype$="VideoObject"] [itemprop="duration"]')) {
      if (!visible(node) || node.closest(playerControls)) continue;
      const seconds = duration(node.dataset.lectureDuration || node.dataset.videoDuration || node.getAttribute("datetime") ||
        node.getAttribute("content"), true) || duration(node.textContent);
      if (seconds) return seconds;
    }
    for (const node of document.querySelectorAll("dt, th, td, label, p, span, strong, div")) {
      const seconds = labeledDuration(node);
      if (seconds) return seconds;
    }
    return 0;
  }

  function videoMetadata(video) {
    const src = video.currentSrc || video.src;
    let url = "";
    try {
      const parsed = new URL(src);
      parsed.hash = "";
      if (parsed.protocol === "https:" && parsed.href.length <= 12000) url = parsed.href;
    } catch { /* the element has no source yet */ }
    return { url, loaded: Boolean(video.currentSrc && video.readyState >= HTMLMediaElement.HAVE_METADATA),
      duration: Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0,
      width: video.videoWidth, height: video.videoHeight, blocked: Boolean(video.mediaKeys) ||
        encrypted.get(video) === src || /(?:^|\s)nodownload(?:\s|$)/i.test(video.getAttribute("controlslist") ?? "") };
  }

  function extract() {
    const trail = breadcrumb();
    const course = trail.course || find([
      "[data-course-name]", "#course-name", ".course-name", ".course_name", ".course-title", ".course_title",
      '#breadcrumbs a[href*="/courses/"]', 'nav[aria-label*="breadcrumb" i] a[href*="/courses/"]',
      '#section-tabs-header', '.ic-app-course-menu [title]'
    ], node => node.dataset.courseName || node.textContent || node.title);
    const week = trail.week || weekName(find(["[data-week]", ".week-title", ".week_title", "main h1", "main h2"],
      node => /^\d+$/.test(node.dataset.week) ? `${node.dataset.week}주차` : node.dataset.week || node.textContent));
    const videos = [...document.querySelectorAll("video")];
    const candidates = [
      [110, trail.title],
      [100, find(["[data-lecture-title]", "#lecture-title", "#lecture_title", ".lecture-title", ".lecture_title",
        ".content-title", ".content_title", ".video-title", ".video_title", ".xn-content-title", ".xncl-content-title",
        '[aria-current="true"] .item_name', '[aria-current="page"] .item_name'],
      node => node.dataset.lectureTitle || node.textContent)],
      [90, clean(videos.filter(visible).map(video => video.getAttribute("title") || video.getAttribute("aria-label")).find(Boolean))],
      [85, find(['#breadcrumbs [aria-current="page"]', 'nav[aria-label*="breadcrumb" i] [aria-current="page"]',
        'main h1', '[role="main"] h1', '#content h1', '.page-title', '.page_title'], node => node.textContent)],
      [70, find(["h1", "main h2", '#content h2'], node => node.textContent)],
      [60, clean(document.querySelector('meta[property="og:title"]')?.content)],
      [50, clean(document.title)],
    ];
    const [score, title] = candidates.find(([, value]) => value && value !== course) ?? [0, ""];
    const sources = videos.map(videoMetadata);
    return { title, score, course, week, duration: pageDuration(), videos: sources.filter(video => video.url),
      blocked: sources.some(video => !video.url && video.blocked) };
  }

  return { extract };
})();
