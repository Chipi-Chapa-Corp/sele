import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ExpandedImageDialog } from "./ExpandedImageDialog";

describe("ExpandedImageDialog", () => {
  it("shows drawing controls immediately and saves the full-resolution PNG when the preview closes", async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 200;
    canvas.height = 100;
    const source = await new Promise<Blob>((resolve) =>
      canvas.toBlob((png) => resolve(png!), "image/png"),
    );
    const file = new File([source], "draft.png", { type: "image/png" });
    const apply = vi.fn((_edited: File) => true);
    const onClose = vi.fn();
    await using screen = await render(
      <ExpandedImageDialog
        preview={{
          images: [{ src: canvas.toDataURL(), name: file.name, annotationEditor: { file, apply } }],
          index: 0,
        }}
        onClose={onClose}
      />,
      { router: false },
    );
    for (const name of ["Draw with brush", "Draw arrows", "Draw numbered arrows", "Draw numbers"]) {
      await expect.element(screen.getByRole("button", { name })).toBeVisible();
    }
    const undo = screen.getByRole("button", { name: "Undo annotation" });
    await expect.element(undo).toBeDisabled();
    for (const name of ["Annotate image", "Cancel", "Apply annotations"]) {
      await expect.element(screen.getByRole("button", { name })).not.toBeInTheDocument();
    }
    await expect.element(screen.getByRole("slider", { name: "Thickness" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Draw numbers" }));
    const image = screen.getByRole("img", { name: file.name });
    await vi.waitFor(() => {
      expect(image.element().parentElement?.querySelector("svg")).toBeTruthy();
    });
    const draw = () => {
      const svg = image.element().parentElement?.querySelector("svg");
      expect(svg).toBeDefined();
      const bounds = svg!.getBoundingClientRect();
      svg!.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          clientX: bounds.left + bounds.width / 2,
          clientY: bounds.top + bounds.height / 2,
        }),
      );
    };
    draw();
    await userEvent.click(undo);
    await expect.element(undo).toBeDisabled();
    draw();
    expect(apply).not.toHaveBeenCalled();
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    const edited = apply.mock.calls[0]![0];
    expect(edited.type).toBe("image/png");
    const bitmap = await createImageBitmap(edited);
    try {
      expect([bitmap.width, bitmap.height]).toEqual([200, 100]);
      const context = canvas.getContext("2d")!;
      context.drawImage(bitmap, 0, 0);
      const pixels = context.getImageData(0, 0, 200, 100).data;
      expect(
        pixels.some(
          (red, index) =>
            index % 4 === 0 &&
            red > 200 &&
            pixels[index + 1]! < 40 &&
            pixels[index + 2]! < 40 &&
            pixels[index + 3]! > 200,
        ),
      ).toBe(true);
    } finally {
      bitmap.close();
    }
  });

  it("Enter saves after using the canvas following a toolbar click", async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 64;
    const src = canvas.toDataURL("image/png");
    const file = new File([await (await fetch(src)).blob()], "shot.png", { type: "image/png" });
    const save = vi.fn(async (saved: File) => ({ src, file: saved }));
    const edit = { file, name: "shot.png", mimeType: "image/png", save };
    await using screen = await render(
      <ExpandedImageDialog
        preview={{ images: [{ src, name: "shot.png", mimeType: "image/png", edit }], index: 0 }}
        onClose={vi.fn()}
      />,
      // The dialog renders no links and reads no route.
      { router: false },
    );

    await userEvent.click(screen.getByRole("button", { name: "Draw on image" }));
    const overlay = screen.getByRole("img", { name: "Draw on shot.png" });
    await expect.element(overlay).toBeVisible();
    const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const mouse = (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) =>
      cdp().send("Input.dispatchMouseEvent", {
        type,
        x: frame.left + x,
        y: frame.top + y,
        button: "left",
        buttons: type === "mouseReleased" ? 0 : 1,
        clickCount: 1,
      });
    const strokeCount = () => overlay.element().querySelectorAll(":scope > path").length;
    const drawStroke = async (yOffset: number) => {
      const before = strokeCount();
      const box = overlay.element().getBoundingClientRect();
      await mouse("mousePressed", box.left + 10, box.top + yOffset);
      await mouse("mouseMoved", box.left + 40, box.top + yOffset);
      await mouse("mouseReleased", box.left + 40, box.top + yOffset);
      await vi.waitFor(() => expect(strokeCount()).toBe(before + 1));
    };
    const erase = screen.getByRole("button", { name: "Erase a stroke (E)" });
    const done = screen.getByRole("button", { name: "Done" });

    for (const yOffset of [12, 36]) await drawStroke(yOffset);

    await userEvent.click(erase);
    await expect.element(erase).toHaveFocus();
    const box = overlay.element().getBoundingClientRect();
    await mouse("mousePressed", box.left + 25, box.top + 36);
    await mouse("mouseReleased", box.left + 25, box.top + 36);
    await vi.waitFor(() => expect(strokeCount()).toBe(1));
    await expect.element(done).toHaveFocus();

    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    await expect.element(done).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Draw on image" })).toHaveFocus();
  });

  it("picking a color swatch while typing a text label recolors the preview and saved image", async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 400;
    canvas.height = 240;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Expected a 2d canvas context");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    const src = canvas.toDataURL("image/png");
    const file = new File([await (await fetch(src)).blob()], "shot.png", { type: "image/png" });
    let savedFile: File | null = null;
    const save = vi.fn(async (saved: File) => {
      savedFile = saved;
      return { src, file: saved };
    });
    await using screen = await render(
      <ExpandedImageDialog
        preview={{
          images: [
            {
              src,
              name: "shot.png",
              mimeType: "image/png",
              edit: { file, name: "shot.png", mimeType: "image/png", save },
            },
          ],
          index: 0,
        }}
        onClose={vi.fn()}
      />,
      // The dialog renders no links and reads no route.
      { router: false },
    );

    await userEvent.click(screen.getByRole("button", { name: "Draw on image" }));
    await userEvent.click(screen.getByRole("button", { name: "Add a text label (T)" }));
    const overlay = screen.getByRole("img", { name: "Draw on shot.png" });
    await expect.element(overlay).toBeVisible();
    const box = overlay.element().getBoundingClientRect();
    const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
    await cdp().send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: frame.left + box.left + 80,
      y: frame.top + box.top + 80,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await cdp().send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: frame.left + box.left + 80,
      y: frame.top + box.top + 80,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });

    const input = screen.getByRole("textbox", { name: "Text label" });
    await userEvent.type(input, "Bug");
    await userEvent.click(screen.getByRole("radio", { name: "Red" }));
    await userEvent.type(input, " here");
    await vi.waitFor(() => {
      const label = overlay.element().querySelector("text");
      expect(label?.textContent).toBe("Bug here");
      expect(label?.getAttribute("fill")).toBe("#ef4444");
      expect(label?.getAttribute("stroke")).toBe("rgba(0,0,0,0.6)");
    });

    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    if (!savedFile) throw new Error("Expected flattened image file");

    const bitmap = await createImageBitmap(savedFile);
    using _bitmap = { [Symbol.dispose]: () => bitmap.close() };
    const decoded = document.createElement("canvas");
    decoded.width = bitmap.width;
    decoded.height = bitmap.height;
    const decodedContext = decoded.getContext("2d");
    if (!decodedContext) throw new Error("Expected a 2d canvas context");
    decodedContext.drawImage(bitmap, 0, 0);
    const { data } = decodedContext.getImageData(0, 0, decoded.width, decoded.height);
    let redPixels = 0;
    let bluePixels = 0;
    for (let index = 0; index < data.length; index += 4) {
      const r = data[index]!;
      const g = data[index + 1]!;
      const b = data[index + 2]!;
      if (r > 180 && g < 120 && b < 120) redPixels += 1;
      else if (b > 150 && r < 120) bluePixels += 1;
    }
    expect(redPixels).toBeGreaterThan(0);
    expect(bluePixels).toBe(0);
  });
});
