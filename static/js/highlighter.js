const remoteHighlightLanguages = new Set([
  "apex", "arduino", "armasm", "clojure", "coffeescript", "d", "dart", "delphi", "django", "elixir", "elm",
  "erlang", "fsharp", "fortran", "glsl", "gradle", "groovy", "haskell", "hcl", "julia", "latex", "lisp",
  "matlab", "nim", "nix", "objectivec", "ocaml", "perl", "powershell", "protobuf", "puppet", "r", "scala",
  "scheme", "smalltalk", "solidity", "stylus", "tcl", "twig", "vala", "verilog", "vhdl", "x86asm", "zig"
]);
const highlightLanguageAliases = {
  c: "c", cpp: "cpp", "c++": "cpp", csharp: "csharp", css: "css", dart: "dart", dockerfile: "dockerfile",
  go: "go", graphql: "graphql", html: "xml", ini: "ini", java: "java", javascript: "javascript", json: "json",
  kotlin: "kotlin", makefile: "makefile", markdown: "markdown", php: "php", python: "python", ruby: "ruby",
  rust: "rust", scss: "scss", shell: "bash", sql: "sql", swift: "swift", toml: "ini", typescript: "typescript",
  xml: "xml", yaml: "yaml"
};
const highlightExtensions = new Map();

function mapHighlightExtensions(extensions, language) {
  extensions.split(" ").forEach(function (extension) {
    highlightExtensions.set(extension, language);
  });
}

mapHighlightExtensions("c", "c");
mapHighlightExtensions("cc cpp cxx h hh hpp hxx", "cpp");
mapHighlightExtensions("py pyw pyi", "python");
mapHighlightExtensions("js jsx mjs cjs", "javascript");
mapHighlightExtensions("ts tsx mts cts", "typescript");
mapHighlightExtensions("json jsonc jsonl", "json");
mapHighlightExtensions("html htm xml xsl xslt svg", "xml");
mapHighlightExtensions("css", "css");
mapHighlightExtensions("scss sass", "scss");
mapHighlightExtensions("less", "less");
mapHighlightExtensions("md mdx markdown", "markdown");
mapHighlightExtensions("sh bash zsh fish", "bash");
mapHighlightExtensions("cmake", "cmake");
mapHighlightExtensions("rs", "rust");
mapHighlightExtensions("go", "go");
mapHighlightExtensions("java", "java");
mapHighlightExtensions("kt kts", "kotlin");
mapHighlightExtensions("swift", "swift");
mapHighlightExtensions("dart", "dart");
mapHighlightExtensions("rb erb", "ruby");
mapHighlightExtensions("php", "php");
mapHighlightExtensions("lua", "lua");
mapHighlightExtensions("r rmd", "r");
mapHighlightExtensions("cs", "csharp");
mapHighlightExtensions("fs fsx", "fsharp");
mapHighlightExtensions("scala sc", "scala");
mapHighlightExtensions("hs lhs", "haskell");
mapHighlightExtensions("ex exs", "elixir");
mapHighlightExtensions("erl hrl", "erlang");
mapHighlightExtensions("sql", "sql");
mapHighlightExtensions("graphql gql", "graphql");
mapHighlightExtensions("proto", "protobuf");
mapHighlightExtensions("yaml yml", "yaml");
mapHighlightExtensions("toml ini cfg conf config properties editorconfig", "ini");
mapHighlightExtensions("ps1", "powershell");
mapHighlightExtensions("m mm", "objectivec");
mapHighlightExtensions("pl pm", "perl");
mapHighlightExtensions("tex", "latex");
mapHighlightExtensions("tf tfvars hcl", "hcl");
mapHighlightExtensions("v vh sv svh", "verilog");
mapHighlightExtensions("vhd vhdl", "vhdl");
mapHighlightExtensions("asm s", "x86asm");
mapHighlightExtensions("zig", "zig");

function basename(path) {
  return String(path).split("/").filter(Boolean).pop() || path || "Untitled";
}

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, function (character) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[character];
  });
}

export function highlightLanguageFor(language, path) {
  const name = basename(path).toLowerCase();
  if (name === "cmakelists.txt") return "cmake";
  if (name === "dockerfile" || name.endsWith(".dockerfile")) return "dockerfile";
  if (name === "makefile") return "makefile";

  const parts = name.split(".");
  for (let index = 1; index < parts.length; index++) {
    const extension = parts.slice(index).join(".");
    if (highlightExtensions.has(extension)) return highlightExtensions.get(extension);
  }

  const value = String(language || "").toLowerCase();
  return highlightLanguageAliases[value] || (remoteHighlightLanguages.has(value) ? value : "");
}

export function highlightSource(content, language) {
  if (!language || !window.hljs || !window.hljs.getLanguage(language)) return escapeHtml(content);
  try {
    return window.hljs.highlight(content, { language: language, ignoreIllegals: true }).value;
  } catch (_) {
    return escapeHtml(content);
  }
}

// Local hardening: grammars are never fetched from jsDelivr. A remote script
// would run with full access to the API, and there is no SRI pinning. Languages
// outside the bundle stay escaped plain text.
export function ensureHighlightLanguage(language) {
  return Promise.resolve(Boolean(window.hljs && window.hljs.getLanguage(language)));
}

export function getDiffHighlightLanguages() {
  return Object.fromEntries(highlightExtensions);
}
