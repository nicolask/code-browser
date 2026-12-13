package httpserver

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/d0d0-the-bird/code-browser/internal/gitrepo"
	"github.com/d0d0-the-bird/code-browser/internal/workspace"
	webui "github.com/d0d0-the-bird/code-browser/static"
)

type Handler struct {
	workspace  *workspace.Workspace
	repository *gitrepo.Repository
}

type staticAsset struct {
	path        string
	contentType string
}

var staticRoutes = map[string]staticAsset{
	"/":                         {path: "index.html", contentType: "text/html; charset=utf-8"},
	"/index.html":               {path: "index.html", contentType: "text/html; charset=utf-8"},
	"/favicon.ico":              {path: "favicon.ico", contentType: "image/x-icon"},
	"/favicon.svg":              {path: "favicon.svg", contentType: "image/svg+xml"},
	"/code-lens-v4-16.png":      {path: "code-lens-v4-16.png", contentType: "image/png"},
	"/code-lens-v4-32.png":      {path: "code-lens-v4-32.png", contentType: "image/png"},
	"/code-lens-v4-180.png":     {path: "code-lens-v4-180.png", contentType: "image/png"},
	"/style.css":                {path: "style.css", contentType: "text/css; charset=utf-8"},
	"/static/style.css":         {path: "style.css", contentType: "text/css; charset=utf-8"},
	"/static/js/api.js":         {path: "js/api.js", contentType: "text/javascript; charset=utf-8"},
	"/static/js/deeplink.js":    {path: "js/deeplink.js", contentType: "text/javascript; charset=utf-8"},
	"/static/js/app.js":         {path: "js/app.js", contentType: "text/javascript; charset=utf-8"},
	"/static/js/highlighter.js": {path: "js/highlighter.js", contentType: "text/javascript; charset=utf-8"},
	"/static/js/icons.js":       {path: "js/icons.js", contentType: "text/javascript; charset=utf-8"},
	"/static/js/markdown.js":    {path: "js/markdown.js", contentType: "text/javascript; charset=utf-8"},
	"/static/js/sidebar.js":     {path: "js/sidebar.js", contentType: "text/javascript; charset=utf-8"},
	"/static/js/viewer.js":      {path: "js/viewer.js", contentType: "text/javascript; charset=utf-8"},
	"/static/vendor/highlightjs/highlight.min.js":        {path: "vendor/highlightjs/highlight.min.js", contentType: "text/javascript; charset=utf-8"},
	"/static/vendor/highlightjs/cmake.min.js":            {path: "vendor/highlightjs/cmake.min.js", contentType: "text/javascript; charset=utf-8"},
	"/static/vendor/diff2html/diff2html-ui-base.min.js":  {path: "vendor/diff2html/diff2html-ui-base.min.js", contentType: "text/javascript; charset=utf-8"},
	"/static/vendor/diff2html/diff2html.min.css":         {path: "vendor/diff2html/diff2html.min.css", contentType: "text/css; charset=utf-8"},
	"/static/vendor/markdown-it/markdown-it.esm.min.mjs": {path: "vendor/markdown-it/markdown-it.esm.min.mjs", contentType: "text/javascript; charset=utf-8"},
	"/static/vendor/dompurify/purify.es.mjs":             {path: "vendor/dompurify/purify.es.mjs", contentType: "text/javascript; charset=utf-8"},
	"/static/vendor/pdfjs/pdf.min.mjs":                   {path: "vendor/pdfjs/pdf.min.mjs", contentType: "text/javascript; charset=utf-8"},
	"/static/vendor/pdfjs/pdf.worker.min.mjs":            {path: "vendor/pdfjs/pdf.worker.min.mjs", contentType: "text/javascript; charset=utf-8"},
	"/static/vendor/seti/seti.woff":                      {path: "vendor/seti/seti.woff", contentType: "font/woff"},
	"/static/vendor/seti/vs-seti-icon-theme.json":        {path: "vendor/seti/vs-seti-icon-theme.json", contentType: "application/json"},
}

// PageContentSecurityPolicy is a local hardening of the application page:
// only same-origin scripts, no eval, no remote images, fonts or connections,
// and no framing. Rendered repository content (Markdown preview) therefore
// cannot load anything from outside localhost even if it slipped past the
// sanitizer.
const PageContentSecurityPolicy = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
	"img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; " +
	"manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'"

func New(workspace *workspace.Workspace, repository *gitrepo.Repository) *Handler {
	return &Handler{workspace: workspace, repository: repository}
}

func (h *Handler) ServeHTTP(response http.ResponseWriter, request *http.Request) {
	if strings.HasPrefix(request.URL.Path, "/api/") {
		if request.Method != http.MethodGet {
			h.sendError(response, &workspace.APIError{
				Status: http.StatusMethodNotAllowed, Code: "method_not_allowed", Message: "API endpoints support GET only",
			})
			return
		}
		h.serveAPI(response, request)
		return
	}
	if request.Method != http.MethodGet && request.Method != http.MethodHead {
		http.Error(response, http.StatusText(http.StatusMethodNotAllowed), http.StatusMethodNotAllowed)
		return
	}
	h.serveStatic(response, request)
}

func (h *Handler) serveAPI(response http.ResponseWriter, request *http.Request) {
	query, err := url.ParseQuery(request.URL.RawQuery)
	if err != nil {
		h.sendError(response, apiError(http.StatusBadRequest, "invalid_parameter", "Invalid query string"))
		return
	}

	var payload any
	switch request.URL.Path {
	case "/api/info":
		payload, err = h.info(request)
	case "/api/tree":
		var relative string
		relative, err = queryValue(query, "path", "")
		if err == nil {
			payload, err = h.workspace.Tree(relative)
		}
	case "/api/file":
		var relative string
		relative, err = requiredQueryValue(query, "path")
		if err == nil {
			payload, err = h.file(request, relative)
		}
	case "/api/media":
		var relative string
		relative, err = requiredQueryValue(query, "path")
		if err == nil {
			err = h.sendMedia(response, relative)
			if err == nil {
				return
			}
		}
	case "/api/search":
		payload, err = h.search(request, query)
	case "/api/git/status":
		payload, err = h.repository.Status(request.Context())
	case "/api/git/diff":
		var relative, diffContext string
		relative, err = requiredQueryValue(query, "path")
		if err == nil {
			diffContext, err = queryValue(query, "context", "full")
		}
		if err == nil {
			payload, err = h.repository.Diff(request.Context(), relative, diffContext)
		}
	case "/api/git/commits":
		var limit string
		limit, err = queryValue(query, "limit", "50")
		if err == nil {
			payload, err = h.repository.Commits(request.Context(), limit)
		}
	case "/api/git/commit":
		var oid string
		oid, err = requiredQueryValue(query, "oid")
		if err == nil {
			payload, err = h.repository.Commit(request.Context(), oid)
		}
	case "/api/git/commit-diff":
		var oid, relative, diffContext string
		oid, err = requiredQueryValue(query, "oid")
		if err == nil {
			relative, err = requiredQueryValue(query, "path")
		}
		if err == nil {
			diffContext, err = queryValue(query, "context", "full")
		}
		if err == nil {
			payload, err = h.repository.CommitDiff(request.Context(), oid, relative, diffContext)
		}
	default:
		err = apiError(http.StatusNotFound, "not_found", "Unknown API endpoint: "+request.URL.Path)
	}
	if err != nil {
		h.sendError(response, err)
		return
	}
	h.sendJSON(response, http.StatusOK, payload)
}

type fileResponse struct {
	workspace.FileResult
	Changes []gitrepo.LineChange `json:"changes"`
}

func (h *Handler) file(request *http.Request, relative string) (any, error) {
	file, err := h.workspace.File(relative)
	if err != nil || file.Kind != "text" || file.Content == nil {
		return file, err
	}
	info, err := h.repository.Info(request.Context())
	if err != nil {
		return nil, err
	}
	if !info.IsGit {
		return file, nil
	}
	diff, err := h.repository.Diff(request.Context(), file.Path, "full")
	if err != nil {
		return nil, err
	}
	return fileResponse{
		FileResult: file,
		Changes:    gitrepo.DiffLineChanges(diff.Diff, workspace.LineCount(*file.Content)),
	}, nil
}

func (h *Handler) info(request *http.Request) (map[string]any, error) {
	gitInfo, err := h.repository.Info(request.Context())
	if err != nil {
		return nil, err
	}
	root := h.workspace.Root()
	name := filepath.Base(root)
	return map[string]any{
		"name": name, "root": root, "path": root, "isGit": gitInfo.IsGit,
		"gitAvailable": gitInfo.IsGit, "branch": gitInfo.Branch,
	}, nil
}

func (h *Handler) search(request *http.Request, query url.Values) (workspace.SearchResult, error) {
	searchQuery, err := requiredQueryValue(query, "q")
	if err != nil {
		return workspace.SearchResult{}, err
	}
	relative, err := queryValue(query, "path", "")
	if err != nil {
		return workspace.SearchResult{}, err
	}
	matchCase, err := queryBool(query, "case")
	if err != nil {
		return workspace.SearchResult{}, err
	}
	wholeWord, err := queryBool(query, "word")
	if err != nil {
		return workspace.SearchResult{}, err
	}
	return h.workspace.Search(request.Context(), searchQuery, workspace.SearchOptions{
		Path: relative, MatchCase: matchCase, WholeWord: wholeWord,
	})
}

func (h *Handler) sendMedia(response http.ResponseWriter, relative string) error {
	media, err := h.workspace.OpenMedia(relative)
	if err != nil {
		return err
	}
	defer media.File.Close()

	response.Header().Set("Content-Type", media.ContentType)
	response.Header().Set("Content-Length", strconv.FormatInt(media.Size, 10))
	response.Header().Set("Cache-Control", "no-store")
	response.Header().Set("X-Content-Type-Options", "nosniff")
	response.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
	if media.ContentType == "image/svg+xml" {
		response.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:")
	}
	response.WriteHeader(http.StatusOK)
	_, _ = io.Copy(response, media.File)
	return nil
}

func (h *Handler) serveStatic(response http.ResponseWriter, request *http.Request) {
	asset, ok := staticRoutes[request.URL.Path]
	if !ok {
		http.NotFound(response, request)
		return
	}
	data, err := fs.ReadFile(webui.Files, asset.path)
	if err != nil {
		http.NotFound(response, request)
		return
	}
	response.Header().Set("Content-Type", asset.contentType)
	response.Header().Set("Cache-Control", "no-store")
	if strings.HasPrefix(asset.contentType, "text/html") {
		response.Header().Set("Content-Security-Policy", PageContentSecurityPolicy)
		response.Header().Set("X-Content-Type-Options", "nosniff")
		response.Header().Set("Referrer-Policy", "no-referrer")
	}
	http.ServeContent(response, request, asset.path, time.Time{}, bytes.NewReader(data))
}

func (h *Handler) sendError(response http.ResponseWriter, err error) {
	var apiErr *workspace.APIError
	var gitErr *gitrepo.GitError
	if errors.As(err, &gitErr) {
		apiErr = apiError(http.StatusInternalServerError, "git_error", gitErr.Message)
	} else if !errors.As(err, &apiErr) {
		apiErr = apiError(http.StatusInternalServerError, "server_error", err.Error())
	}
	h.sendJSON(response, apiErr.Status, map[string]string{"error": apiErr.Message, "code": apiErr.Code})
}

func (h *Handler) sendJSON(response http.ResponseWriter, status int, payload any) {
	var body bytes.Buffer
	encoder := json.NewEncoder(&body)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(payload); err != nil {
		body.Reset()
		body.WriteString(`{"error":"Unable to encode response","code":"server_error"}`)
		status = http.StatusInternalServerError
	}
	data := bytes.TrimSuffix(body.Bytes(), []byte{'\n'})
	response.Header().Set("Content-Type", "application/json; charset=utf-8")
	response.Header().Set("Content-Length", strconv.Itoa(len(data)))
	response.Header().Set("Cache-Control", "no-store")
	response.WriteHeader(status)
	_, _ = response.Write(data)
}

func requiredQueryValue(query url.Values, name string) (string, error) {
	values, ok := query[name]
	if !ok || len(values) == 0 {
		return "", apiError(http.StatusBadRequest, "missing_parameter", "Missing query parameter: "+name)
	}
	if len(values) != 1 {
		return "", apiError(http.StatusBadRequest, "invalid_parameter", "Query parameter must occur once: "+name)
	}
	return values[0], nil
}

func queryValue(query url.Values, name, defaultValue string) (string, error) {
	if _, ok := query[name]; !ok {
		return defaultValue, nil
	}
	return requiredQueryValue(query, name)
}

func queryBool(query url.Values, name string) (bool, error) {
	value, err := queryValue(query, name, "false")
	if err != nil {
		return false, err
	}
	switch strings.ToLower(value) {
	case "true", "1":
		return true, nil
	case "false", "0":
		return false, nil
	default:
		return false, apiError(http.StatusBadRequest, "invalid_parameter", "Query parameter must be boolean: "+name)
	}
}

func apiError(status int, code, message string) *workspace.APIError {
	return &workspace.APIError{Status: status, Code: code, Message: message}
}
