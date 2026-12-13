import { errorMessage, getWorktree, requestJson } from "./api.js";
import { createFileIcon } from "./icons.js?v=20260727-14";

const els = {
  explorerMode: document.getElementById("explorer-mode"),
  gitMode: document.getElementById("git-mode"),
  searchMode: document.getElementById("search-mode"),
  sidebarContent: document.getElementById("sidebar-content"),
  sidebarRepoName: document.getElementById("sidebar-repo-name"),
  sidebarRepoPath: document.getElementById("sidebar-repo-path"),
  worktreeSelect: document.getElementById("worktree-select")
};

const state = {
  info: null,
  infoError: "",
  knownWorktrees: [],
  mode: "explorer",
  gitSection: "changes",
  tree: new Map(),
  expandedDirs: new Set(),
  gitStatus: null,
  gitStatusError: "",
  commits: null,
  commitsError: "",
  expandedCommits: new Set(),
  commitDetails: new Map(),
  searchQuery: "",
  searchResult: null,
  searchError: "",
  searchLoading: false,
  searchRequest: 0,
  searchMatchCase: false,
  searchWholeWord: false,
  collapsedSearchFiles: new Set()
};

let onOpenFile = function () {};
let onOpenWorkingDiff = function () {};
let onOpenCommitDiff = function () {};
let onSelectWorktree = function () {};

function valuesMatch(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function initSidebar(callbacks) {
  onOpenFile = callbacks.onOpenFile;
  onOpenWorkingDiff = callbacks.onOpenWorkingDiff;
  onOpenCommitDiff = callbacks.onOpenCommitDiff;
  if (typeof callbacks.onSelectWorktree === "function") onSelectWorktree = callbacks.onSelectWorktree;
  els.worktreeSelect.addEventListener("change", function () {
    onSelectWorktree(els.worktreeSelect.value);
  });
  els.explorerMode.addEventListener("click", function () { switchMode("explorer"); });
  els.gitMode.addEventListener("click", function () { switchMode("git"); });
  els.searchMode.addEventListener("click", function () { switchMode("search"); });
}

export async function loadInfo() {
  state.infoError = "";
  try {
    state.info = await requestJson("/api/info");
    if (Array.isArray(state.info.worktrees)) state.knownWorktrees = state.info.worktrees;
  } catch (error) {
    state.info = null;
    state.infoError = errorMessage(error);
  }
  renderIdentity();
  return state.info;
}

// Local addition: after the active worktree changed, everything the sidebar
// holds belongs to the old checkout. Expanded folders and the search query
// carry over; their contents are loaded again from the new checkout.
export async function resetForWorktree() {
  state.tree = new Map();
  state.gitStatus = null;
  state.gitStatusError = "";
  state.commits = null;
  state.commitsError = "";
  state.expandedCommits = new Set();
  state.commitDetails = new Map();
  state.searchResult = null;
  state.searchError = "";
  state.searchRequest += 1;
  await loadInfo();
  for (const path of state.expandedDirs) {
    if (path) loadTree(path);
  }
  switchMode(state.mode);
  if (state.mode === "search" && state.searchQuery) runSearch(state.searchQuery);
}

export async function refreshSidebarState() {
  let identityChanged = false;
  let explorerChanged = false;
  let gitChanged = false;
  let searchChanged = false;
  const requests = [];

  requests.push((async function () {
    try {
      const worktree = getWorktree();
      const info = await requestJson("/api/info", { silent: true });
      if (worktree !== getWorktree()) return;
      if (Array.isArray(info.worktrees)) state.knownWorktrees = info.worktrees;
      if (!valuesMatch(state.info, info)) {
        state.info = info;
        state.infoError = "";
        identityChanged = true;
      }
    } catch (error) {
      // Keep the last usable snapshot during transient polling failures;
      // a worktree that was removed meanwhile is reported, though.
      if (error && error.code === "worktree_not_found" && state.info) {
        state.info = null;
        state.infoError = errorMessage(error);
        identityChanged = true;
      }
    }
  })());

  for (const [path, tree] of state.tree.entries()) {
    if (tree.loading) continue;
    requests.push((async function () {
      try {
        const data = await requestJson(`/api/tree?path=${encodeURIComponent(path)}`, { silent: true });
        const refreshed = { loading: false, entries: data.entries || [], error: "" };
        if (state.tree.get(path) === tree && !valuesMatch(tree, refreshed)) {
          state.tree.set(path, refreshed);
          explorerChanged = true;
        }
      } catch (_) {
        // Parent directory refreshes remove entries that no longer exist.
      }
    })());
  }

  if (state.gitStatus && !state.gitStatus.loading) {
    const status = state.gitStatus;
    requests.push((async function () {
      try {
        const refreshed = await requestJson("/api/git/status", { silent: true });
        if (state.gitStatus === status && !valuesMatch(status, refreshed)) {
          state.gitStatus = refreshed;
          state.gitStatusError = "";
          gitChanged = true;
        }
      } catch (_) {
        // Keep the last usable snapshot during transient polling failures.
      }
    })());
  }

  if (state.commits && !state.commits.loading) {
    const commits = state.commits;
    requests.push((async function () {
      try {
        const refreshed = await requestJson("/api/git/commits?limit=50", { silent: true });
        if (state.commits === commits && !valuesMatch(commits, refreshed)) {
          state.commits = refreshed;
          state.commitsError = "";
          gitChanged = true;
        }
      } catch (_) {
        // Keep the last usable snapshot during transient polling failures.
      }
    })());
  }

  const searchInputFocused = document.activeElement && document.activeElement.classList.contains("search-input");
  if (state.searchResult && state.searchQuery && !searchInputFocused) {
    const result = state.searchResult;
    const query = state.searchQuery;
    requests.push((async function () {
      try {
        const refreshed = await requestJson(
          `/api/search?q=${encodeURIComponent(query)}&case=${state.searchMatchCase}&word=${state.searchWholeWord}`,
          { silent: true },
        );
        if (state.searchResult === result && state.searchQuery === query && !valuesMatch(result, refreshed)) {
          state.searchResult = refreshed;
          state.searchError = "";
          searchChanged = true;
        }
      } catch (_) {
        // Keep the last usable snapshot during transient polling failures.
      }
    })());
  }

  await Promise.all(requests);

  if (identityChanged) renderIdentity();
  if (
    (state.mode === "explorer" && (explorerChanged || gitChanged))
    || (state.mode === "git" && gitChanged)
    || (state.mode === "search" && searchChanged)
  ) {
    renderSidebar();
  }
}

function renderIdentity() {
  renderWorktreeSelect();
  if (!state.info) {
    els.sidebarRepoName.textContent = "Repository";
    els.sidebarRepoPath.textContent = state.infoError || "Repository unavailable";
    return;
  }
  const root = state.info.root || "Repository";
  const name = state.info.name || root.split(/[\\/]/).filter(Boolean).pop() || "Repository";
  els.sidebarRepoName.textContent = name;
  els.sidebarRepoPath.textContent = root;
  els.sidebarRepoPath.title = root;
}

// The list comes from the server (verified worktrees of this repository);
// the first entry, with an empty name, is the instance root.
let worktreeSelectSignature = "";

function renderWorktreeSelect() {
  const select = els.worktreeSelect;
  const worktrees = state.knownWorktrees || [];
  const current = getWorktree();
  const listed = worktrees.some(function (item) { return item.name === current; });
  if (worktrees.length < 2 && !current) {
    select.hidden = true;
    select.replaceChildren();
    worktreeSelectSignature = "";
    return;
  }
  // Rebuilding the options would close an open dropdown, so it happens only
  // when the list itself changed; the selected value always follows.
  const signature = JSON.stringify([worktrees, listed ? "" : current]);
  if (signature === worktreeSelectSignature) {
    select.value = current;
    return;
  }
  worktreeSelectSignature = signature;
  const options = worktrees.map(function (item) {
    const option = document.createElement("option");
    option.value = item.name;
    const label = item.name || `${String(item.path || "").split("/").filter(Boolean).pop() || "Repository"} (main)`;
    option.textContent = item.branch ? `${label} · ${item.branch}` : label;
    option.title = item.path || "";
    return option;
  });
  if (!listed) {
    const option = document.createElement("option");
    option.value = current;
    option.textContent = `${current} (removed)`;
    option.disabled = true;
    options.push(option);
  }
  select.replaceChildren(...options);
  select.value = current;
  select.hidden = false;
}

export function switchMode(mode) {
  state.mode = mode;
  [[els.explorerMode, "explorer"], [els.gitMode, "git"], [els.searchMode, "search"]].forEach(function (item) {
    const active = mode === item[1];
    item[0].classList.toggle("is-active", active);
    item[0].setAttribute("aria-selected", String(active));
  });
  if (mode === "explorer") {
    if (!state.tree.has("")) loadTree("");
    else renderSidebar();
    if (state.info?.isGit && !state.gitStatus) loadGitStatus();
  } else if (mode === "git") {
    if (!state.info || !state.info.isGit) renderSidebar();
    else if (state.gitSection === "changes" && !state.gitStatus) loadGitStatus();
    else if (state.gitSection === "commits" && !state.commits) loadCommits();
    else renderSidebar();
  } else {
    renderSidebar();
    requestAnimationFrame(function () {
      const input = els.sidebarContent.querySelector(".search-input");
      if (input) input.focus();
    });
  }
}

export function focusActiveMode() {
  ({ explorer: els.explorerMode, git: els.gitMode, search: els.searchMode }[state.mode] || els.explorerMode).focus();
}

async function loadTree(path, force) {
  // A worktree switch replaces state.tree; an answer for the old map is dropped.
  const tree = state.tree;
  const existing = tree.get(path);
  if (existing && existing.loading) return;
  tree.set(path, { loading: true, entries: force ? [] : (existing && existing.entries) || [], error: "" });
  renderSidebar();
  try {
    const data = await requestJson(`/api/tree?path=${encodeURIComponent(path)}`);
    tree.set(path, { loading: false, entries: data.entries || [], error: "" });
  } catch (error) {
    tree.set(path, { loading: false, entries: [], error: errorMessage(error) });
  }
  if (tree === state.tree) renderSidebar();
}

function toggleDirectory(path) {
  if (state.expandedDirs.has(path)) {
    state.expandedDirs.delete(path);
    renderSidebar();
    return;
  }
  state.expandedDirs.add(path);
  if (!state.tree.has(path)) loadTree(path);
  else renderSidebar();
}

function renderSidebar() {
  if (state.mode === "explorer") renderExplorer();
  else if (state.mode === "git") renderGit();
  else renderSearch();
}

function renderExplorer() {
  els.sidebarContent.replaceChildren();
  const label = document.createElement("div");
  label.className = "section-label explorer-heading";
  const title = document.createElement("span");
  title.textContent = "Workspace files";
  const collapseAll = document.createElement("button");
  collapseAll.type = "button";
  collapseAll.className = "explorer-collapse-all";
  collapseAll.disabled = state.expandedDirs.size === 0;
  collapseAll.setAttribute("aria-label", "Collapse all folders");
  collapseAll.title = "Collapse All Folders";
  collapseAll.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 9 5-5 5 5M5 13l5-5 5 5"/></svg>';
  collapseAll.addEventListener("click", function () {
    state.expandedDirs.clear();
    renderExplorer();
  });
  label.append(title, collapseAll);
  els.sidebarContent.appendChild(label);
  const tree = document.createElement("div");
  tree.className = "tree";
  const statusByPath = new Map(
    (state.gitStatus?.entries || []).map(function (entry) { return [entry.path, entry]; }),
  );
  appendTreeLevel(tree, "", 0, statusByPath);
  els.sidebarContent.appendChild(tree);
}

function appendTreeLevel(container, path, depth, statusByPath) {
  const node = state.tree.get(path);
  if (!node || node.loading) {
    const loading = document.createElement("div");
    loading.className = "inline-state";
    loading.style.paddingLeft = `${14 + depth * 15}px`;
    loading.innerHTML = '<span class="state-dot" aria-hidden="true"></span><span>Loading folder...</span>';
    container.appendChild(loading);
    return;
  }
  if (node.error) {
    const error = document.createElement("div");
    error.className = "inline-state error";
    const message = document.createElement("span");
    message.textContent = node.error;
    const retry = document.createElement("button");
    retry.className = "retry-button";
    retry.type = "button";
    retry.textContent = "Retry";
    retry.addEventListener("click", function () { loadTree(path, true); });
    error.append(message, retry);
    container.appendChild(error);
    return;
  }
  if (!node.entries.length && depth === 0) {
    const empty = document.createElement("div");
    empty.className = "inline-state";
    empty.textContent = "This folder is empty.";
    container.appendChild(empty);
    return;
  }
  node.entries.forEach(function (entry) {
    const row = document.createElement("div");
    row.className = "tree-row";
    const button = document.createElement("button");
    button.type = "button";
    button.className = `tree-button${entry.hidden ? " hidden-entry" : ""}`;
    button.style.setProperty("--depth", depth);
    button.title = entry.path;
    const isDirectory = entry.type === "directory";
    const expanded = isDirectory && state.expandedDirs.has(entry.path);
    button.setAttribute("aria-label", `${isDirectory ? (expanded ? "Collapse" : "Expand") : "Open"} ${entry.path}`);
    if (isDirectory) button.setAttribute("aria-expanded", String(expanded));

    const twist = document.createElement("span");
    twist.className = `tree-twist${expanded ? " is-open" : ""}${isDirectory ? "" : " is-empty"}`;
    twist.setAttribute("aria-hidden", "true");
    twist.textContent = ">";
    const cue = createFileIcon(entry, expanded);
    const name = document.createElement("span");
    name.className = "tree-name";
    name.textContent = entry.name;
    button.append(twist, cue, name);
    if (entry.type === "symlink") {
      const mark = document.createElement("span");
      mark.className = "symlink-mark";
      mark.textContent = "->";
      mark.setAttribute("aria-hidden", "true");
      button.appendChild(mark);
    }
    if (!isDirectory) {
      const statusEntry = statusByPath.get(entry.path);
      if (statusEntry) {
        const display = statusDisplay(statusEntry);
        const status = document.createElement("span");
        status.className = `status-code tree-status ${display.className}`;
        status.textContent = display.code;
        button.appendChild(status);
      }
    }
    button.addEventListener("click", function () {
      if (isDirectory) toggleDirectory(entry.path);
      else onOpenFile(entry.path, entry.name);
    });
    row.appendChild(button);
    container.appendChild(row);
    if (expanded) appendTreeLevel(container, entry.path, depth + 1, statusByPath);
  });
}

function renderSearch() {
  els.sidebarContent.replaceChildren();
  const form = document.createElement("form");
  form.className = "search-form";
  form.innerHTML = `
    <div class="search-input-row">
      <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5"/><path d="m12.5 12.5 4 4"/></svg>
      <input class="search-input" type="search" aria-label="Search text" placeholder="Search" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false">
      <button class="search-option" data-search-option="case" type="button" aria-label="Match case" title="Match Case">Aa</button>
      <button class="search-option whole-word-option" data-search-option="word" type="button" aria-label="Match whole word" title="Match Whole Word">ab</button>
      <button class="search-submit" type="submit" aria-label="Run search" title="Run search">Enter</button>
    </div>`;
  const input = form.querySelector(".search-input");
  input.value = state.searchQuery;
  form.querySelectorAll("[data-search-option]").forEach(function (button) {
    const stateKey = button.dataset.searchOption === "case" ? "searchMatchCase" : "searchWholeWord";
    button.classList.toggle("is-active", state[stateKey]);
    button.setAttribute("aria-pressed", String(state[stateKey]));
    button.addEventListener("click", function () {
      state[stateKey] = !state[stateKey];
      button.classList.toggle("is-active", state[stateKey]);
      button.setAttribute("aria-pressed", String(state[stateKey]));
      if (input.value.trim()) runSearch(input.value);
      else input.focus();
    });
  });
  form.addEventListener("submit", function (event) {
    event.preventDefault();
    runSearch(input.value);
  });
  els.sidebarContent.appendChild(form);

  if (state.searchLoading) return renderSearchState("Searching...", true);
  if (state.searchError) return renderSearchState(state.searchError, false);
  if (!state.searchResult) return renderSearchState("Search across the project.", false, true);
  renderSearchResults(state.searchResult);
}

async function runSearch(query) {
  const request = ++state.searchRequest;
  const nextQuery = String(query || "").trim();
  if (nextQuery !== state.searchQuery) state.collapsedSearchFiles.clear();
  state.searchQuery = nextQuery;
  state.searchError = "";
  state.searchResult = null;
  state.searchLoading = false;
  if (!state.searchQuery) {
    state.searchError = "Enter text to search for.";
    renderSearch();
    return;
  }
  state.searchLoading = true;
  renderSearch();
  try {
    const result = await requestJson(`/api/search?q=${encodeURIComponent(state.searchQuery)}&case=${state.searchMatchCase}&word=${state.searchWholeWord}`);
    if (request === state.searchRequest) state.searchResult = result;
  } catch (error) {
    if (request === state.searchRequest) state.searchError = errorMessage(error);
  }
  if (request === state.searchRequest) {
    state.searchLoading = false;
    if (state.mode === "search") renderSearch();
  }
}

function renderSearchState(message, loading, quiet) {
  const element = document.createElement("div");
  element.className = `search-state${quiet ? " is-quiet" : ""}`;
  if (loading) element.innerHTML = '<span class="state-dot" aria-hidden="true"></span>';
  const text = document.createElement("span");
  text.textContent = message;
  element.appendChild(text);
  els.sidebarContent.appendChild(element);
}

function renderSearchResults(result) {
  const results = result.results || [];
  if (!results.length) {
    const summary = document.createElement("div");
    summary.className = "search-summary";
    summary.textContent = "0 results";
    els.sidebarContent.appendChild(summary);
    renderSearchState("No results found.", false, true);
    return;
  }
  const groups = new Map();
  results.forEach(function (match) {
    if (!groups.has(match.path)) groups.set(match.path, []);
    groups.get(match.path).push(match);
  });
  const paths = Array.from(groups.keys());
  const summary = document.createElement("div");
  summary.className = "search-summary";
  const summaryText = document.createElement("span");
  summaryText.textContent = `${results.length}${result.truncated ? "+" : ""} result${results.length === 1 ? "" : "s"}`;
  const collapseAll = document.createElement("button");
  collapseAll.type = "button";
  collapseAll.className = "search-collapse-all";
  updateSearchCollapseAll(collapseAll, paths);
  collapseAll.addEventListener("click", function () {
    const allCollapsed = paths.every(function (path) { return state.collapsedSearchFiles.has(path); });
    paths.forEach(function (path) {
      if (allCollapsed) state.collapsedSearchFiles.delete(path);
      else state.collapsedSearchFiles.add(path);
    });
    renderSearch();
  });
  summary.append(summaryText, collapseAll);
  els.sidebarContent.appendChild(summary);
  const list = document.createElement("div");
  list.className = "search-results";
  groups.forEach(function (matches, path) {
    const group = document.createElement("section");
    const collapsed = state.collapsedSearchFiles.has(path);
    group.className = `search-file-group${collapsed ? " is-collapsed" : ""}`;
    const heading = document.createElement("button");
    heading.type = "button";
    heading.className = "search-file-heading";
    heading.setAttribute("aria-expanded", String(!collapsed));
    const twist = document.createElement("span");
    twist.className = `search-file-twist${collapsed ? "" : " is-open"}`;
    twist.textContent = ">";
    twist.setAttribute("aria-hidden", "true");
    const icon = createGitFileIcon(path);
    const label = document.createElement("span");
    label.className = "search-file-path";
    label.textContent = path;
    label.title = path;
    const count = document.createElement("span");
    count.className = "count-badge";
    count.textContent = String(matches.length);
    heading.append(twist, icon, label, count);
    heading.addEventListener("click", function () {
      const nextCollapsed = !state.collapsedSearchFiles.has(path);
      if (nextCollapsed) state.collapsedSearchFiles.add(path);
      else state.collapsedSearchFiles.delete(path);
      group.classList.toggle("is-collapsed", nextCollapsed);
      heading.setAttribute("aria-expanded", String(!nextCollapsed));
      twist.classList.toggle("is-open", !nextCollapsed);
      updateSearchCollapseAll(collapseAll, paths);
    });
    group.appendChild(heading);
    const matchList = document.createElement("div");
    matchList.className = "search-file-matches";
    matches.forEach(function (match) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "search-match";
      button.title = `${path}:${match.line}:${match.column}`;
      const line = document.createElement("span");
      line.className = "search-match-line";
      line.textContent = String(match.line);
      const preview = document.createElement("span");
      preview.className = "search-match-preview";
      preview.textContent = match.preview.trim() || "(blank line)";
      button.append(line, preview);
      button.addEventListener("click", function () {
        onOpenFile(path, path.split("/").pop(), {
          line: match.line,
          column: match.column,
          query: result.query
        });
      });
      matchList.appendChild(button);
    });
    group.appendChild(matchList);
    list.appendChild(group);
  });
  els.sidebarContent.appendChild(list);
}

function updateSearchCollapseAll(button, paths) {
  const allCollapsed = paths.every(function (path) { return state.collapsedSearchFiles.has(path); });
  button.setAttribute("aria-label", allCollapsed ? "Expand all results" : "Collapse all results");
  button.title = allCollapsed ? "Expand All" : "Collapse All";
  button.innerHTML = allCollapsed
    ? '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 7 5 5 5-5M5 11l5 5 5-5"/></svg>'
    : '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 9 5-5 5 5M5 13l5-5 5 5"/></svg>';
}

async function loadGitStatus() {
  state.gitStatusError = "";
  const loading = { loading: true, entries: [] };
  state.gitStatus = loading;
  renderSidebar();
  let result = null;
  let message = "";
  try {
    result = await requestJson("/api/git/status");
  } catch (error) {
    message = errorMessage(error);
  }
  if (state.gitStatus !== loading) return;
  state.gitStatus = result;
  state.gitStatusError = message;
  renderSidebar();
}

async function loadCommits() {
  state.commitsError = "";
  const loading = { loading: true, commits: [] };
  state.commits = loading;
  renderSidebar();
  let result = null;
  let message = "";
  try {
    result = await requestJson("/api/git/commits?limit=50");
  } catch (error) {
    message = errorMessage(error);
  }
  if (state.commits !== loading) return;
  state.commits = result;
  state.commitsError = message;
  renderSidebar();
}

function statusDisplay(entry) {
  const index = (entry.indexStatus || " ").trim();
  const worktree = (entry.worktreeStatus || " ").trim();
  const raw = worktree || index || (entry.kind || "").charAt(0).toUpperCase() || "M";
  const untracked = raw === "?" || raw === "??" || entry.kind === "untracked";
  const code = untracked ? "U" : raw.charAt(0).toUpperCase();
  const classes = { A: "added", D: "deleted", U: "conflict", R: "added", M: "" };
  return { code: code, className: untracked ? "untracked" : (classes[code] !== undefined ? classes[code] : ""), staged: Boolean(index && index !== "?") };
}

function createGitFileIcon(path) {
  const name = String(path).split("/").filter(Boolean).pop() || path;
  return createFileIcon({ name: name, type: "file" });
}

function renderGit() {
  els.sidebarContent.replaceChildren();
  const nav = document.createElement("div");
  nav.className = "git-subnav";
  nav.setAttribute("role", "tablist");
  nav.setAttribute("aria-label", "Git views");
  ["changes", "commits"].forEach(function (section) {
    const button = document.createElement("button");
    const active = state.gitSection === section;
    button.type = "button";
    button.setAttribute("role", "tab");
    button.className = active ? "is-active" : "";
    button.setAttribute("aria-selected", String(active));
    button.textContent = section.charAt(0).toUpperCase() + section.slice(1);
    if (section === "changes" && state.gitStatus && !state.gitStatus.loading) {
      const count = document.createElement("span");
      count.className = "count-badge";
      count.textContent = String((state.gitStatus.entries || []).length);
      button.appendChild(count);
    }
    button.addEventListener("click", function () {
      state.gitSection = section;
      if (section === "changes" && !state.gitStatus) loadGitStatus();
      else if (section === "commits" && !state.commits) loadCommits();
      else renderSidebar();
    });
    nav.appendChild(button);
  });
  els.sidebarContent.appendChild(nav);

  if (!state.info || !state.info.isGit) {
    renderSidebarState(state.infoError || "This workspace is not a Git repository.");
    return;
  }
  if (state.gitSection === "changes") renderChanges();
  else renderCommits();
}

function renderSidebarState(message, loading, retry) {
  const element = document.createElement("div");
  element.className = `inline-state${loading ? "" : " error"}`;
  if (loading) {
    element.innerHTML = '<span class="state-dot" aria-hidden="true"></span><span>Loading...</span>';
  } else {
    const text = document.createElement("span");
    text.textContent = message;
    element.appendChild(text);
    if (retry) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "retry-button";
      button.textContent = "Retry";
      button.addEventListener("click", retry);
      element.appendChild(button);
    }
  }
  els.sidebarContent.appendChild(element);
}

function renderChanges() {
  if (state.gitStatus && state.gitStatus.loading) return renderSidebarState("", true);
  if (!state.gitStatus) return renderSidebarState(state.gitStatusError, false, loadGitStatus);
  const entries = state.gitStatus.entries || [];
  if (!entries.length) {
    const clean = document.createElement("div");
    clean.className = "inline-state";
    clean.textContent = "Working tree is clean.";
    els.sidebarContent.appendChild(clean);
    return;
  }
  const list = document.createElement("div");
  list.className = "git-list git-change-list";
  entries.forEach(function (entry) {
    const display = statusDisplay(entry);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "git-entry";
    button.title = entry.oldPath ? `${entry.oldPath} -> ${entry.path}` : entry.path;
    button.setAttribute("aria-label", `Open working diff for ${entry.path}`);
    const icon = createGitFileIcon(entry.path);
    const status = document.createElement("span");
    status.className = `status-code ${display.className}`;
    status.textContent = display.code;
    const path = document.createElement("span");
    path.className = "git-entry-path";
    path.textContent = entry.path;
    button.append(icon, path);
    if (display.staged) {
      const staged = document.createElement("span");
      staged.className = "staged-mark";
      staged.textContent = "staged";
      button.appendChild(staged);
    }
    button.appendChild(status);
    button.addEventListener("click", function () { onOpenWorkingDiff(entry.path); });
    list.appendChild(button);
  });
  appendGitScroller(list);
}

function renderCommits() {
  if (state.commits && state.commits.loading) return renderSidebarState("", true);
  if (!state.commits) return renderSidebarState(state.commitsError, false, loadCommits);
  const commits = state.commits.commits || [];
  if (!commits.length) {
    const empty = document.createElement("div");
    empty.className = "inline-state";
    empty.textContent = "No commits found.";
    els.sidebarContent.appendChild(empty);
    return;
  }
  const list = document.createElement("div");
  list.className = "git-list commit-list";
  commits.forEach(function (commit) {
    const expanded = state.expandedCommits.has(commit.oid);
    const row = document.createElement("button");
    row.type = "button";
    row.className = "commit-row";
    row.setAttribute("aria-expanded", String(expanded));
    row.setAttribute("aria-label", `${expanded ? "Collapse" : "Expand"} commit ${commit.shortOid || commit.oid}`);
    const twist = document.createElement("span");
    twist.className = "commit-twist";
    twist.textContent = expanded ? "v" : ">";
    twist.setAttribute("aria-hidden", "true");
    const copy = document.createElement("span");
    copy.className = "commit-copy";
    const subject = document.createElement("span");
    subject.className = "commit-subject";
    subject.textContent = commit.subject || "(no subject)";
    const meta = document.createElement("span");
    meta.className = "commit-meta";
    const hash = document.createElement("span");
    hash.className = "commit-hash";
    hash.textContent = commit.shortOid || String(commit.oid).slice(0, 7);
    const author = document.createElement("span");
    author.className = "commit-author";
    author.textContent = commit.author || "Unknown";
    const date = document.createElement("span");
    date.className = "commit-date";
    date.textContent = commit.relativeDate || commit.date || "";
    meta.append(hash, author, date);
    copy.append(subject, meta);
    row.append(twist, copy);
    row.addEventListener("click", function () { toggleCommit(commit.oid); });
    list.appendChild(row);
    if (expanded) appendCommitFiles(list, commit);
  });
  appendGitScroller(list);
}

function appendGitScroller(list) {
  const scroller = document.createElement("div");
  scroller.className = "git-horizontal-scroll";
  scroller.appendChild(list);
  els.sidebarContent.appendChild(scroller);
}

async function toggleCommit(oid) {
  if (state.expandedCommits.has(oid)) {
    state.expandedCommits.delete(oid);
    renderSidebar();
    return;
  }
  state.expandedCommits.add(oid);
  if (!state.commitDetails.has(oid)) {
    state.commitDetails.set(oid, { loading: true });
    renderSidebar();
    try {
      state.commitDetails.set(oid, await requestJson(`/api/git/commit?oid=${encodeURIComponent(oid)}`));
    } catch (error) {
      state.commitDetails.set(oid, { error: errorMessage(error) });
    }
  }
  renderSidebar();
}

function appendCommitFiles(container, commit) {
  const detail = state.commitDetails.get(commit.oid);
  const files = document.createElement("div");
  files.className = "commit-files";
  if (!detail || detail.loading) {
    files.innerHTML = '<div class="inline-state"><span class="state-dot" aria-hidden="true"></span><span>Loading files...</span></div>';
  } else if (detail.error) {
    const error = document.createElement("div");
    error.className = "inline-state error";
    error.textContent = detail.error;
    files.appendChild(error);
  } else if (!(detail.files || []).length) {
    files.innerHTML = '<div class="inline-state">No changed files.</div>';
  } else {
    detail.files.forEach(function (file) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "commit-file";
      button.title = file.oldPath ? `${file.oldPath} -> ${file.path}` : file.path;
      const icon = createGitFileIcon(file.path);
      const status = document.createElement("span");
      status.className = `status-code ${statusDisplay({ kind: file.status }).className}`;
      status.textContent = String(file.status || "M").charAt(0).toUpperCase();
      const path = document.createElement("span");
      path.className = "git-entry-path";
      path.textContent = file.path;
      button.append(icon, path, status);
      button.addEventListener("click", function () { onOpenCommitDiff(commit, file.path); });
      files.appendChild(button);
    });
  }
  container.appendChild(files);
}
