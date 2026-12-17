package daemon

import (
	"os"
	"path/filepath"
	"testing"

	wb "github.com/multica-ai/multica/server/pkg/agent/workbuddydesktop"
)

func TestWorkBuddyWindowsInstallLocation(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "WorkBuddy AI")
	install := func(version string) string {
		t.Helper()
		path := filepath.Join(dir, "versions", version, wb.WindowsHost)
		if version == "" {
			path = filepath.Join(dir, wb.WindowsHost)
		}
		if err := os.MkdirAll(filepath.Dir(wb.WindowsScript(path)), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, nil, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(wb.WindowsScript(path), []byte(version), 0600); err != nil {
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
	if err := os.Remove(wb.WindowsScript(current)); err != nil {
		t.Fatal(err)
	}
	if got := installedWorkBuddyHost(dir, "5.12.5"); got != "" {
		t.Fatal("selected a host without the CLI script")
	}
	if got := installedWorkBuddyHost(dir, ""); got != previous {
		t.Fatalf("expected newest complete installation, got %q", got)
	}
	if direct := install(""); installedWorkBuddyHost(dir, "") != direct {
		t.Fatal("missing direct install")
	}
}
