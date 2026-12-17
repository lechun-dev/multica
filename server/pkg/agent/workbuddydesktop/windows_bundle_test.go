package workbuddydesktop

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// Optional offline check against an unpacked official installer. Never run it.
func TestWorkBuddyWindowsOfficialBundle(t *testing.T) {
	host := os.Getenv("MULTICA_TEST_WORKBUDDY_WINDOWS_HOST")
	if host == "" {
		t.Skip("no extracted Windows installer supplied")
	}
	if !verifiedWindowsCLI(t.Context(), host) {
		t.Fatal("official Windows host or CLI tree did not match")
	}
}

func TestWorkBuddyWindowsBundle(t *testing.T) {
	host := filepath.Join(t.TempDir(), "WorkBuddy AI", "versions", "5.12.5", WindowsHost)
	script := WindowsScript(host)
	root := filepath.Dir(filepath.Dir(script))
	if err := os.MkdirAll(filepath.Dir(script), 0700); err != nil {
		t.Fatal(err)
	}
	write := func(path, data string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(host, "untrusted")
	write(script, "first")
	if verifiedWindowsCLI(t.Context(), host) {
		t.Fatal("trusted a same-name executable")
	}
	check := func() string {
		t.Helper()
		digest, err := cliTreeDigest(t.Context(), root)
		if err != nil {
			t.Fatal(err)
		}
		return digest
	}
	original := check()
	if check() != original {
		t.Fatal("unstable tree digest")
	}
	write(script, "other")
	if check() == original {
		t.Fatal("ignored change to CLI")
	}
	write(script, "first")
	write(filepath.Join(root, "package.json"), "{}")
	if check() == original {
		t.Fatal("ignored additional module metadata")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := cliTreeDigest(ctx, root); !errors.Is(err, context.Canceled) {
		t.Fatal("did not stop on cancellation")
	}
}

func TestWorkBuddyWindowsBundleSymlink(t *testing.T) {
	root := t.TempDir()
	if err := os.Symlink(t.TempDir(), filepath.Join(root, "node_modules")); err != nil {
		t.Skip(err)
	}
	if _, err := cliTreeDigest(t.Context(), root); !errors.Is(err, errUnsupported) {
		t.Fatal("accepted a linked module directory")
	}
}
