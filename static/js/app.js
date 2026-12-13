import { getWorktree, setPendingListener, setWorktree } from "./api.js";
import { parseDeepLink } from "./deeplink.js";
import { focusActiveMode, initSidebar, loadInfo, refreshSidebarState, resetForWorktree, switchMode } from "./sidebar.js?v=20260727-32";
import {
  initViewer,
  openCommitDiff,
  openDeepLinkFromLocation,
  openFile,
  openWorkingDiff,
  refreshOpenTabs,
  reloadTabsForWorktree,
  renderWelcome
} from "./viewer.js?v=20260727-46";

const REFRESH_INTERVAL = 2000;
const SIDEBAR_PIN_KEY = "code-browser.sidebar-pinned";

const els = {
  shell: document.querySelector(".app-shell"),
  menu: document.getElementById("menu-button"),
  overlay: document.getElementById("sidebar-overlay"),
  sidebar: document.getElementById("sidebar"),
  closeSidebar: document.getElementById("close-sidebar"),
  pinSidebar: document.getElementById("pin-sidebar")
};

let overlayTimer = null;
let refreshTimer = null;
let refreshRunning = false;
let refreshEnabled = false;
let sidebarPinned = readPinnedPreference();

function readPinnedPreference() {
  try {
    const stored = window.localStorage.getItem(SIDEBAR_PIN_KEY);
    if (stored !== null) return stored === "true";
  } catch (_) {
    // Storage may be unavailable in private browsing contexts.
  }
  return window.matchMedia("(min-width: 701px)").matches;
}

function setPinned(pinned, persist) {
  sidebarPinned = pinned;
  els.shell.classList.toggle("is-sidebar-pinned", pinned);
  els.pinSidebar.classList.toggle("is-active", pinned);
  els.pinSidebar.setAttribute("aria-pressed", String(pinned));
  els.pinSidebar.setAttribute("aria-label", pinned ? "Unpin navigation" : "Pin navigation");
  els.pinSidebar.title = pinned ? "Unpin Navigation" : "Pin Navigation";
  if (persist !== false) {
    try {
      window.localStorage.setItem(SIDEBAR_PIN_KEY, String(pinned));
    } catch (_) {
      // The current page still keeps the selected state.
    }
  }
}

function setDrawer(open) {
  open = sidebarPinned || open;
  window.clearTimeout(overlayTimer);
  els.sidebar.classList.toggle("is-open", open);
  els.sidebar.setAttribute("aria-hidden", String(!open));
  els.sidebar.inert = !open;
  els.menu.setAttribute("aria-expanded", String(open));
  els.menu.setAttribute("aria-label", open ? "Close navigation" : "Open navigation");
  if (open && !sidebarPinned) {
    els.overlay.hidden = false;
    requestAnimationFrame(function () { els.overlay.classList.add("is-visible"); });
    window.setTimeout(function () {
      focusActiveMode();
    }, 30);
  } else {
    els.overlay.classList.remove("is-visible");
    overlayTimer = window.setTimeout(function () { els.overlay.hidden = true; }, 190);
  }
}

setPendingListener(function (pending) {
  els.shell.classList.toggle("is-loading", pending > 0);
});

// Local addition: one instance serves every worktree of the repository.
// Switching reloads the sidebar and the open tabs from the chosen checkout.
// fromLink: the address already names the target and must stay as it is.
async function selectWorktree(name, fromLink) {
  const next = String(name || "");
  if (next === getWorktree()) return;
  setWorktree(next);
  await Promise.all([
    resetForWorktree(),
    reloadTabsForWorktree({ syncLocation: !fromLink })
  ]);
}

initSidebar({
  onOpenFile: openFile,
  onOpenWorkingDiff: openWorkingDiff,
  onOpenCommitDiff: openCommitDiff,
  onSelectWorktree: function (name) { selectWorktree(name, false); }
});

initViewer({
  onWorktreeLink: function (name) { return selectWorktree(name, true); },
  onNavigate: function (mode) {
    switchMode(mode);
    setDrawer(true);
  },
  onCloseDrawer: function () { setDrawer(false); }
});

els.menu.addEventListener("click", function () { setDrawer(!els.sidebar.classList.contains("is-open")); });
els.closeSidebar.addEventListener("click", function () {
  if (sidebarPinned) setPinned(false);
  setDrawer(false);
  els.menu.focus();
});
els.pinSidebar.addEventListener("click", function () {
  setPinned(!sidebarPinned);
  setDrawer(true);
});
els.overlay.addEventListener("click", function () { setDrawer(false); els.menu.focus(); });
document.addEventListener("keydown", function (event) {
  if (event.key === "Escape" && els.sidebar.classList.contains("is-open")) {
    setDrawer(false);
    els.menu.focus();
  }
});

setPinned(sidebarPinned, false);
setDrawer(sidebarPinned);

function scheduleRefresh(delay) {
  window.clearTimeout(refreshTimer);
  refreshTimer = null;
  if (!refreshEnabled || document.hidden) return;
  refreshTimer = window.setTimeout(refreshProjectState, delay);
}

async function refreshProjectState() {
  if (refreshRunning || document.hidden) return;
  refreshRunning = true;
  try {
    await Promise.allSettled([refreshSidebarState(), refreshOpenTabs()]);
  } finally {
    refreshRunning = false;
    scheduleRefresh(REFRESH_INTERVAL);
  }
}

document.addEventListener("visibilitychange", function () {
  if (document.hidden) {
    window.clearTimeout(refreshTimer);
    refreshTimer = null;
  } else {
    scheduleRefresh(0);
  }
});

renderWelcome();
// A link to a worktree selects it before anything is loaded, so the first
// requests already go to the right checkout.
const initialLink = parseDeepLink(window.location.hash);
if (initialLink && initialLink.worktree) setWorktree(initialLink.worktree);
loadInfo().then(function (info) {
  document.title = info && info.name ? `Code Browser - ${info.name}` : "Code Browser";
  switchMode("explorer");
  openDeepLinkFromLocation();
}).finally(function () {
  refreshEnabled = true;
  scheduleRefresh(REFRESH_INTERVAL);
});
