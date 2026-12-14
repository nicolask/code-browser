package httpserver

import (
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/d0d0-the-bird/code-browser/internal/gitrepo"
	"github.com/d0d0-the-bird/code-browser/internal/workspace"
)

// newWorktreeServer serves main/ of a repository that has the linked
// worktree wt/feature, in which f.txt is modified and new.txt is untracked.
func newWorktreeServer(t *testing.T) (*httptest.Server, string, string) {
	t.Helper()
	gitPath, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git not available")
	}
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	main := filepath.Join(base, "main")
	feature := filepath.Join(base, "wt", "feature")
	runTestGit(t, gitPath, base, "init", "-q", "-b", "trunk", "main")
	writeTestFile(t, main, "f.txt", "main\n")
	runTestGit(t, gitPath, main, "add", "f.txt")
	runTestGit(t, gitPath, main, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init")
	runTestGit(t, gitPath, main, "worktree", "add", "-q", "-b", "feature-branch", feature)
	writeTestFile(t, feature, "f.txt", "feature\n")
	writeTestFile(t, feature, "new.txt", "untracked\n")

	repository, err := gitrepo.Open(main)
	if err != nil {
		t.Fatal(err)
	}
	work, err := workspace.New(main, workspace.WithCandidateProvider(repository))
	if err != nil {
		t.Fatal(err)
	}
	handler := New(work, repository, WithWorktrees(func(root string) (*workspace.Workspace, *gitrepo.Repository, error) {
		worktreeRepository, err := gitrepo.Open(root)
		if err != nil {
			return nil, nil, err
		}
		worktreeWork, err := workspace.New(root, workspace.WithCandidateProvider(worktreeRepository))
		return worktreeWork, worktreeRepository, err
	}))
	server := httptest.NewServer(handler)
	t.Cleanup(func() {
		server.Close()
		handler.Close()
		work.Close()
	})
	return server, main, feature
}

func TestWorktreeSelection(t *testing.T) {
	server, main, feature := newWorktreeServer(t)

	info := decodeJSON(t, get(t, server.URL+"/api/info"))
	worktrees, ok := info["worktrees"].([]any)
	if !ok || len(worktrees) != 2 || info["worktree"] != "" || info["root"] != main {
		t.Fatalf("info = %#v", info)
	}
	second := worktrees[1].(map[string]any)
	if second["name"] != "feature" || second["path"] != feature || second["branch"] != "feature-branch" {
		t.Fatalf("worktree entry = %#v", second)
	}

	info = decodeJSON(t, get(t, server.URL+"/api/info?wt=feature"))
	if info["worktree"] != "feature" || info["root"] != feature || info["name"] != "main" || info["branch"] != "feature-branch" {
		t.Fatalf("worktree info = %#v", info)
	}

	file := decodeJSON(t, get(t, server.URL+"/api/file?path=f.txt"))
	if file["content"] != "main\n" {
		t.Fatalf("main file = %#v", file)
	}
	file = decodeJSON(t, get(t, server.URL+"/api/file?path=f.txt&wt=feature"))
	if file["content"] != "feature\n" {
		t.Fatalf("worktree file = %#v", file)
	}
	changes, ok := file["changes"].([]any)
	if !ok || len(changes) == 0 {
		t.Fatalf("worktree file changes = %#v", file["changes"])
	}

	status := decodeJSON(t, get(t, server.URL+"/api/git/status?wt=feature"))
	entries, ok := status["entries"].([]any)
	if !ok || len(entries) != 2 || status["branch"] != "feature-branch" {
		t.Fatalf("worktree status = %#v", status)
	}
	status = decodeJSON(t, get(t, server.URL+"/api/git/status"))
	if entries, ok := status["entries"].([]any); !ok || len(entries) != 0 {
		t.Fatalf("main status = %#v", status)
	}
}

func TestWorktreeErrors(t *testing.T) {
	server, _, feature := newWorktreeServer(t)

	tests := []struct {
		path   string
		status int
		code   string
	}{
		{"/api/file?path=f.txt&wt=missing", http.StatusNotFound, "worktree_not_found"},
		{"/api/file?path=f.txt&wt=..", http.StatusNotFound, "worktree_not_found"},
		{"/api/file?path=f.txt&wt=feature&wt=feature", http.StatusBadRequest, "invalid_parameter"},
		{"/api/file?path=../main/f.txt&wt=feature", http.StatusForbidden, "path_escape"},
	}
	for _, test := range tests {
		response := get(t, server.URL+test.path)
		payload := decodeJSON(t, response)
		if response.StatusCode != test.status || (test.code != "" && payload["code"] != test.code) {
			t.Fatalf("%s = %d %#v", test.path, response.StatusCode, payload)
		}
	}

	if response := get(t, server.URL+"/api/file?path=f.txt&wt=feature"); response.StatusCode != http.StatusOK {
		t.Fatalf("worktree before removal = %d", response.StatusCode)
	}
	if err := os.RemoveAll(feature); err != nil {
		t.Fatal(err)
	}
	response := get(t, server.URL+"/api/file?path=f.txt&wt=feature")
	payload := decodeJSON(t, response)
	if response.StatusCode != http.StatusNotFound || payload["code"] != "worktree_not_found" {
		t.Fatalf("removed worktree = %d %#v", response.StatusCode, payload)
	}
}

func TestWorktreeParameterNeedsOption(t *testing.T) {
	server, _ := newTestServer(t)
	response := get(t, server.URL+"/api/info?wt=feature")
	payload := decodeJSON(t, response)
	if response.StatusCode != http.StatusBadRequest || payload["code"] != "invalid_parameter" {
		t.Fatalf("wt without option = %d %#v", response.StatusCode, payload)
	}
	info := decodeJSON(t, get(t, server.URL+"/api/info"))
	if _, present := info["worktrees"]; present {
		t.Fatalf("info without option = %#v", info)
	}
}

func TestWorktreeBlame(t *testing.T) {
	server, _, _ := newWorktreeServer(t)

	blame := decodeJSON(t, get(t, server.URL+"/api/git/blame?path=f.txt"))
	ranges, ok := blame["ranges"].([]any)
	if !ok || len(ranges) != 1 || blame["lines"] != float64(1) {
		t.Fatalf("main blame = %#v", blame)
	}
	committed := ranges[0].(map[string]any)["oid"].(string)
	commits := blame["commits"].(map[string]any)
	if committed == "" || commits[committed].(map[string]any)["subject"] != "init" {
		t.Fatalf("main blame commits = %#v", blame)
	}

	blame = decodeJSON(t, get(t, server.URL+"/api/git/blame?path=f.txt&wt=feature"))
	ranges = blame["ranges"].([]any)
	if len(ranges) != 1 || ranges[0].(map[string]any)["oid"] != "" || len(blame["commits"].(map[string]any)) != 0 {
		t.Fatalf("worktree blame should mark the modified line: %#v", blame)
	}
	blame = decodeJSON(t, get(t, server.URL+"/api/git/blame?path=new.txt&wt=feature"))
	if ranges = blame["ranges"].([]any); len(ranges) != 1 || ranges[0].(map[string]any)["oid"] != "" {
		t.Fatalf("untracked worktree file = %#v", blame)
	}

	for target, status := range map[string]int{
		"/api/git/blame":                       http.StatusBadRequest,
		"/api/git/blame?path=new.txt":          http.StatusNotFound,
		"/api/git/blame?path=../x":             http.StatusForbidden,
		"/api/git/blame?path=f.txt&wt=missing": http.StatusNotFound,
	} {
		response := get(t, server.URL+target)
		response.Body.Close()
		if response.StatusCode != status {
			t.Errorf("%s status = %d, want %d", target, response.StatusCode, status)
		}
	}
}
