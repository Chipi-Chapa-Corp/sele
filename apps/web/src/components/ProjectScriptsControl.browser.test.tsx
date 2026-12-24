import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import ProjectScriptsControl, { type ProjectScriptActionResult } from "./ProjectScriptsControl";

it.each(["edit", "dismiss", "newer import fails first"] as const)(
  "keeps a failed import from replacing a newer action after %s",
  async (nextAction) => {
    const older = Promise.withResolvers<ProjectScriptActionResult>();
    const newer = Promise.withResolvers<ProjectScriptActionResult>();
    await using screen = await render(
      <ProjectScriptsControl
        environmentId={EnvironmentId.make("test")}
        displayMode="panel"
        scripts={[
          {
            id: "local-check",
            name: "Local check",
            command: "echo local",
            icon: "play",
            runOnWorktreeCreate: false,
          },
        ]}
        fileScripts={[
          { name: "Shared build", command: "echo build" },
          { name: "Shared lint", command: "echo lint" },
        ]}
        onRunScript={() => {}}
        onAddScript={({ name }) => (name === "Shared build" ? older.promise : newer.promise)}
        onUpdateScript={async () => AsyncResult.success(undefined)}
        onDeleteScript={async () => AsyncResult.success(undefined)}
      />,
    );

    const actions = screen.getByRole("button", { name: "Script actions" });
    const dialog = page.getByRole("dialog");
    const name = dialog.getByRole("textbox", { name: "Name" });
    const failure = AsyncResult.failure<void, unknown>(
      Cause.fail(new Error("Settings write failed")),
    );

    await actions.click();
    await page.getByRole("menuitem", { name: /Shared build/ }).click();
    await actions.click();

    switch (nextAction) {
      case "edit":
        await page.getByRole("button", { name: "Edit Local check" }).click();
        await act(async () => older.resolve(failure));
        expect(name.query()).toHaveProperty("value", "Local check");
        break;
      case "dismiss":
        await page.getByRole("menuitem", { name: "Add project script" }).click();
        await expect.element(dialog).toBeVisible();
        await userEvent.keyboard("{Escape}");
        await expect.element(dialog).not.toBeInTheDocument();
        await act(async () => older.resolve(failure));
        expect(dialog.query() === null).toBe(true);
        break;
      case "newer import fails first":
        await page.getByRole("menuitem", { name: /Shared lint/ }).click();
        await act(async () => newer.resolve(failure));
        await act(async () => older.resolve(failure));
        expect(name.query()).toHaveProperty("value", "Shared lint");
        break;
    }
  },
);

it("renders a split button in toolbar mode that runs the first action on left click and opens the menu on right click", async () => {
  const ran: string[] = [];
  const onRunScript = vi.fn((script: { id: string }) => {
    ran.push(script.id);
  });
  await using screen = await render(
    <ProjectScriptsControl
      environmentId={EnvironmentId.make("test")}
      scripts={[
        {
          id: "dev",
          name: "Dev",
          command: "vp run dev",
          icon: "play",
          runOnWorktreeCreate: false,
        },
        {
          id: "test",
          name: "Test",
          command: "vp test",
          icon: "test",
          runOnWorktreeCreate: false,
        },
      ]}
      onRunScript={onRunScript}
      onAddScript={async () => AsyncResult.success(undefined)}
      onUpdateScript={async () => AsyncResult.success(undefined)}
      onDeleteScript={async () => AsyncResult.success(undefined)}
    />,
  );

  const primary = screen.getByRole("button", { name: "Run Dev" });
  const dropdown = screen.getByRole("button", { name: "Script actions" });

  await primary.click();
  expect(ran).toEqual(["dev"]);
  expect(page.getByRole("menu").query()).toBeNull();

  await dropdown.click();
  await expect.element(page.getByRole("menu")).toBeVisible();
  await page.getByRole("menuitem", { name: /^Test\b/ }).click();
  expect(ran).toEqual(["dev", "test"]);
});

it("runs t3.json actions from the split button before any are imported", async () => {
  const onAddScript = vi.fn(async () => AsyncResult.success<void>(undefined));
  const onRunScript = vi.fn();
  await using screen = await render(
    <ProjectScriptsControl
      environmentId={EnvironmentId.make("test")}
      scripts={[]}
      fileScripts={[
        { name: "Setup Worktree", command: "vp i", runOnWorktreeCreate: true },
        { name: "Dev", command: "vp run dev", icon: "play" },
      ]}
      onRunScript={onRunScript}
      onAddScript={onAddScript}
      onUpdateScript={async () => AsyncResult.success(undefined)}
      onDeleteScript={async () => AsyncResult.success(undefined)}
    />,
  );

  await screen.getByRole("button", { name: "Run Dev" }).click();
  await vi.waitFor(() =>
    expect(onRunScript).toHaveBeenCalledWith(
      expect.objectContaining({ id: "dev", name: "Dev", command: "vp run dev" }),
    ),
  );
  expect(onAddScript).toHaveBeenCalledWith(expect.objectContaining({ name: "Dev" }));

  await screen.getByRole("button", { name: "Script actions" }).click();
  await page.getByRole("menuitem", { name: /Setup Worktree/ }).click();
  await vi.waitFor(() =>
    expect(onRunScript).toHaveBeenLastCalledWith(expect.objectContaining({ id: "setup-worktree" })),
  );
});
