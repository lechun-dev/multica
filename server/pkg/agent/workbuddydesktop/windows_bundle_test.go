package workbuddydesktop

import (
	"os"
	"path/filepath"
	"testing"
)

func TestWorkBuddyWindowsBundle(t *testing.T) {
	host := filepath.Join(t.TempDir(), "Custom Install", WindowsHost)
	script := WindowsScript(host)
	if err := os.MkdirAll(filepath.Dir(script), 0700); err != nil {
		t.Fatal(err)
	}
	if HasWindowsScript(host) {
		t.Fatal("missing script")
	}
	for _, contents := range []string{"first", "updated"} {
		if err := os.WriteFile(script, []byte(contents), 0600); err != nil {
			t.Fatal(err)
		}
		if !HasWindowsScript(host) {
			t.Fatal("script should be probed regardless of version")
		}
	}
	linked := filepath.Join(t.TempDir(), "linked")
	if err := os.Symlink(filepath.Dir(host), linked); err != nil {
		t.Skip(err)
	}
	if !HasWindowsScript(filepath.Join(linked, WindowsHost)) {
		t.Fatal("linked installation")
	}
}
