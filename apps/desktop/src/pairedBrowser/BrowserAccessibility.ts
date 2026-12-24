import type { BrowserCdpCommand, BrowserPoint } from "./BrowserInput.ts";

type AxValue = { value?: unknown };
type AxNode = {
  nodeId: string;
  ignored?: boolean;
  role?: AxValue;
  name?: AxValue;
  value?: AxValue;
  properties?: { name: string; value: AxValue }[];
  backendDOMNodeId?: number;
  childIds?: string[];
};

const MAX_EVALUATE_JSON_BYTES = 64 * 1024;
const MAX_INLINE_UPLOAD_BYTES = 24 * 1024 * 1024;
const INLINE_UPLOAD_CHUNK_BYTES = 2 * 1024 * 1024;

export interface LocalUploadFile {
  readonly path: string;
  readonly name: string;
  readonly size: number;
  readonly lastModified: number;
  readonly mimeType: string;
}

export type BrowserUploadTarget =
  | { readonly kind: "backendNodeId"; readonly backendNodeId: number }
  | { readonly kind: "ref"; readonly backendNodeId: number }
  | { readonly kind: "selector"; readonly selector: string };

const RESOLVE_FILE_INPUT_FN = `function() {
  const isFileInput = (el) =>
    Boolean(el) &&
    el.nodeType === 1 &&
    el.localName === "input" &&
    String(el.type).toLowerCase() === "file";
  const findIn = (root) => {
    const found = [];
    const visit = (node) => {
      if (isFileInput(node) && !node.disabled) found.push(node);
      if (node.shadowRoot) visit(node.shadowRoot);
      for (const child of node.children ?? []) visit(child);
    };
    visit(root);
    return found;
  };
  if (isFileInput(this)) return this;
  if (this?.localName === "label" && isFileInput(this.control)) return this.control;
  const label = typeof this?.closest === "function" ? this.closest("label") : null;
  if (label && isFileInput(label.control)) return label.control;
  if (this?.nodeType === 1) {
    const nested = findIn(this);
    if (nested.length === 1) return nested[0];
  }
  return null;
}`;

const FIND_HIDDEN_FILE_INPUTS_EXPR = `(() => {
  const results = [];
  const seen = new Set();
  const text = (value) => String(value ?? "").replace(/\\s+/g, " ").trim().slice(0, 120);
  const isHidden = (el) => {
    try {
      if (el.checkVisibility && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) === false) return true;
    } catch {}
    const rect = el.getBoundingClientRect();
    return rect.width <= 1 || rect.height <= 1;
  };
  const queryAllDeep = (selector) => {
    const hits = [];
    const scan = (root) => {
      try {
        for (const match of root.querySelectorAll(selector)) hits.push(match);
      } catch {}
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) scan(el.shadowRoot);
      }
    };
    scan(document);
    return hits;
  };
  const cssSelector = (el) => {
    if (el.id) {
      const sel = "#" + CSS.escape(el.id);
      if (queryAllDeep(sel).length === 1) return sel;
    }
    if (el.name) {
      const sel = 'input[type="file"][name=' + JSON.stringify(el.name) + "]";
      if (queryAllDeep(sel).length === 1) return sel;
    }
    const all = queryAllDeep('input[type="file"]');
    if (all.length === 1 && all[0] === el) return 'input[type="file"]';
    if (el.getRootNode() === document) {
      const top = Array.from(document.querySelectorAll('input[type="file"]'));
      const index = top.indexOf(el);
      if (index >= 0) return 'input[type="file"]:nth-of-type(' + (index + 1) + ")";
    }
    return null;
  };
  const visit = (root) => {
    if (!root || results.length >= 10) return;
    for (const el of root.querySelectorAll('input[type="file"]')) {
      if (seen.has(el) || el.disabled || !isHidden(el)) continue;
      seen.add(el);
      const label = text(
        el.getAttribute("aria-label") ||
          Array.from(el.labels ?? []).map((item) => item.textContent).join(" ") ||
          el.id ||
          el.name,
      );
      results.push({
        selector: cssSelector(el),
        label,
        accept: el.accept || "",
        multiple: Boolean(el.multiple),
      });
      if (results.length >= 10) return;
    }
    for (const el of root.querySelectorAll("*")) {
      if (el.shadowRoot) visit(el.shadowRoot);
    }
  };
  visit(document);
  return results;
})()`;

/** References belong to a document, not a CSS selector that could silently target a new element. */
export class BrowserAccessibility {
  private readonly refs = new Map<string, number>();
  private readonly cdp: BrowserCdpCommand;
  private readonly nextRef: () => string;

  constructor(cdp: BrowserCdpCommand, nextRef: () => string) {
    this.cdp = cdp;
    this.nextRef = nextRef;
  }

  clear(): void {
    this.refs.clear();
  }

  backendNodeId(ref: string): number {
    const id = this.refs.get(ref);
    if (!id) throw new Error("Stale or unknown element reference; take another snapshot");
    return id;
  }

  async read(): Promise<string> {
    const { nodes } = await this.cdp<{ nodes: AxNode[] }>("Accessibility.getFullAXTree");
    const index = new Map(nodes.map((node) => [node.nodeId, node]));
    const root = nodes[0];
    if (!root) throw new Error("No accessible document in this tab.");
    const lines: string[] = [];
    const visited = new Set<string>();
    let length = 0;
    const maxLength = 32_000;
    const walk = (node: AxNode, depth: number): void => {
      if (visited.has(node.nodeId) || depth > 15 || length >= maxLength) return;
      visited.add(node.nodeId);
      if (!node.ignored) {
        const role = String(node.role?.value ?? "");
        const name = String(node.name?.value ?? "");
        let ref = "";
        if (node.backendDOMNodeId) {
          const id = this.nextRef();
          this.refs.set(id, node.backendDOMNodeId);
          ref = `[${id}] `;
        }
        const value = node.value?.value;
        const properties = (node.properties ?? [])
          .filter(({ name }) =>
            ["checked", "selected", "disabled", "expanded", "required"].includes(name),
          )
          .map((property) => ` ${property.name}=${JSON.stringify(property.value.value)}`)
          .join("");
        const line = `${"  ".repeat(depth)}${ref}${role} ${JSON.stringify(name)}${value === undefined ? "" : ` value=${JSON.stringify(value)}`}${properties}`;
        lines.push(line);
        length += line.length + 1;
      }
      for (const child of node.childIds ?? []) {
        const childNode = index.get(child);
        if (childNode) walk(childNode, depth + (node.ignored ? 0 : 1));
      }
    };
    walk(root, 0);
    if (length < maxLength) {
      try {
        const hiddenResult = await this.cdp<{
          result?: { value?: unknown };
          exceptionDetails?: unknown;
        }>("Runtime.evaluate", {
          expression: FIND_HIDDEN_FILE_INPUTS_EXPR,
          returnByValue: true,
        });
        const hiddenInputs =
          !hiddenResult.exceptionDetails && Array.isArray(hiddenResult.result?.value)
            ? (hiddenResult.result.value as Array<{
                selector?: string | null;
                label?: string;
                accept?: string;
                multiple?: boolean;
              }>)
            : [];
        for (const input of hiddenInputs) {
          if (length >= maxLength) break;
          const selectorPart = input.selector ? ` selector=${JSON.stringify(input.selector)}` : "";
          const acceptPart = input.accept ? ` accept=${JSON.stringify(input.accept)}` : "";
          const multiplePart = input.multiple ? " multiple" : "";
          const line = `hidden file-input ${JSON.stringify(input.label ?? "")}${selectorPart}${acceptPart}${multiplePart}`;
          lines.push(line);
          length += line.length + 1;
        }
      } catch {
        // Ignore pages where script evaluation is unavailable during snapshot.
      }
    }
    const text = lines.join("\n") || "No accessible elements.";
    return length >= maxLength ? `${text.slice(0, maxLength)}\n[truncated]` : text;
  }

  private async withElement<T>(ref: string, declaration: string, args: unknown[]): Promise<T> {
    const { object } = await this.cdp<{ object: { objectId?: string } }>("DOM.resolveNode", {
      backendNodeId: this.backendNodeId(ref),
    });
    if (!object.objectId) throw new Error("Element is no longer available; read the page again");
    try {
      const result = await this.cdp<{
        result: { value: T };
        exceptionDetails?: { text: string; exception?: { description?: string } };
      }>("Runtime.callFunctionOn", {
        objectId: object.objectId,
        functionDeclaration: declaration,
        arguments: args.map((value) => ({ value })),
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      });
      if (result.exceptionDetails)
        throw new Error(
          result.exceptionDetails.exception?.description ?? result.exceptionDetails.text,
        );
      return result.result.value;
    } finally {
      // Navigation can destroy the remote object before it is released.
      await this.cdp("Runtime.releaseObject", { objectId: object.objectId }).catch(() => undefined);
    }
  }

  async point(ref: string): Promise<BrowserPoint> {
    await this.cdp("DOM.scrollIntoViewIfNeeded", { backendNodeId: this.backendNodeId(ref) });
    const { quads } = await this.cdp<{ quads: number[][] }>("DOM.getContentQuads", {
      backendNodeId: this.backendNodeId(ref),
    });
    for (const [x1, y1, x2, y2, x3, y3, x4, y4] of quads) {
      if (
        x1 === undefined ||
        y1 === undefined ||
        x2 === undefined ||
        y2 === undefined ||
        x3 === undefined ||
        y3 === undefined ||
        x4 === undefined ||
        y4 === undefined
      )
        continue;
      const area =
        Math.abs(x1 * y2 + x2 * y3 + x3 * y4 + x4 * y1 - y1 * x2 - y2 * x3 - y3 * x4 - y4 * x1) / 2;
      if (area > 1) return [(x1 + x2 + x3 + x4) / 4, (y1 + y2 + y3 + y4) / 4];
    }
    throw new Error("Element has no visible click target.");
  }

  async fill(ref: string, value: string | number | boolean): Promise<void> {
    await this.withElement(
      ref,
      `function(value) {
      if (!this.isConnected) throw new Error('Element is no longer on this page');
      if (!(this instanceof HTMLElement)) throw new Error('Element is not a supported form input');
      if (this.disabled || this.readOnly) throw new Error('Element is disabled or read-only');
      this.focus();
      if (this instanceof HTMLInputElement && ['checkbox', 'radio'].includes(this.type)) {
        if (typeof value !== 'boolean') throw new Error('Checkbox and radio inputs require a boolean');
        if (this.checked !== value) this.click();
      } else if (this instanceof HTMLSelectElement) {
        const option = Array.from(this.options).find(o => o.value === String(value) || o.text === String(value));
        if (!option) throw new Error('Select option not found');
        this.value = option.value;
        this.dispatchEvent(new Event('input', { bubbles: true }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) {
        const prototype = this instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, 'value').set.call(this, String(value));
        this.dispatchEvent(new Event('input', { bubbles: true }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (this.isContentEditable) {
        const range = document.createRange(); range.selectNodeContents(this);
        const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
        document.execCommand('insertText', false, String(value));
      } else throw new Error('Element is not a supported form input');
    }`,
      [value],
    );
  }

  async select(ref: string, values: ReadonlyArray<string>): Promise<void> {
    await this.withElement(
      ref,
      `function(values) {
      if (!this.isConnected) throw new Error('Element is no longer on this page');
      if (!(this instanceof HTMLSelectElement)) throw new Error('Element is not a <select>');
      if (this.disabled) throw new Error('Element is disabled');
      const wanted = new Set(values.map(String));
      let matched = 0;
      for (const option of Array.from(this.options)) {
        const hit = wanted.has(option.value) || wanted.has(option.text);
        if (hit && option.disabled) throw new Error('Select option is disabled');
        if (hit) matched++;
        if (this.multiple) option.selected = hit;
        else if (hit) {
          this.value = option.value;
          break;
        }
      }
      if (matched === 0) throw new Error('No matching select option found');
      this.dispatchEvent(new Event('input', { bubbles: true }));
      this.dispatchEvent(new Event('change', { bubbles: true }));
    }`,
      [[...values]],
    );
  }

  async focusForType(ref: string, clear: boolean): Promise<void> {
    await this.withElement(
      ref,
      `function(clear) {
      if (!this.isConnected) throw new Error('Element is no longer on this page');
      if (!(this instanceof HTMLElement)) throw new Error('Element does not accept text input');
      if (this.disabled || this.readOnly) throw new Error('Element is disabled or read-only');
      this.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      this.focus();
      if (!clear) return;
      if (this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) {
        const prototype = this instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, 'value').set.call(this, '');
        this.dispatchEvent(new Event('input', { bubbles: true }));
      } else if (this.isContentEditable) {
        const range = document.createRange();
        range.selectNodeContents(this);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        document.execCommand('delete', false);
      }
    }`,
      [clear],
    );
  }
}

export async function evaluateInBrowser(
  cdp: BrowserCdpCommand,
  expression: string,
): Promise<unknown> {
  const result = await cdp<{
    result?: { value?: unknown; description?: string; type?: string };
    exceptionDetails?: { text: string; exception?: { description?: string } };
  }>("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  }
  const value = result.result?.value ?? null;
  const serialized = JSON.stringify(value);
  if (serialized && Buffer.byteLength(serialized, "utf8") > MAX_EVALUATE_JSON_BYTES) {
    throw new Error("Evaluated result exceeds the 64 KB limit.");
  }
  return value;
}

export async function checkWaitConditionInBrowser(
  cdp: BrowserCdpCommand,
  condition: {
    readonly text?: string | undefined;
    readonly selector?: string | undefined;
    readonly urlIncludes?: string | undefined;
  },
): Promise<boolean> {
  const expr = `(() => {
    const cond = ${JSON.stringify(condition)};
    if (cond.urlIncludes && !String(location.href).includes(cond.urlIncludes)) return false;
    if (cond.selector && !document.querySelector(cond.selector)) return false;
    if (cond.text) {
      const bodyText = document.body?.innerText ?? document.documentElement?.textContent ?? "";
      if (!bodyText.includes(cond.text)) return false;
    }
    return true;
  })()`;
  const matched = await evaluateInBrowser(cdp, expr);
  return matched === true;
}

export async function cancelFileChooserInBrowser(
  cdp: BrowserCdpCommand,
  backendNodeId: number,
): Promise<void> {
  try {
    const resolved = await cdp<{ object?: { objectId?: string } }>("DOM.resolveNode", {
      backendNodeId,
    });
    const objectId = resolved.object?.objectId;
    if (!objectId) return;
    try {
      await cdp("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: `function() {
          if (this?.localName !== "input" || String(this.type).toLowerCase() !== "file") return;
          const Win = this.ownerDocument?.defaultView ?? globalThis;
          this.dispatchEvent(new Win.Event("cancel", { bubbles: true }));
        }`,
        returnByValue: true,
      });
    } finally {
      await cdp("Runtime.releaseObject", { objectId }).catch(() => undefined);
    }
  } catch {
    // Chooser node may already have been collected or navigated away.
  }
}

export async function readFileChooserAccept(
  cdp: BrowserCdpCommand,
  backendNodeId: number,
): Promise<string | undefined> {
  try {
    const { object } = await cdp<{ object?: { objectId?: string } }>("DOM.resolveNode", {
      backendNodeId,
    });
    if (!object?.objectId) return undefined;
    try {
      const response = await cdp<{ result?: { value?: unknown } }>("Runtime.callFunctionOn", {
        objectId: object.objectId,
        functionDeclaration:
          'function() { return this?.localName === "input" && String(this.type).toLowerCase() === "file" ? (this.accept || "") : ""; }',
        returnByValue: true,
      });
      const accept = typeof response.result?.value === "string" ? response.result.value.trim() : "";
      return accept ? accept.slice(0, 1024) : undefined;
    } finally {
      await cdp("Runtime.releaseObject", { objectId: object.objectId }).catch(() => undefined);
    }
  } catch {
    return undefined;
  }
}

async function probeBrowserFileReadability(
  cdp: BrowserCdpCommand,
  files: ReadonlyArray<LocalUploadFile>,
): Promise<boolean> {
  if (!files.some((file) => file.size > 0)) return true;
  const created = await cdp<{ result?: { objectId?: string } }>("Runtime.evaluate", {
    expression:
      '(() => { const i = document.createElement("input"); i.type = "file"; i.multiple = true; return i; })()',
    returnByValue: false,
  });
  const probeObjectId = created.result?.objectId;
  if (!probeObjectId) return true;
  try {
    await cdp("DOM.setFileInputFiles", {
      objectId: probeObjectId,
      files: files.map((file) => file.path),
    });
    const checked = await cdp<{ result?: { value?: unknown }; exceptionDetails?: unknown }>(
      "Runtime.callFunctionOn",
      {
        objectId: probeObjectId,
        functionDeclaration: `async function(expectedSizes) {
          if (this.files.length !== expectedSizes.length) return false;
          for (let i = 0; i < expectedSizes.length; i++) {
            const file = this.files[i];
            const expected = expectedSizes[i];
            if (!file || file.size !== expected) return false;
            if (expected > 0) {
              try {
                const head = await file.slice(0, 1).arrayBuffer();
                if (head.byteLength !== 1) return false;
              } catch {
                return false;
              }
            }
          }
          return true;
        }`,
        arguments: [{ value: files.map((file) => file.size) }],
        awaitPromise: true,
        returnByValue: true,
      },
    );
    return !checked.exceptionDetails && checked.result?.value === true;
  } catch {
    return false;
  } finally {
    await cdp("Runtime.releaseObject", { objectId: probeObjectId }).catch(() => undefined);
  }
}

async function assignFilesViaDataTransfer(
  cdp: BrowserCdpCommand,
  inputObjectId: string,
  files: ReadonlyArray<LocalUploadFile>,
  readFile: (path: string) => Promise<Buffer>,
): Promise<void> {
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  if (totalBytes > MAX_INLINE_UPLOAD_BYTES) {
    throw new Error(
      `The browser cannot directly read ${files[0]!.path} (likely due to sandboxing such as Flatpak), and the upload exceeds the ${MAX_INLINE_UPLOAD_BYTES / (1024 * 1024)} MiB inline transfer limit. Copy the file into ~/Downloads or ~/Documents and retry.`,
    );
  }
  const dtCreated = await cdp<{ result?: { objectId?: string } }>("Runtime.callFunctionOn", {
    objectId: inputObjectId,
    functionDeclaration:
      "function() { const Win = this.ownerDocument?.defaultView ?? globalThis; return new Win.DataTransfer(); }",
    returnByValue: false,
  });
  const dtObjectId = dtCreated.result?.objectId;
  if (!dtObjectId) throw new Error("Unable to initialize file transfer in browser.");
  try {
    for (const file of files) {
      const bytes = await readFile(file.path);
      const chunksCreated = await cdp<{ result?: { objectId?: string } }>(
        "Runtime.callFunctionOn",
        {
          objectId: inputObjectId,
          functionDeclaration: "function() { return []; }",
          returnByValue: false,
        },
      );
      const chunksObjectId = chunksCreated.result?.objectId;
      if (!chunksObjectId) throw new Error("Unable to buffer file bytes in browser.");
      try {
        for (let offset = 0; offset < bytes.length; offset += INLINE_UPLOAD_CHUNK_BYTES) {
          const chunkBase64 = bytes
            .subarray(offset, offset + INLINE_UPLOAD_CHUNK_BYTES)
            .toString("base64");
          const pushed = await cdp<{
            exceptionDetails?: { text: string; exception?: { description?: string } };
          }>("Runtime.callFunctionOn", {
            objectId: chunksObjectId,
            functionDeclaration: `function(b64) {
              const raw = atob(b64);
              const arr = new Uint8Array(raw.length);
              for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
              this.push(arr);
            }`,
            arguments: [{ value: chunkBase64 }],
            returnByValue: true,
          });
          if (pushed.exceptionDetails) {
            throw new Error(
              pushed.exceptionDetails.exception?.description ?? pushed.exceptionDetails.text,
            );
          }
        }
        const added = await cdp<{
          exceptionDetails?: { text: string; exception?: { description?: string } };
        }>("Runtime.callFunctionOn", {
          objectId: dtObjectId,
          functionDeclaration: `function(chunks, name, type, lastModified) {
            const opts = { lastModified };
            if (type) opts.type = type;
            this.items.add(new File(chunks, name, opts));
          }`,
          arguments: [
            { objectId: chunksObjectId },
            { value: file.name },
            { value: file.mimeType },
            { value: file.lastModified },
          ],
          returnByValue: true,
        });
        if (added.exceptionDetails) {
          throw new Error(
            added.exceptionDetails.exception?.description ?? added.exceptionDetails.text,
          );
        }
      } finally {
        await cdp("Runtime.releaseObject", { objectId: chunksObjectId }).catch(() => undefined);
      }
    }
    const assigned = await cdp<{
      exceptionDetails?: { text: string; exception?: { description?: string } };
    }>("Runtime.callFunctionOn", {
      objectId: inputObjectId,
      functionDeclaration: `function(dt) {
        const Win = this.ownerDocument?.defaultView ?? globalThis;
        this.files = dt.files;
        this.dispatchEvent(new Win.Event("input", { bubbles: true, composed: true }));
        this.dispatchEvent(new Win.Event("change", { bubbles: true }));
      }`,
      arguments: [{ objectId: dtObjectId }],
      returnByValue: true,
      userGesture: true,
    });
    if (assigned.exceptionDetails) {
      throw new Error(
        assigned.exceptionDetails.exception?.description ?? assigned.exceptionDetails.text,
      );
    }
  } finally {
    await cdp("Runtime.releaseObject", { objectId: dtObjectId }).catch(() => undefined);
  }
}

export async function uploadFilesInBrowser(
  cdp: BrowserCdpCommand,
  target: BrowserUploadTarget,
  files: ReadonlyArray<LocalUploadFile>,
  readFile: (path: string) => Promise<Buffer>,
): Promise<void> {
  const toRelease: string[] = [];
  try {
    let inputObjectId: string | undefined;
    let directBackendNodeId: number | undefined;

    if (target.kind === "selector") {
      const evaluated = await cdp<{
        result?: { objectId?: string; subtype?: string };
        exceptionDetails?: { text: string; exception?: { description?: string } };
      }>("Runtime.evaluate", {
        expression: `((selector) => {
          const isFileInput = (el) =>
            Boolean(el) &&
            el.nodeType === 1 &&
            el.localName === "input" &&
            String(el.type).toLowerCase() === "file" &&
            !el.disabled;
          const collect = (root) => {
            const found = [];
            const visit = (node) => {
              if (isFileInput(node)) found.push(node);
              if (node.shadowRoot) visit(node.shadowRoot);
              for (const child of node.children ?? []) visit(child);
            };
            visit(root);
            return found;
          };
          const resolveEl = (el) => {
            if (isFileInput(el)) return el;
            if (el?.localName === "label" && isFileInput(el.control)) return el.control;
            const label = typeof el?.closest === "function" ? el.closest("label") : null;
            if (label && isFileInput(label.control)) return label.control;
            if (el?.nodeType === 1) {
              const nested = collect(el);
              if (nested.length === 1) return nested[0];
            }
            return null;
          };
          const matched = new Set();
          const walk = (root) => {
            for (const el of root.querySelectorAll(selector)) {
              const input = resolveEl(el);
              if (input) matched.add(input);
            }
            for (const el of root.querySelectorAll("*")) {
              if (el.shadowRoot) walk(el.shadowRoot);
              if (el.localName === "iframe") {
                try {
                  if (el.contentDocument) walk(el.contentDocument);
                } catch {}
              }
            }
          };
          walk(document);
          const list = Array.from(matched);
          if (list.length === 0) throw new Error("No file input matched selector: " + selector);
          if (list.length > 1) throw new Error("Selector matched " + list.length + " file inputs; use a more specific selector or ref.");
          return list[0];
        })(${JSON.stringify(target.selector)})`,
        returnByValue: false,
      });
      if (evaluated.exceptionDetails) {
        throw new Error(
          evaluated.exceptionDetails.exception?.description ?? evaluated.exceptionDetails.text,
        );
      }
      inputObjectId = evaluated.result?.objectId;
      if (!inputObjectId) {
        throw new Error(`No file input matched selector: ${target.selector}`);
      }
      toRelease.push(inputObjectId);
    } else {
      const resolved = await cdp<{ object?: { objectId?: string } }>("DOM.resolveNode", {
        backendNodeId: target.backendNodeId,
      });
      const baseObjectId = resolved.object?.objectId;
      if (!baseObjectId) {
        throw new Error(
          target.kind === "backendNodeId"
            ? "The file picker is no longer active. Click the upload button again."
            : "Element is no longer available; take a new snapshot.",
        );
      }
      toRelease.push(baseObjectId);

      if (target.kind === "backendNodeId") {
        inputObjectId = baseObjectId;
        directBackendNodeId = target.backendNodeId;
      } else {
        const checked = await cdp<{
          result?: { objectId?: string; subtype?: string };
          exceptionDetails?: { text: string; exception?: { description?: string } };
        }>("Runtime.callFunctionOn", {
          objectId: baseObjectId,
          functionDeclaration: RESOLVE_FILE_INPUT_FN,
          returnByValue: false,
        });
        if (checked.exceptionDetails) {
          throw new Error(
            checked.exceptionDetails.exception?.description ?? checked.exceptionDetails.text,
          );
        }
        const resolvedInputId = checked.result?.objectId;
        if (!resolvedInputId || checked.result?.subtype === "null") {
          throw new Error(
            'Element is not a file input. Click the upload button to open the file picker, then call upload with paths (no ref), or pass a CSS selector targeting the <input type="file">.',
          );
        }
        inputObjectId = resolvedInputId;
        if (resolvedInputId !== baseObjectId) {
          toRelease.push(resolvedInputId);
        } else {
          directBackendNodeId = target.backendNodeId;
        }
      }
    }

    const meta = await cdp<{
      result?: {
        value?: {
          isFileInput: boolean;
          disabled: boolean;
          multiple: boolean;
          isConnected: boolean;
        };
      };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    }>("Runtime.callFunctionOn", {
      objectId: inputObjectId,
      functionDeclaration: `function() {
        const isFileInput = this?.localName === "input" && String(this.type).toLowerCase() === "file";
        return {
          isFileInput,
          disabled: Boolean(this.disabled),
          multiple: Boolean(this.multiple),
          isConnected: Boolean(this.isConnected),
        };
      }`,
      returnByValue: true,
    });
    if (meta.exceptionDetails) {
      throw new Error(meta.exceptionDetails.exception?.description ?? meta.exceptionDetails.text);
    }
    const info = meta.result?.value;
    if (!info?.isFileInput) {
      throw new Error(
        'Element is not a file input. Click the upload button to open the file picker, then call upload with paths (no ref), or pass a CSS selector targeting the <input type="file">.',
      );
    }
    if (target.kind !== "backendNodeId" && !info.isConnected) {
      throw new Error("File input is no longer on this page; take a new snapshot.");
    }
    if (info.disabled) throw new Error("File input is disabled.");
    if (files.length > 1 && !info.multiple) {
      throw new Error("This file input accepts one file.");
    }

    if (files.length === 0) {
      await cdp(
        "DOM.setFileInputFiles",
        directBackendNodeId !== undefined
          ? { backendNodeId: directBackendNodeId, files: [] }
          : { objectId: inputObjectId, files: [] },
      );
      return;
    }

    const readableByBrowser = await probeBrowserFileReadability(cdp, files);
    if (readableByBrowser) {
      await cdp(
        "DOM.setFileInputFiles",
        directBackendNodeId !== undefined
          ? { backendNodeId: directBackendNodeId, files: files.map((file) => file.path) }
          : { objectId: inputObjectId, files: files.map((file) => file.path) },
      );
    } else {
      await assignFilesViaDataTransfer(cdp, inputObjectId, files, readFile);
    }
  } finally {
    await Promise.all(
      toRelease.map((objectId) =>
        cdp("Runtime.releaseObject", { objectId }).catch(() => undefined),
      ),
    );
  }
}
