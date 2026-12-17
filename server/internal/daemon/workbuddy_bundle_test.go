package daemon

import (
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"testing"
)

// Like Codex, never probe an installed WorkBuddy bundle in default tests.
func init() { workBuddyBundlePaths = func() []string { return nil } }

func TestWorkBuddyCLIResolution(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixtures")
	}
	dir := t.TempDir()
	app := filepath.Join(dir, "WorkBuddy AI.app", "codebuddy")
	path := filepath.Join(dir, "bin", "workbuddy")
	writeExecStub(t, app)
	writeExecStub(t, path)
	alternate := filepath.Join(dir, "alternate", "workbuddy")
	writeExecStub(t, alternate)
	prev := workBuddyBundlePaths
	workBuddyBundlePaths = func() []string { return []string{app, app, filepath.Join(dir, "missing")} }
	t.Cleanup(func() { workBuddyBundlePaths = prev })
	t.Setenv("PATH", filepath.Dir(path)+":"+filepath.Dir(alternate)+":"+filepath.Dir(path))
	t.Setenv("MULTICA_WORKBUDDY_PATH", "")
	if got := WorkBuddyCLICandidates(); !slices.Equal(got, []string{app, canonicalExecutablePath(path), canonicalExecutablePath(alternate)}) {
		t.Fatalf("expected bundle, got %q", got)
	}
	t.Setenv("MULTICA_WORKBUDDY_PATH", path)
	if got := WorkBuddyCLICandidates(); !slices.Equal(got, []string{canonicalConfiguredExecutablePath(path)}) {
		t.Fatalf("explicit override ignored: %q", got)
	}
	t.Setenv("MULTICA_WORKBUDDY_PATH", filepath.Join(dir, "missing"))
	if len(WorkBuddyCLICandidates()) != 0 {
		t.Fatal("missing override must not fall back")
	}
	t.Setenv("MULTICA_WORKBUDDY_PATH", "")
	if err := os.Remove(app); err != nil {
		t.Fatal(err)
	}
	if got := WorkBuddyCLICandidates(); !slices.Equal(got, []string{canonicalExecutablePath(path), canonicalExecutablePath(alternate)}) {
		t.Fatalf("PATH fallback: %q", got)
	}
}
