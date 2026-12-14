package gitrepo

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/d0d0-the-bird/code-browser/internal/workspace"
)

// lineOIDs expands ranges back to one OID per line.
func lineOIDs(t *testing.T, result BlameResult) []string {
	t.Helper()
	var oids []string
	for _, entry := range result.Ranges {
		if entry.Start != len(oids)+1 {
			t.Fatalf("range starts at %d, want %d: %#v", entry.Start, len(oids)+1, result.Ranges)
		}
		for range entry.Count {
			oids = append(oids, entry.OID)
		}
	}
	if len(oids) != result.Lines {
		t.Fatalf("ranges cover %d lines, result says %d", len(oids), result.Lines)
	}
	return oids
}

func checkLongBlame(t *testing.T, fixture nativeFixture, result BlameResult) {
	t.Helper()
	oids := lineOIDs(t, result)
	if len(oids) != 20 {
		t.Fatalf("lines = %d, want 20", len(oids))
	}
	for index, oid := range oids {
		want := fixture.initialOID
		switch index + 1 {
		case 10:
			want = fixture.renameOID
		case 15:
			want = ""
		}
		if oid != want {
			t.Fatalf("line %d oid = %q, want %q", index+1, oid, want)
		}
	}
	initial, ok := result.Commits[fixture.initialOID]
	if !ok || initial.Subject != "Initial files" || initial.Author != "Code Browser Test" || initial.ShortOID != fixture.initialOID[:7] {
		t.Fatalf("initial commit = %#v", initial)
	}
	if _, err := time.Parse(time.RFC3339, initial.Date); err != nil || initial.RelativeDate == "" {
		t.Fatalf("initial date = %q / %q", initial.Date, initial.RelativeDate)
	}
	if result.Commits[fixture.renameOID].Subject != "Rename file" {
		t.Fatalf("rename commit = %#v", result.Commits[fixture.renameOID])
	}
	if _, ok := result.Commits[""]; ok {
		t.Fatal("not-committed lines must not carry a commit entry")
	}
}

func checkBlameErrors(t *testing.T, blame func(context.Context, string) (BlameResult, error)) {
	t.Helper()
	for _, path := range []string{"untracked.txt", "staged.txt"} {
		result, err := blame(context.Background(), path)
		if err != nil {
			t.Fatalf("blame(%q): %v", path, err)
		}
		if oids := lineOIDs(t, result); len(oids) != 1 || oids[0] != "" || len(result.Commits) != 0 {
			t.Errorf("blame(%q) should be not committed: %#v", path, result)
		}
	}
	cases := map[string]string{
		"missing.txt":      "not_found",
		"adir":             "not_file",
		"../outside.txt":   "path_escape",
		"/etc/hosts":       "path_escape",
		"adir/../../x.txt": "path_escape",
	}
	for path, code := range cases {
		_, err := blame(context.Background(), path)
		var apiErr *workspace.APIError
		if !errors.As(err, &apiErr) || apiErr.Code != code {
			t.Errorf("blame(%q) error = %v, want %s", path, err, code)
		}
	}
}

func TestNativeBlame(t *testing.T) {
	fixture := newNativeFixture(t)
	result, err := fixture.backend.blame(context.Background(), "long.txt")
	if err != nil {
		t.Fatal(err)
	}
	checkLongBlame(t, fixture, result)

	renamed, err := fixture.backend.blame(context.Background(), "renamed.txt")
	if err != nil {
		t.Fatal(err)
	}
	if oids := lineOIDs(t, renamed); len(oids) != 1 || oids[0] != fixture.initialOID {
		t.Fatalf("native blame should follow the rename: %#v", renamed)
	}

	subtree := &nativeBackend{gitPath: fixture.gitPath, root: filepath.Join(fixture.root, "adir")}
	inside, err := subtree.blame(context.Background(), "inside.c")
	if err != nil {
		t.Fatal(err)
	}
	if oids := lineOIDs(t, inside); len(oids) != 1 || oids[0] != fixture.initialOID || inside.Path != "inside.c" {
		t.Fatalf("subtree blame = %#v", inside)
	}
	checkBlameErrors(t, fixture.backend.blame)
}

func TestGoGitBlame(t *testing.T) {
	fixture := newNativeFixture(t)
	backend := &goGitBackend{root: fixture.root}
	result, err := backend.blame(context.Background(), "long.txt")
	if err != nil {
		t.Fatal(err)
	}
	checkLongBlame(t, fixture, result)

	working, err := backend.blame(context.Background(), "root.py")
	if err != nil {
		t.Fatal(err)
	}
	if oids := lineOIDs(t, working); len(oids) != 1 || oids[0] != "" {
		t.Fatalf("changed line should be not committed: %#v", working)
	}

	subtree := &goGitBackend{root: filepath.Join(fixture.root, "adir")}
	inside, err := subtree.blame(context.Background(), "inside.c")
	if err != nil {
		t.Fatal(err)
	}
	if oids := lineOIDs(t, inside); len(oids) != 1 || oids[0] != fixture.initialOID {
		t.Fatalf("subtree blame = %#v", inside)
	}
	checkBlameErrors(t, backend.blame)
}

func TestRepositoryBlameUsesBackend(t *testing.T) {
	fixture := newNativeFixture(t)
	for _, preferNative := range []bool{true, false} {
		repository, err := open(fixture.root, preferNative, func(string) (string, error) { return fixture.gitPath, nil })
		if err != nil {
			t.Fatal(err)
		}
		result, err := repository.Blame(context.Background(), "long.txt")
		if err != nil {
			t.Fatalf("%s: %v", repository.Backend(), err)
		}
		checkLongBlame(t, fixture, result)
	}
}

func TestParsePorcelainBlame(t *testing.T) {
	oid := strings.Repeat("a", 40)
	zero := strings.Repeat("0", 40)
	output := oid + " 1 1 2\nauthor Ada\nauthor-time 1700000000\nauthor-tz +0100\nsummary First\nfilename f\n\tone\n" +
		oid + " 2 2\n\ttwo\n" +
		zero + " 3 3 1\nauthor Not Committed Yet\nauthor-time 1700000100\nauthor-tz +0000\nsummary Version of f from f\nfilename f\n\tthree\n"
	now := time.Unix(1700000000+3*24*3600, 0)
	result, err := parsePorcelainBlame("f", output, now)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Ranges) != 2 || result.Ranges[0] != (BlameRange{Start: 1, Count: 2, OID: oid}) || result.Ranges[1] != (BlameRange{Start: 3, Count: 1, OID: ""}) {
		t.Fatalf("ranges = %#v", result.Ranges)
	}
	commit := result.Commits[oid]
	if commit.Subject != "First" || commit.Author != "Ada" || commit.Date != "2023-11-14T23:13:20+01:00" || commit.RelativeDate != "3 days ago" {
		t.Fatalf("commit = %#v", commit)
	}
	if len(result.Commits) != 1 {
		t.Fatalf("commits = %#v", result.Commits)
	}
	if _, err := parsePorcelainBlame("f", "author Ada\n", now); err == nil {
		t.Fatal("metadata before a header must fail")
	}
}

func TestMapWorkingLines(t *testing.T) {
	builder := newBlameBuilder("f")
	mapWorkingLines(builder, "a\nb\nc\nd\n", "a\nnew\nc\nd\nextra", []string{"1", "2", "3", "4"})
	got := []BlameRange{}
	got = append(got, builder.result.Ranges...)
	want := []BlameRange{{Start: 1, Count: 1, OID: "1"}, {Start: 2, Count: 1, OID: ""}, {Start: 3, Count: 1, OID: "3"}, {Start: 4, Count: 1, OID: "4"}, {Start: 5, Count: 1, OID: ""}}
	if len(got) != len(want) {
		t.Fatalf("ranges = %#v", got)
	}
	for index := range want {
		if got[index] != want[index] {
			t.Fatalf("ranges = %#v, want %#v", got, want)
		}
	}
}
