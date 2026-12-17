package daemon

import (
	"os"
	"path/filepath"

	"golang.org/x/sys/windows/registry"
)

// Use the current installer location, including custom installation roots.
// Check other installations too if the first one cannot initialize.
func windowsWorkBuddyPaths() []string {
	const key = "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\C02C88CB-5DAE-4330-AEC1-572CFD048A59"
	var paths []string
	for _, hive := range []registry.Key{registry.CURRENT_USER, registry.LOCAL_MACHINE} {
		for _, view := range []uint32{registry.WOW64_64KEY, registry.WOW64_32KEY} {
			k, err := registry.OpenKey(hive, key, registry.QUERY_VALUE|view)
			if err != nil {
				continue
			}
			dir, _, _ := k.GetStringValue("InstallLocation")
			version, _, _ := k.GetStringValue("DisplayVersion")
			k.Close()
			if version != "" {
				if path := installedWorkBuddyHost(dir, version); path != "" {
					paths = append(paths, path)
				}
			}
			if path := installedWorkBuddyHost(dir, ""); path != "" {
				paths = append(paths, path)
			}
		}
	}
	for _, base := range []string{os.Getenv("LOCALAPPDATA"), os.Getenv("ProgramFiles")} {
		for _, folder := range []string{"Programs/WorkBuddyAI", "WorkBuddyAI", "WorkBuddy AI", "WorkBuddy"} {
			if path := installedWorkBuddyHost(filepath.Join(base, folder), ""); path != "" {
				paths = append(paths, path)
			}
		}
	}
	return paths
}
