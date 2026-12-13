// Package worktree lists the linked Git worktrees of a repository so that one
// code browser instance can serve all of them (local addition).
//
// It reads Git's own bookkeeping instead of running git: every linked
// worktree has an administrative directory <common>/worktrees/<id> whose
// "gitdir" file names <worktree>/.git, and that .git file points back to the
// administrative directory. A worktree is only listed when both directions
// agree, so a forged "gitdir" entry cannot widen access to an arbitrary
// directory that does not itself claim to be a worktree of this repository.
package worktree

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// Entry is one checkout of the repository. The instance root has Name "".
// Other names are Git's worktree ids (the directory names below
// <common>/worktrees), which Git keeps unique per repository.
type Entry struct {
	Name   string `json:"name"`
	Path   string `json:"path"`
	Branch string `json:"branch"`
}

// List returns the instance root first, then its sibling worktrees sorted
// by name. A root that is not the top of a Git checkout yields only itself.
func List(root string) ([]Entry, error) {
	rootReal, err := filepath.EvalSymlinks(root)
	if err != nil {
		return nil, err
	}
	gitDir, commonDir, err := gitDirs(rootReal)
	if err != nil {
		return nil, err
	}
	main := Entry{Name: "", Path: rootReal}
	if gitDir == "" {
		return []Entry{main}, nil
	}
	main.Branch = readBranch(gitDir)
	result := []Entry{main}

	adminRoot := filepath.Join(commonDir, "worktrees")
	items, err := os.ReadDir(adminRoot)
	if errors.Is(err, fs.ErrNotExist) {
		return result, nil
	}
	if err != nil {
		return nil, err
	}
	var linked []Entry
	for _, item := range items {
		if !item.IsDir() || !validName(item.Name()) {
			continue
		}
		admin := filepath.Join(adminRoot, item.Name())
		path, ok := verified(admin)
		if !ok || path == rootReal {
			continue
		}
		linked = append(linked, Entry{Name: item.Name(), Path: path, Branch: readBranch(admin)})
	}
	sort.Slice(linked, func(i, j int) bool { return linked[i].Name < linked[j].Name })
	return append(result, linked...), nil
}

// Find returns the entry called name, or false when no such verified
// worktree exists (any more).
func Find(entries []Entry, name string) (Entry, bool) {
	for _, entry := range entries {
		if entry.Name == name {
			return entry, true
		}
	}
	return Entry{}, false
}

func validName(name string) bool {
	return name != "" && name != "." && name != ".." && !strings.ContainsAny(name, "/\\\x00")
}

// gitDirs returns the Git directory of the checkout at root and the common
// directory shared by all its worktrees; both are empty when root has no
// .git entry.
func gitDirs(root string) (string, string, error) {
	dotGit := filepath.Join(root, ".git")
	info, err := os.Lstat(dotGit)
	if errors.Is(err, fs.ErrNotExist) {
		return "", "", nil
	}
	if err != nil {
		return "", "", err
	}
	if info.IsDir() {
		real, err := filepath.EvalSymlinks(dotGit)
		return real, real, err
	}
	if !info.Mode().IsRegular() {
		return "", "", nil
	}
	gitDir, err := readGitdirFile(dotGit)
	if err != nil {
		return "", "", nil
	}
	commonDir := gitDir
	if data, err := os.ReadFile(filepath.Join(gitDir, "commondir")); err == nil {
		value := strings.TrimSpace(string(data))
		if !filepath.IsAbs(value) {
			value = filepath.Join(gitDir, value)
		}
		if real, err := filepath.EvalSymlinks(value); err == nil {
			commonDir = real
		}
	}
	return gitDir, commonDir, nil
}

// readGitdirFile resolves a ".git" file of the form "gitdir: <path>".
func readGitdirFile(file string) (string, error) {
	data, err := os.ReadFile(file)
	if err != nil {
		return "", err
	}
	value, ok := strings.CutPrefix(strings.TrimSpace(string(data)), "gitdir:")
	if !ok {
		return "", errors.New("not a gitdir file")
	}
	value = strings.TrimSpace(value)
	if !filepath.IsAbs(value) {
		value = filepath.Join(filepath.Dir(file), value)
	}
	return filepath.EvalSymlinks(value)
}

// verified returns the checkout path recorded in the administrative
// directory admin, provided that checkout's .git file points back to admin.
func verified(admin string) (string, bool) {
	data, err := os.ReadFile(filepath.Join(admin, "gitdir"))
	if err != nil {
		return "", false
	}
	dotGit := strings.TrimSpace(string(data))
	if dotGit == "" {
		return "", false
	}
	if !filepath.IsAbs(dotGit) {
		dotGit = filepath.Join(admin, dotGit)
	}
	path, err := filepath.EvalSymlinks(filepath.Dir(dotGit))
	if err != nil {
		return "", false
	}
	if info, err := os.Stat(path); err != nil || !info.IsDir() {
		return "", false
	}
	if info, err := os.Lstat(filepath.Join(path, ".git")); err != nil || !info.Mode().IsRegular() {
		return "", false
	}
	back, err := readGitdirFile(filepath.Join(path, ".git"))
	if err != nil {
		return "", false
	}
	adminReal, err := filepath.EvalSymlinks(admin)
	if err != nil || back != adminReal {
		return "", false
	}
	return path, true
}

// readBranch reports the checked-out branch of a Git directory the way the
// rest of the browser does: the short branch name or "detached@<short id>".
func readBranch(gitDir string) string {
	data, err := os.ReadFile(filepath.Join(gitDir, "HEAD"))
	if err != nil {
		return ""
	}
	head := strings.TrimSpace(string(data))
	if ref, ok := strings.CutPrefix(head, "ref:"); ok {
		ref = strings.TrimSpace(ref)
		if name, ok := strings.CutPrefix(ref, "refs/heads/"); ok {
			return name
		}
		return strings.TrimPrefix(ref, "refs/")
	}
	if len(head) > 10 {
		head = head[:10]
	}
	return "detached@" + head
}
