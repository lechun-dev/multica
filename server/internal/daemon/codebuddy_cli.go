package daemon

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// A running daemon cannot inherit PATH changes made by the installer.
func installedCodeBuddy(cmd string) (string, bool) {
	if cmd != "codebuddy" || strings.TrimSpace(os.Getenv("MULTICA_CODEBUDDY_PATH")) != "" {
		return "", false
	}
	home, _ := os.UserHomeDir()
	names := nativeCodeBuddyPaths(home, runtime.GOOS == "windows")
	if runtime.GOOS == "windows" {
		if roaming := os.Getenv("APPDATA"); filepath.IsAbs(roaming) {
			names = append(names, filepath.Join(roaming, "npm", "codebuddy.cmd"))
		}
	}
	for _, name := range names {
		if executableCandidate(name) {
			return name, true
		}
	}
	return "", false
}

// CodeBuddyCLI resolves the same local command used by built-in tasks.
func CodeBuddyCLI() (string, bool) {
	return reresolveAgentCommand("codebuddy", envOrDefault("MULTICA_CODEBUDDY_PATH", "codebuddy"))
}

// IsNativeCodeBuddy identifies the install location without exposing paths to the UI.
func IsNativeCodeBuddy(path string) bool {
	if strings.TrimSpace(os.Getenv("MULTICA_CODEBUDDY_PATH")) != "" {
		return false
	}
	actual, err := os.Stat(path)
	if err != nil {
		return false
	}
	home, _ := os.UserHomeDir()
	for _, candidate := range nativeCodeBuddyPaths(home, runtime.GOOS == "windows") {
		if native, err := os.Stat(candidate); err == nil && os.SameFile(native, actual) {
			return true
		}
	}
	return false
}

// Keep these in sync with the desktop installer's post-install verification.
func nativeCodeBuddyPaths(home string, windows bool) []string {
	var paths []string
	name := "codebuddy"
	if windows {
		name += ".exe"
		local := os.Getenv("LOCALAPPDATA")
		if !filepath.IsAbs(local) && filepath.IsAbs(home) {
			local = filepath.Join(home, "AppData", "Local")
		}
		if filepath.IsAbs(local) {
			paths = append(paths, filepath.Join(local, "codebuddy", "bin", name))
		}
	}
	if filepath.IsAbs(home) {
		paths = append(paths, filepath.Join(home, ".local", "bin", name))
	}
	return paths
}
