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
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) {
		return "", false
	}
	names := []string{nativeCodeBuddyPath(home)}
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
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) {
		return false
	}
	native, err := os.Stat(nativeCodeBuddyPath(home))
	if err != nil {
		return false
	}
	actual, err := os.Stat(path)
	return err == nil && os.SameFile(native, actual)
}

func nativeCodeBuddyPath(home string) string {
	name := "codebuddy"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	return filepath.Join(home, ".local", "bin", name)
}
