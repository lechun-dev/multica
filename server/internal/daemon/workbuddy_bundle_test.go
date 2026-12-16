package daemon

import (
	"os"
	"path/filepath"
	"runtime"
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
	prev := workBuddyBundlePaths
	workBuddyBundlePaths = func() []string { return []string{app} }
	t.Cleanup(func() { workBuddyBundlePaths = prev })
	t.Setenv("PATH", filepath.Dir(path))
	t.Setenv("MULTICA_WORKBUDDY_PATH", "")
	if got, ok := WorkBuddyCLI(); !ok || got != app {
		t.Fatalf("expected bundle, got %q", got)
	}
	t.Setenv("MULTICA_WORKBUDDY_PATH", path)
	if got, ok := WorkBuddyCLI(); !ok || got != canonicalConfiguredExecutablePath(path) {
		t.Fatalf("explicit override ignored: %q", got)
	}
	t.Setenv("MULTICA_WORKBUDDY_PATH", filepath.Join(dir, "missing"))
	if _, ok := WorkBuddyCLI(); ok {
		t.Fatal("missing override must not fall back")
	}
	t.Setenv("MULTICA_WORKBUDDY_PATH", "")
	if err := os.Remove(app); err != nil {
		t.Fatal(err)
	}
	if got, ok := WorkBuddyCLI(); !ok || got != canonicalExecutablePath(path) {
		t.Fatalf("PATH fallback: %q", got)
	}
}
