package worktree

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func runGit(t *testing.T, dir string, args ...string) {
	t.Helper()
	command := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid"}, args...)...)
	command.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_SYSTEM=/dev/null")
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, output)
	}
}

// newRepository creates main/ with one commit and the linked worktrees
// wt/<name> on new branches.
func newRepository(t *testing.T, names ...string) (string, string) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not available")
	}
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	main := filepath.Join(base, "main")
	runGit(t, base, "init", "-q", "-b", "trunk", "main")
	if err := os.WriteFile(filepath.Join(main, "f.txt"), []byte("a\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, main, "add", "f.txt")
	runGit(t, main, "commit", "-qm", "init")
	for _, name := range names {
		runGit(t, main, "worktree", "add", "-q", "-b", "branch-"+name, filepath.Join(base, "wt", name))
	}
	return base, main
}

func TestListFindsLinkedWorktrees(t *testing.T) {
	base, main := newRepository(t, "beta", "alpha")
	entries, err := List(main)
	if err != nil {
		t.Fatal(err)
	}
	want := []Entry{
		{Name: "", Path: main, Branch: "trunk"},
		{Name: "alpha", Path: filepath.Join(base, "wt", "alpha"), Branch: "branch-alpha"},
		{Name: "beta", Path: filepath.Join(base, "wt", "beta"), Branch: "branch-beta"},
	}
	if len(entries) != len(want) {
		t.Fatalf("entries = %#v", entries)
	}
	for index := range want {
		if entries[index] != want[index] {
			t.Fatalf("entry %d = %#v, want %#v", index, entries[index], want[index])
		}
	}
	if entry, ok := Find(entries, "beta"); !ok || entry.Path != want[2].Path {
		t.Fatalf("Find(beta) = %#v, %v", entry, ok)
	}
	if _, ok := Find(entries, "missing"); ok {
		t.Fatal("Find(missing) succeeded")
	}
}

func TestListFromLinkedWorktreeShowsSiblings(t *testing.T) {
	base, main := newRepository(t, "alpha", "beta")
	entries, err := List(filepath.Join(base, "wt", "alpha"))
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 || entries[0].Name != "" || entries[0].Branch != "branch-alpha" || entries[1].Name != "beta" {
		t.Fatalf("entries = %#v", entries)
	}
	_ = main
}

func TestListSkipsRemovedAndForgedWorktrees(t *testing.T) {
	base, main := newRepository(t, "gone", "kept")
	if err := os.RemoveAll(filepath.Join(base, "wt", "gone")); err != nil {
		t.Fatal(err)
	}
	// A forged entry naming a directory that never claimed to be a worktree.
	forgedTarget := filepath.Join(base, "secret")
	if err := os.MkdirAll(forgedTarget, 0o755); err != nil {
		t.Fatal(err)
	}
	forged := filepath.Join(main, ".git", "worktrees", "forged")
	if err := os.MkdirAll(forged, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(forged, "gitdir"), []byte(filepath.Join(forgedTarget, ".git")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Even a .git file there does not help unless it points back.
	if err := os.WriteFile(filepath.Join(forgedTarget, ".git"), []byte("gitdir: "+filepath.Join(main, ".git", "worktrees", "kept")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	entries, err := List(main)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 || entries[1].Name != "kept" {
		t.Fatalf("entries = %#v", entries)
	}
}

func TestListWithoutGit(t *testing.T) {
	root := t.TempDir()
	entries, err := List(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name != "" || entries[0].Branch != "" {
		t.Fatalf("entries = %#v", entries)
	}
}

func TestReadBranchDetached(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "HEAD"), []byte("06e3ea324f938d0bf91c88b2a968e0d33c6bfd6e\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := readBranch(dir); got != "detached@06e3ea324f" {
		t.Fatalf("readBranch = %q", got)
	}
}
