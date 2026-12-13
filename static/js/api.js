let pending = 0;
let pendingListener = function () {};

function notifyPending() {
  pendingListener(pending);
}

export function setPendingListener(listener) {
  pendingListener = typeof listener === "function" ? listener : function () {};
  notifyPending();
}

// Local addition: the checkout this page shows. "" is the instance root;
// any other value is the name of a linked worktree, sent as ?wt=<name> with
// every API request.
let activeWorktree = "";

export function getWorktree() {
  return activeWorktree;
}

export function setWorktree(name) {
  activeWorktree = String(name || "");
}

// Adds the active worktree to an /api/ URL unless the URL already names one.
export function withWorktree(path) {
  const value = String(path);
  if (!activeWorktree || !value.startsWith("/api/") || /[?&]wt=/.test(value)) return value;
  return `${value}${value.includes("?") ? "&" : "?"}wt=${encodeURIComponent(activeWorktree)}`;
}

export function errorMessage(error) {
  return error && error.message ? error.message : "An unexpected error occurred.";
}

function requestError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

export async function requestJson(path, options) {
  const tracked = !(options && options.silent);
  if (tracked) {
    pending += 1;
    notifyPending();
  }
  try {
    const response = await fetch(withWorktree(path), { headers: { Accept: "application/json" } });
    let data;
    try {
      data = await response.json();
    } catch (_) {
      throw requestError(response.ok ? "The server returned invalid JSON." : `Request failed (${response.status}).`, response.status);
    }
    if (!response.ok) {
      const error = requestError(data && data.error ? data.error : `Request failed (${response.status}).`, response.status);
      error.code = data && data.code ? data.code : "";
      throw error;
    }
    return data;
  } catch (error) {
    if (error instanceof TypeError) throw new Error("Unable to reach the local code browser.");
    throw error;
  } finally {
    if (tracked) {
      pending -= 1;
      notifyPending();
    }
  }
}
