package daemon

import (
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	wb "github.com/multica-ai/multica/server/pkg/agent/workbuddydesktop"
)

// The registry reports a four-part build number. The installation directory
// uses just the first three components.
func workBuddyVersion(name string) ([3]uint64, bool) {
	var version [3]uint64
	parts := strings.Split(name, ".")
	if len(parts) != len(version) {
		return version, false
	}
	for i, part := range parts {
		n, err := strconv.ParseUint(part, 10, 32)
		if err != nil {
			return version, false
		}
		version[i] = n
	}
	return version, true
}

func installedWorkBuddyHost(dir, version string) string {
	dir = strings.Trim(dir, "\"")
	if !filepath.IsAbs(dir) || strings.HasPrefix(filepath.ToSlash(dir), "//") {
		return ""
	}
	if host := filepath.Join(dir, wb.WindowsHost); version == "" && executableCandidate(host) && wb.HasWindowsScript(host) {
		return host
	}
	versions := filepath.Join(dir, "versions")
	if version == "" {
		entries, err := os.ReadDir(versions)
		if err != nil {
			return ""
		}
		var newest [3]uint64
		for _, entry := range entries {
			v, ok := workBuddyVersion(entry.Name())
			if !ok || slices.Compare(v[:], newest[:]) <= 0 {
				continue
			}
			host := filepath.Join(versions, entry.Name(), wb.WindowsHost)
			if executableCandidate(host) && wb.HasWindowsScript(host) {
				newest, version = v, entry.Name()
			}
		}
	}
	if parts := strings.Split(version, "."); len(parts) == 4 {
		version = strings.Join(parts[:3], ".")
	}
	if _, ok := workBuddyVersion(version); !ok {
		return ""
	}
	host := filepath.Join(versions, version, wb.WindowsHost)
	if !executableCandidate(host) || !wb.HasWindowsScript(host) {
		return ""
	}
	return host
}
