// Local addition: deep links to files and lines.
//
// Format (URL fragment, never sent to the server):
//   #/<path>                   open a file
//   #/<path>:L42               open it and mark line 42
//   #/<path>:L42-L58           mark a range
//   #@<worktree>/<path>:L42    the same in a linked worktree of the repository
//   #@<worktree>               switch to that worktree without opening a file
// Path segments are percent-encoded; "/" separates them. The path is only
// ever passed to /api/file, which confines it to the selected checkout; the
// worktree name is only ever matched against the server's own list.

const LINE_SUFFIX = /:L(\d+)(?:-L?(\d+))?$/;

export function parseDeepLink(hash) {
  const value = String(hash || "");
  let worktree = "";
  let rest;
  if (value.startsWith("#@")) {
    const slash = value.indexOf("/", 2);
    const encodedName = slash === -1 ? value.slice(2) : value.slice(2, slash);
    try {
      worktree = decodeURIComponent(encodedName);
    } catch (_) {
      return null;
    }
    if (!worktree || worktree.includes("/")) return null;
    rest = slash === -1 ? "" : value.slice(slash + 1);
  } else if (value.startsWith("#/")) {
    rest = value.slice(2);
  } else {
    return null;
  }
  let range = null;
  const match = rest.match(LINE_SUFFIX);
  if (match) {
    const first = Number(match[1]);
    const second = match[2] ? Number(match[2]) : first;
    if (first >= 1 && second >= 1) range = { start: Math.min(first, second), end: Math.max(first, second) };
    rest = rest.slice(0, match.index);
  }
  let path;
  try {
    path = rest.split("/").map(decodeURIComponent).filter(Boolean).join("/");
  } catch (_) {
    return null;
  }
  if (!path) return worktree ? { worktree: worktree, path: null, range: null } : null;
  return { worktree: worktree, path: path, range: range };
}

export function formatDeepLink(path, range, worktree) {
  const prefix = worktree ? `#@${encodeURIComponent(worktree)}` : "#";
  const encoded = String(path || "").split("/").filter(Boolean).map(encodeURIComponent).join("/");
  if (!encoded) return worktree ? prefix : "";
  if (!range) return `${prefix}/${encoded}`;
  return range.end > range.start ? `${prefix}/${encoded}:L${range.start}-L${range.end}` : `${prefix}/${encoded}:L${range.start}`;
}
