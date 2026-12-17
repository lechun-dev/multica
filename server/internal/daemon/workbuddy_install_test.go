package daemon

import (
	"os"
	"path/filepath"
	"testing"
)

func TestWorkBuddyWindowsInstallLocation(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "WorkBuddy AI")
	install := func(version string) string {
		t.Helper()
		path := filepath.Join(dir, "versions", version, "WorkBuddyAI-app.exe")
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, nil, 0700); err != nil {
			t.Fatal(err)
		}
		return path
	}
	previous := install("5.9.3")
	current := install("5.12.5")
	install("6.0.1.partial")
	if got := installedWorkBuddyHost(dir, ""); got != current {
		t.Fatalf("auto-discovered %q", got)
	}
	if got := installedWorkBuddyHost("\""+dir+"\"", "5.9.3.1234"); got != previous {
		t.Fatalf("ignored registered install: %q", got)
	}
	for _, invalid := range []string{"5.12.6", "5.12", "5.12.5/other", "../5.9.3"} {
		if got := installedWorkBuddyHost(dir, invalid); got != "" {
			t.Fatalf("resolved %q as %q", invalid, got)
		}
	}
}
