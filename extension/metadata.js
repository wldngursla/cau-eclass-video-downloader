const lectureMetadata = (() => {
  const generic = /^(?:중앙대학교(?:\s*(?:e-?class|이클래스))?|e-?class|canvas|x-?learning|학습관리시스템|강의\s*(?:콘텐츠|영상|보기|목록|제목|재생)|동영상(?:\s*(?:강의|플레이어))?|주차\s*학습|학습하기|학습\s*목차|과목\s*탐색|홈|로그인|dashboard|home|course (?:modules|navigation)|screen(?:\.mp4)?|preloader(?:\.mp4)?)$/i;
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

  function extract() {
    const course = find([
      "[data-course-name]", "#course-name", ".course-name", ".course_name", ".course-title", ".course_title",
      '#breadcrumbs a[href*="/courses/"]', 'nav[aria-label*="breadcrumb" i] a[href*="/courses/"]',
      '#section-tabs-header', '.ic-app-course-menu [title]'
    ], node => node.dataset.courseName || node.textContent || node.title);
    const videos = [...document.querySelectorAll("video")].filter(video => {
      if (!visible(video)) return false;
      try { return !/\/preloader\.mp4$/i.test(new URL(video.currentSrc || video.src).pathname); }
      catch { return true; }
    });
    const candidates = [
      [100, find(["[data-lecture-title]", "#lecture-title", "#lecture_title", ".lecture-title", ".lecture_title",
        ".content-title", ".content_title", ".video-title", ".video_title", ".xn-content-title", ".xncl-content-title",
        '[aria-current="true"] .item_name', '[aria-current="page"] .item_name'],
      node => node.dataset.lectureTitle || node.textContent)],
      [90, clean(videos.map(video => video.getAttribute("title") || video.getAttribute("aria-label")).find(Boolean))],
      [85, find(['#breadcrumbs [aria-current="page"]', 'nav[aria-label*="breadcrumb" i] [aria-current="page"]',
        'main h1', '[role="main"] h1', '#content h1', '.page-title', '.page_title'], node => node.textContent)],
      [70, find(["h1", "main h2", '#content h2'], node => node.textContent)],
      [60, clean(document.querySelector('meta[property="og:title"]')?.content)],
      [50, clean(document.title)],
    ];
    const [score, title] = candidates.find(([, value]) => value && value !== course) ?? [0, ""];
    return { title, score, course, blocked: videos.some(video => Boolean(video.mediaKeys) ||
      encrypted.get(video) === (video.currentSrc || video.src) ||
      /(?:^|\s)nodownload(?:\s|$)/i.test(video.getAttribute("controlslist") ?? "")) };
  }

  return { extract };
})();
