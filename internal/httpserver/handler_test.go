package httpserver

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/d0d0-the-bird/code-browser/internal/gitrepo"
	"github.com/d0d0-the-bird/code-browser/internal/workspace"
)

func TestWorkspaceAPI(t *testing.T) {
	server, root := newTestServer(t)

	response := get(t, server.URL+"/api/info")
	info := decodeJSON(t, response)
	if info["root"] != root || info["path"] != root || info["isGit"] != false {
		t.Fatalf("info = %#v", info)
	}

	response = get(t, server.URL+"/api/tree")
	tree := decodeJSON(t, response)
	if tree["path"] != "" {
		t.Fatalf("tree = %#v", tree)
	}
	entries, ok := tree["entries"].([]any)
	if !ok || len(entries) < 3 {
		t.Fatalf("tree entries = %#v", tree["entries"])
	}

	response = get(t, server.URL+"/api/file?path=root.py")
	file := decodeJSON(t, response)
	if file["kind"] != "text" || file["language"] != "python" || file["content"] != "print('working')\n" {
		t.Fatalf("file = %#v", file)
	}

	response = get(t, server.URL+"/api/search?q=WORKING&case=false&word=true")
	search := decodeJSON(t, response)
	if search["scope"] != "project" || search["path"] != nil {
		t.Fatalf("search = %#v", search)
	}
	results, ok := search["results"].([]any)
	if !ok || len(results) != 1 {
		t.Fatalf("search results = %#v", search["results"])
	}
}

func TestAPIValidationAndErrors(t *testing.T) {
	server, _ := newTestServer(t)

	tests := []struct {
		path   string
		status int
		code   string
	}{
		{path: "/api/file", status: http.StatusBadRequest, code: "missing_parameter"},
		{path: "/api/file?path=a&path=b", status: http.StatusBadRequest, code: "invalid_parameter"},
		{path: "/api/file?path=..%2Foutside.txt", status: http.StatusForbidden, code: "path_escape"},
		{path: "/api/search?q=x&case=maybe", status: http.StatusBadRequest, code: "invalid_parameter"},
		{path: "/api/unknown", status: http.StatusNotFound, code: "not_found"},
		{path: "/api/git/status", status: http.StatusConflict, code: "not_git_repository"},
	}
	for _, test := range tests {
		response := get(t, server.URL+test.path)
		payload := decodeJSON(t, response)
		if response.StatusCode != test.status || payload["code"] != test.code {
			t.Errorf("GET %s: status=%d payload=%#v", test.path, response.StatusCode, payload)
		}
		if _, ok := payload["error"].(string); !ok {
			t.Errorf("GET %s: missing error message: %#v", test.path, payload)
		}
	}

	request, err := http.NewRequest(http.MethodHead, server.URL+"/api/info", nil)
	if err != nil {
		t.Fatal(err)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusMethodNotAllowed || response.Header.Get("Content-Type") != "application/json; charset=utf-8" {
		t.Fatalf("HEAD API status=%d headers=%v", response.StatusCode, response.Header)
	}
}

func TestMediaHeadersAndAllowlist(t *testing.T) {
	server, _ := newTestServer(t)

	response := get(t, server.URL+"/api/media?path=diagram.svg")
	body, err := io.ReadAll(response.Body)
	response.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != http.StatusOK || response.Header.Get("Content-Type") != "image/svg+xml" {
		t.Fatalf("SVG status=%d headers=%v", response.StatusCode, response.Header)
	}
	if response.Header.Get("X-Content-Type-Options") != "nosniff" || !strings.Contains(response.Header.Get("Content-Security-Policy"), "sandbox") {
		t.Fatalf("SVG security headers=%v", response.Header)
	}
	if string(body) != "<svg/>" {
		t.Fatalf("SVG body = %q", body)
	}

	response = get(t, server.URL+"/api/media?path=document.pdf")
	body, err = io.ReadAll(response.Body)
	response.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	if response.Header.Get("Content-Type") != "application/pdf" || string(body) != "%PDF-1.4\n%%EOF\n" {
		t.Fatalf("PDF headers=%v body=%q", response.Header, body)
	}

	response = get(t, server.URL+"/api/media?path=root.py")
	payload := decodeJSON(t, response)
	if response.StatusCode != http.StatusUnsupportedMediaType || payload["code"] != "unsupported_media" {
		t.Fatalf("unsupported media status=%d payload=%#v", response.StatusCode, payload)
	}
}

func TestStaticRouteAllowlist(t *testing.T) {
	server, _ := newTestServer(t)
	routes := map[string]string{
		"/":                         "text/html",
		"/favicon.ico":              "image/",
		"/favicon.svg":              "image/svg+xml",
		"/code-lens-v4-16.png":      "image/png",
		"/code-lens-v4-32.png":      "image/png",
		"/code-lens-v4-180.png":     "image/png",
		"/style.css":                "text/css",
		"/static/js/api.js":         "javascript",
		"/static/js/deeplink.js":    "javascript",
		"/static/js/app.js":         "javascript",
		"/static/js/highlighter.js": "javascript",
		"/static/js/icons.js":       "javascript",
		"/static/js/markdown.js":    "javascript",
		"/static/vendor/markdown-it/markdown-it.esm.min.mjs": "javascript",
		"/static/vendor/dompurify/purify.es.mjs":             "javascript",
		"/static/js/sidebar.js":                              "javascript",
		"/static/js/viewer.js":                               "javascript",
		"/static/vendor/highlightjs/highlight.min.js":        "javascript",
		"/static/vendor/highlightjs/cmake.min.js":            "javascript",
		"/static/vendor/diff2html/diff2html-ui-base.min.js":  "javascript",
		"/static/vendor/diff2html/diff2html.min.css":         "text/css",
		"/static/vendor/pdfjs/pdf.min.mjs":                   "javascript",
		"/static/vendor/pdfjs/pdf.worker.min.mjs":            "javascript",
		"/static/vendor/seti/seti.woff":                      "font/woff",
		"/static/vendor/seti/vs-seti-icon-theme.json":        "application/json",
	}
	for route, contentType := range routes {
		response := get(t, server.URL+route)
		if response.StatusCode != http.StatusOK || !strings.Contains(response.Header.Get("Content-Type"), contentType) {
			t.Errorf("GET %s: status=%d content-type=%q", route, response.StatusCode, response.Header.Get("Content-Type"))
		}
		if response.Header.Get("Cache-Control") != "no-store" {
			t.Errorf("GET %s: cache-control=%q", route, response.Header.Get("Cache-Control"))
		}
		response.Body.Close()
	}

	for _, route := range []string{"/server.py", "/static/vendor/highlightjs/LICENSE"} {
		response := get(t, server.URL+route)
		response.Body.Close()
		if response.StatusCode != http.StatusNotFound {
			t.Errorf("GET %s: status=%d, want 404", route, response.StatusCode)
		}
	}
}

func TestPageContentSecurityPolicy(t *testing.T) {
	server, _ := newTestServer(t)
	for _, route := range []string{"/", "/index.html"} {
		response := get(t, server.URL+route)
		response.Body.Close()
		policy := response.Header.Get("Content-Security-Policy")
		if policy != PageContentSecurityPolicy {
			t.Errorf("GET %s: csp=%q", route, policy)
		}
		if response.Header.Get("Referrer-Policy") != "no-referrer" {
			t.Errorf("GET %s: referrer-policy=%q", route, response.Header.Get("Referrer-Policy"))
		}
	}
	for _, directive := range []string{"script-src 'self';", "img-src 'self' data: blob:;", "connect-src 'self';", "frame-ancestors 'none'"} {
		if !strings.Contains(PageContentSecurityPolicy, directive) {
			t.Errorf("csp lacks %q", directive)
		}
	}
	for _, forbidden := range []string{"unsafe-eval", "http:", "https:", "*"} {
		if strings.Contains(PageContentSecurityPolicy, forbidden) {
			t.Errorf("csp contains %q", forbidden)
		}
	}
	response := get(t, server.URL+"/static/js/app.js")
	response.Body.Close()
	if response.Header.Get("Content-Security-Policy") != "" {
		t.Errorf("script asset unexpectedly carries the page csp")
	}
}

func TestStaticHead(t *testing.T) {
	server, _ := newTestServer(t)
	request, err := http.NewRequest(http.MethodHead, server.URL+"/static/js/app.js", nil)
	if err != nil {
		t.Fatal(err)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != http.StatusOK || len(body) != 0 || response.ContentLength <= 0 {
		t.Fatalf("HEAD status=%d length=%d body=%d", response.StatusCode, response.ContentLength, len(body))
	}
}

func TestGitAPIAndFileChangeMarkers(t *testing.T) {
	gitPath, err := exec.LookPath("git")
	if err != nil {
		t.Skip("native Git is not available")
	}
	root := t.TempDir()
	runTestGit(t, gitPath, root, "init")
	runTestGit(t, gitPath, root, "config", "user.name", "Code Browser Test")
	runTestGit(t, gitPath, root, "config", "user.email", "browser@example.test")
	writeTestFile(t, root, "root.py", "print('initial')\n")
	writeTestFile(t, root, "clean.txt", "clean\n")
	runTestGit(t, gitPath, root, "add", "root.py", "clean.txt")
	runTestGit(t, gitPath, root, "commit", "-m", "Initial files")
	oid := strings.TrimSpace(runTestGit(t, gitPath, root, "rev-parse", "HEAD"))
	writeTestFile(t, root, "root.py", "print('working')\n")

	server := newServerForRoot(t, root)
	response := get(t, server.URL+"/api/info")
	info := decodeJSON(t, response)
	if info["isGit"] != true || info["gitAvailable"] != true {
		t.Fatalf("info = %#v", info)
	}

	response = get(t, server.URL+"/api/file?path=root.py")
	file := decodeJSON(t, response)
	changes, ok := file["changes"].([]any)
	if !ok || len(changes) != 1 {
		t.Fatalf("file changes = %#v", file["changes"])
	}
	response = get(t, server.URL+"/api/file?path=clean.txt")
	clean := decodeJSON(t, response)
	cleanChanges, ok := clean["changes"].([]any)
	if !ok || len(cleanChanges) != 0 {
		t.Fatalf("clean file changes = %#v", clean["changes"])
	}

	response = get(t, server.URL+"/api/git/status")
	status := decodeJSON(t, response)
	entries, ok := status["entries"].([]any)
	if !ok || len(entries) != 1 {
		t.Fatalf("status = %#v", status)
	}

	response = get(t, server.URL+"/api/git/diff?path=root.py")
	diff := decodeJSON(t, response)
	if diff["status"] != "M" || !strings.Contains(diff["diff"].(string), "+print('working')") {
		t.Fatalf("diff = %#v", diff)
	}

	response = get(t, server.URL+"/api/git/commits?limit=50")
	commits := decodeJSON(t, response)
	commitList, ok := commits["commits"].([]any)
	if !ok || len(commitList) != 1 {
		t.Fatalf("commits = %#v", commits)
	}

	response = get(t, server.URL+"/api/git/commit?oid="+oid[:8])
	detail := decodeJSON(t, response)
	if detail["oid"] != oid {
		t.Fatalf("commit = %#v", detail)
	}

	response = get(t, server.URL+"/api/git/commit-diff?oid="+oid+"&path=root.py")
	commitDiff := decodeJSON(t, response)
	if commitDiff["status"] != "A" || !strings.Contains(commitDiff["diff"].(string), "+print('initial')") {
		t.Fatalf("commit diff = %#v", commitDiff)
	}
}

func TestGoGitFallbackHTTPContract(t *testing.T) {
	gitPath, err := exec.LookPath("git")
	if err != nil {
		t.Skip("native Git is required to create the fixture")
	}
	root := t.TempDir()
	runTestGit(t, gitPath, root, "init")
	runTestGit(t, gitPath, root, "config", "user.name", "Code Browser Test")
	runTestGit(t, gitPath, root, "config", "user.email", "browser@example.test")
	writeTestFile(t, root, "root.py", "print('initial')\n")
	runTestGit(t, gitPath, root, "add", "root.py")
	runTestGit(t, gitPath, root, "commit", "-m", "Initial files")
	writeTestFile(t, root, "root.py", "print('working')\n")
	t.Setenv("PATH", t.TempDir())

	server := newServerForRoot(t, root)
	response := get(t, server.URL+"/api/info")
	info := decodeJSON(t, response)
	if info["isGit"] != true {
		t.Fatalf("fallback info = %#v", info)
	}
	response = get(t, server.URL+"/api/git/status")
	status := decodeJSON(t, response)
	if response.StatusCode != http.StatusOK || len(status["entries"].([]any)) != 1 {
		t.Fatalf("fallback status = %#v", status)
	}
	response = get(t, server.URL+"/api/git/diff?path=root.py")
	diff := decodeJSON(t, response)
	if response.StatusCode != http.StatusOK || diff["status"] != "M" || !strings.Contains(diff["diff"].(string), "+print('working')") {
		t.Fatalf("fallback diff = %#v", diff)
	}
	response = get(t, server.URL+"/api/git/commits?limit=50")
	commits := decodeJSON(t, response)
	if response.StatusCode != http.StatusOK || len(commits["commits"].([]any)) != 1 {
		t.Fatalf("fallback commits = %#v", commits)
	}
}

func newTestServer(t *testing.T) (*httptest.Server, string) {
	t.Helper()
	root := t.TempDir()
	writeTestFile(t, root, "root.py", "print('working')\n")
	writeTestFile(t, root, "diagram.svg", "<svg/>")
	writeTestFile(t, root, "document.pdf", "%PDF-1.4\n%%EOF\n")

	server := newServerForRoot(t, root)
	return server, root
}

func newServerForRoot(t *testing.T, root string) *httptest.Server {
	t.Helper()
	repository, err := gitrepo.Open(root)
	if err != nil {
		t.Fatal(err)
	}
	work, err := workspace.New(root, workspace.WithCandidateProvider(repository))
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(New(work, repository))
	t.Cleanup(func() {
		server.Close()
		if err := work.Close(); err != nil {
			t.Errorf("close workspace: %v", err)
		}
	})
	return server
}

func get(t *testing.T, target string) *http.Response {
	t.Helper()
	response, err := http.Get(target)
	if err != nil {
		t.Fatal(err)
	}
	return response
}

func decodeJSON(t *testing.T, response *http.Response) map[string]any {
	t.Helper()
	defer response.Body.Close()
	var payload map[string]any
	if err := json.NewDecoder(response.Body).Decode(&payload); err != nil {
		t.Fatalf("decode JSON from %s: %v", response.Request.URL, err)
	}
	return payload
}

func writeTestFile(t *testing.T, directory, name, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(directory, name), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func runTestGit(t *testing.T, gitPath, root string, arguments ...string) string {
	t.Helper()
	command := exec.Command(gitPath, append([]string{"-C", root}, arguments...)...)
	output, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", arguments, err, output)
	}
	return string(output)
}
