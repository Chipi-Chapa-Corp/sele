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
