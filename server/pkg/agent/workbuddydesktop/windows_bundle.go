package workbuddydesktop

import (
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// The Windows installer ships an Electron host (RunAsNode enabled) and an
// extensionless CLI script. Running the host alone would open the desktop UI.
const WindowsHost = "WorkBuddyAI-app.exe"

func WindowsScript(host string) string {
	return filepath.Join(filepath.Dir(host), "resources", "app.asar.unpacked", "cli", "bin", "codebuddy")
}

// The signed executable does not cover the unpacked JS. Pin BOTH to the
// official win32-x64-user 5.12.5.46571376 distribution (CLI 2.181.0).
// Installer SHA256 db76c937ebd6d61f133d9b620e1105111e32d9bbe83b975b47eb7d4eee91b6f7.
const windowsHostHash = "95f9e71f4e6c66fc178db08e874d31a5760d6e717cf21f849aaddac270583d8c"
const windowsCLIHash = "6a72bd0532b4f141a96823801a30b5bd50da6274dbaa58907fe2cf7c5da33853"

func fileDigest(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err = io.Copy(h, f); err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", h.Sum(nil)), nil
}

// Hash relative names as well as contents, including lazy modules and
// optional files that change startup behavior when present.
func cliTreeDigest(ctx context.Context, root string) (string, error) {
	h := sha256.New()
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if entry.IsDir() {
			return nil
		}
		if !entry.Type().IsRegular() {
			return errUnsupported
		}
		name, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		hash, err := fileDigest(path)
		if err != nil {
			return err
		}
		fmt.Fprintf(h, "%s  %s\n", hash, filepath.ToSlash(name))
		return nil
	})
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", h.Sum(nil)), nil
}

func verifiedWindowsCLI(ctx context.Context, path string) bool {
	if ctx.Err() != nil || !filepath.IsAbs(path) || strings.HasPrefix(filepath.ToSlash(path), "//") ||
		!strings.EqualFold(filepath.Base(filepath.Dir(filepath.Dir(path))), "versions") ||
		!strings.EqualFold(filepath.Base(path), WindowsHost) {
		return false
	}
	for _, item := range []string{path, WindowsScript(path)} {
		real, err := filepath.EvalSymlinks(item)
		if err != nil || !strings.EqualFold(real, item) {
			return false
		}
	}
	host, err := fileDigest(path)
	if err != nil || host != windowsHostHash || ctx.Err() != nil {
		return false
	}
	tree, err := cliTreeDigest(ctx, filepath.Dir(filepath.Dir(WindowsScript(path))))
	return err == nil && tree == windowsCLIHash
}
