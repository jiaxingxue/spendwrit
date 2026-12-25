// Consent card (src/consent/consent-card.js): what it says for each runtime consent kind, and
// where focus goes, on a minimal synthetic DOM (no DOM library).
import { describe, expect, it } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const card = (): Promise<Any> => import(new URL("./consent/consent-card.js", import.meta.url).href);

class El {
  children: El[] = [];
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  listeners: Record<string, () => void> = {};
  textContent = "";
  className = "";
  tabIndex = 0;
  type = "";
  constructor(public tag: string, private doc: Doc) {}
  append(...els: El[]) { this.children.push(...els); }
  replaceChildren(...els: El[]) { this.children = els; }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  addEventListener(k: string, f: () => void) { this.listeners[k] = f; }
  focus() { this.doc.focused = this; }
  all(): El[] { return [this, ...this.children.flatMap((c) => c.all())]; }
}
class Doc {
  focused: El | null = null;
  createElement(tag: string) { return new El(tag, this); }
}

function show(info: Any) {
  const doc = new Doc();
  const container = doc.createElement("div");
  return card().then(({ askConsent }) => {
    const answer = askConsent(container, info, () => {}, doc);
    const root = container.children[0]!;
    const text = root.all().map((e) => e.textContent).join("\n");
    const byId = (id: string) => root.all().find((e) => e.dataset.testid === id)!;
    return { doc, root, text, answer, byId };
  });
}

describe("consent card", () => {
  it("focuses the card itself, never the approve button, so a stray Enter or Space approves nothing", async () => {
    const { doc, root, byId } = await show({ peerLabel: "Supplier A", peerOrigin: "supplier-a.test", requestText: "Chairs?", kind: "network" });
    expect(doc.focused).toBe(root);
    expect(root.tabIndex).toBe(-1);
    expect(doc.focused).not.toBe(byId("consent-approve"));
  });

  it("a peer network load says it loads and runs that site's agent files, with the purpose", async () => {
    const { text } = await show({ peerLabel: "Supplier A", peerOrigin: "supplier-a.test", requestText: "Chairs?", kind: "network" });
    expect(text).toContain("loads that site's published agent files");
    expect(text).toContain("Purpose: Chairs?");
  });

  it("an MCP discover says only tools/list is asked and nothing from the conversation is sent", async () => {
    const { text } = await show({ peerOrigin: "mcp.test", kind: "mcp", phase: "discover" });
    expect(text).toContain("tools/list");
    expect(text).toContain("nothing from your conversation is sent");
    expect(text).not.toContain("agent files");
  });

  it("an MCP call says the request is sent, and says so when the shown text is shortened", async () => {
    const long = "x".repeat(250);
    const { text } = await show({ peerOrigin: "mcp.test", kind: "mcp", phase: "call", requestText: long });
    expect(text).toContain("sends the request below");
    expect(text).toContain(`Request sent: ${"x".repeat(200)} … (shortened here; the whole request is sent)`);
    expect(text).not.toContain("agent files");
  });

  it("answers allow or decline from the buttons", async () => {
    const a = await show({ peerOrigin: "supplier-a.test", kind: "network" });
    a.byId("consent-approve").listeners.click!();
    expect(await a.answer).toBe("allow");
    const d = await show({ peerOrigin: "supplier-a.test", kind: "network" });
    d.byId("consent-deny").listeners.click!();
    expect(await d.answer).toBe("decline");
  });
});
