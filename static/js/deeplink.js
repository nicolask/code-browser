// Local addition: deep links to files and lines.
//
// Format (URL fragment, never sent to the server):
//   #/<path>             open a file
//   #/<path>:L42         open it and mark line 42
//   #/<path>:L42-L58     mark a range
// Path segments are percent-encoded; "/" separates them. The path is only
// ever passed to /api/file, which confines it to the workspace root.

const LINE_SUFFIX = /:L(\d+)(?:-L?(\d+))?$/;

export function parseDeepLink(hash) {
  const value = String(hash || "");
  if (!value.startsWith("#/")) return null;
  let rest = value.slice(2);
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
  if (!path) return null;
  return { path: path, range: range };
}

export function formatDeepLink(path, range) {
  const encoded = String(path || "").split("/").filter(Boolean).map(encodeURIComponent).join("/");
  if (!encoded) return "";
  if (!range) return `#/${encoded}`;
  return range.end > range.start ? `#/${encoded}:L${range.start}-L${range.end}` : `#/${encoded}:L${range.start}`;
}
