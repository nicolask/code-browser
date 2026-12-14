package gitrepo

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/d0d0-the-bird/code-browser/internal/workspace"
	git "github.com/go-git/go-git/v5"
	"github.com/go-git/go-git/v5/plumbing"
	"github.com/go-git/go-git/v5/plumbing/object"
	"github.com/go-git/go-git/v5/utils/diff"
	"github.com/sergi/go-diff/diffmatchpatch"
)

// BlameRange attributes Count lines of the working file, starting at Start
// (1-based), to one commit. An empty OID marks lines that are not committed.
type BlameRange struct {
	Start int    `json:"start"`
	Count int    `json:"count"`
	OID   string `json:"oid"`
}

// BlameResult attributes every line of the file as it is in the working tree.
type BlameResult struct {
	Path    string                   `json:"path"`
	Lines   int                      `json:"lines"`
	Ranges  []BlameRange             `json:"ranges"`
	Commits map[string]CommitSummary `json:"commits"`
}

// uncommittedBlame attributes a file without committed history: every line
// is not committed yet.
func uncommittedBlame(relative string, content []byte) BlameResult {
	builder := newBlameBuilder(relative)
	builder.add("", countLines(string(content)))
	return builder.result
}

func workingFileForBlame(root, relative string) ([]byte, error) {
	content, _, _, exists, err := readWorkingFile(root, relative)
	if err != nil {
		return nil, err
	}
	if !exists {
		return nil, repoAPIError(http.StatusNotFound, "not_found", "File not found: "+relative)
	}
	if len(content) > workspace.MaxFileSize {
		return nil, repoAPIError(http.StatusRequestEntityTooLarge, "file_too_large", "File is too large to blame: "+relative)
	}
	return content, nil
}

// blameBuilder collects per-line attributions into ranges.
type blameBuilder struct {
	result BlameResult
}

func newBlameBuilder(relative string) *blameBuilder {
	return &blameBuilder{result: BlameResult{Path: relative, Ranges: []BlameRange{}, Commits: map[string]CommitSummary{}}}
}

func (b *blameBuilder) add(oid string, count int) {
	if count <= 0 {
		return
	}
	ranges := b.result.Ranges
	if last := len(ranges) - 1; last >= 0 && ranges[last].OID == oid {
		ranges[last].Count += count
	} else {
		ranges = append(ranges, BlameRange{Start: b.result.Lines + 1, Count: count, OID: oid})
	}
	b.result.Ranges = ranges
	b.result.Lines += count
}

func (b *nativeBackend) blame(ctx context.Context, relativePath string) (BlameResult, error) {
	relative, err := normalizeRelativePath(relativePath)
	if err != nil {
		return BlameResult{}, err
	}
	if _, err := b.repositoryContext(ctx, true); err != nil {
		return BlameResult{}, err
	}
	working, err := workingFileForBlame(b.root, relative)
	if err != nil {
		return BlameResult{}, err
	}
	hasHead, err := b.hasHead(ctx)
	if err != nil {
		return BlameResult{}, err
	}
	if !hasHead {
		return uncommittedBlame(relative, working), nil
	}
	result, err := b.execute(ctx, "blame", "--porcelain", "--no-textconv", "--", relative)
	if err != nil {
		return BlameResult{}, err
	}
	if result.exitCode != 0 {
		message := strings.TrimSpace(string(result.stderr))
		if strings.Contains(message, "no such path") {
			return uncommittedBlame(relative, working), nil
		}
		if message == "" {
			message = "Git blame failed"
		}
		return BlameResult{}, &GitError{Message: message}
	}
	return parsePorcelainBlame(relative, toValidUTF8(result.stdout), time.Now())
}

// parsePorcelainBlame reads `git blame --porcelain`. Each line starts with a
// header "<oid> <orig> <final> [<count>]"; the first header of a commit is
// followed by its metadata, and every line ends with its content after a tab.
func parsePorcelainBlame(relative, output string, now time.Time) (BlameResult, error) {
	builder := newBlameBuilder(relative)
	type pending struct {
		author  string
		time    int64
		hasTime bool
		zone    string
		summary string
	}
	metadata := map[string]*pending{}
	current := ""
	for _, line := range strings.Split(output, "\n") {
		if line == "" {
			continue
		}
		if line[0] == '\t' {
			builder.add(blameOID(current), 1)
			continue
		}
		key, value, _ := strings.Cut(line, " ")
		if hashPattern.MatchString(key) {
			current = key
			if metadata[current] == nil {
				metadata[current] = &pending{}
			}
			continue
		}
		entry := metadata[current]
		if entry == nil {
			return BlameResult{}, &GitError{Message: "Could not parse Git blame output"}
		}
		switch key {
		case "author":
			entry.author = value
		case "author-time":
			seconds, err := strconv.ParseInt(value, 10, 64)
			if err == nil {
				entry.time, entry.hasTime = seconds, true
			}
		case "author-tz":
			entry.zone = value
		case "summary":
			entry.summary = value
		}
	}
	for oid, entry := range metadata {
		if blameOID(oid) == "" {
			continue
		}
		summary := CommitSummary{OID: oid, ShortOID: oid[:7], Subject: entry.summary, Author: entry.author}
		if entry.hasTime {
			when := time.Unix(entry.time, 0).In(porcelainZone(entry.zone))
			summary.Date = when.Format(time.RFC3339)
			summary.RelativeDate = relativeDate(when, now)
		}
		builder.result.Commits[oid] = summary
	}
	return builder.result, nil
}

// blameOID maps Git's all-zero "not committed yet" object to "".
func blameOID(oid string) string {
	if strings.Trim(oid, "0") == "" {
		return ""
	}
	return oid
}

func porcelainZone(value string) *time.Location {
	if len(value) != 5 || (value[0] != '+' && value[0] != '-') {
		return time.UTC
	}
	hours, hoursErr := strconv.Atoi(value[1:3])
	minutes, minutesErr := strconv.Atoi(value[3:5])
	if hoursErr != nil || minutesErr != nil {
		return time.UTC
	}
	offset := hours*3600 + minutes*60
	if value[0] == '-' {
		offset = -offset
	}
	return time.FixedZone(value, offset)
}

func (b *goGitBackend) blame(ctx context.Context, relativePath string) (BlameResult, error) {
	relative, err := normalizeRelativePath(relativePath)
	if err != nil {
		return BlameResult{}, err
	}
	repository, err := b.openContext(ctx, true)
	if err != nil {
		return BlameResult{}, err
	}
	working, err := workingFileForBlame(b.root, relative)
	if err != nil {
		return BlameResult{}, err
	}
	head, err := repository.repository.Head()
	if errors.Is(err, plumbing.ErrReferenceNotFound) {
		return uncommittedBlame(relative, working), nil
	}
	if err != nil {
		return BlameResult{}, &GitError{Message: err.Error()}
	}
	commit, err := repository.repository.CommitObject(head.Hash())
	if err != nil {
		return BlameResult{}, &GitError{Message: err.Error()}
	}
	repoPath := joinRepoPath(repository.prefix, relative)
	headFile, err := commit.File(repoPath)
	if errors.Is(err, object.ErrFileNotFound) {
		return uncommittedBlame(relative, working), nil
	}
	if err != nil {
		return BlameResult{}, &GitError{Message: err.Error()}
	}
	if headFile.Size > maxFallbackDiffSize {
		return BlameResult{}, repoAPIError(http.StatusRequestEntityTooLarge, "file_too_large", "File is too large: "+relative)
	}
	if err := ctx.Err(); err != nil {
		return BlameResult{}, err
	}
	blamed, err := git.Blame(commit, repoPath)
	if err != nil {
		return BlameResult{}, &GitError{Message: err.Error()}
	}
	headContent, err := headFile.Contents()
	if err != nil {
		return BlameResult{}, &GitError{Message: err.Error()}
	}
	if err := ctx.Err(); err != nil {
		return BlameResult{}, err
	}

	headOIDs := make([]string, len(blamed.Lines))
	for index, line := range blamed.Lines {
		headOIDs[index] = line.Hash.String()
	}
	builder := newBlameBuilder(relative)
	mapWorkingLines(builder, headContent, string(working), headOIDs)

	for _, rangeEntry := range builder.result.Ranges {
		if rangeEntry.OID == "" {
			continue
		}
		if _, known := builder.result.Commits[rangeEntry.OID]; known {
			continue
		}
		lineCommit, commitErr := repository.repository.CommitObject(plumbing.NewHash(rangeEntry.OID))
		if commitErr != nil {
			return BlameResult{}, &GitError{Message: commitErr.Error()}
		}
		builder.result.Commits[rangeEntry.OID] = commitSummary(lineCommit)
	}
	return builder.result, nil
}

// mapWorkingLines carries the HEAD attribution over to the working file:
// unchanged lines keep their commit, inserted lines are not committed.
func mapWorkingLines(builder *blameBuilder, headContent, workingContent string, headOIDs []string) {
	headLine := 0
	attribute := func(count int) {
		for ; count > 0; count-- {
			oid := ""
			if headLine < len(headOIDs) {
				oid = headOIDs[headLine]
			}
			builder.add(oid, 1)
			headLine++
		}
	}
	for _, change := range diff.Do(headContent, workingContent) {
		count := countLines(change.Text)
		switch change.Type {
		case diffmatchpatch.DiffEqual:
			attribute(count)
		case diffmatchpatch.DiffDelete:
			headLine += count
		case diffmatchpatch.DiffInsert:
			builder.add("", count)
		}
	}
}

func countLines(text string) int {
	if text == "" {
		return 0
	}
	count := strings.Count(text, "\n")
	if !strings.HasSuffix(text, "\n") {
		count++
	}
	return count
}
