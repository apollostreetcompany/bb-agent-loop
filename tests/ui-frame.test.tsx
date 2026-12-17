// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Frame, prepareFrame, safePreviewUrl } from "../components/visual/frame";

const html = { kind: "html", inlineHtml: "<p>Test preview</p>", height: 220 } as const;
const remote = { kind: "preview_url", url: "https://example.com/page" } as const;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.documentElement.classList.remove("dark");
  document.documentElement.style.removeProperty("--foreground");
});

describe("preview frames", () => {
  it("fills the dock and compare tiles from one 600px viewport, including after resize", () => {
    let resize!: (width: number, height: number) => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(private callback: (entries: { contentRect: { width: number; height: number } }[]) => void) {}
      observe() { resize = (width, height) => this.callback([{ contentRect: { width, height } }]); }
      disconnect() {}
    });
    const slot = render(<Frame cacheKey="thumb" artifact={html} title="Thumbnail" thumbnail />);
    const container = slot.getByTitle("Thumbnail").parentElement!;
    for (const [width, height] of [[280, 157], [168, 44], [83, 44]]) {
      act(() => resize(width, height));
      const scale = Number(container.style.getPropertyValue("--al-frame-scale"));
      const virtualHeight = parseFloat(container.style.getPropertyValue("--al-frame-height"));
      expect(scale * 600).toBeCloseTo(width);
      expect(virtualHeight * scale).toBeGreaterThanOrEqual(height - 0.001);
      expect(virtualHeight * scale).toBeLessThan(height + 1);
    }
  });

  it("limits URL previews to absolute HTTP(S) and normalized plugin paths", () => {
    for (const url of [
      "https://example.com/app?a=1#b",
      "http://127.0.0.1:3000/",
      "/api/v1/plugins/sample/http/preview?artifactId=1",
      "/api/v1/plugins/sample/http/preview?target=a%2Fb#result",
    ]) expect(safePreviewUrl(url), url).toBe(true);
    for (const url of [
      "//example.com", "javascript:alert(1)", "data:text/html,<script></script>", "file:///tmp/page",
      "https:///example.com", "https://", "https://me:secret@example.com/", "http:\\example.com",
      "/api/v1/projects/", "/api/v1/plugins/../projects", "/api/v1/plugins/%2e%2e/projects",
      "/api/v1/plugins/sample/../other", "/api/v1/plugins/a%2f..%2f..%2Fprojects",
      "/api/v1/plugins/foo%2etxt", "/api/v1/plugins/foo%5c", "/api/v1/plugins/foo%00",
      "/api/v1/plugins/foo%252F", "https:\n//example.com",
    ]) expect(safePreviewUrl(url), url).toBe(false);

    const slot = render(<Frame cacheKey="url" artifact={remote} title="Preview" />);
    const frame = slot.getByTitle("Preview");
    expect(frame.getAttribute("src")).toBe(remote.url);
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    slot.rerender(<Frame cacheKey="url" artifact={{ ...remote, url: "javascript:alert(1)" }} title="Preview" />);
    expect(slot.container.querySelector("iframe")).toBeNull();
  });

  it("keeps supplied full documents inside a sandbox and never replaces the host document", () => {
    const page = {
      ...html,
      inlineHtml: '<!doctype html><html lang="en"><head><title>Notes</title></head><body><div id="artifact">Notes</div></body></html>',
    };
    prepareFrame(page, "doc");
    const slot = render(<Frame cacheKey="doc" artifact={page} title="Notes" />);
    const frame = slot.getByTitle("Notes") as HTMLIFrameElement;
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(frame.hasAttribute("src")).toBe(false);
    expect(document.querySelector("#artifact")).toBeNull();
    const doc = new DOMParser().parseFromString(frame.srcdoc, "text/html");
    expect(doc.documentElement.lang).toBe("en");
    expect(doc.title).toBe("Notes");
    expect(doc.querySelector("#artifact")?.textContent).toBe("Notes");
    expect(doc.head.querySelector("#bb-theme")?.textContent).toContain("color-scheme:light");
    expect(doc.head.querySelector("script")?.textContent).toContain("ResizeObserver");
    expect(doc.head.querySelector("script")?.textContent).toContain("ui/notifications/size-changed");
  });

  it("prepares a body fragment and replaces a stale preparation under the same option key", () => {
    const page = { ...html, inlineHtml: '<body class="page"><h1>Choice B</h1></body>' };
    prepareFrame(html, "fragment");
    prepareFrame(page, "fragment");
    const slot = render(<Frame cacheKey="fragment" artifact={page} title="Fragment" />);
    const frame = slot.getByTitle("Fragment") as HTMLIFrameElement;
    const doc = new DOMParser().parseFromString(frame.srcdoc, "text/html");
    expect(doc.head.querySelector("#bb-theme")).not.toBeNull();
    expect(doc.body.className).toBe("page");
    expect(doc.body.textContent).toBe("Choice B");
  });

  it("runs the injected bridge for a fixed fixture, reports size, and accepts theme changes only from its parent", () => {
    // jsdom does not load srcdoc. Run our fixed document in its empty test window
    // to exercise the listener code separately from browser sandbox enforcement.
    const slot = render(<Frame cacheKey="bridge" artifact={html} title="Bridge" />);
    const frame = slot.getByTitle("Bridge") as HTMLIFrameElement;
    const child = frame.contentWindow!;
    const doc = child.document;
    const send = vi.spyOn(child.parent, "postMessage").mockImplementation(() => {});
    const observe = vi.fn();
    Object.defineProperty(child, "ResizeObserver", { value: class { observe = observe; } });
    doc.open();
    doc.write(frame.srcdoc);
    doc.close();
    Object.defineProperty(doc.documentElement, "scrollHeight", { value: 477 });
    doc.dispatchEvent(new Event("DOMContentLoaded"));
    expect(observe).toHaveBeenCalledWith(doc.body);
    expect(send).toHaveBeenCalledWith({
      jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 477 },
    }, "*");
    const data = {
      jsonrpc: "2.0", method: "ui/notifications/host-context-changed",
      params: { theme: "dark", styles: { variables: { "--primary": "orchid" } } },
    };
    child.dispatchEvent(new MessageEvent("message", { data, source: child }));
    expect(doc.documentElement.classList.contains("dark")).toBe(false);
    child.dispatchEvent(new MessageEvent("message", { data, source: child.parent }));
    expect(doc.documentElement.classList.contains("dark")).toBe(true);
    expect(child.getComputedStyle(doc.documentElement).getPropertyValue("--primary")).toBe("orchid");
  });

  it("uses one host observer, switches both themes in place and disconnects on unmount", async () => {
    const root = document.documentElement;
    root.style.setProperty("--foreground", "navy");
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
    const slot = render(<>
      <Frame artifact={html} cacheKey="a" title="One" />
      <Frame artifact={html} cacheKey="b" title="Two" />
    </>);
    const watchers = observe.mock.calls.flatMap(([target], i) => target === root ? [observe.mock.contexts[i]] : []);
    expect(watchers).toHaveLength(1);
    const frames = Array.from(slot.container.querySelectorAll("iframe"));
    const sources = frames.map(frame => frame.srcdoc);
    const sync = frames.map(frame => vi.spyOn(frame.contentWindow!, "postMessage"));
    expect(sources[0]).toContain("--foreground:navy");
    await act(async () => {
      root.classList.add("dark");
      root.style.setProperty("--foreground", "mintcream");
    });
    for (const send of sync) {
      expect(send).toHaveBeenCalledWith({
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { theme: "dark", styles: { variables: expect.objectContaining({ "--foreground": "mintcream" }) } },
      }, "*");
    }
    expect(Array.from(slot.container.querySelectorAll("iframe")).map(f => f.srcdoc)).toEqual(sources);
    expect(slot.getByTitle("One")).toBe(frames[0]);
    slot.unmount();
    expect(disconnect.mock.contexts).toContain(watchers[0]);
  });

  it("accepts bounded size messages only from this frame and remembers each document separately", () => {
    const view = (inlineHtml: string) => <Frame artifact={{ ...html, inlineHtml }} cacheKey="size" title="Sized" />;
    const slot = render(view("first"));
    const frame = () => slot.getByTitle("Sized") as HTMLIFrameElement;
    function send(height: unknown, source = frame().contentWindow, origin = "null", method = "ui/notifications/size-changed") {
      act(() => {
        window.dispatchEvent(new MessageEvent("message", {
          source, origin, data: { jsonrpc: "2.0", method, params: { height } },
        }));
      });
    }
    send(500, window);
    send(500, frame().contentWindow, "https://other.test");
    send(500, frame().contentWindow, "null", "ui/open-link");
    send("500");
    send(Infinity);
    send(-3);
    expect(frame().style.height).toBe("220px");
    send(480.25);
    expect(frame().style.height).toBe("481px");
    const firstWindow = frame().contentWindow;
    slot.rerender(view("second"));
    send(900, firstWindow);
    expect(frame().style.height).toBe("220px");
    send(1_000_000);
    expect(frame().style.height).toBe("2400px");
    slot.rerender(view("first"));
    expect(frame().style.height).toBe("481px");
  });

  it("releases off-screen previews without collapsing the scroll position and ignores late observations", () => {
    const disconnect = vi.fn();
    let visibility!: (inView: boolean) => void;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(notify: (entries: Partial<IntersectionObserverEntry>[]) => void) {
        visibility = isIntersecting => notify([{
          isIntersecting, boundingClientRect: new DOMRect(0, 0, 320, 225),
        }]);
      }
      observe() {}
      disconnect = disconnect;
    });
    const slot = render(<Frame cacheKey="offscreen" artifact={html} title="Inline" />);
    expect(slot.getByTitle("Inline")).toBeDefined();
    act(() => visibility(false));
    expect(slot.queryByTitle("Inline")).toBeNull();
    expect(slot.container.querySelector<HTMLElement>(".al-frame")?.style.getPropertyValue("--al-frame-space")).toBe("225px");
    act(() => visibility(true));
    expect(slot.getByTitle("Inline")).toBeDefined();
    slot.unmount();
    expect(disconnect).toHaveBeenCalledOnce();
    act(() => visibility(true));
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
  });

  it("shares four slots across roots, prioritizes Inspect and restores the displaced preview", () => {
    const strip = (showFull: boolean) => <>
      {showFull && <Frame artifact={html} cacheKey="full" title="Full" />}
      {[1, 2, 3, 4, 5].map(i => (
        <Frame key={i} artifact={html} cacheKey={String(i)} title={"Thumb " + i} thumbnail />
      ))}
    </>;
    const mini = render(strip(false));
    expect(document.querySelectorAll("iframe")).toHaveLength(4);
    const idle = mini.container.querySelector(".al-frame-thumb .al-frame-idle");
    expect(idle?.getAttribute("aria-label")).toBe("Thumb 5");
    expect(idle?.textContent).toBe("");
    expect(mini.getByTitle("Thumb 1").tagName).toBe("IFRAME");
    const observer = new MutationObserver(() => {});
    observer.observe(document.body, { childList: true, subtree: true });
    mini.rerender(strip(true));
    const inspect = render(<Frame artifact={remote} cacheKey="inspect" title="Inspect" priority />);
    let count = 4;
    for (const record of observer.takeRecords()) {
      count -= Array.from(record.removedNodes).filter(node => node instanceof HTMLIFrameElement).length;
      count += Array.from(record.addedNodes).filter(node => node instanceof HTMLIFrameElement).length;
      expect(count).toBeLessThanOrEqual(4);
    }
    observer.disconnect();
    expect(count).toBe(4);
    expect(document.querySelectorAll("iframe")).toHaveLength(4);
    expect(mini.container.querySelectorAll("iframe")).toHaveLength(3);
    expect(inspect.container.querySelector("iframe")?.src).toBe(remote.url);
    inspect.unmount();
    expect(mini.container.querySelectorAll("iframe")).toHaveLength(4);
  });

  it("supports inline copy editing via edit-mode, copy-edit, Escape revert, leaf fallback, and copy-reset", () => {
    const page = {
      kind: "html" as const,
      inlineHtml: `
        <h1 data-copy-slot="hero-title" data-copy-label="Hero headline">Ship faster</h1>
        <p>Plain paragraph</p>
        <ul><li><p>Nested paragraph</p></li></ul>
        <a href="https://example.com">Read more</a>
      `,
    };
    const onCopyEdit = vi.fn();
    const onCopyEditError = vi.fn();
    const slot = render(<Frame cacheKey="edit-bridge" artifact={page} title="Editable" editMode
      onCopyEdit={onCopyEdit} onCopyEditError={onCopyEditError} />);
    const frame = slot.getByTitle("Editable") as HTMLIFrameElement;
    const child = frame.contentWindow!;
    const doc = child.document;
    const send = vi.spyOn(child.parent, "postMessage").mockImplementation(() => {});
    doc.open();
    doc.write(frame.srcdoc);
    doc.close();
    doc.dispatchEvent(new Event("DOMContentLoaded"));

    // Enable editMode inside the sandboxed document from parent only.
    child.dispatchEvent(new MessageEvent("message", {
      data: { jsonrpc: "2.0", method: "ui/notifications/edit-mode", params: { enabled: true } },
      source: child.parent,
    }));
    expect(doc.documentElement.dataset.bbEditMode).toBe("true");
    const h1 = doc.querySelector("h1")!;
    const p = doc.querySelectorAll("p")[0]!;
    const li = doc.querySelector("li")!;
    const link = doc.querySelector("a")!;
    expect(p.getAttribute("data-bb-editable")).toBe("true");
    expect(li.getAttribute("data-bb-editable")).toBeNull(); // Has block child <p>, skipped.
    expect(link.getAttribute("data-bb-editable")).toBe("true");

    // Click explicit data-copy-slot, edit text, commit on Enter.
    h1.click();
    expect(h1.getAttribute("contenteditable")).toBe("true");
    h1.textContent = "Ship calmer";
    h1.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(h1.hasAttribute("contenteditable")).toBe(false);
    expect(send).toHaveBeenCalledWith({
      jsonrpc: "2.0",
      method: "ui/notifications/copy-edit",
      params: { slotId: "hero-title", label: "Hero headline", before: "Ship faster", after: "Ship calmer" },
    }, "*");

    // Click again, edit, then press Escape to revert without emitting.
    send.mockClear();
    h1.click();
    h1.textContent = "Discard me";
    h1.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(h1.textContent).toBe("Ship calmer");
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ method: "ui/notifications/copy-edit" }), "*");

    // Re-edit back to original emits before === after so host drops the diff.
    h1.click();
    h1.textContent = "Ship faster";
    h1.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(send).toHaveBeenCalledWith({
      jsonrpc: "2.0",
      method: "ui/notifications/copy-edit",
      params: { slotId: "hero-title", label: "Hero headline", before: "Ship faster", after: "Ship faster" },
    }, "*");

    // Leaf text fallback works on untagged link and prevents navigation.
    send.mockClear();
    const clickEvt = new MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(clickEvt);
    expect(clickEvt.defaultPrevented).toBe(true);
    expect(link.getAttribute("contenteditable")).toBe("true");
    link.textContent = "See docs";
    link.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    expect(send).toHaveBeenCalledWith({
      jsonrpc: "2.0",
      method: "ui/notifications/copy-edit",
      params: { slotId: "a-1", label: "Link", before: "Read more", after: "See docs" },
    }, "*");

    // copy-reset restores edited leaf back to original text.
    child.dispatchEvent(new MessageEvent("message", {
      data: { jsonrpc: "2.0", method: "ui/notifications/copy-reset", params: {} },
      source: child.parent,
    }));
    expect(link.textContent).toBe("Read more");

    // Host listener enforces source === contentWindow && origin === "null".
    const msg = {
      jsonrpc: "2.0",
      method: "ui/notifications/copy-edit",
      params: { slotId: "hero-title", label: "Hero headline", before: "Ship faster", after: "Ship calmer" },
    };
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { source: window, origin: "null", data: msg }));
      window.dispatchEvent(new MessageEvent("message", { source: child, origin: "https://evil.test", data: msg }));
    });
    expect(onCopyEdit).not.toHaveBeenCalled();
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { source: child, origin: "null", data: msg }));
    });
    expect(onCopyEdit).toHaveBeenCalledExactlyOnceWith({
      slotId: "hero-title", label: "Hero headline", before: "Ship faster", after: "Ship calmer",
    });

    // Oversized (>4,000 char) copy edits report a clear error instead of silently dropping.
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        source: child,
        origin: "null",
        data: {
          jsonrpc: "2.0",
          method: "ui/notifications/copy-edit",
          params: { slotId: "hero-title", label: "Hero headline", before: "Ship faster", after: "x".repeat(4001) },
        },
      }));
    });
    expect(onCopyEdit).toHaveBeenCalledTimes(1);
    expect(onCopyEditError).toHaveBeenCalledExactlyOnceWith("Copy edits are limited to 4,000 characters.");
  });

  it("layers #bb-project-theme right after #bb-theme without clobbering dark mode or changing fallback", async () => {
    const none = render(<Frame cacheKey="theme-none" artifact={html} title="NoTheme"
      projectTheme={{ lightCss: "", darkCss: "", customCss: "", source: "none" }} />);
    const plainDoc = new DOMParser().parseFromString((none.getByTitle("NoTheme") as HTMLIFrameElement).srcdoc, "text/html");
    expect(plainDoc.head.querySelector("#bb-project-theme")).toBeNull();
    none.unmount();

    const themed = render(<Frame cacheKey="theme-file" artifact={html} title="Themed"
      projectTheme={{
        lightCss: "--background:#faf8f5;--primary:#2563eb;",
        darkCss: "--background:#111110;--primary:#60a5fa;",
        customCss: ".cta{border-radius:10px}",
        source: "file",
      }} />);
    const frame = themed.getByTitle("Themed") as HTMLIFrameElement;
    const initialSrcDoc = frame.srcdoc;
    const parsed = new DOMParser().parseFromString(initialSrcDoc, "text/html");
    const baseStyle = parsed.head.querySelector("#bb-theme")!;
    const projectStyle = parsed.head.querySelector("#bb-project-theme")!;
    expect(projectStyle).not.toBeNull();
    expect(baseStyle.nextElementSibling).toBe(projectStyle);
    expect(projectStyle.textContent).toContain("html:not(.dark){--background:#faf8f5;--primary:#2563eb;}");
    expect(projectStyle.textContent).toContain("html.dark{--background:#111110;--primary:#60a5fa;}");
    expect(projectStyle.textContent).toContain(".cta{border-radius:10px}");

    // Toggling host dark mode does not regenerate srcDoc.
    await act(async () => { document.documentElement.classList.add("dark"); });
    expect((themed.getByTitle("Themed") as HTMLIFrameElement).srcdoc).toBe(initialSrcDoc);
  });
});
