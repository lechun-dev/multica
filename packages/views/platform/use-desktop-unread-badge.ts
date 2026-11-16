import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { chatSessionsOptions } from "@multica/core/chat/queries";
import { countUnreadChatMessages } from "@multica/core/chat/unread";
import { useInboxUnreadCount } from "@multica/core/inbox/queries";
import { useWorkspaceTaskVisibility } from "../issues/surface/visibility-context";

type BadgeCapableAPI = {
  setUnreadBadge?: (count: number) => void;
};

function getDesktopAPI(): BadgeCapableAPI | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { desktopAPI?: BadgeCapableAPI }).desktopAPI;
}

/**
 * Mirror Inbox + Chat unread counts onto the OS dock/taskbar badge. No-op on web
 * (no `desktopAPI`) and on the login screen (no workspace ⇒ count defaults
 * to 0, which clears any stale badge from a previous session). The badge is
 * on screen while the window is minimized, so it keeps the summary live then.
 */
export function useDesktopUnreadBadge(wsId: string | null | undefined): void {
  // 2026-09-01 coder(lq): Keep the OS badge on the same visibility scope as
  // the Inbox page so a workspace owner cannot infer hidden task activity.
  const { includeWorkspaceOwned, ready: visibilityReady } =
    useWorkspaceTaskVisibility();
  const inboxCount = useInboxUnreadCount(
    wsId,
    includeWorkspaceOwned,
    visibilityReady,
    // The dock/taskbar badge is visible while the window is minimized, so the
    // summary has to keep refreshing with the page hidden.
    { whileHidden: true },
  );
  const { data: sessions } = useQuery({
    ...chatSessionsOptions(wsId ?? ""),
    enabled: !!wsId,
  });
  const count = inboxCount + (wsId ? countUnreadChatMessages(sessions) : 0);
  useEffect(() => {
    getDesktopAPI()?.setUnreadBadge?.(count);
  }, [count]);
}
