package agent

import (
	"context"

	"golang.org/x/sys/windows"
)

const disabledWorkBuddyBrowser = "NUL"

func openWorkBuddyURL(ctx context.Context, link string, _ Command) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	url, err := windows.UTF16PtrFromString(link)
	if err != nil {
		return err
	}
	return windows.ShellExecute(0, nil, url, nil, nil, windows.SW_SHOWNORMAL)
}
