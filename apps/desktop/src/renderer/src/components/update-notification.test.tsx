import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@multica/core/i18n/react";
import { RESOURCES } from "@multica/views/locales";

import { UpdateNotification } from "./update-notification";

function renderWithLocale(locale: "en" | "zh-Hans" = "en") {
  return render(
    <I18nProvider locale={locale} resources={RESOURCES}>
      <UpdateNotification />
    </I18nProvider>,
  );
}

const mocks = vi.hoisted(() => ({
  installUpdate: vi.fn(),
  openExternal: vi.fn(),
}));

vi.mock("@multica/views/platform", () => ({
  openExternal: mocks.openExternal,
}));

type UpdateDownloadedListener = (info: {
  version: string;
  releaseNotes?: string;
}) => void;
type UpdateErrorListener = (error: { message: string }) => void;

describe("UpdateNotification", () => {
  let updateDownloaded: UpdateDownloadedListener;
  let updateError: UpdateErrorListener;

  beforeEach(() => {
    mocks.installUpdate.mockReset().mockResolvedValue({ success: true });
    mocks.openExternal.mockReset();
    Object.defineProperty(window, "desktopAPI", {
      configurable: true,
      value: {
        runtimeConfig: {
          ok: true,
          config: { appUrl: "https://mission.example" },
        },
      },
    });
    Object.defineProperty(window, "updater", {
      configurable: true,
      value: {
        onUpdateDownloaded: (listener: UpdateDownloadedListener) => {
          updateDownloaded = listener;
          return vi.fn();
        },
        onUpdateError: (listener: UpdateErrorListener) => {
          updateError = listener;
          return vi.fn();
        },
        installUpdate: mocks.installUpdate,
      },
    });
  });

  it("opens the downloaded version's changelog from the update prompt", () => {
    renderWithLocale();
    act(() => updateDownloaded({ version: "0.4.27" }));

    expect(screen.getByText("Update ready")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "See changelog" }));
    expect(mocks.openExternal).toHaveBeenCalledWith(
      "https://mission.example/changelog#release-0-4-27",
    );
  });

  it("still installs the update immediately from the primary action", async () => {
    renderWithLocale();
    act(() => updateDownloaded({ version: "0.4.27" }));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Restart now" }));
    });

    expect(mocks.installUpdate).toHaveBeenCalledOnce();
  });

  it("shows an installation error instead of silently doing nothing", async () => {
    mocks.installUpdate.mockResolvedValue({
      success: false,
      error: "installer is unavailable",
    });
    renderWithLocale();
    act(() => updateDownloaded({ version: "0.4.27" }));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Restart now" }));
    });

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Update download failed");
    expect(alert).toHaveAttribute("title", "installer is unavailable");
    expect(screen.getByRole("button", { name: "Restart now" })).toBeEnabled();
  });

  it("keeps background updater errors quiet", () => {
    renderWithLocale();
    act(() => updateDownloaded({ version: "0.4.27" }));
    act(() => updateError({ message: "downloaded package is missing" }));

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("Update ready")).toBeInTheDocument();
  });

  it("does not show a prompt when a background update check cannot reach the server", () => {
    renderWithLocale();
    act(() =>
      updateError({
        message: "Unable to reach the update server. We’ll retry automatically.",
      }),
    );

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Restart now" }),
    ).not.toBeInTheDocument();
  });

  it("renders localized Chinese copy when the locale is zh-Hans", () => {
    renderWithLocale("zh-Hans");
    act(() => updateDownloaded({ version: "0.4.27" }));

    expect(screen.getByText("更新已就绪")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "查看更新日志" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "立即重启" })).toBeInTheDocument();
  });
});
