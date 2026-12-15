import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const css = readFileSync(join(root, "app.css"), "utf8");
const company = readFileSync(join(root, "components/company/company.css"), "utf8");

// Read the declarations of the exact selectors we own. Later declarations win.
function declarations(source: string, selector: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [, selectors, body] of source.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
    if (!selectors.split(",").some(part => part.trim() === selector)) continue;
    for (const [, key, value] of body.matchAll(/(?:^|;)\s*([\w-]+)\s*:\s*([^;]+)/g)) {
      values[key] = value.trim();
    }
  }
  return values;
}

const light = declarations(css, "[data-al-root]");
const dark = declarations(css, ".dark [data-al-root]");
const sdk = experimental_scanPublicSdkOnly(root, {
  // Exact public third-party specifiers only. The SDK checks relative paths,
  // dynamic imports and its own public entry points independently.
  allow: [
    /^(?:react|react-dom|sonner|clsx|tailwind-merge|class-variance-authority|vaul)$/,
    /^@radix-ui\/react-(?:alert-dialog|checkbox|context-menu|dialog|dropdown-menu|hover-card|menubar|navigation-menu|popover|select|slot|tooltip)$/,
    /^(?:better-sqlite3|cron-parser|hono|@pierre\/diffs|@testing-library\/react|vitest\/config)$/,
  ],
});

describe("BB plugin boundaries", () => {
  it("imports only public APIs and paths inside the package", () => {
    expect(sdk.files).toContain("app.tsx");
    expect(sdk.privateDependencies).toEqual([]);
    expect(sdk.violations).toEqual([]);
  });

  it("uses host or scoped theme tokens, including in vendored components", () => {
    const classes = /\b(?:bg|text|border(?:-[xytrblse])?)-\[#[\da-f]{3,8}\]/gi;
    const files = sdk.files.filter(file => file === "app.tsx" || /^components\/.*\.tsx$/.test(file));
    expect(files).toContain("components/ui/button.tsx");
    const violations = files.flatMap(file => {
      const source = readFileSync(join(root, file), "utf8");
      return Array.from(source.matchAll(classes), match => ({ file, className: match[0] }));
    });
    expect(violations).toEqual([]);
  });

  it("keeps the measured surfaces and their dark overrides local to Agent Loop", () => {
    expect(css).not.toMatch(/:root\b/);
    const tokens = {
      surface: "#FEFEFE", rail: "#FAFAF8", canvas: "#E8E7EA", tile: "#F5F5F6",
      stage: "#F5F1EC", "selected-bg": "#D7EEEB", "expired-bg": "#FFF4E5",
    };
    for (const [token, value] of Object.entries(tokens)) {
      const key = `--al-${token}`;
      expect(light[key]?.toUpperCase(), key).toBe(value);
      expect(dark[key], key).toBeTruthy();
      expect(dark[key].toUpperCase(), key).not.toBe(value);
    }
  });

  it.each(["next", "behind", "blocked"])("pairs the %s pill colors in both themes", status => {
    const selector = `[data-al-root] .al-company-tile-head [data-status="${status}"]`;
    const rule = declarations(company, selector);
    const prefix = `--al-pill-${status}`;
    expect(rule.background ?? rule["background-color"]).toBe(`var(${prefix}-bg)`);
    expect(rule.color).toBe(`var(${prefix}-fg)`);
    for (const key of [`${prefix}-bg`, `${prefix}-fg`]) {
      expect(light[key], key).toBeTruthy();
      expect(dark[key], key).toBeTruthy();
      expect(dark[key], key).not.toBe(light[key]);
    }
  });
});

describe("Loop and Inspect layout", () => {
  const rules = (path: string) => {
    const source = readFileSync(join(root, "components", path), "utf8");
    return (selector: string) => declarations(source, "[data-al-root] " + selector);
  };
  const card = rules("loop/card.css");
  const inspect = rules("visual/inspect.css");

  it("caps the natural stage height and keeps the footer below the scroll area", () => {
    expect(card(".al-stage")).toMatchObject({ height: "auto", "max-height": "clamp(150px, 27dvh, 260px)" });
    expect(card('.al-stage[data-kind="html"] > .al-frame').height).toBe("auto");
    expect(card(".al-stage > .al-frame > iframe").height).toBeUndefined();
    expect(card(".al-card-scroll")).toMatchObject({ "padding-bottom": "16px", overflow: "auto" });
    expect(card(".al-actions").flex).toBe("none");
    expect(card(".al-option-note").overflow).toBeUndefined();
    expect(rules("loop/queue.css")(".al-pop-card .al-stage").height).toBeUndefined();
  });

  it("reserves a caption below each 600px preview and keeps the badge in normal flow", () => {
    expect(rules("visual/frame.css")(".al-frame-thumb > iframe").width).toBe("600px");
    expect(card(".al-choice")).toMatchObject({ display: "flex", "flex-direction": "column" });
    expect(card(".al-option-caption")).toMatchObject({ display: "flex", "justify-content": "space-between" });
    expect(card(".al-pick").position).not.toBe("absolute");
    expect(card(".al-rec").position).toBeUndefined();
    expect(card(".al-chosen").position).toBeUndefined();
  });

  it("shrinks only the note field next to the reversal button", () => {
    expect(card(".al-actions.al-floating")).toMatchObject({ "flex-wrap": "nowrap", "border-radius": "16px" });
    expect(card(".al-actions.al-floating .al-field")).toMatchObject({ "min-width": "0", flex: "1" });
    expect(card('.al-actions.al-floating button[type="submit"]')).toMatchObject({ flex: "none", "white-space": "nowrap" });
  });

  it("centers the full-screen plane on both axes and anchors the collapsed dock to the right", () => {
    expect(inspect('.al-inspect[data-full="true"] .al-viewport-scroll')).toMatchObject({ display: "grid", "place-items": "center" });
    expect(inspect('.al-inspect[data-full="true"] .al-plane')["box-shadow"]).toBe("var(--al-shadow)");
    const queue = readFileSync(join(root, "components/loop/queue.css"), "utf8");
    expect(declarations(queue, '[data-al-root].al-overlay[data-minimized="true"]'))
      .toMatchObject({ left: "auto", right: "16px", translate: "none" });
  });
});

const { copyFiles, scanSource } = createRequire(import.meta.url)("../scripts/check-copy-slop.mjs") as {
  copyFiles: () => string[];
  scanSource: (file: string, source: string) => Array<{ file: string; line: number; rule: string }>;
};

describe("copy check", () => {
  it("rejects banned classes, tracked labels, tiny uppercase text and heading decorations", () => {
    for (const fragment of [
      ".eyebrow", ".kicker", ".supertitle", ".section-tag", ".promo-pill",
      ".label { text-transform: uppercase }",
      ".label { @apply uppercase tracking-widest; }",
      "uppercase tracking-wider",
      '<span className="tracking-wider uppercase">Budget</span>',
      '<small className={cn("uppercase", "text-[10px]")}>News</small>',
      '<div style={{ textTransform: "uppercase" }}>Promo</div>',
      '<label style={{ letterSpacing: ".1em" }}>Project</label>\n<h4>Title</h4>',
      "<p>ALL CAPS</p><h2>Title</h2>",
      "<p><strong>ALL CAPS</strong></p> {/* label */} <h3>Title</h3>",
      '<span className="rounded-full">New</span><h1>Title</h1>',
      '<kbd className="text-[11px] uppercase">F</kbd>',
    ]) {
      expect(scanSource("app.tsx", fragment), fragment).not.toHaveLength(0);
    }
  });

  it("identifies the file and line for wording that must not ship", () => {
    for (const phrase of [
      "3 minutes read", "Reading time:", "Review <b>and</b> manage", "Centralized hub",
      "Monitor the health of", "Are you sure?", "Confirm selection", "cannot be undone",
      "AI-generated suggestions", "review carefully", "always verify", "Privacy-first",
      "human oversight", "no ad trackers", "disclaimer", "AI-powered", "supercharge",
      "intelligent routing", "ever-evolving", "it is not speed, it is quality",
      "harness the power", "our words get thin", "a way that becomes strangely loud",
      "story points", "sprint velocity", "gantt", "kanban", "task completion",
      "backlog", "SLA breach", "ticket queue", "Foo · Bar", "Speed &middot; precision",
      "<span>Healthy</span>", 'const badge = "Synced"', "<Badge>On track</Badge>",
      '<span aria-label="Review carefully">Step</span>',
    ]) {
      expect(scanSource("sample.md", "Title\n" + phrase), phrase).toContainEqual(
        expect.objectContaining({ file: "sample.md", line: 2 }),
      );
    }
  });

  it("requires a standalone uppercase choice key or number in decision and reversal receipts", () => {
    for (const text of [
      "Decided · Built for speed", "Reversal sent to editor · Built for speed",
      "Decided · a", "Reversal sent to editor · switching to a", "Reversal sent to editor · switching to Bold",
      "Reversal sent to editor · back at work",
    ]) {
      expect(scanSource("app.tsx", text), text).toMatchObject([{ rule: "dot-tagline" }]);
    }
    for (const text of [
      "Decided · B", "Decided · ${key}", "Reversal sent to editor · switching to B",
      "Reversal sent to ${agent} · switching to ${key}",
    ]) {
      expect(scanSource("app.tsx", text), text).toEqual([]);
    }
  });

  it("allows only the functional separators, keycaps and weekdays", () => {
    const allowed = [
      "✓ Sent to cover-design · back at work", "✓ Reversal sent to cover-design · switching to B",
      "Waiting on you · #118 · ~1 min", "Waiting on you · #${d.shortNum} · ~${d.estimatedMinutes} min",
      "<strong>Sent to {name}</strong> · back at work", "Expired · Agent chose B",
      "Expired · Chose A", "Decided · A", "Loop · 3", "#4 · ~2 min", "On track",
      "Next", "Behind", "Blocked", "drag.velocityY", "automationsHealthy",
      ...["A", "B", "C", "D", "E", "MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"]
        .map(text => `<span className="uppercase text-[11px] tracking-wide">${text}</span>`),
    ];
    expect(scanSource("app.tsx", allowed.join("\n"))).toEqual([]);
    expect(scanSource("app.tsx", "Loop · 3 · Forever")).toHaveLength(1);
  });

  it("reports a clean source tree as machine-readable JSON", () => {
    const run = spawnSync(process.execPath, ["scripts/check-copy-slop.mjs", "--json"], {
      cwd: root, encoding: "utf8",
    });
    expect(run.status, run.stderr || run.stdout).toBe(0);
    const report = JSON.parse(run.stdout);
    const files = copyFiles();
    expect(files).toEqual(expect.arrayContaining([
      "app.tsx", "app.css", "lib/agent-tools.ts", "lib/delivery.ts", "lib/contract.ts",
      "package.json", "README.md", "PLUGIN_OVERVIEW.md", "CONTRIBUTING.md",
    ]));
    expect(report.files).toBe(files.length);
    expect(report).toMatchObject({ count: 0, hits: [] });
  });
});
