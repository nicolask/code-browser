// Local addition: optional Markdown preview for single files.
//
// Safety model (the repository content is untrusted input):
// - markdown-it runs with html: false, so raw HTML in a document is shown as
//   text, never parsed. Its link validator rejects javascript:, vbscript:,
//   file: and non-image data: URLs.
// - The rendered HTML additionally passes DOMPurify before it reaches the DOM.
// - Remote images are never loaded (no tracking pixels, nothing outside
//   localhost). The page CSP enforces the same rule in the browser.
// - Heading ids carry a "user-content-" prefix so a document cannot shadow
//   ids or globals of the application (DOM clobbering).

import { escapeHtml, highlightSource } from "./highlighter.js";

const MARKDOWN_IT_URL = "/static/vendor/markdown-it/markdown-it.esm.min.mjs";
const DOMPURIFY_URL = "/static/vendor/dompurify/purify.es.mjs";
const MARKDOWN_EXTENSIONS = new Set(["md", "markdown", "mdown", "mkd", "mkdn", "mdx"]);
const ID_PREFIX = "user-content-";

let renderer = null;
let purifier = null;
let loadPromise = null;

export function isMarkdownPath(path) {
  const name = String(path || "").split("/").pop().toLowerCase();
  const dot = name.lastIndexOf(".");
  return dot > 0 && MARKDOWN_EXTENSIONS.has(name.slice(dot + 1));
}

export function markdownReady() {
  return Boolean(renderer && purifier);
}

export function ensureMarkdown() {
  if (markdownReady()) return Promise.resolve(true);
  if (!loadPromise) {
    loadPromise = Promise.all([import(MARKDOWN_IT_URL), import(DOMPURIFY_URL)]).then(function (modules) {
      const MarkdownIt = modules[0].default;
      renderer = new MarkdownIt({
        html: false,
        linkify: true,
        typographer: false,
        langPrefix: "hljs language-",
        highlight: function (code, language) {
          const name = String(language || "").trim().split(/\s+/)[0].toLowerCase();
          if (!name || !window.hljs || !window.hljs.getLanguage(name)) return "";
          return highlightSource(code, name);
        }
      });
      purifier = modules[1].default;
      return true;
    }).catch(function (error) {
      loadPromise = null;
      throw error;
    });
  }
  return loadPromise;
}

// Returns sanitized HTML. Only call after ensureMarkdown() resolved.
export function renderMarkdownHtml(source) {
  const html = renderer.render(String(source || ""));
  return purifier.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "iframe", "object", "embed"],
    FORBID_ATTR: ["style"]
  });
}

// Resolves a document-relative reference against the directory of the
// Markdown file. Returns a repository-relative path, or null when the
// reference leaves the repository root.
export function resolveRepositoryPath(filePath, reference) {
  const target = String(reference || "");
  const base = target.startsWith("/") ? [] : String(filePath || "").split("/").slice(0, -1);
  const parts = base.concat(target.split("/"));
  const resolved = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!resolved.length) return null;
      resolved.pop();
      continue;
    }
    resolved.push(part);
  }
  return resolved.length ? resolved.join("/") : null;
}

function splitReference(value) {
  const hash = value.indexOf("#");
  const beforeHash = hash >= 0 ? value.slice(0, hash) : value;
  const fragment = hash >= 0 ? value.slice(hash + 1) : "";
  const query = beforeHash.indexOf("?");
  return { path: query >= 0 ? beforeHash.slice(0, query) : beforeHash, fragment: fragment };
}

function hasScheme(value) {
  return /^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith("//");
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch (_) {
    return value;
  }
}

export function headingSlug(text) {
  return String(text || "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

// Rewrites links, images and heading ids of a rendered (already sanitized)
// container. `callbacks.openFile(path, fragment)` opens repository files and
// `callbacks.scrollToAnchor(id)` jumps inside the document.
export function enhanceMarkdown(container, filePath, mediaUrl, callbacks) {
  const used = new Map();
  container.querySelectorAll("h1, h2, h3, h4, h5, h6").forEach(function (heading) {
    const slug = headingSlug(heading.textContent);
    const count = used.get(slug) || 0;
    used.set(slug, count + 1);
    heading.id = ID_PREFIX + (count ? `${slug}-${count}` : slug);
  });

  container.querySelectorAll("img").forEach(function (image) {
    const source = image.getAttribute("src") || "";
    if (/^data:image\//i.test(source)) return;
    if (hasScheme(source)) {
      const placeholder = document.createElement("span");
      placeholder.className = "markdown-blocked-image";
      placeholder.title = `Remote image not loaded: ${source}`;
      placeholder.textContent = `[image not loaded: ${image.getAttribute("alt") || source}]`;
      image.replaceWith(placeholder);
      return;
    }
    const reference = splitReference(safeDecode(source));
    const resolved = resolveRepositoryPath(filePath, reference.path);
    if (!resolved) {
      image.remove();
      return;
    }
    image.setAttribute("src", mediaUrl(resolved));
    image.setAttribute("loading", "lazy");
    image.addEventListener("error", function () {
      const placeholder = document.createElement("span");
      placeholder.className = "markdown-blocked-image";
      placeholder.textContent = `[image not found: ${resolved}]`;
      image.replaceWith(placeholder);
    }, { once: true });
  });

  container.querySelectorAll("a[href]").forEach(function (link) {
    const href = link.getAttribute("href") || "";
    if (href.startsWith("#")) {
      const fragment = safeDecode(href.slice(1));
      link.addEventListener("click", function (event) {
        event.preventDefault();
        callbacks.scrollToAnchor(ID_PREFIX + headingSlug(fragment), fragment);
      });
      return;
    }
    if (hasScheme(href)) {
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noopener noreferrer");
      link.title = href;
      return;
    }
    const reference = splitReference(safeDecode(href));
    const resolved = resolveRepositoryPath(filePath, reference.path);
    if (!resolved) {
      link.removeAttribute("href");
      link.classList.add("markdown-dead-link");
      link.title = "Link leaves the repository";
      return;
    }
    link.title = resolved;
    link.addEventListener("click", function (event) {
      event.preventDefault();
      callbacks.openFile(resolved, reference.fragment);
    });
  });
}

export function markdownLoadError(error) {
  return `<div class="content-state error"><div>Markdown preview unavailable: ${escapeHtml(error && error.message ? error.message : "unknown error")}</div></div>`;
}
