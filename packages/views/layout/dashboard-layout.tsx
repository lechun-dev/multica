"use client";

import type { ReactNode } from "react";
import {
  SidebarInset,
  SidebarProvider,
} from "@multica/ui/components/ui/sidebar";
import { WorkspaceTrialNotices } from "../billing/trial-notices";
import { AppearanceSync } from "../common/appearance-sync";
import { ModalRegistry } from "../modals/registry";
import { SourceBackfillModal } from "../onboarding";
import { DashboardGuard } from "./dashboard-guard";
import { NavigationProgress } from "./navigation-progress";
import { SpacePanel } from "./space-panel";
import { AppSidebar } from "./app-sidebar";
import { WorkspacePresencePrefetch } from "./workspace-presence-prefetch";
import { GlobalShortcuts } from "./global-shortcuts";

interface DashboardLayoutProps {
  children: ReactNode;
  /** 2026-08-30 coder(lq): Product name used for shared loading fallbacks. */
  productName?: string;
  /** Search trigger rendered in the private sidebar's search row. */
  searchSlot?: ReactNode;
  /** Rendered inside SidebarInset (e.g. ChatWindow, ChatFab — absolute-positioned overlays) */
  extra?: ReactNode;
  /** Loading indicator */
  loadingIndicator?: ReactNode;
}

/**
 * The content card: the space panel and the page share one surface on the
 * app shell, split by a single hairline. From `md` up the bottom bar sits
 * under it, in place of a bottom margin; below `md` the card is the whole
 * window. Desktop builds the same card in its own layout, under the tab bar.
 */
export function AppShellCard({ children }: { children: ReactNode }) {
  return (
    <main data-mc="page" className="relative flex min-h-0 min-w-0 flex-1 flex-row overflow-hidden bg-page-canvas md:mt-2 md:mr-2 md:rounded-page md:shadow-[var(--page-shadow,var(--surface-shadow))] md:ring-1 md:ring-page-border">
      <SpacePanel />
      <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden">{children}</div>
    </main>
  );
}

export function DashboardLayout({
  children,
  productName,
  extra,
  loadingIndicator,
}: DashboardLayoutProps) {
  return (
    <>
      <AppearanceSync />
      <DashboardGuard
        loadingFallback={
          <div className="flex h-svh items-center justify-center">
            {loadingIndicator}
          </div>
        }
      >
        <SidebarProvider className="h-svh bg-app-shell">
          <GlobalShortcuts />
          <WorkspacePresencePrefetch />
          <AppSidebar productName={productName} />
          <SidebarInset className="relative overflow-hidden">
            <NavigationProgress />
            <WorkspaceTrialNotices />
            {children}
            <ModalRegistry />
            <SourceBackfillModal />
            {extra}
          </SidebarInset>
        </SidebarProvider>
      </DashboardGuard>
    </>
  );
}
