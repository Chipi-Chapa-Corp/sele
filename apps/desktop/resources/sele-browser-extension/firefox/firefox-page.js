// This function is serialized by Firefox and runs in the extension's isolated world.
globalThis.seleFirefoxPageOperation = function operate(action, expectedUrl) {
  const failure = (error) => ({ error });
  if (location.href !== expectedUrl) return failure("The page navigated. Take a new snapshot.");
  const snapshotKey = "__seleFirefoxSnapshot";
  const text = (value) => value?.replace(/\s+/g, " ").trim().slice(0, 250) ?? "";
  const hidden = (element) =>
    element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) === false &&
    getComputedStyle(element).display !== "contents";
  const excluded = "script,style,template,noscript,[hidden],[inert],[aria-hidden='true']";

  const localTarget = (element) => {
    const anchor = element.closest("a[href]");
    const form = element.form;
    const base = document.querySelector("base[target]");
    const target = (
      (anchor ? anchor.getAttribute("target") : element.getAttribute("formtarget")) ??
      form?.getAttribute("target") ??
      base?.getAttribute("target") ??
      "_self"
    ).toLowerCase();
    return (
      ["", "_self", "_parent", "_top"].includes(target) && (!anchor || /^https?:/.test(anchor.href))
    );
  };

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
    return { snapshot: lines.join("\n") };
  }

  const snapshot = globalThis[snapshotKey];
  if (action.type === "click" || action.type === "fill") {
    const element = snapshot?.url === location.href ? snapshot.refs.get(action.ref) : undefined;
    if (
      !element?.isConnected ||
      element.matches(":disabled") ||
      element.closest(excluded) ||
      hidden(element)
    )
      return failure("Element is unavailable. Take a new snapshot.");
    if (action.type === "click") {
      if (!(element instanceof HTMLElement)) return failure("This element cannot be clicked.");
      if (!localTarget(element))
        return failure("This action would navigate outside the owned tab.");
      element.scrollIntoView({ block: "nearest", inline: "nearest" });
      if (element.tabIndex >= 0) element.focus({ preventScroll: true });
      element.click();
      return {};
    }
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
    if (!localTarget(target)) return failure("This action would navigate outside the owned tab.");
    target.click();
  } else if (action.key === "Enter" && target instanceof HTMLInputElement && target.form) {
    if (!localTarget(target)) return failure("This form would navigate outside the owned tab.");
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
