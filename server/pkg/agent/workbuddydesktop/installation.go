// Package workbuddydesktop connects a Mission Desktop profile to the local WorkBuddy renderer.
package workbuddydesktop

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
)

// The conversation API is private. Accept only the reviewed SDK, including
// the code that translates request IDs and terminal states.
var reviewed = map[string]string{
	"wb-C7P78S7k.js":           "8c2684cc8dd9b688efc4df8cbcac8d2b33eb6698225d074f1f8ed8e238e0938e",
	"wb-singleton-CHlDS3pX.js": "8c1404a606f10cd9762c34aadd7549251722402ea78415f37c57ea5b44cfeda3",
	"rehydrate-yYyW8rB5.js":    "20772d7e983de0ea5f496eaa3947bf8f07b48ba5b9df32722f2f9e00110afce7",
	"proxy-D6GLbpSK.js":        "59da679dbc2b02e067f18e4dff6bb2731d1922755e201e49d77147b8805183cc",
	"wb-CrFqhgjB.js":           "1e6e9635e314c8f1cf042d1936901a299a2ce19baedc577456d615b7d4268753",
}

type node struct {
	Files    map[string]node
	Offset   string
	Size     int
	Link     *string
	Unpacked bool
}

func verifyArchive(f io.ReaderAt, length int64, modules map[string]string) bool {
	var header [4]uint32
	if binary.Read(io.NewSectionReader(f, 0, 16), binary.LittleEndian, &header) != nil {
		return false
	}
	h, n := header[1], header[3]
	if header[0] != 4 || h < 8 || h > 4<<20 || h%4 != 0 || header[2] != h-4 || n == 0 || n > h-8 || h-8-n > 3 {
		return false
	}
	base := int64(8 + h)
	if base > length {
		return false
	}
	data := make([]byte, n)
	var tree node
	if _, err := f.ReadAt(data, 16); err != nil || json.Unmarshal(data, &tree) != nil {
		return false
	}
	for _, part := range []string{"renderer", "assets"} {
		if tree.Link != nil {
			return false
		}
		tree = tree.Files[part]
	}
	for name, expected := range modules {
		item := tree.Files[name]
		offset, err := strconv.ParseInt(item.Offset, 10, 64)
		if tree.Link != nil || err != nil || offset < 0 || item.Link != nil || item.Files != nil || item.Unpacked || item.Size <= 0 || item.Size > 1<<20 || offset > length-base-int64(item.Size) {
			return false
		}
		buf := make([]byte, item.Size)
		if _, err = f.ReadAt(buf, base+offset); err != nil || fmt.Sprintf("%x", sha256.Sum256(buf)) != expected {
			return false
		}
	}
	return true
}

func installation(ctx context.Context) (string, error) {
	if runtime.GOOS != "darwin" {
		return "", errMissing
	}
	for _, app := range []string{"/Applications/WorkBuddy AI.app", "/Applications/WorkBuddy.app"} {
		if _, err := os.Stat(app); os.IsNotExist(err) {
			continue
		}
		if !signedApp(ctx, app) {
			return "", errUnsupported
		}
		f, err := os.Open(filepath.Join(app, "Contents/Resources/app.asar"))
		if err != nil {
			return "", errUnsupported
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil || !verifyArchive(f, info.Size(), reviewed) {
			return "", errUnsupported
		}
		return app, nil
	}
	return "", errMissing
}

func signedApp(ctx context.Context, app string) bool {
	const requirement = `identifier "com.workbuddy.workbuddy-ai" and anchor apple generic and certificate leaf[subject.OU] = "FN2V63AD2J"`
	real, err := filepath.EvalSymlinks(app)
	return err == nil && real == app && exec.CommandContext(ctx, "/usr/bin/codesign", "--verify", "--strict", "-R="+requirement, app).Run() == nil
}

// SignedCLI does not require the desktop renderer bridge or a running app.
// Never ask an unrelated PATH command to initiate an interactive sign-in.
func SignedCLI(ctx context.Context, path string) bool {
	if runtime.GOOS == "windows" {
		return verifiedWindowsCLI(ctx, path)
	}
	const suffix = "/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy"
	app, ok := strings.CutSuffix(path, suffix)
	if runtime.GOOS != "darwin" || !ok || !filepath.IsAbs(app) || filepath.Ext(app) != ".app" {
		return false
	}
	real, err := filepath.EvalSymlinks(path)
	return err == nil && real == path && signedApp(ctx, app)
}
