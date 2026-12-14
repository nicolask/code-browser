import { errorMessage, getWorktree, requestJson, withWorktree } from "./api.js";
import { createFileIcon } from "./icons.js?v=20260727-14";
import {
  ensureHighlightLanguage,
  escapeHtml,
  getDiffHighlightLanguages,
  highlightLanguageFor,
  highlightSource
} from "./highlighter.js";
import {
  enhanceMarkdown,
  ensureMarkdown,
  headingSlug,
  isMarkdownPath,
  markdownLoadError,
  markdownReady,
  renderMarkdownHtml
} from "./markdown.js";
import { formatDeepLink, parseDeepLink } from "./deeplink.js";

const els = {
  shell: document.querySelector(".app-shell"),
  tabs: document.getElementById("tabs"),
  main: document.getElementById("main-content"),
  restoreBars: document.getElementById("restore-bars-button"),
  fileSearchFloating: document.getElementById("file-search-floating-button")
};

const state = {
  tabs: [],
  activeTab: null
};

const PDFJS_URL = "/static/vendor/pdfjs/pdf.min.mjs";
const PDFJS_WORKER_URL = "/static/vendor/pdfjs/pdf.worker.min.mjs";
const MEDIA_ZOOM_STEP = 1.25;
const MEDIA_ZOOM_MIN = 0.25;
const MEDIA_ZOOM_MAX = 16;
const PDF_ZOOM_RENDER_DELAY = 180;
const PDF_TILE_SIZE = 512;
const PDF_TILE_MARGIN = 256;
const PDF_TILE_OUTPUT_SCALE_MAX = 2;
const TAB_BAR_HEIGHT = 42;
const DOCUMENT_BAR_HEIGHT = 38;
const TOOLBAR_HEIGHT = 44;
const DIFF_OVERVIEW_HIDE_DELAY = 500;

let onNavigate = function () {};
let onCloseDrawer = function () {};
let onWorktreeLink = async function () {};
let pdfJsPromise = null;
let activeScrollState = null;
let lastLocationKey = null;
let holdLocation = false;
// The last blame choice carries over to files opened afterwards.
let blameDefault = false;

function valuesMatch(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function initViewer(callbacks) {
  onNavigate = callbacks.onNavigate;
  onCloseDrawer = callbacks.onCloseDrawer;
  if (typeof callbacks.onWorktreeLink === "function") onWorktreeLink = callbacks.onWorktreeLink;
  els.restoreBars.addEventListener("click", revealChrome);
  els.fileSearchFloating.addEventListener("click", openActiveFileSearch);
  window.addEventListener("hashchange", openDeepLinkFromLocation);
  window.addEventListener("popstate", openDeepLinkFromLocation);
  document.addEventListener("keydown", function (event) {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "f") {
      if (openActiveFileSearch()) event.preventDefault();
    }
  });
}

function addOrSelectTab(tab) {
  const existing = state.tabs.find(function (item) { return item.key === tab.key; });
  if (existing) {
    if (tab.targetLine) existing.targetLine = tab.targetLine;
    if (tab.targetMatch) existing.targetMatch = tab.targetMatch;
    state.activeTab = existing.key;
    renderTabs();
    renderMain();
    return existing;
  }
  state.tabs.push(tab);
  state.activeTab = tab.key;
  renderTabs();
  renderMain();
  return tab;
}

// Opens the file named in location.hash (see deeplink.js), switching to the
// worktree the link names first. Returns whether the hash held a deep link.
// A hash without one (#/path) means the instance root, so a plain link
// always shows the same checkout whatever was selected before.
export async function openDeepLinkFromLocation() {
  const link = parseDeepLink(window.location.hash);
  if (!link) return false;
  if (link.worktree !== getWorktree()) {
    // Tabs re-render while the switch reloads them; they must not rewrite
    // the address the link just put there.
    holdLocation = true;
    try {
      await onWorktreeLink(link.worktree);
    } finally {
      holdLocation = false;
    }
  }
  if (!link.path) {
    syncLocation(state.tabs.find(function (item) { return item.key === state.activeTab; }) || null, true);
    return true;
  }
  const key = `file:${link.path}`;
  const active = state.tabs.find(function (item) { return item.key === state.activeTab; });
  if (active && active.key === key && formatDeepLink(active.path, active.linkRange) === formatDeepLink(link.path, link.range)) return true;
  openFile(link.path, basename(link.path), link.range ? link.range.start : undefined, { linkRange: link.range });
  return true;
}

// Called after the active worktree changed: every open tab is loaded again
// from the newly selected checkout, so the same file can be compared across
// worktrees by switching. Files missing there show as missing tabs.
// The caller that switched because of a link leaves the address alone
// (options.syncLocation === false); the link itself is already there.
export async function reloadTabsForWorktree(options) {
  const reloads = state.tabs.map(function (tab) {
    if (tab.data && tab.data.kind === "pdf") releasePdfTab(tab);
    // The old data belongs to the other checkout and must not stay visible.
    tab.data = null;
    tab.markdownCache = null;
    tab.missing = false;
    return loadTab(tab, true);
  });
  if (!options || options.syncLocation !== false) {
    syncLocation(state.tabs.find(function (item) { return item.key === state.activeTab; }) || null);
  }
  await Promise.all(reloads);
}

function syncLocation(tab, replace) {
  if (holdLocation) return;
  const worktree = getWorktree();
  const link = tab && tab.type === "file" ? formatDeepLink(tab.path, tab.linkRange, worktree) : formatDeepLink("", null, worktree);
  const current = window.location.hash;
  const key = `${worktree}\u0000${tab ? tab.key : ""}`;
  if (link !== current && (link || current)) {
    const url = link || `${window.location.pathname}${window.location.search}`;
    if (!replace && link && current && key !== lastLocationKey) window.history.pushState(null, "", url);
    else window.history.replaceState(null, "", url);
  }
  lastLocationKey = key;
}

export async function openFile(path, name, target, options) {
  const key = `file:${path}`;
  const targetMatch = target && typeof target === "object" ? target : null;
  const targetLine = targetMatch ? targetMatch.line : target;
  const markdownOptions = options || {};
  const existingTab = state.tabs.find(function (item) { return item.key === key; });
  if (existingTab && "linkRange" in markdownOptions) existingTab.linkRange = markdownOptions.linkRange || null;
  if (existingTab && markdownOptions.markdownPreview) {
    existingTab.markdownPreview = true;
    existingTab.pendingAnchor = markdownOptions.anchor || null;
  }
  const tab = addOrSelectTab({ key: key, type: "file", path: path, label: name || basename(path), loading: true, data: null, error: "", targetLine: targetLine, targetMatch: targetMatch, markdownPreview: Boolean(markdownOptions.markdownPreview), pendingAnchor: markdownOptions.anchor || null, linkRange: markdownOptions.linkRange || null, blameOn: blameDefault });
  if (!tab.loading || tab.data) {
    closeDrawerOnPhone();
    return;
  }
  closeDrawerOnPhone();
  await loadTab(tab);
}

export async function openWorkingDiff(path) {
  const key = `work-diff:${path}`;
  const tab = addOrSelectTab({ key: key, type: "diff", diffKind: "working", diffContext: "full", diffLayout: defaultDiffLayout(), diffWrap: false, diffLinkHorizontal: true, path: path, label: basename(path), loading: true, data: null, error: "" });
  if (!tab.data && tab.loading) await loadTab(tab);
  closeDrawerOnPhone();
}

export async function openCommitDiff(commit, path) {
  const key = `commit-diff:${commit.oid}:${path}`;
  const tab = addOrSelectTab({ key: key, type: "diff", diffKind: "commit", diffContext: "full", diffLayout: defaultDiffLayout(), diffWrap: false, diffLinkHorizontal: true, oid: commit.oid, commitLabel: commit.shortOid || String(commit.oid).slice(0, 7), path: path, label: basename(path), loading: true, data: null, error: "" });
  if (!tab.data && tab.loading) await loadTab(tab);
  closeDrawerOnPhone();
}

// The URL names the active worktree, so a refresh answer that arrives after a
// worktree switch no longer matches and is dropped.
function tabRequestUrl(tab) {
  if (tab.type === "file") return withWorktree(`/api/file?path=${encodeURIComponent(tab.path)}`);
  if (tab.diffKind === "working") return withWorktree(`/api/git/diff?path=${encodeURIComponent(tab.path)}&context=${encodeURIComponent(tab.diffContext || "full")}`);
  return withWorktree(`/api/git/commit-diff?oid=${encodeURIComponent(tab.oid)}&path=${encodeURIComponent(tab.path)}&context=${encodeURIComponent(tab.diffContext || "full")}`);
}

async function loadTab(tab, force) {
  if (!force && tab.data) return;
  tab.loading = true;
  tab.error = "";
  renderTabs();
  if (state.activeTab === tab.key) renderMain();
  try {
    tab.data = await requestJson(tabRequestUrl(tab));
    tab.blame = null;
    tab.missing = false;
    if (tab.data.name) tab.label = tab.data.name;
  } catch (error) {
    if (error && error.code === "worktree_not_found") {
      tab.error = errorMessage(error);
    } else if (tab.type === "file" && error && error.status === 404) {
      tab.missing = true;
      if (!tab.data) tab.error = "This file does not exist in the selected checkout.";
    } else {
      tab.error = errorMessage(error);
    }
  }
  tab.loading = false;
  renderTabs();
  if (state.activeTab === tab.key) renderMain();
}

export async function refreshOpenTabs() {
  let tabsChanged = false;
  let activeChanged = false;
  const mutableTabs = state.tabs.filter(function (tab) {
    return !tab.loading && (tab.type === "file" || tab.diffKind === "working");
  });

  await Promise.all(mutableTabs.map(async function (tab) {
    const url = tabRequestUrl(tab);
    try {
      const data = await requestJson(url, { silent: true });
      if (!state.tabs.includes(tab) || tab.loading || tabRequestUrl(tab) !== url) return;
      const changed = !valuesMatch(tab.data, data) || Boolean(tab.error) || Boolean(tab.missing);
      if (!changed) return;
      if (tab.data && tab.data.kind === "pdf") releasePdfTab(tab);
      tab.data = data;
      tab.blame = null;
      tab.error = "";
      tab.missing = false;
      if (data.name) tab.label = data.name;
      tabsChanged = true;
      if (state.activeTab === tab.key) activeChanged = true;
    } catch (error) {
      if (!state.tabs.includes(tab) || tab.loading || tabRequestUrl(tab) !== url) return;
      if (!Number.isInteger(error && error.status)) return;
      if (tab.type === "file" && error.status === 404) {
        if (!tab.missing) {
          tab.missing = true;
          tab.error = "";
          tabsChanged = true;
        }
        return;
      }
      const message = errorMessage(error);
      if (tab.error === message) return;
      tab.error = message;
      tabsChanged = true;
      if (state.activeTab === tab.key) activeChanged = true;
    }
  }));

  if (tabsChanged) renderTabs();
  if (activeChanged) renderMainPreservingView();
}

function closeDrawerOnPhone() {
  if (window.matchMedia("(max-width: 700px)").matches) onCloseDrawer();
}

function basename(path) {
  return String(path).split("/").filter(Boolean).pop() || path || "Untitled";
}

function defaultDiffLayout() {
  return window.matchMedia("(max-width: 800px)").matches ? "line-by-line" : "side-by-side";
}

function releasePdfTab(tab) {
  if (tab.pdfZoomTimer) window.clearTimeout(tab.pdfZoomTimer);
  if (tab.pdfObserver) tab.pdfObserver.disconnect();
  const tileStage = tab.pdfTileStage;
  stopPdfTileUpdates(tab);
  if (tileStage) {
    tileStage.querySelectorAll(".pdf-page").forEach(function (page) { releasePdfTiles(page, true); });
  }
  tab.pdfTileStage = null;
  tab.pdfObserver = null;
  tab.pdfZoomTimer = null;
  tab.pdfRenderGeneration = (tab.pdfRenderGeneration || 0) + 1;
  if (tab.pdfLoadingTask) tab.pdfLoadingTask.destroy();
  tab.pdfLoadingTask = null;
  tab.pdfDocumentPromise = null;
}

function closeTab(key) {
  const index = state.tabs.findIndex(function (tab) { return tab.key === key; });
  if (index < 0) return;
  const closingTab = state.tabs[index];
  releasePdfTab(closingTab);
  const wasActive = state.activeTab === key;
  state.tabs.splice(index, 1);
  if (wasActive) {
    const next = state.tabs[Math.min(index, state.tabs.length - 1)];
    state.activeTab = next ? next.key : null;
  }
  renderTabs();
  renderMain();
}

function renderTabs() {
  els.tabs.replaceChildren();
  state.tabs.forEach(function (tab) {
    const wrapper = document.createElement("div");
    wrapper.className = `tab${state.activeTab === tab.key ? " is-active" : ""}${tab.missing ? " is-missing" : ""}`;
    wrapper.setAttribute("role", "presentation");
    const select = document.createElement("button");
    select.type = "button";
    select.className = "tab-select";
    select.setAttribute("role", "tab");
    select.setAttribute("aria-selected", String(state.activeTab === tab.key));
    select.title = tab.path;
    const kind = createFileIcon({ name: tab.label, type: "file", language: tab.data && tab.data.language }, false, "tab-kind");
    const label = document.createElement("span");
    label.className = "tab-label";
    label.textContent = tab.label;
    select.append(kind, label);
    if (tab.type === "diff") {
      const viewType = document.createElement("span");
      viewType.className = "tab-view-type";
      viewType.textContent = "DIFF";
      select.appendChild(viewType);
    }
    select.addEventListener("click", function () {
      state.activeTab = tab.key;
      renderTabs();
      renderMain();
    });
    const close = document.createElement("button");
    close.type = "button";
    close.className = "tab-close";
    close.setAttribute("aria-label", `Close ${tab.label}`);
    close.textContent = "x";
    close.addEventListener("click", function () { closeTab(tab.key); });
    wrapper.append(select, close);
    els.tabs.appendChild(wrapper);
  });
  const active = els.tabs.querySelector(".tab.is-active");
  if (active) active.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function renderMain() {
  resetChrome();
  els.shell.classList.remove("can-search-file");
  const tab = state.tabs.find(function (item) { return item.key === state.activeTab; });
  syncLocation(tab);
  if (!tab) {
    renderWelcome();
    return;
  }
  if (tab.loading) {
    els.main.innerHTML = '<div class="content-state"><div><span class="state-dot" aria-hidden="true"></span>Loading document...</div></div>';
    return;
  }
  if (tab.error) {
    els.main.innerHTML = `<div class="content-state error"><div><p>${escapeHtml(tab.error)}</p><button class="retry-button" type="button">Retry</button></div></div>`;
    els.main.querySelector("button").addEventListener("click", function () { loadTab(tab, true); });
    return;
  }
  if (tab.type === "file") renderFile(tab);
  else renderDiff(tab);
}

function renderMainPreservingView() {
  const tab = state.tabs.find(function (item) { return item.key === state.activeTab; });
  const scroller = activeScrollState && activeScrollState.scroller;
  const snapshot = scroller ? {
    left: scroller.scrollLeft,
    top: scroller.scrollTop,
    offset: activeScrollState.offset,
    overlay: activeScrollState.overlay,
    media: scroller.classList.contains("media-stage"),
    horizontal: scroller.scrollWidth ? (scroller.scrollLeft + scroller.clientWidth / 2) / scroller.scrollWidth : 0.5,
    vertical: scroller.scrollHeight ? (scroller.scrollTop + scroller.clientHeight / 2) / scroller.scrollHeight : 0.5
  } : null;
  if (tab && tab.fileSearchOpen && document.activeElement && document.activeElement.classList.contains("file-search-input")) {
    tab.refocusFileSearch = true;
  }
  if (tab && snapshot && snapshot.media) tab.pendingMediaPosition = snapshot;

  renderMain();

  const replacement = activeScrollState && activeScrollState.scroller;
  if (snapshot && replacement && !snapshot.media) {
    replacement.scrollLeft = snapshot.left;
    replacement.scrollTop = snapshot.top;
  }
  if (snapshot && activeScrollState) {
    activeScrollState.lastTop = activeScrollState.scroller.scrollTop;
    activeScrollState.offset = snapshot.offset;
    activeScrollState.overlay = snapshot.overlay;
    applyChromeOffset(activeScrollState);
  }
}

export function renderWelcome() {
  els.main.innerHTML = `
    <div class="welcome">
      <div class="welcome-stack">
        <img class="welcome-mark" src="/favicon.svg?v=20260727-33" alt="Code Browser">
        <div class="welcome-inner">
          <span class="welcome-kicker">READ ONLY / LOCAL</span>
          <h1>Trace the code.</h1>
          <p>Browse every file, inspect the working tree, and follow repository history without changing a byte.</p>
          <div class="welcome-actions">
            <button type="button" data-mode="explorer">Open Explorer</button>
            <button type="button" data-mode="git">View Git</button>
          </div>
        </div>
      </div>
    </div>`;
  els.main.querySelectorAll("[data-mode]").forEach(function (button) {
    button.addEventListener("click", function () {
      onNavigate(button.dataset.mode);
    });
  });
}

function formatBytes(value) {
  if (!Number.isFinite(value)) return "";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10240 ? 1 : 0)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function breadcrumb(path) {
  const pieces = String(path).split("/").filter(Boolean);
  return pieces.map(function (piece, index) {
    return `${index ? '<span class="crumb-separator">/</span>' : ""}<span class="crumb">${escapeHtml(piece)}</span>`;
  }).join("");
}

function renderFile(tab) {
  const data = tab.data || {};
  if (data.kind === "image" || data.kind === "pdf") {
    renderMedia(tab, data);
    return;
  }
  const markdownFile = isMarkdownPath(data.path || tab.path);
  if (markdownFile && Number.isInteger(tab.targetLine) && tab.targetLine) tab.markdownPreview = false;
  if (markdownFile && tab.markdownPreview) {
    renderMarkdownPreview(tab, data);
    return;
  }
  const content = normalizedSource(data.content);
  const language = highlightLanguageFor(data.language, data.path || tab.path);
  const needsLanguage = Boolean(language && (!window.hljs || !window.hljs.getLanguage(language)));
  const highlighted = highlightSource(content, language);
  const targetLine = Number.isInteger(tab.targetLine) ? tab.targetLine : 0;
  const targetMatch = projectSearchMatch(content, tab.targetMatch);
  const changesByLine = fileChangesByLine(data.changes);
  const lineNumbers = content.split("\n").map(function (_, index) {
    const line = index + 1;
    const classes = [];
    if (line === targetLine) classes.push("is-search-target");
    if (tab.linkRange && line >= tab.linkRange.start && line <= tab.linkRange.end) classes.push("is-link-target");
    (changesByLine.get(line) || []).forEach(function (kind) { classes.push(`source-change-${kind}`); });
    return `<span data-line="${line}"${classes.length ? ` class="${classes.join(" ")}"` : ""}>${line}</span>`;
  }).join("\n");
  // Blame needs Git: the file answer carries change markers only in a repository.
  const canBlame = Array.isArray(data.changes) && !tab.missing;
  const showBlame = canBlame && Boolean(tab.blameOn);
  if (showBlame) ensureBlame(tab);
  els.shell.classList.add("can-search-file");
  els.main.innerHTML = `
    <div class="document-view">
      <div class="document-bar">${breadcrumb(data.path || tab.path)}<span class="document-size">${escapeHtml(formatBytes(data.size))}</span>${markdownFile ? markdownToggle(false) : ""}${canBlame ? blameToggle(showBlame) : ""}<button class="document-search-button" type="button" aria-label="Find in file" title="Find in file"><svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5"/><path d="m12.5 12.5 4 4"/></svg></button></div>
      <div class="code-scroll" tabindex="0" aria-label="Read-only source code for ${escapeHtml(data.path || tab.path)}">
        <div class="source-table${showBlame ? " has-blame" : ""}">
          ${showBlame ? blameColumn(tab, content.split("\n").length) : ""}
          <pre class="source-line-numbers" aria-hidden="true">${lineNumbers}</pre>
          <pre class="source-code"><code class="hljs">${highlighted || " "}</code></pre>
        </div>
      </div>
    </div>`;
  const scroller = els.main.querySelector(".code-scroll");
  watchContentScroll(scroller);
  attachFileOverview(scroller, els.main.querySelector(".source-table"), data.changes || []);
  bindLineLinks(tab, els.main.querySelector(".source-table"));
  if (canBlame) bindBlame(tab);
  els.main.querySelector(".document-search-button").addEventListener("click", function () { openFileSearch(tab, scroller); });
  if (markdownFile) bindMarkdownToggle(tab);
  if (tab.fileSearchOpen) {
    const refocus = Boolean(tab.refocusFileSearch);
    tab.refocusFileSearch = false;
    mountFileSearch(tab, scroller, refocus);
  }
  if (targetLine) {
    if (!needsLanguage) {
      tab.targetLine = null;
      tab.targetMatch = null;
    }
    requestAnimationFrame(function () {
      scrollToLine(scroller, targetLine);
      if (targetMatch) highlightSourceOccurrence(scroller, targetMatch, true, "project-search-highlight");
    });
  }

  if (needsLanguage) {
    ensureHighlightLanguage(language).then(function (loaded) {
      if (loaded && state.activeTab === tab.key) {
        tab.refocusFileSearch = Boolean(tab.fileSearchOpen && document.activeElement && document.activeElement.classList.contains("file-search-input"));
        renderMain();
      } else if (!loaded) {
        tab.targetLine = null;
        tab.targetMatch = null;
      }
    });
  }
}

// Line numbers act as deep-link anchors: click marks a line, shift-click
// extends to a range, clicking the single marked line again clears it.
function bindLineLinks(tab, table) {
  const gutter = table.querySelector(".source-line-numbers");
  if (!gutter) return;
  if (tab.linkRange) {
    const first = gutter.querySelector(`[data-line="${tab.linkRange.start}"]`);
    const last = gutter.querySelector(`[data-line="${tab.linkRange.end}"]`) || gutter.lastElementChild;
    if (first && last) {
      const band = document.createElement("div");
      band.className = "line-link-band";
      band.style.top = `${gutter.offsetTop + first.offsetTop}px`;
      band.style.height = `${last.offsetTop + last.offsetHeight - first.offsetTop}px`;
      table.prepend(band);
    }
  }
  gutter.addEventListener("click", function (event) {
    const span = event.target.closest("[data-line]");
    if (!span) return;
    const line = Number(span.dataset.line);
    const range = tab.linkRange;
    if (event.shiftKey && range) tab.linkRange = { start: Math.min(range.start, line), end: Math.max(range.start, line) };
    else if (range && range.start === line && range.end === line) tab.linkRange = null;
    else tab.linkRange = { start: line, end: line };
    renderMainPreservingView();
  });
}

function blameToggle(active) {
  const label = active ? "Hide blame" : "Show who changed each line last";
  return `<button class="document-mode-button blame-toggle${active ? " is-active" : ""}" type="button" aria-pressed="${active}" aria-label="${label}" title="${label}">Blame</button>`;
}

function blameUrl(tab) {
  return withWorktree(`/api/git/blame?path=${encodeURIComponent(tab.path)}`);
}

// Loads the blame of the open file once per file version. The answer is kept
// only while it still matches the tab's file and worktree.
function ensureBlame(tab) {
  const url = blameUrl(tab);
  if (tab.blame && tab.blame.url === url) return;
  const request = { url: url, loading: true, data: null, error: "" };
  tab.blame = request;
  requestJson(url, { silent: true }).then(function (data) {
    request.data = data;
  }, function (error) {
    request.error = errorMessage(error);
  }).finally(function () {
    request.loading = false;
    if (tab.blame === request && state.activeTab === tab.key && tab.blameOn) renderMainPreservingView();
  });
}

function blameColumn(tab, lineCount) {
  const blame = tab.blame || { loading: true };
  if (blame.loading || blame.error || !blame.data) {
    const message = blame.loading ? "Loading blame..." : `Blame failed: ${blame.error || "no data"}`;
    return `<div class="source-blame" aria-label="Blame"><div class="source-blame-row is-range-start${blame.loading ? "" : " is-error"}" title="${escapeHtml(message)}">${escapeHtml(message)}</div></div>`;
  }
  const data = blame.data;
  const rows = [];
  (data.ranges || []).forEach(function (range, index) {
    const commit = range.oid ? (data.commits || {})[range.oid] : null;
    const shade = index % 2 ? " is-odd" : "";
    for (let offset = 0; offset < range.count; offset++) {
      if (offset) {
        rows.push(`<div class="source-blame-row${shade}${range.oid ? "" : " is-uncommitted"}"></div>`);
        continue;
      }
      if (!commit) {
        rows.push(`<div class="source-blame-row is-range-start is-uncommitted${shade}" title="Not committed yet">Not committed</div>`);
        continue;
      }
      const day = String(commit.date || "").slice(0, 10);
      const title = `${commit.shortOid} ${commit.subject}\n${commit.author}, ${day} (${commit.relativeDate})`;
      rows.push(`<div class="source-blame-row is-range-start${shade}"><button class="blame-commit" type="button" data-oid="${escapeHtml(range.oid)}" title="${escapeHtml(title)}"><span class="blame-date">${escapeHtml(day)}</span><span class="blame-author">${escapeHtml(commit.author)}</span><span class="blame-subject">${escapeHtml(commit.subject)}</span></button></div>`);
    }
  });
  // A file that changed after the blame was taken keeps its height aligned.
  for (let line = rows.length; line < lineCount; line++) rows.push('<div class="source-blame-row"></div>');
  return `<div class="source-blame" aria-label="Blame">${rows.slice(0, lineCount).join("")}</div>`;
}

function bindBlame(tab) {
  const toggle = els.main.querySelector(".blame-toggle");
  if (toggle) {
    toggle.addEventListener("click", function () {
      tab.blameOn = !tab.blameOn;
      blameDefault = tab.blameOn;
      renderMainPreservingView();
    });
  }
  const column = els.main.querySelector(".source-blame");
  if (!column) return;
  column.addEventListener("click", function (event) {
    const button = event.target.closest(".blame-commit");
    if (!button || !tab.blame || !tab.blame.data) return;
    const oid = button.dataset.oid;
    const commit = (tab.blame.data.commits || {})[oid] || {};
    openCommitDiff({ oid: oid, shortOid: commit.shortOid }, tab.path);
  });
}

function markdownToggle(active) {
  const label = active ? "Show source" : "Show Markdown preview";
  return `<button class="document-mode-button${active ? " is-active" : ""}" type="button" aria-pressed="${active}" aria-label="${label}" title="${label}">Preview</button>`;
}

function bindMarkdownToggle(tab) {
  const button = els.main.querySelector(".document-mode-button:not(.blame-toggle)");
  if (!button) return;
  button.addEventListener("click", function () {
    tab.markdownPreview = !tab.markdownPreview;
    tab.fileSearchOpen = false;
    renderMain();
  });
}

function mediaUrlFor(path) {
  return withWorktree(`/api/media?path=${encodeURIComponent(path)}`);
}

function renderMarkdownPreview(tab, data) {
  const path = data.path || tab.path;
  const shell = function (body) {
    return `
    <div class="document-view markdown-document-view">
      <div class="document-bar">${breadcrumb(path)}<span class="document-size">${escapeHtml(formatBytes(data.size))}</span>${markdownToggle(true)}</div>
      <div class="code-scroll markdown-scroll" tabindex="0" aria-label="Markdown preview of ${escapeHtml(path)}">${body}</div>
    </div>`;
  };

  if (!markdownReady()) {
    els.main.innerHTML = shell('<div class="content-state"><div><span class="state-dot" aria-hidden="true"></span>Rendering Markdown...</div></div>');
    bindMarkdownToggle(tab);
    ensureMarkdown().then(function () {
      if (state.activeTab === tab.key && tab.markdownPreview) renderMain();
    }, function (error) {
      if (state.activeTab !== tab.key || !tab.markdownPreview) return;
      const scroller = els.main.querySelector(".markdown-scroll");
      if (scroller) scroller.innerHTML = markdownLoadError(error);
    });
    return;
  }

  const content = String(data.content || "");
  if (!tab.markdownCache || tab.markdownCache.content !== content) {
    tab.markdownCache = { content: content, html: renderMarkdownHtml(content) };
  }
  els.main.innerHTML = shell('<article class="markdown-body"></article>');
  bindMarkdownToggle(tab);
  const scroller = els.main.querySelector(".markdown-scroll");
  const article = scroller.querySelector(".markdown-body");
  // Parse into an inert template first: images in a template never load, so
  // remote sources are replaced before the browser could fetch them.
  const template = document.createElement("template");
  template.innerHTML = tab.markdownCache.html;

  const scrollToAnchor = function (id) {
    const target = Array.prototype.find.call(article.querySelectorAll("[id]"), function (element) { return element.id === id; });
    if (target) target.scrollIntoView({ block: "start" });
  };
  enhanceMarkdown(template.content, path, mediaUrlFor, {
    openFile: function (targetPath, fragment) {
      openFile(targetPath, basename(targetPath), undefined, isMarkdownPath(targetPath) ? { markdownPreview: true, anchor: fragment } : undefined);
    },
    scrollToAnchor: scrollToAnchor
  });
  article.appendChild(template.content);
  watchContentScroll(scroller);
  if (tab.pendingAnchor) {
    const anchor = tab.pendingAnchor;
    tab.pendingAnchor = null;
    requestAnimationFrame(function () { scrollToAnchor(`user-content-${headingSlug(anchor)}`); });
  }
}

function fileChangesByLine(changes) {
  const byLine = new Map();
  (changes || []).forEach(function (change) {
    if (!Number.isInteger(change.line) || !change.kind) return;
    if (!byLine.has(change.line)) byLine.set(change.line, []);
    const kinds = byLine.get(change.line);
    if (!kinds.includes(change.kind)) kinds.push(change.kind);
  });
  return byLine;
}

function scrollToLine(scroller, line, focus) {
  const source = scroller.querySelector(".source-code");
  const lineHeight = Number.parseFloat(getComputedStyle(source).lineHeight) || 20;
  const chromeOffset = activeScrollState && activeScrollState.scroller === scroller
    ? chromeHeight(activeScrollState)
    : 0;
  scroller.scrollTop = Math.max(0, chromeOffset + (line - 1) * lineHeight - scroller.clientHeight / 3 + 7);
  if (focus !== false) scroller.focus({ preventScroll: true });
}

function activeSearchableTab() {
  const tab = state.tabs.find(function (item) { return item.key === state.activeTab; });
  return tab && tab.type === "file" && tab.data && tab.data.kind === "text" && !tab.markdownPreview ? tab : null;
}

function openActiveFileSearch() {
  const tab = activeSearchableTab();
  const scroller = els.main.querySelector(".code-scroll");
  if (!tab || !scroller) return false;
  openFileSearch(tab, scroller);
  return true;
}

function openFileSearch(tab, scroller) {
  tab.fileSearchOpen = true;
  mountFileSearch(tab, scroller, true);
}

function mountFileSearch(tab, scroller, focus) {
  let widget = els.main.querySelector(".file-search-widget");
  if (!widget) {
    widget = document.createElement("div");
    widget.className = "file-search-widget";
    widget.setAttribute("role", "search");
    widget.innerHTML = `
      <div class="file-search-query">
        <input class="file-search-input" type="search" aria-label="Find in file" placeholder="Find" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false">
        <button class="file-search-option" type="button" data-file-search-option="case" aria-label="Match case" title="Match Case">Aa</button>
        <button class="file-search-option whole-word-option" type="button" data-file-search-option="word" aria-label="Match whole word" title="Match Whole Word">ab</button>
      </div>
      <output class="file-search-count" aria-live="polite">0/0</output>
      <button type="button" data-file-search="previous" aria-label="Previous match" title="Previous match"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 12 5-5 5 5"/></svg></button>
      <button type="button" data-file-search="next" aria-label="Next match" title="Next match"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 8 5 5 5-5"/></svg></button>
      <button type="button" data-file-search="close" aria-label="Close find" title="Close find"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m6 6 8 8M14 6l-8 8"/></svg></button>`;
    els.main.querySelector(".document-view").appendChild(widget);
    const input = widget.querySelector(".file-search-input");
    input.value = tab.fileSearchQuery || "";
    input.addEventListener("input", function () { updateFileSearch(tab, scroller, input.value); });
    input.addEventListener("keydown", function (event) {
      if (event.key === "Escape") {
        closeFileSearch(tab, scroller);
      } else if (event.key === "Enter") {
        event.preventDefault();
        moveFileSearch(tab, scroller, event.shiftKey ? -1 : 1);
      }
    });
    widget.querySelectorAll("[data-file-search-option]").forEach(function (button) {
      const stateKey = button.dataset.fileSearchOption === "case" ? "fileSearchMatchCase" : "fileSearchWholeWord";
      button.classList.toggle("is-active", Boolean(tab[stateKey]));
      button.setAttribute("aria-pressed", String(Boolean(tab[stateKey])));
      button.addEventListener("click", function () {
        tab[stateKey] = !tab[stateKey];
        button.classList.toggle("is-active", tab[stateKey]);
        button.setAttribute("aria-pressed", String(tab[stateKey]));
        updateFileSearch(tab, scroller, input.value, true, true);
        input.focus();
      });
    });
    widget.querySelector('[data-file-search="previous"]').addEventListener("click", function () { moveFileSearch(tab, scroller, -1); });
    widget.querySelector('[data-file-search="next"]').addEventListener("click", function () { moveFileSearch(tab, scroller, 1); });
    widget.querySelector('[data-file-search="close"]').addEventListener("click", function () { closeFileSearch(tab, scroller); });
    updateFileSearch(tab, scroller, input.value, Boolean(input.value));
  }
  if (focus) {
    const input = widget.querySelector(".file-search-input");
    requestAnimationFrame(function () { input.focus(); input.select(); });
  }
}

function updateFileSearch(tab, scroller, query, navigate, reset) {
  const changed = query !== tab.fileSearchQuery || reset;
  tab.fileSearchQuery = query;
  tab.fileSearchMatches = [];
  if (query) {
    const needle = tab.fileSearchMatchCase ? query : query.toLocaleLowerCase("en-US");
    let offset = 0;
    normalizedSource(tab.data.content).split("\n").forEach(function (line, lineIndex) {
      const searchable = tab.fileSearchMatchCase ? line : line.toLocaleLowerCase("en-US");
      let column = searchable.indexOf(needle);
      while (column >= 0 && tab.fileSearchMatches.length < 5000) {
        if (!tab.fileSearchWholeWord || isWholeWord(line, column, query.length)) {
          tab.fileSearchMatches.push({ line: lineIndex + 1, column: column + 1, offset: offset + column, length: query.length });
        }
        column = searchable.indexOf(needle, column + Math.max(1, needle.length));
      }
      offset += line.length + 1;
    });
  }
  if (changed) tab.fileSearchIndex = tab.fileSearchMatches.length ? 0 : -1;
  else tab.fileSearchIndex = tab.fileSearchMatches.length ? Math.max(0, Math.min(tab.fileSearchIndex || 0, tab.fileSearchMatches.length - 1)) : -1;
  showFileSearchMatch(tab, scroller, navigate !== false);
}

function normalizedSource(content) {
  return String(content == null ? "" : content).replace(/\r\n?/g, "\n");
}

function projectSearchMatch(content, target) {
  if (!target || !Number.isInteger(target.line) || !Number.isInteger(target.column) || !target.query) return null;
  const lines = content.split("\n");
  const line = lines[target.line - 1];
  if (line == null) return null;
  const characters = Array.from(line);
  const start = Math.max(0, target.column - 1);
  const characterLength = Array.from(target.query).length;
  const offset = lines.slice(0, target.line - 1).reduce(function (total, value) { return total + value.length + 1; }, 0)
    + characters.slice(0, start).join("").length;
  const length = characters.slice(start, start + characterLength).join("").length;
  return length ? { offset: offset, length: length } : null;
}

function isWholeWord(line, start, length) {
  const before = Array.from(line.slice(0, start)).pop() || "";
  const after = Array.from(line.slice(start + length))[0] || "";
  return !isWordCharacter(before) && !isWordCharacter(after);
}

function isWordCharacter(character) {
  return Boolean(character && /[\p{L}\p{N}_]/u.test(character));
}

function moveFileSearch(tab, scroller, direction) {
  const matches = tab.fileSearchMatches || [];
  if (!matches.length) return;
  tab.fileSearchIndex = (tab.fileSearchIndex + direction + matches.length) % matches.length;
  showFileSearchMatch(tab, scroller, true);
}

function showFileSearchMatch(tab, scroller, navigate) {
  scroller.querySelectorAll(".source-line-numbers .is-search-target").forEach(function (line) { line.classList.remove("is-search-target"); });
  const previousHighlight = scroller.querySelector(".file-search-highlight");
  if (previousHighlight) previousHighlight.remove();
  const matches = tab.fileSearchMatches || [];
  const index = matches.length ? Math.max(0, tab.fileSearchIndex || 0) : -1;
  const widget = els.main.querySelector(".file-search-widget");
  if (widget) widget.querySelector(".file-search-count").textContent = `${index + 1}/${matches.length}`;
  if (index < 0) return;
  const match = matches[index];
  const marker = scroller.querySelector(`.source-line-numbers [data-line="${match.line}"]`);
  if (marker) marker.classList.add("is-search-target");
  if (navigate) scrollToLine(scroller, match.line, false);
  highlightFileSearchOccurrence(scroller, match, navigate);
}

function highlightFileSearchOccurrence(scroller, match, navigate) {
  highlightSourceOccurrence(scroller, match, navigate, "file-search-highlight");
}

function highlightSourceOccurrence(scroller, match, navigate, className) {
  const code = scroller.querySelector(".source-code code");
  const table = scroller.querySelector(".source-table");
  const range = textRange(code, match.offset, match.length);
  if (!range) return;
  const bounds = range.getBoundingClientRect();
  const tableBounds = table.getBoundingClientRect();
  const left = bounds.left - tableBounds.left;
  const top = bounds.top - tableBounds.top;
  if (navigate) scroller.scrollLeft = Math.max(0, left - scroller.clientWidth / 3);
  const highlight = document.createElement("span");
  highlight.className = className;
  highlight.style.left = `${left}px`;
  highlight.style.top = `${top}px`;
  highlight.style.width = `${Math.max(2, bounds.width)}px`;
  highlight.style.height = `${bounds.height}px`;
  table.appendChild(highlight);
}

function textRange(container, start, length) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const end = start + length;
  let offset = 0;
  let startNode = null;
  let startOffset = 0;
  let node;
  while ((node = walker.nextNode())) {
    const nextOffset = offset + node.data.length;
    if (!startNode && start <= nextOffset) {
      startNode = node;
      startOffset = Math.max(0, start - offset);
    }
    if (startNode && end <= nextOffset) {
      const range = document.createRange();
      range.setStart(startNode, startOffset);
      range.setEnd(node, Math.max(0, end - offset));
      return range;
    }
    offset = nextOffset;
  }
  return null;
}

function closeFileSearch(tab, scroller) {
  tab.fileSearchOpen = false;
  const widget = els.main.querySelector(".file-search-widget");
  if (widget) widget.remove();
  const highlight = scroller.querySelector(".file-search-highlight");
  if (highlight) highlight.remove();
  scroller.querySelectorAll(".source-line-numbers .is-search-target").forEach(function (line) { line.classList.remove("is-search-target"); });
  scroller.focus({ preventScroll: true });
}

function renderMedia(tab, data) {
  const path = data.path || tab.path;
  const version = data.modifiedNs ? `&version=${encodeURIComponent(data.modifiedNs)}` : "";
  const url = withWorktree(`/api/media?path=${encodeURIComponent(path)}${version}`);
  const label = escapeHtml(data.name || tab.label);
  if (!Number.isFinite(tab.mediaZoom)) tab.mediaZoom = 1;
  const viewer = data.kind === "pdf"
    ? '<div class="pdf-stage media-stage" tabindex="0"><div class="pdf-pages"><div class="content-state"><div><span class="state-dot" aria-hidden="true"></span>Loading PDF...</div></div></div></div>'
    : `<div class="image-stage media-stage" tabindex="0"><div class="image-plane"><img class="media-image" src="${url}" alt="${label}" draggable="false"></div></div>`;
  els.main.innerHTML = `
    <div class="document-view media-document-view">
      <div class="document-bar">${breadcrumb(path)}<span class="document-size">${escapeHtml(formatBytes(data.size))}</span></div>
      ${mediaToolbar(tab, data.kind)}
      ${viewer}
    </div>`;

  const stage = els.main.querySelector(".media-stage");
  bindMediaToolbar(tab, data, stage, url);
  bindMediaZoomGestures(tab, data, stage, url);
  watchContentScroll(stage);
  const image = els.main.querySelector(".media-image");
  if (image) {
    image.addEventListener("load", function () {
      applyImageZoom(tab, stage, image);
      restorePendingMediaPosition(tab, stage);
    });
    image.addEventListener("error", function () {
      els.main.querySelector(".image-stage").innerHTML = '<div class="content-state error"><div>The image could not be displayed.</div></div>';
    });
    if (image.complete && image.naturalWidth) {
      applyImageZoom(tab, stage, image);
      restorePendingMediaPosition(tab, stage);
    }
  } else {
    renderPdfPages(tab, stage, url);
  }
}

function restorePendingMediaPosition(tab, stage) {
  const position = tab.pendingMediaPosition;
  if (!position) return;
  tab.pendingMediaPosition = null;
  stage.scrollLeft = position.horizontal * stage.scrollWidth - stage.clientWidth / 2;
  stage.scrollTop = position.vertical * stage.scrollHeight - stage.clientHeight / 2;
  if (activeScrollState && activeScrollState.scroller === stage) activeScrollState.lastTop = stage.scrollTop;
}

function mediaToolbar(tab, kind) {
  const fitLabel = kind === "pdf" ? "Fit width" : "Fit image";
  return `
    <div class="media-toolbar" aria-label="Media zoom controls">
      <button type="button" data-media-zoom="out" aria-label="Zoom out" title="Zoom out">-</button>
      <output class="media-zoom-value" aria-live="polite">${Math.round(tab.mediaZoom * 100)}%</output>
      <button type="button" data-media-zoom="in" aria-label="Zoom in" title="Zoom in">+</button>
      <button type="button" data-media-zoom="fit">${fitLabel}</button>
    </div>`;
}

function bindMediaToolbar(tab, data, stage, url) {
  els.main.querySelectorAll("[data-media-zoom]").forEach(function (button) {
    button.addEventListener("click", function () {
      const action = button.dataset.mediaZoom;
      const zoom = action === "fit" ? 1 : tab.mediaZoom * (action === "in" ? MEDIA_ZOOM_STEP : 1 / MEDIA_ZOOM_STEP);
      setMediaZoom(tab, data, stage, url, zoom);
    });
  });
}

function bindMediaZoomGestures(tab, data, stage, url) {
  let pinchDistance = 0;
  let pinchZoom = tab.mediaZoom;
  stage.addEventListener("wheel", function (event) {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.1 : 1 / 1.1;
    setMediaZoom(tab, data, stage, url, tab.mediaZoom * factor, false, eventAnchor(stage, event.clientX, event.clientY));
  }, { passive: false });
  stage.addEventListener("touchstart", function (event) {
    if (event.touches.length !== 2) return;
    pinchDistance = touchDistance(event.touches);
    pinchZoom = tab.mediaZoom;
    if (data.kind === "pdf") tab.pdfGestureActive = true;
  }, { passive: true });
  stage.addEventListener("touchmove", function (event) {
    if (event.touches.length !== 2 || !pinchDistance) return;
    event.preventDefault();
    const midpoint = touchMidpoint(event.touches);
    setMediaZoom(
      tab,
      data,
      stage,
      url,
      pinchZoom * touchDistance(event.touches) / pinchDistance,
      true,
      eventAnchor(stage, midpoint.x, midpoint.y)
    );
  }, { passive: false });
  stage.addEventListener("touchend", function (event) {
    if (!pinchDistance || event.touches.length >= 2) return;
    pinchDistance = 0;
    if (data.kind === "pdf") {
      tab.pdfGestureActive = false;
      schedulePdfRender(tab, stage, url, 0);
    }
  });
  stage.addEventListener("touchcancel", function () {
    pinchDistance = 0;
    if (data.kind === "pdf") {
      tab.pdfGestureActive = false;
      schedulePdfRender(tab, stage, url, 0);
    }
  });
}

function touchDistance(touches) {
  return Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
}

function touchMidpoint(touches) {
  return {
    x: (touches[0].clientX + touches[1].clientX) / 2,
    y: (touches[0].clientY + touches[1].clientY) / 2
  };
}

function eventAnchor(stage, clientX, clientY) {
  const bounds = stage.getBoundingClientRect();
  return { x: clientX - bounds.left, y: clientY - bounds.top };
}

function setMediaZoom(tab, data, stage, url, zoom, deferPdf, anchor) {
  tab.mediaZoom = Math.min(MEDIA_ZOOM_MAX, Math.max(MEDIA_ZOOM_MIN, zoom));
  const value = els.main.querySelector(".media-zoom-value");
  if (value) value.textContent = `${Math.round(tab.mediaZoom * 100)}%`;
  const image = stage.querySelector(".media-image");
  if (image) applyImageZoom(tab, stage, image, anchor);
  else {
    previewPdfZoom(tab, stage, anchor);
    if (!deferPdf) schedulePdfRender(tab, stage, url);
  }
}

function previewPdfZoom(tab, stage, anchor) {
  const pages = stage.querySelector(".pdf-pages");
  if (!pages) return;
  const position = zoomAnchor(stage, anchor);
  pages.style.setProperty("--pdf-zoom", String(tab.mediaZoom));
  restoreZoomAnchor(stage, position);
}

function schedulePdfRender(tab, stage, url, delay) {
  if (tab.pdfZoomTimer) window.clearTimeout(tab.pdfZoomTimer);
  tab.pdfZoomPending = true;
  tab.pdfZoomTimer = window.setTimeout(function () {
    tab.pdfZoomTimer = null;
    renderPdfPages(tab, stage, url);
  }, delay == null ? PDF_ZOOM_RENDER_DELAY : delay);
}

function applyImageZoom(tab, stage, image, anchor) {
  if (!image.naturalWidth || !image.naturalHeight) return;
  const plane = stage.querySelector(".image-plane");
  const chrome = activeScrollState && activeScrollState.scroller === stage
    ? chromeHeight(activeScrollState)
    : TAB_BAR_HEIGHT + DOCUMENT_BAR_HEIGHT + TOOLBAR_HEIGHT;
  const availableWidth = Math.max(1, stage.clientWidth - 48);
  const availableHeight = Math.max(1, stage.clientHeight - chrome - 48);
  const fit = Math.min(availableWidth / image.naturalWidth, availableHeight / image.naturalHeight, 1);
  const width = image.naturalWidth * fit * tab.mediaZoom;
  const height = image.naturalHeight * fit * tab.mediaZoom;
  const position = zoomAnchor(stage, anchor);
  image.style.width = `${width}px`;
  image.style.height = `${height}px`;
  plane.style.width = `${Math.max(stage.clientWidth, width + 48)}px`;
  plane.style.height = `${Math.max(stage.clientHeight - chrome, height + 48)}px`;
  restoreZoomAnchor(stage, position);
}

function zoomAnchor(stage, anchor) {
  const x = Math.min(stage.clientWidth, Math.max(0, anchor ? anchor.x : stage.clientWidth / 2));
  const y = Math.min(stage.clientHeight, Math.max(0, anchor ? anchor.y : stage.clientHeight / 2));
  return {
    x: x,
    y: y,
    horizontal: stage.scrollWidth ? (stage.scrollLeft + x) / stage.scrollWidth : 0.5,
    vertical: stage.scrollHeight ? (stage.scrollTop + y) / stage.scrollHeight : 0.5
  };
}

function restoreZoomAnchor(stage, anchor) {
  stage.scrollLeft = anchor.horizontal * stage.scrollWidth - anchor.x;
  stage.scrollTop = anchor.vertical * stage.scrollHeight - anchor.y;
}

async function loadPdfJs() {
  if (!pdfJsPromise) {
    pdfJsPromise = import(PDFJS_URL).then(function (pdfjs) {
      pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
      return pdfjs;
    });
  }
  return pdfJsPromise;
}

async function pdfDocumentFor(tab, url) {
  if (!tab.pdfDocumentPromise) {
    const pdfjs = await loadPdfJs();
    // isEvalSupported: false keeps PDF.js within the page CSP (no new Function).
    tab.pdfLoadingTask = pdfjs.getDocument({ url: url, isEvalSupported: false });
    tab.pdfDocumentPromise = tab.pdfLoadingTask.promise;
  }
  return tab.pdfDocumentPromise;
}

async function renderPdfPages(tab, stage, url) {
  const pages = stage.querySelector(".pdf-pages");
  if (!pages) return;
  if (tab.pdfZoomTimer) window.clearTimeout(tab.pdfZoomTimer);
  tab.pdfZoomTimer = null;
  tab.pdfZoomPending = false;
  if (tab.pdfObserver) tab.pdfObserver.disconnect();
  stopPdfTileUpdates(tab);
  const generation = (tab.pdfRenderGeneration || 0) + 1;
  tab.pdfRenderGeneration = generation;
  const hadPages = Boolean(pages.querySelector(".pdf-page"));
  const centerX = stage.scrollWidth ? (stage.scrollLeft + stage.clientWidth / 2) / stage.scrollWidth : 0.5;
  const centerY = hadPages && stage.scrollHeight ? (stage.scrollTop + stage.clientHeight / 2) / stage.scrollHeight : 0;
  pages.style.setProperty("--pdf-zoom", String(tab.mediaZoom));
  if (!hadPages) pages.innerHTML = '<div class="content-state"><div><span class="state-dot" aria-hidden="true"></span>Loading PDF...</div></div>';
  try {
    const pdfDocument = await pdfDocumentFor(tab, url);
    if (generation !== tab.pdfRenderGeneration || !pages.isConnected) return;
    pages.querySelectorAll(".pdf-page").forEach(function (page) { releasePdfTiles(page, true); });
    pages.replaceChildren();
    const firstPage = await pdfDocument.getPage(1);
    const initialViewport = firstPage.getViewport({ scale: 1 });
    const fitScale = Math.max(0.1, (stage.clientWidth - 48) / initialViewport.width);
    const placeholderViewport = firstPage.getViewport({ scale: fitScale });
    for (let pageNumber = 1; pageNumber <= pdfDocument.numPages; pageNumber += 1) {
      const wrapper = document.createElement("figure");
      wrapper.className = "pdf-page";
      wrapper.dataset.pageNumber = String(pageNumber);
      const surface = document.createElement("div");
      surface.className = "pdf-page-surface";
      surface.style.width = `${placeholderViewport.width}px`;
      surface.style.height = `${placeholderViewport.height}px`;
      const tiles = document.createElement("div");
      tiles.className = "pdf-tile-layer";
      surface.appendChild(tiles);
      const caption = document.createElement("figcaption");
      caption.textContent = `Page ${pageNumber} of ${pdfDocument.numPages}`;
      wrapper.append(surface, caption);
      pages.appendChild(wrapper);
    }
    firstPage.cleanup();
    tab.pdfObserver = observePdfPages(tab, pdfDocument, stage, generation);
    bindPdfTileUpdates(tab, pdfDocument, stage, generation);
    if (generation === tab.pdfRenderGeneration && pages.isConnected) {
      stage.scrollLeft = centerX * stage.scrollWidth - stage.clientWidth / 2;
      stage.scrollTop = centerY * stage.scrollHeight - stage.clientHeight / 2;
      restorePendingMediaPosition(tab, stage);
    }
  } catch (error) {
    if (generation !== tab.pdfRenderGeneration || !pages.isConnected) return;
    pages.innerHTML = `<div class="content-state error"><div>${escapeHtml(error && error.message ? error.message : "The PDF could not be displayed.")}</div></div>`;
  }
}

function observePdfPages(tab, pdfDocument, stage, generation) {
  const observer = new IntersectionObserver(function (entries) {
    entries.forEach(function (entry) {
      const wrapper = entry.target;
      wrapper.dataset.visible = String(entry.isIntersecting);
      if (entry.isIntersecting) {
        updatePdfPageTiles(tab, pdfDocument, stage, wrapper, generation);
      } else {
        releasePdfTiles(wrapper, true);
      }
    });
  }, { root: stage, rootMargin: "900px 400px" });
  stage.querySelectorAll(".pdf-page").forEach(function (page) { observer.observe(page); });
  return observer;
}

function bindPdfTileUpdates(tab, pdfDocument, stage, generation) {
  stopPdfTileUpdates(tab);
  tab.pdfTileStage = stage;
  tab.pdfTileScrollHandler = function () {
    schedulePdfTileUpdate(tab, pdfDocument, stage, generation);
  };
  stage.addEventListener("scroll", tab.pdfTileScrollHandler, { passive: true });
  schedulePdfTileUpdate(tab, pdfDocument, stage, generation);
}

function stopPdfTileUpdates(tab) {
  if (tab.pdfTileFrame) window.cancelAnimationFrame(tab.pdfTileFrame);
  tab.pdfTileFrame = null;
  if (tab.pdfTileStage && tab.pdfTileScrollHandler) {
    tab.pdfTileStage.removeEventListener("scroll", tab.pdfTileScrollHandler);
  }
  tab.pdfTileScrollHandler = null;
}

function schedulePdfTileUpdate(tab, pdfDocument, stage, generation) {
  if (tab.pdfTileFrame || tab.pdfGestureActive || tab.pdfZoomPending) return;
  tab.pdfTileFrame = window.requestAnimationFrame(function () {
    tab.pdfTileFrame = null;
    if (generation !== tab.pdfRenderGeneration || !stage.isConnected) return;
    stage.querySelectorAll('.pdf-page[data-visible="true"]').forEach(function (wrapper) {
      updatePdfPageTiles(tab, pdfDocument, stage, wrapper, generation);
    });
  });
}

async function updatePdfPageTiles(tab, pdfDocument, stage, wrapper, generation) {
  if (wrapper.dataset.preparing === "true" || tab.pdfGestureActive || tab.pdfZoomPending) return;
  const surface = wrapper.querySelector(".pdf-page-surface");
  let page = wrapper.pdfPage;
  try {
    if (!page) {
      wrapper.dataset.preparing = "true";
      page = await pdfDocument.getPage(Number(wrapper.dataset.pageNumber));
      if (generation !== tab.pdfRenderGeneration || !wrapper.isConnected || wrapper.dataset.visible !== "true") {
        page.cleanup();
        return;
      }
      wrapper.pdfPage = page;
      const initialViewport = page.getViewport({ scale: 1 });
      wrapper.pdfFitScale = Math.max(0.1, (stage.clientWidth - 48) / initialViewport.width);
      const fittedViewport = page.getViewport({ scale: wrapper.pdfFitScale });
      surface.style.width = `${fittedViewport.width}px`;
      surface.style.height = `${fittedViewport.height}px`;
    }
    renderPdfTiles(tab, stage, wrapper, generation);
  } catch (error) {
    if (generation === tab.pdfRenderGeneration && wrapper.isConnected) {
      surface.innerHTML = `<div class="pdf-page-error">${escapeHtml(error && error.message ? error.message : "Page could not be rendered.")}</div>`;
    }
  } finally {
    wrapper.dataset.preparing = "false";
  }
}

function renderPdfTiles(tab, stage, wrapper, generation) {
  const surface = wrapper.querySelector(".pdf-page-surface");
  const layer = surface.querySelector(".pdf-tile-layer");
  const page = wrapper.pdfPage;
  if (!layer || !page || generation !== tab.pdfRenderGeneration) return;
  const stageBounds = stage.getBoundingClientRect();
  const pageBounds = surface.getBoundingClientRect();
  const left = Math.max(0, stageBounds.left - pageBounds.left - PDF_TILE_MARGIN);
  const top = Math.max(0, stageBounds.top - pageBounds.top - PDF_TILE_MARGIN);
  const right = Math.min(pageBounds.width, stageBounds.right - pageBounds.left + PDF_TILE_MARGIN);
  const bottom = Math.min(pageBounds.height, stageBounds.bottom - pageBounds.top + PDF_TILE_MARGIN);
  if (right <= left || bottom <= top) {
    releasePdfTiles(wrapper, false);
    return;
  }

  const firstColumn = Math.floor(left / PDF_TILE_SIZE);
  const lastColumn = Math.floor((right - 1) / PDF_TILE_SIZE);
  const firstRow = Math.floor(top / PDF_TILE_SIZE);
  const lastRow = Math.floor((bottom - 1) / PDF_TILE_SIZE);
  const desired = new Set();
  for (let row = firstRow; row <= lastRow; row += 1) {
    for (let column = firstColumn; column <= lastColumn; column += 1) {
      const key = `${column}:${row}`;
      desired.add(key);
      if (!layer.querySelector(`[data-tile="${key}"]`)) {
        renderPdfTile(tab, wrapper, generation, column, row);
      }
    }
  }
  layer.querySelectorAll("canvas").forEach(function (canvas) {
    if (!desired.has(canvas.dataset.tile)) removePdfTile(canvas);
  });
}

function renderPdfTile(tab, wrapper, generation, column, row) {
  const page = wrapper.pdfPage;
  const layer = wrapper.querySelector(".pdf-tile-layer");
  if (!page || !layer) return;
  const viewport = page.getViewport({ scale: wrapper.pdfFitScale * tab.mediaZoom });
  const x = column * PDF_TILE_SIZE;
  const y = row * PDF_TILE_SIZE;
  const width = Math.min(PDF_TILE_SIZE, viewport.width - x);
  const height = Math.min(PDF_TILE_SIZE, viewport.height - y);
  if (width <= 0 || height <= 0) return;
  const outputScale = Math.min(window.devicePixelRatio || 1, PDF_TILE_OUTPUT_SCALE_MAX);
  const canvas = document.createElement("canvas");
  canvas.className = "pdf-tile";
  canvas.dataset.tile = `${column}:${row}`;
  canvas.width = Math.ceil(width * outputScale);
  canvas.height = Math.ceil(height * outputScale);
  canvas.style.left = `${x / tab.mediaZoom}px`;
  canvas.style.top = `${y / tab.mediaZoom}px`;
  canvas.style.width = `${width / tab.mediaZoom}px`;
  canvas.style.height = `${height / tab.mediaZoom}px`;
  layer.appendChild(canvas);
  const transform = [outputScale, 0, 0, outputScale, -x * outputScale, -y * outputScale];
  const task = page.render({ canvasContext: canvas.getContext("2d"), viewport: viewport, transform: transform });
  canvas.pdfRenderTask = task;
  task.promise.catch(function (error) {
    if (error && error.name !== "RenderingCancelledException" && generation === tab.pdfRenderGeneration && canvas.isConnected) {
      canvas.classList.add("has-error");
    }
  }).finally(function () {
    canvas.pdfRenderTask = null;
  });
}

function removePdfTile(canvas) {
  const task = canvas.pdfRenderTask;
  if (task) task.cancel();
  canvas.remove();
  return task ? task.promise.catch(function () {}) : Promise.resolve();
}

function releasePdfTiles(wrapper, releasePage) {
  const pending = Array.from(wrapper.querySelectorAll(".pdf-tile"), removePdfTile);
  if (releasePage && wrapper.pdfPage) {
    const page = wrapper.pdfPage;
    wrapper.pdfPage = null;
    wrapper.pdfFitScale = null;
    Promise.allSettled(pending).then(function () { page.cleanup(); });
  }
}

function renderDiff(tab) {
  const diff = String((tab.data && tab.data.diff) || "");
  const title = tab.diffKind === "commit" ? `Commit ${tab.commitLabel}` : "Working tree";
  const header = diffHeader(tab, title);
  const toolbar = diffToolbar(tab);
  if (!diff.trim()) {
    els.main.innerHTML = `
      <div class="document-view diff-document-view">
        ${header}
        ${toolbar}
        <div class="content-state"><div>No textual diff is available.<br><small>The file may be binary, unchanged, or empty.</small></div></div>
      </div>`;
    bindDiffToolbar(tab);
    return;
  }

  els.main.innerHTML = `
    <div class="document-view diff-document-view">
      ${header}
      ${toolbar}
      <div class="diff-scroll" tabindex="0" aria-label="Diff for ${escapeHtml(tab.path)}">
        <div class="diff2html-host"></div>
      </div>
    </div>`;
  bindDiffToolbar(tab);
  const scroller = els.main.querySelector(".diff-scroll");
  watchContentScroll(scroller);

  const target = els.main.querySelector(".diff2html-host");
  const layout = tab.diffLayout || defaultDiffLayout();
  target.classList.add(layout === "side-by-side" ? "layout-side-by-side" : "layout-line-by-line");
  target.classList.toggle("wrap-lines", Boolean(tab.diffWrap));
  if (!window.Diff2HtmlUI) {
    target.innerHTML = `<pre class="raw-diff">${escapeHtml(diff)}</pre>`;
    attachDiffOverview(scroller, target);
    return;
  }

  try {
    const configuration = {
      colorScheme: "dark",
      diffStyle: "word",
      drawFileList: false,
      fileContentToggle: false,
      highlight: true,
      highlightLanguages: getDiffHighlightLanguages(),
      matching: "lines",
      outputFormat: layout,
      stickyFileHeaders: false,
      synchronisedScroll: tab.diffLinkHorizontal !== false
    };
    const viewer = new window.Diff2HtmlUI(target, diff, configuration, window.hljs);
    viewer.draw();
    if (layout === "side-by-side") useSharedVerticalDiffScroll(target);
  } catch (_) {
    target.innerHTML = `<pre class="raw-diff">${escapeHtml(diff)}</pre>`;
  }
  attachDiffOverview(scroller, target);

  const language = highlightLanguageFor("", tab.path);
  if (language && (!window.hljs || !window.hljs.getLanguage(language))) {
    ensureHighlightLanguage(language).then(function (loaded) {
      if (loaded && state.activeTab === tab.key) renderMain();
    });
  }
}

function diffHeader(tab, title) {
  const data = tab.data || {};
  const status = String(data.status || "").charAt(0).toUpperCase();
  const classes = { A: "added", C: "added", D: "deleted", R: "added", U: data.kind === "untracked" ? "untracked" : "conflict" };
  const statusMarkup = status
    ? `<span class="status-code diff-header-status ${classes[status] || ""}" aria-label="File status ${escapeHtml(status)}">${escapeHtml(status)}</span>`
    : "";
  const additions = Number.isInteger(data.additions) ? data.additions : 0;
  const deletions = Number.isInteger(data.deletions) ? data.deletions : 0;
  return `<div class="document-bar">${statusMarkup}${breadcrumb(tab.path)}<span class="diff-line-stats" aria-label="${additions} added lines, ${deletions} removed lines"><span class="diff-additions">+${additions}</span><span class="diff-deletions">-${deletions}</span></span><span class="document-size">${escapeHtml(title)}</span></div>`;
}

function diffToolbar(tab) {
  const context = tab.diffContext || "full";
  const layout = tab.diffLayout || defaultDiffLayout();
  return `
    <div class="diff-toolbar" aria-label="Diff display options">
      <div class="diff-control-group" role="group" aria-label="Diff context">
        <span class="diff-control-label">Context</span>
        <button type="button" data-diff-context="full" aria-label="Full file context" title="Full file context" aria-pressed="${context === "full"}">${diffToolbarIcon("full")}<span>Full file</span></button>
        <button type="button" data-diff-context="compact" aria-label="Compact context" title="Compact context" aria-pressed="${context === "compact"}">${diffToolbarIcon("compact")}<span>Compact</span></button>
      </div>
      <div class="diff-control-group" role="group" aria-label="Diff layout">
        <span class="diff-control-label">Layout</span>
        <button type="button" data-diff-layout="line-by-line" aria-label="Inline layout" title="Inline layout" aria-pressed="${layout === "line-by-line"}">${diffToolbarIcon("inline")}<span>Inline</span></button>
        <button type="button" data-diff-layout="side-by-side" aria-label="Side-by-side layout" title="Side-by-side layout" aria-pressed="${layout === "side-by-side"}">${diffToolbarIcon("split")}<span>Side by side</span></button>
      </div>
      <div class="diff-control-group" role="group" aria-label="Line wrapping">
        <button type="button" data-diff-wrap aria-label="Wrap text" title="Wrap text" aria-pressed="${Boolean(tab.diffWrap)}">${diffToolbarIcon("wrap")}<span>Wrap text</span></button>
      </div>
      <div class="diff-control-group" role="group" aria-label="Horizontal scrolling">
        <button type="button" data-diff-link-horizontal aria-label="Link horizontal scrolling" title="Link horizontal scrolling" aria-pressed="${tab.diffLinkHorizontal !== false}">${diffToolbarIcon("link")}<span>Link scroll</span></button>
      </div>
    </div>`;
}

function diffToolbarIcon(name) {
  const paths = {
    full: '<path d="M5 2.5h7l3 3v12H5zM12 2.5v3h3M7.5 9h5M7.5 12h5M7.5 15h5"/>',
    compact: '<path d="M4 5h12M6.5 9h7M6.5 13h7M4 17h12M10 2v4M8.5 4.5 10 6l1.5-1.5M10 18v-4M8.5 15.5 10 14l1.5 1.5"/>',
    inline: '<rect x="4" y="3" width="12" height="14" rx="1"/><path d="M7 7h6M7 10h6M7 13h6"/>',
    split: '<rect x="2.5" y="3" width="15" height="14" rx="1"/><path d="M10 3v14M5 7h2.5M12.5 7H15M5 10h2.5M12.5 10H15M5 13h2.5M12.5 13H15"/>',
    wrap: '<path d="M3 5h11M3 9h12.5a2.5 2.5 0 0 1 0 5H11M3 13h5M13 12l-2 2 2 2"/>',
    link: '<path d="m8 12 4-4M6.5 14.5l-1 1a2.8 2.8 0 0 1-4-4l3-3a2.8 2.8 0 0 1 4 0M13.5 5.5l1-1a2.8 2.8 0 0 1 4 4l-3 3a2.8 2.8 0 0 1-4 0"/>'
  };
  return `<svg class="diff-control-icon" viewBox="0 0 20 20" aria-hidden="true">${paths[name]}</svg>`;
}

function bindDiffToolbar(tab) {
  els.main.querySelectorAll("[data-diff-context]").forEach(function (button) {
    button.addEventListener("click", function () {
      const context = button.dataset.diffContext;
      if (tab.diffContext === context) return;
      tab.diffContext = context;
      tab.data = null;
      loadTab(tab, true);
    });
  });
  els.main.querySelectorAll("[data-diff-layout]").forEach(function (button) {
    button.addEventListener("click", function () {
      const layout = button.dataset.diffLayout;
      if (tab.diffLayout === layout) return;
      tab.diffLayout = layout;
      renderMain();
    });
  });
  const wrap = els.main.querySelector("[data-diff-wrap]");
  wrap.addEventListener("click", function () {
    tab.diffWrap = !tab.diffWrap;
    renderMain();
  });
  const linkHorizontal = els.main.querySelector("[data-diff-link-horizontal]");
  linkHorizontal.addEventListener("click", function () {
    tab.diffLinkHorizontal = tab.diffLinkHorizontal === false;
    renderMain();
  });
}

function useSharedVerticalDiffScroll(target) {
  const scroller = target.closest(".diff-scroll");
  if (!scroller) return;
  target.querySelectorAll(".d2h-file-side-diff").forEach(function (pane) {
    pane.scrollTop = 0;
    pane.addEventListener("scroll", function () {
      if (pane.scrollTop) pane.scrollTop = 0;
    });
    pane.addEventListener("wheel", function (event) {
      if (!event.deltaY) return;
      const scale = event.deltaMode === 1 ? 16 : (event.deltaMode === 2 ? scroller.clientHeight : 1);
      scroller.scrollTop += event.deltaY * scale;
      if (event.deltaX) pane.scrollLeft += event.deltaX * scale;
      event.preventDefault();
    }, { passive: false });
  });
}

function attachDiffOverview(scroller, target) {
  if (!scroller || !target) return;
  const documentView = scroller.closest(".diff-document-view");
  if (!documentView) return;
  const overview = document.createElement("div");
  overview.className = "diff-overview";
  overview.setAttribute("aria-hidden", "true");
  overview.innerHTML = '<div class="diff-overview-track"><div class="diff-overview-markers"></div><div class="diff-overview-thumb"></div></div>';
  documentView.appendChild(overview);
  const track = overview.querySelector(".diff-overview-track");
  const markerLayer = overview.querySelector(".diff-overview-markers");
  const thumb = overview.querySelector(".diff-overview-thumb");
  let hideTimer = null;
  let updateFrame = null;

  function scheduleHide() {
    window.clearTimeout(hideTimer);
    hideTimer = window.setTimeout(function () {
      overview.classList.remove("is-visible");
    }, DIFF_OVERVIEW_HIDE_DELAY);
  }

  function reveal() {
    overview.classList.add("is-visible");
    scheduleHide();
  }

  function updateThumb() {
    updateFrame = null;
    const trackHeight = track.clientHeight;
    const scrollHeight = scroller.scrollHeight;
    if (!trackHeight || !scrollHeight) return;
    const scale = trackHeight / scrollHeight;
    const thumbHeight = scroller.clientHeight * scale;
    thumb.style.height = `${thumbHeight}px`;
    thumb.style.transform = `translateY(${scroller.scrollTop * scale}px)`;
  }

  function scheduleUpdate() {
    if (updateFrame) return;
    updateFrame = window.requestAnimationFrame(updateThumb);
  }

  function renderMarkers() {
    markerLayer.replaceChildren();
    const trackHeight = track.clientHeight;
    const contentHeight = scroller.scrollHeight;
    if (!trackHeight || !contentHeight) return;
    const targetTop = target.getBoundingClientRect().top;
    const targetOffset = target.offsetTop;
    const bins = new Map();
    target.querySelectorAll(".d2h-ins, .d2h-del").forEach(function (cell) {
      const row = cell.closest("tr");
      if (!row) return;
      const pixel = Math.max(0, Math.min(trackHeight - 2,
        Math.round((targetOffset + row.getBoundingClientRect().top - targetTop) * trackHeight / contentHeight)));
      const current = bins.get(pixel) || { added: false, deleted: false };
      current.added = current.added || cell.classList.contains("d2h-ins");
      current.deleted = current.deleted || cell.classList.contains("d2h-del");
      bins.set(pixel, current);
    });
    bins.forEach(function (change, pixel) {
      const marker = document.createElement("span");
      marker.className = `diff-overview-marker ${change.added && change.deleted ? "modified" : (change.added ? "added" : "deleted")}`;
      marker.style.transform = `translateY(${pixel}px)`;
      markerLayer.appendChild(marker);
    });
  }

  function updateGeometry() {
    const sampleLine = target.querySelector(".d2h-diff-table");
    const lineHeight = sampleLine
      ? Number.parseFloat(getComputedStyle(sampleLine).lineHeight) || 20
      : 20;
    const scrollBeyond = `${Math.max(40, scroller.clientHeight - lineHeight)}px`;
    if (target.style.getPropertyValue("--diff-scroll-beyond") !== scrollBeyond)
      target.style.setProperty("--diff-scroll-beyond", scrollBeyond);
    renderMarkers();
    updateThumb();
  }

  scroller.addEventListener("scroll", function () {
    scheduleUpdate();
    reveal();
  }, { passive: true });
  scroller.addEventListener("chromechange", updateGeometry);
  const resizeObserver = new ResizeObserver(function () {
    updateGeometry();
  });
  resizeObserver.observe(scroller);
  resizeObserver.observe(target);
  resizeObserver.observe(track);
  requestAnimationFrame(function () {
    updateGeometry();
    reveal();
  });
  if (activeScrollState && activeScrollState.scroller === scroller) {
    activeScrollState.dispose = function () {
      resizeObserver.disconnect();
      scroller.removeEventListener("chromechange", updateGeometry);
      window.clearTimeout(hideTimer);
      window.cancelAnimationFrame(updateFrame);
    };
  }
}

function attachFileOverview(scroller, sourceTable, changes) {
  if (!scroller || !sourceTable) return;
  const documentView = scroller.closest(".document-view");
  if (!documentView) return;
  const overview = document.createElement("div");
  overview.className = "diff-overview file-overview";
  overview.setAttribute("aria-hidden", "true");
  overview.innerHTML = '<div class="diff-overview-track"><div class="diff-overview-markers"></div><div class="diff-overview-thumb"></div></div>';
  documentView.appendChild(overview);
  const track = overview.querySelector(".diff-overview-track");
  const markerLayer = overview.querySelector(".diff-overview-markers");
  const thumb = overview.querySelector(".diff-overview-thumb");
  let hideTimer = null;
  let updateFrame = null;

  function scheduleHide() {
    window.clearTimeout(hideTimer);
    hideTimer = window.setTimeout(function () {
      overview.classList.remove("is-visible");
    }, DIFF_OVERVIEW_HIDE_DELAY);
  }

  function reveal() {
    overview.classList.add("is-visible");
    scheduleHide();
  }

  function updateThumb() {
    updateFrame = null;
    const trackHeight = track.clientHeight;
    const scrollHeight = scroller.scrollHeight;
    if (!trackHeight || !scrollHeight) return;
    const scale = trackHeight / scrollHeight;
    thumb.style.height = `${scroller.clientHeight * scale}px`;
    thumb.style.transform = `translateY(${scroller.scrollTop * scale}px)`;
  }

  function scheduleUpdate() {
    if (updateFrame) return;
    updateFrame = window.requestAnimationFrame(updateThumb);
  }

  function renderMarkers() {
    markerLayer.replaceChildren();
    const trackHeight = track.clientHeight;
    const contentHeight = scroller.scrollHeight;
    if (!trackHeight || !contentHeight) return;
    const tableTop = sourceTable.getBoundingClientRect().top;
    const tableOffset = sourceTable.offsetTop;
    const bins = new Map();
    (changes || []).forEach(function (change) {
      const line = sourceTable.querySelector(`.source-line-numbers [data-line="${change.line}"]`);
      if (!line) return;
      const pixel = Math.max(0, Math.min(trackHeight - 2,
        Math.round((tableOffset + line.getBoundingClientRect().top - tableTop) * trackHeight / contentHeight)));
      const current = bins.get(pixel) || { added: false, modified: false, deleted: false };
      if (Object.hasOwn(current, change.kind)) current[change.kind] = true;
      bins.set(pixel, current);
    });
    bins.forEach(function (change, pixel) {
      const marker = document.createElement("span");
      let kind = change.modified ? "edited" : (change.added ? "added" : "deleted");
      if (change.deleted && (change.modified || change.added)) kind = "edited-deleted";
      marker.className = `diff-overview-marker ${kind}`;
      marker.style.transform = `translateY(${pixel}px)`;
      markerLayer.appendChild(marker);
    });
  }

  function updateGeometry() {
    renderMarkers();
    updateThumb();
  }

  scroller.addEventListener("scroll", function () {
    scheduleUpdate();
    reveal();
  }, { passive: true });
  scroller.addEventListener("chromechange", updateGeometry);
  const resizeObserver = new ResizeObserver(updateGeometry);
  resizeObserver.observe(scroller);
  resizeObserver.observe(sourceTable);
  resizeObserver.observe(track);
  requestAnimationFrame(function () {
    updateGeometry();
    reveal();
  });
  if (activeScrollState && activeScrollState.scroller === scroller) {
    activeScrollState.dispose = function () {
      resizeObserver.disconnect();
      scroller.removeEventListener("chromechange", updateGeometry);
      window.clearTimeout(hideTimer);
      window.cancelAnimationFrame(updateFrame);
    };
  }
}

function watchContentScroll(scroller) {
  if (!scroller) return;
  const scrollState = {
    scroller: scroller,
    lastTop: scroller.scrollTop,
    offset: 0,
    overlay: false,
    hasToolbar: Boolean(els.main.querySelector(".diff-toolbar, .media-toolbar"))
  };
  activeScrollState = scrollState;
  scrollState.offset = Math.min(chromeHeight(scrollState), scroller.scrollTop);
  applyChromeOffset(scrollState);
  scroller.addEventListener("wheel", function (event) {
    if (!scrollState.overlay || event.ctrlKey || event.metaKey || !event.deltaY) return;
    const scale = event.deltaMode === 1 ? 16 : (event.deltaMode === 2 ? scroller.clientHeight : 1);
    const delta = event.deltaY * scale;
    if (!event.defaultPrevented) {
      event.preventDefault();
      scroller.scrollTop += delta;
    }
    scrollState.lastTop = scroller.scrollTop;
    scrollState.offset = Math.max(0, Math.min(chromeHeight(scrollState), scrollState.offset + delta));
    if (scrollState.offset >= chromeHeight(scrollState) || scroller.scrollTop <= 0)
      scrollState.overlay = false;
    applyChromeOffset(scrollState);
  }, { passive: false });
  let touchY = null;
  scroller.addEventListener("touchstart", function (event) {
    touchY = event.touches.length === 1 ? event.touches[0].clientY : null;
  }, { passive: true });
  scroller.addEventListener("touchmove", function (event) {
    if (touchY == null || event.touches.length !== 1) return;
    const nextY = event.touches[0].clientY;
    const delta = touchY - nextY;
    if (scrollState.overlay && delta > 0 &&
        scroller.scrollTop >= scroller.scrollHeight - scroller.clientHeight - 1) {
      scrollState.offset = Math.min(chromeHeight(scrollState), scrollState.offset + delta);
      if (scrollState.offset >= chromeHeight(scrollState)) scrollState.overlay = false;
      applyChromeOffset(scrollState);
    }
    touchY = nextY;
  }, { passive: true });
  scroller.addEventListener("touchend", function () { touchY = null; }, { passive: true });
  scroller.addEventListener("touchcancel", function () { touchY = null; }, { passive: true });
  let animationFrame = 0;
  scroller.addEventListener("scroll", function () {
    if (animationFrame) return;
    animationFrame = window.requestAnimationFrame(function () {
      animationFrame = 0;
      if (activeScrollState !== scrollState) return;
      const top = scroller.scrollTop;
      const delta = top - scrollState.lastTop;
      scrollState.lastTop = top;
      const totalHeight = chromeHeight(scrollState);
      if (scrollState.overlay) {
        scrollState.offset = Math.max(0, Math.min(totalHeight, scrollState.offset + delta));
        if (scrollState.offset >= totalHeight || top <= 0) scrollState.overlay = false;
      } else {
        scrollState.offset = Math.min(totalHeight, top);
      }
      applyChromeOffset(scrollState);
    });
  }, { passive: true });
}

function applyChromeOffset(scrollState) {
  const totalHeight = chromeHeight(scrollState);
  scrollState.offset = Math.max(0, Math.min(totalHeight, scrollState.offset));
  const offsetChanged = scrollState.appliedOffset !== scrollState.offset;
  scrollState.appliedOffset = scrollState.offset;
  els.shell.style.setProperty("--chrome-offset", `${scrollState.offset}px`);
  els.shell.style.setProperty("--chrome-visible-height", `${totalHeight - scrollState.offset}px`);
  els.shell.classList.toggle("is-chrome-overlay", scrollState.overlay);
  els.shell.classList.toggle("is-reading", scrollState.offset >= totalHeight);
  if (offsetChanged) scrollState.scroller.dispatchEvent(new Event("chromechange"));
}

function revealChrome() {
  if (!activeScrollState) return;
  activeScrollState.lastTop = activeScrollState.scroller.scrollTop;
  activeScrollState.overlay = true;
  activeScrollState.offset = 0;
  applyChromeOffset(activeScrollState);
}

function chromeHeight(scrollState) {
  return TAB_BAR_HEIGHT + DOCUMENT_BAR_HEIGHT + (scrollState.hasToolbar ? TOOLBAR_HEIGHT : 0);
}

function resetChrome() {
  if (activeScrollState) {
    if (activeScrollState.dispose) activeScrollState.dispose();
  }
  activeScrollState = null;
  els.shell.style.removeProperty("--chrome-offset");
  els.shell.style.removeProperty("--chrome-visible-height");
  els.shell.classList.remove("is-chrome-overlay");
  els.shell.classList.remove("is-reading");
}
