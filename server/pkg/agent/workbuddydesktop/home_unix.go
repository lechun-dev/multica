//go:build !windows

package workbuddydesktop

import "os"

func ensurePrivateHome(dir string) error {
	if err := os.Mkdir(dir, 0700); err != nil && !os.IsExist(err) {
		return err
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode().Perm() != 0700 {
		return errAccount
	}
	return nil
}
