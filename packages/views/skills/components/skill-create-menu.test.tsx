// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nProvider } from "@multica/core/i18n/react";
import enCommon from "../../locales/en/common.json";
import enSkills from "../../locales/en/skills.json";
import { SkillCreateMenu } from "./skill-list-controls";

const TEST_RESOURCES = { en: { common: enCommon, skills: enSkills } };

function renderMenu(onCreate = vi.fn()) {
  render(
    <I18nProvider locale="en" resources={TEST_RESOURCES}>
      <SkillCreateMenu onCreate={onCreate} />
    </I18nProvider>,
  );
  return { onCreate };
}

describe("SkillCreateMenu", () => {
  it("lists Import from local as the second method", async () => {
    const user = userEvent.setup();
    renderMenu();

    await user.click(screen.getByRole("button", { name: "New skill" }));
    const items = await screen.findAllByRole("menuitem");
    const labels = items.map((item) => item.textContent ?? "");
    expect(labels[0]).toContain(enSkills.create.method.manual.title);
    expect(labels[1]).toContain(enSkills.create.method.local.title);
    expect(labels[2]).toContain(enSkills.create.method.url.title);
    expect(labels[3]).toContain(enSkills.create.method.runtime.title);
  });

  it("opens the picked method", async () => {
    const user = userEvent.setup();
    const { onCreate } = renderMenu();

    await user.click(screen.getByRole("button", { name: "New skill" }));
    const items = await screen.findAllByRole("menuitem");
    await user.click(items[1]!);

    expect(onCreate).toHaveBeenCalledWith("local");
  });
});
