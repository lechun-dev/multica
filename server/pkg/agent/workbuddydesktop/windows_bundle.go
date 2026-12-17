package workbuddydesktop

import (
	"os"
	"path/filepath"
)

// The Windows installer ships an Electron host (RunAsNode enabled) and an
// extensionless CLI script. Running the host alone would open the desktop UI.
const WindowsHost = "WorkBuddyAI-app.exe"

func WindowsScript(host string) string {
	return filepath.Join(filepath.Dir(host), "resources", "app.asar.unpacked", "cli", "bin", "codebuddy")
}

// HasWindowsScript only checks the layout. Initialization tests compatibility.
func HasWindowsScript(host string) bool {
	info, err := os.Stat(WindowsScript(host))
	return err == nil && info.Mode().IsRegular()
}
