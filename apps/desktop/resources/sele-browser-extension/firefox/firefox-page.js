// This function is serialized by Firefox and runs in the extension's isolated world.
globalThis.seleFirefoxPageOperation = function operate(action, expectedUrl) {
  const failure = (error) => ({ error });
  if (
    !["snapshot", "wait_check"].includes(action.type) &&
    expectedUrl &&
    location.href !== expectedUrl
  ) {
    return failure("The page navigated. Take a new snapshot.");
  }
  const snapshotKey = "__seleFirefoxSnapshot";
  const text = (value) => value?.replace(/\s+/g, " ").trim().slice(0, 250) ?? "";
  const hidden = (element) =>
    element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) === false &&
    getComputedStyle(element).display !== "contents";
  const excluded = "script,style,template,noscript,[hidden],[inert],[aria-hidden='true']";

  const snapshot = globalThis[snapshotKey];
  const resolveRefElement = (ref) => {
    const element = snapshot?.url === location.href ? snapshot.refs.get(ref) : undefined;
    if (
      !element?.isConnected ||
      element.matches(":disabled") ||
      element.closest(excluded) ||
      hidden(element)
    ) {
      return null;
    }
    return element;
  };
  const centerPoint = (element) => {
    element.scrollIntoView({ block: "nearest", inline: "nearest" });
    const rect = element.getBoundingClientRect();
    return [rect.left + rect.width / 2, rect.top + rect.height / 2];
  };
  const resolveTarget = (ref, x, y) => {
    if (typeof ref === "string") {
      const element = resolveRefElement(ref);
      if (!element) return { error: "Element is unavailable. Take a new snapshot." };
      const [cx, cy] = centerPoint(element);
      return { element, x: cx, y: cy };
    }
    if (typeof x === "number" && typeof y === "number") {
      const element = document.elementFromPoint(x, y);
      if (!(element instanceof Element))
        return { error: "No element at the requested coordinates." };
      return { element, x, y };
    }
    return { error: "Provide either ref or x and y coordinates." };
  };
  const dispatchPointerAndMouse = (target, types, init) => {
    for (const type of types) {
      const ctor =
        type.startsWith("pointer") && typeof PointerEvent === "function"
          ? PointerEvent
          : MouseEvent;
      target.dispatchEvent(
        new ctor(type, { bubbles: true, cancelable: true, composed: true, view: window, ...init }),
      );
    }
  };

  if (action.type === "wait_check") {
    if (action.urlIncludes && !String(location.href).includes(action.urlIncludes)) {
      return { matched: false, url: location.href };
    }
    if (action.selector && !document.querySelector(action.selector)) {
      return { matched: false, url: location.href };
    }
    if (action.text) {
      const bodyText = document.body?.innerText ?? document.documentElement?.textContent ?? "";
      if (!bodyText.includes(action.text)) return { matched: false, url: location.href };
    }
    return { matched: true, url: location.href };
  }

  if (action.type === "snapshot") {
    const refs = new Map();
    globalThis[snapshotKey] = { refs, url: location.href };
    const prefix = Array.from(crypto.getRandomValues(new Uint32Array(4)), (part) =>
      part.toString(16).padStart(8, "0"),
    ).join("");
    const lines = [`document ${JSON.stringify(text(document.title))}`];
    let length = lines[0].length;
    const walker = document.createTreeWalker(
      document.body ?? document.documentElement,
      NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
      {
        acceptNode(node) {
          if (node.nodeType === Node.TEXT_NODE) {
            const parent = node.parentElement;
            return parent &&
              !parent.closest("a,button,select,textarea,[role='button']") &&
              text(node.textContent)
              ? NodeFilter.FILTER_ACCEPT
              : NodeFilter.FILTER_SKIP;
          }
          return node.matches(excluded) || hidden(node)
            ? NodeFilter.FILTER_REJECT
            : NodeFilter.FILTER_ACCEPT;
        },
      },
    );
    let node;
    let count = 0;
    while ((node = walker.nextNode()) && length < 31_500 && count++ < 3000) {
      let line;
      if (node.nodeType === Node.TEXT_NODE) {
        line = `text ${JSON.stringify(text(node.textContent))}`;
      } else {
        const tag = node.localName;
        const role = node.getAttribute("role");
        if (
          !role &&
          !node.matches(
            "a[href],button,input,textarea,select,img,summary,h1,h2,h3,h4,h5,h6,[tabindex],[contenteditable='true']",
          )
        )
          continue;
        const labelledBy = node.getAttribute("aria-labelledby");
        const label = text(
          (labelledBy &&
            labelledBy
              .split(/\s+/)
              .map((id) => document.getElementById(id)?.textContent ?? "")
              .join(" ")) ||
            node.getAttribute("aria-label") ||
            Array.from(node.labels ?? [])
              .map((item) => item.textContent)
              .join(" ") ||
            node.getAttribute("alt") ||
            node.getAttribute("placeholder") ||
            node.getAttribute("title") ||
            (tag === "select" ? node.selectedOptions[0]?.text : node.textContent),
        );
        const ref = `${prefix}-${refs.size + 1}`;
        refs.set(ref, node);
        const state =
          tag === "input" && ["checkbox", "radio"].includes(node.type)
            ? ` checked=${node.checked}`
            : "";
        line = `[${ref}] ${JSON.stringify(text(role || (tag === "input" ? `input:${node.type}` : tag)))} ${JSON.stringify(label)}${state}`;
      }
      lines.push(line);
      length += line.length + 1;
    }
    if (node) lines.push("[truncated]");
    return {
      snapshot: lines.join("\n"),
      url: location.href,
      title: document.title ?? "",
      viewport: { width: window.innerWidth, height: window.innerHeight },
    };
  }

  if (action.type === "diagnostics") {
    return {
      value: {
        networkEntries: performance
          .getEntriesByType("resource")
          .slice(-30)
          .map((entry) => ({
            url: entry.name.slice(0, 1000),
            type: entry.initiatorType,
            durationMs: Math.round(entry.duration),
            ...(entry.responseStatus ? { status: entry.responseStatus } : {}),
          })),
      },
    };
  }
  if (action.type === "click") {
    const resolved = resolveTarget(action.ref, action.x, action.y);
    if (resolved.error) return failure(resolved.error);
    const { element, x, y } = resolved;
    const buttonMap = { left: 0, middle: 1, right: 2 };
    const button = buttonMap[action.button ?? "left"] ?? 0;
    const clicks = Math.min(3, Math.max(1, Number(action.clickCount ?? 1)));
    const init = { clientX: x, clientY: y, button, buttons: { 0: 1, 1: 4, 2: 2 }[button] };
    dispatchPointerAndMouse(element, ["pointerover", "mouseover", "pointermove", "mousemove"], {
      clientX: x,
      clientY: y,
    });
    if (element instanceof HTMLElement && element.tabIndex >= 0) {
      element.focus({ preventScroll: true });
    }
    for (let detail = 1; detail <= clicks; detail++) {
      dispatchPointerAndMouse(element, ["pointerdown", "mousedown"], { ...init, detail });
      dispatchPointerAndMouse(element, ["pointerup", "mouseup"], { ...init, buttons: 0, detail });
      if (button === 0 && element instanceof HTMLElement) {
        element.click();
      } else {
        element.dispatchEvent(
          new MouseEvent(button === 2 ? "contextmenu" : "auxclick", {
            bubbles: true,
            cancelable: true,
            composed: true,
            clientX: x,
            clientY: y,
            button,
          }),
        );
      }
    }
    if (button === 0 && clicks >= 2) {
      element.dispatchEvent(
        new MouseEvent("dblclick", {
          bubbles: true,
          cancelable: true,
          composed: true,
          clientX: x,
          clientY: y,
          button: 0,
          detail: 2,
        }),
      );
    }
    return {};
  }

  if (action.type === "hover") {
    const resolved = resolveTarget(action.ref, action.x, action.y);
    if (resolved.error) return failure(resolved.error);
    const { element, x, y } = resolved;
    dispatchPointerAndMouse(
      element,
      ["pointerover", "mouseover", "pointerenter", "mouseenter", "pointermove", "mousemove"],
      { clientX: x, clientY: y },
    );
    return {};
  }

  if (action.type === "scroll") {
    const dx = Number(action.deltaX ?? 0);
    const dy = Number(action.deltaY ?? 0);
    if (action.ref !== undefined || (action.x !== undefined && action.y !== undefined)) {
      const resolved = resolveTarget(action.ref, action.x, action.y);
      if (resolved.error) return failure(resolved.error);
      resolved.element.scrollBy({ left: dx, top: dy });
      return {};
    }
    window.scrollBy({ left: dx, top: dy });
    return {};
  }

  if (action.type === "drag") {
    const source = resolveTarget(action.sourceRef, action.fromX, action.fromY);
    if (source.error) return failure(source.error);
    const target = resolveTarget(action.targetRef, action.toX, action.toY);
    if (target.error) return failure(target.error);
    dispatchPointerAndMouse(source.element, ["pointerdown", "mousedown"], {
      clientX: source.x,
      clientY: source.y,
      button: 0,
      buttons: 1,
    });
    const dataTransfer = typeof DataTransfer === "function" ? new DataTransfer() : undefined;
    if (typeof DragEvent === "function") {
      source.element.dispatchEvent(
        new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }),
      );
    }
    dispatchPointerAndMouse(target.element, ["pointermove", "mousemove"], {
      clientX: target.x,
      clientY: target.y,
      button: 0,
      buttons: 1,
    });
    if (typeof DragEvent === "function") {
      target.element.dispatchEvent(
        new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer }),
      );
      target.element.dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }),
      );
      source.element.dispatchEvent(
        new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer }),
      );
    }
    dispatchPointerAndMouse(target.element, ["pointerup", "mouseup"], {
      clientX: target.x,
      clientY: target.y,
      button: 0,
      buttons: 0,
    });
    return {};
  }

  if (action.type === "select") {
    const element = resolveRefElement(action.ref);
    if (!element) return failure("Element is unavailable. Take a new snapshot.");
    if (!(element instanceof HTMLSelectElement)) return failure("Element is not a <select>.");
    const wanted = new Set((action.values ?? []).map(String));
    let matched = 0;
    for (const option of Array.from(element.options)) {
      const hit = wanted.has(option.value) || wanted.has(option.text);
      if (hit && (option.disabled || option.closest("optgroup:disabled"))) {
        return failure("Select option not available.");
      }
      if (hit) matched++;
      if (element.multiple) option.selected = hit;
      else if (hit) {
        element.value = option.value;
        break;
      }
    }
    if (matched === 0) return failure("No matching select option found.");
    element.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    return {};
  }

  if (action.type === "upload") {
    const element = resolveRefElement(action.ref);
    if (!(element instanceof HTMLInputElement) || element.type !== "file") {
      return failure("Use a reference to an enabled file input.");
    }
    if (!element.multiple && action.files.length > 1) {
      return failure("This input accepts one file.");
    }
    const transfer = new DataTransfer();
    for (const { name, data } of action.files) {
      transfer.items.add(
        new File([Uint8Array.from(atob(data), (char) => char.charCodeAt(0))], name),
      );
    }
    element.files = transfer.files;
    element.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    return {};
  }

  if (action.type === "type") {
    const target = action.ref ? resolveRefElement(action.ref) : document.activeElement;
    if (!target) return failure("Element is unavailable. Take a new snapshot.");
    if (target instanceof HTMLElement) {
      target.scrollIntoView({ block: "nearest", inline: "nearest" });
      target.focus({ preventScroll: true });
    }
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      if (target.readOnly || target.disabled) return failure("Element is read-only or disabled.");
      if (action.clear) target.select();
      return document.execCommand("insertText", false, String(action.text))
        ? {}
        : failure("Firefox could not type into this field.");
    }
    if (target instanceof HTMLElement && target.isContentEditable) {
      if (action.clear) {
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(target);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      return document.execCommand("insertText", false, String(action.text))
        ? {}
        : failure("Firefox could not type into this field.");
    }
    return failure("Focused element does not accept text input.");
  }

  if (action.type === "fill") {
    const element = resolveRefElement(action.ref);
    if (!element) return failure("Element is unavailable. Take a new snapshot.");
    if (element.readOnly || element.getAttribute("aria-readonly") === "true")
      return failure("Element is read-only.");
    const value = action.value;
    if (element instanceof HTMLInputElement && ["checkbox", "radio"].includes(element.type)) {
      if (typeof value !== "boolean")
        return failure("Checkbox and radio inputs require a boolean.");
      if (element.checked !== value) element.click();
      return element.checked === value ? {} : failure("The checked state could not be changed.");
    }
    if (element instanceof HTMLSelectElement) {
      const option = Array.from(element.options).find(
        (o) => o.value === String(value) || o.text === String(value),
      );
      if (!option || option.disabled || option.closest("optgroup:disabled"))
        return failure("Select option not available.");
      element.value = option.value;
    } else if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) {
      if (element instanceof HTMLInputElement && element.type === "file")
        return failure("Browser file inputs require a user action.");
      element.focus({ preventScroll: true });
      const prototype =
        element instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, "value").set.call(element, String(value));
    } else if (element instanceof HTMLElement && element.isContentEditable) {
      element.focus({ preventScroll: true });
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(element);
      selection.removeAllRanges();
      selection.addRange(range);
      return document.execCommand("insertText", false, String(value))
        ? {}
        : failure("Firefox could not edit this field.");
    } else return failure("Element is not a supported form input.");
    element.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    return {};
  }

  if (action.type !== "Input.dispatchKeyEvent") return failure("Unsupported Firefox page action.");
  const target = document.activeElement ?? document.body;
  if (!target) return failure("No keyboard target in this tab.");
  const keyDown = action.eventType === "keyDown";
  const event = new KeyboardEvent(keyDown ? "keydown" : "keyup", {
    bubbles: true,
    cancelable: true,
    composed: true,
    key: action.key,
    code: action.code,
    altKey: Boolean(action.modifiers & 1),
    ctrlKey: Boolean(action.modifiers & 2),
    metaKey: Boolean(action.modifiers & 4),
    shiftKey: Boolean(action.modifiers & 8),
  });
  if (!target.dispatchEvent(event) || !keyDown || action.modifiers !== 0) return {};
  if (
    action.key === "Enter" &&
    target.matches("button,[role='button'],a[href],input[type='submit']")
  ) {
    target.click();
  } else if (action.key === "Enter" && target instanceof HTMLInputElement && target.form) {
    target.form.requestSubmit();
  } else if (
    action.text &&
    (target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target.isContentEditable)
  ) {
    if (!document.execCommand("insertText", false, action.text))
      return failure("Firefox could not send text to this field. Use fill for standard inputs.");
  }
  return {};
};
