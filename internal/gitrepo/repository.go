package gitrepo

import (
	"context"
	"errors"
	"os/exec"
	"path/filepath"
)

const (
	BackendNative = "native"
	BackendGoGit  = "go-git"
)

type GitError struct {
	Message string
}

func (e *GitError) Error() string {
	return e.Message
}

// Info is the Git portion of the code browser's repository metadata.
type Info struct {
	IsGit   bool
	Backend string
	Branch  *string
}

type StatusEntry struct {
	Path           string `json:"path"`
	OldPath        string `json:"oldPath,omitempty"`
	IndexStatus    string `json:"indexStatus"`
	WorktreeStatus string `json:"worktreeStatus"`
	Kind           string `json:"kind"`
}

type StatusResult struct {
	Branch  string        `json:"branch"`
	Entries []StatusEntry `json:"entries"`
}

type DiffResult struct {
	Path      string  `json:"path"`
	Diff      string  `json:"diff"`
	Status    *string `json:"status"`
	Kind      *string `json:"kind"`
	Additions int     `json:"additions"`
	Deletions int     `json:"deletions"`
}

type CommitSummary struct {
	OID          string `json:"oid"`
	ShortOID     string `json:"shortOid"`
	Subject      string `json:"subject"`
	Author       string `json:"author"`
	Date         string `json:"date"`
	RelativeDate string `json:"relativeDate"`
}

type CommitList struct {
	Commits []CommitSummary `json:"commits"`
}

type CommitFile struct {
	Path    string `json:"path"`
	OldPath string `json:"oldPath,omitempty"`
	Status  string `json:"status"`
}

type CommitDetail struct {
	OID          string       `json:"oid"`
	ShortOID     string       `json:"shortOid"`
	Subject      string       `json:"subject"`
	Author       string       `json:"author"`
	AuthorEmail  string       `json:"authorEmail"`
	Date         string       `json:"date"`
	RelativeDate string       `json:"relativeDate"`
	Body         string       `json:"body"`
	Files        []CommitFile `json:"files"`
}

type LineChange struct {
	Line int    `json:"line"`
	Kind string `json:"kind"`
}

type backend interface {
	info(context.Context) (Info, error)
	status(context.Context) (StatusResult, error)
	diff(context.Context, string, string) (DiffResult, error)
	commits(context.Context, string) (CommitList, error)
	commit(context.Context, string) (CommitDetail, error)
	commitDiff(context.Context, string, string, string) (DiffResult, error)
	searchCandidates(context.Context) ([]string, error)
	blame(context.Context, string) (BlameResult, error)
}

// Repository provides read-only Git operations through the selected backend.
type Repository struct {
	backend backend
	name    string
}

type openOptions struct {
	preferNative bool
}

type OpenOption func(*openOptions)

// PreferNativeGit selects the Git executable when available and otherwise
// retains the default go-git backend.
func PreferNativeGit() OpenOption {
	return func(options *openOptions) {
		options.preferNative = true
	}
}

func Open(root string, options ...OpenOption) (*Repository, error) {
	configuration := openOptions{}
	for _, option := range options {
		option(&configuration)
	}
	return open(root, configuration.preferNative, exec.LookPath)
}

func open(root string, preferNative bool, lookPath func(string) (string, error)) (*Repository, error) {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}

	if preferNative {
		gitPath, lookupErr := lookPath("git")
		if lookupErr == nil {
			return &Repository{
				backend: &nativeBackend{gitPath: gitPath, root: absRoot},
				name:    BackendNative,
			}, nil
		}
		if !errors.Is(lookupErr, exec.ErrNotFound) {
			return nil, lookupErr
		}
	}

	return &Repository{
		backend: &goGitBackend{root: absRoot},
		name:    BackendGoGit,
	}, nil
}

func (r *Repository) Backend() string {
	return r.name
}

func (r *Repository) Info(ctx context.Context) (Info, error) {
	return callBackend(ctx, r.name, r.backend.info)
}

func (r *Repository) Status(ctx context.Context) (StatusResult, error) {
	return callBackend(ctx, r.name, r.backend.status)
}

func (r *Repository) Diff(ctx context.Context, relativePath, diffContext string) (DiffResult, error) {
	return callBackend(ctx, r.name, func(operationContext context.Context) (DiffResult, error) {
		return r.backend.diff(operationContext, relativePath, diffContext)
	})
}

func (r *Repository) Commits(ctx context.Context, limit string) (CommitList, error) {
	return callBackend(ctx, r.name, func(operationContext context.Context) (CommitList, error) {
		return r.backend.commits(operationContext, limit)
	})
}

func (r *Repository) Commit(ctx context.Context, oid string) (CommitDetail, error) {
	return callBackend(ctx, r.name, func(operationContext context.Context) (CommitDetail, error) {
		return r.backend.commit(operationContext, oid)
	})
}

func (r *Repository) CommitDiff(ctx context.Context, oid, relativePath, diffContext string) (DiffResult, error) {
	return callBackend(ctx, r.name, func(operationContext context.Context) (DiffResult, error) {
		return r.backend.commitDiff(operationContext, oid, relativePath, diffContext)
	})
}

// Blame attributes each line of the working file to the commit that last
// changed it; lines that differ from HEAD are reported as not committed.
func (r *Repository) Blame(ctx context.Context, relativePath string) (BlameResult, error) {
	return callBackend(ctx, r.name, func(operationContext context.Context) (BlameResult, error) {
		return r.backend.blame(operationContext, relativePath)
	})
}

func (r *Repository) SearchCandidates(ctx context.Context) ([]string, error) {
	return callBackend(ctx, r.name, r.backend.searchCandidates)
}

var goGitOperationSlots = make(chan struct{}, 4)

type backendResult[T any] struct {
	value T
	err   error
}

func callBackend[T any](ctx context.Context, backendName string, operation func(context.Context) (T, error)) (T, error) {
	if backendName != BackendGoGit {
		return operation(ctx)
	}
	var zero T
	operationContext, cancel := context.WithTimeout(ctx, gitTimeout)
	defer cancel()
	select {
	case goGitOperationSlots <- struct{}{}:
	case <-operationContext.Done():
		return zero, fallbackContextError(ctx, operationContext)
	}
	results := make(chan backendResult[T], 1)
	go func() {
		defer func() { <-goGitOperationSlots }()
		value, err := operation(operationContext)
		results <- backendResult[T]{value: value, err: err}
	}()
	select {
	case result := <-results:
		return result.value, result.err
	case <-operationContext.Done():
		return zero, fallbackContextError(ctx, operationContext)
	}
}

func fallbackContextError(parent, operation context.Context) error {
	if parent.Err() != nil {
		return parent.Err()
	}
	if errors.Is(operation.Err(), context.DeadlineExceeded) {
		return &GitError{Message: "go-git operation timed out"}
	}
	return operation.Err()
}
