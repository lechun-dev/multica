//go:build !windows

package agent

import "context"

const disabledCodeBuddyBrowser = "/usr/bin/false"

func openCodeBuddyURL(ctx context.Context, link string, cmd Command) error {
	opener := NewCommand("/usr/bin/open", nil)
	return runOwned(opener.exec(ctx, link), cmd.logger)
}
