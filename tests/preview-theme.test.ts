import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createPreviewThemeLoader,
  isSafeRelativeCssPath,
  loadLocalPreviewTheme,
  sanitizeCustomCss,
  sanitizeTokenMap,
} from "../lib/preview-theme";
import plugin from "../server";

describe("per-project preview theme (.bb/preview.json)", () => {
  let sandboxDir: string;
  let projectDir: string;
  let outsideDir: string;

  beforeEach(async () => {
    sandboxDir = await mkdtemp(join(tmpdir(), "bb-preview-theme-"));
    projectDir = join(sandboxDir, "project");
    outsideDir = join(sandboxDir, "outside");
    await mkdir(join(projectDir, ".bb"), { recursive: true });
    await mkdir(join(projectDir, "styles"), { recursive: true });
    await mkdir(outsideDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(sandboxDir, { recursive: true, force: true });
  });

  it("loads valid light/dark tokens and jailed local CSS files, ignoring unknown fields like font_urls", async () => {
    await writeFile(
      join(projectDir, "styles", "brand.css"),
      `.hero { color: var(--primary); background: var(--card); border-radius: var(--radius); }`,
    );
    await writeFile(
      join(projectDir, ".bb", "preview.json"),
      JSON.stringify({
        tokens: {
          light: {
            background: "#faf8f5",
            "--foreground": "#1f1d1a",
            primary: "#2d6a4f",
            radius: "8px",
          },
          dark: {
            background: "#141413",
            foreground: "#f4f1ec",
          },
        },
        cssFiles: ["styles/brand.css"],
        font_urls: ["https://fonts.googleapis.com/css2?family=Inter"],
      }),
    );

    const theme = await loadLocalPreviewTheme("proj_1", projectDir);
    expect(theme.projectId).toBe("proj_1");
    expect(theme.source).toBe("file");
    expect(theme.lightCss).toBe("--background:#faf8f5;--foreground:#1f1d1a;--primary:#2d6a4f;--radius:8px;");
    expect(theme.darkCss).toBe("--background:#141413;--foreground:#f4f1ec;");
    expect(theme.customCss).toContain(".hero { color: var(--primary);");
    expect(theme.customCss).not.toContain("fonts.googleapis.com");
  });

  it("returns source: none when .bb/preview.json is missing or invalid JSON", async () => {
    const missing = await loadLocalPreviewTheme("proj_empty", projectDir);
    expect(missing).toEqual({
      projectId: "proj_empty",
      lightCss: "",
      darkCss: "",
      customCss: "",
      source: "none",
    });

    await writeFile(join(projectDir, ".bb", "preview.json"), "{not-json");
    const malformed = await loadLocalPreviewTheme("proj_bad", projectDir);
    expect(malformed.source).toBe("none");
  });

  it("blocks path traversal, absolute paths, and escaping file/directory symlinks", async () => {
    await writeFile(join(outsideDir, "secret.css"), ".leaked { color: red; }");
    await writeFile(join(projectDir, "styles", "safe.css"), ".safe { color: green; }");
    await symlink(join(outsideDir, "secret.css"), join(projectDir, "styles", "escape-file.css"));
    await symlink(outsideDir, join(projectDir, "styles", "escape-dir"));

    expect(isSafeRelativeCssPath("../outside/secret.css")).toBe(false);
    expect(isSafeRelativeCssPath("styles/../../outside/secret.css")).toBe(false);
    expect(isSafeRelativeCssPath("/etc/passwd")).toBe(false);
    expect(isSafeRelativeCssPath("styles\\brand.css")).toBe(false);
    expect(isSafeRelativeCssPath("styles/a\0.css")).toBe(false);
    expect(isSafeRelativeCssPath("styles/safe.css")).toBe(true);

    await writeFile(
      join(projectDir, ".bb", "preview.json"),
      JSON.stringify({
        cssFiles: [
          "../outside/secret.css",
          "/etc/passwd",
          "styles/escape-file.css",
          "styles/escape-dir/secret.css",
          "styles/safe.css",
        ],
      }),
    );

    const theme = await loadLocalPreviewTheme("proj_jail", projectDir);
    expect(theme.source).toBe("file");
    expect(theme.customCss).toContain(".safe");
    expect(theme.customCss).not.toContain(".leaked");
    expect(theme.customCss).not.toContain("root:");
  });

  it("rejects symlinked .bb/preview.json via O_NOFOLLOW", async () => {
    await writeFile(
      join(outsideDir, "preview.json"),
      JSON.stringify({ tokens: { light: { primary: "#ff0000" } } }),
    );
    await symlink(join(outsideDir, "preview.json"), join(projectDir, ".bb", "preview.json"));

    const theme = await loadLocalPreviewTheme("proj_sym", projectDir);
    expect(theme.source).toBe("none");
    expect(theme.lightCss).toBe("");
  });

  it("sanitizes unsafe token keys/values and strips </style, @import, external URLs, and expression()", () => {
    const tokenCss = sanitizeTokenMap({
      good_key: "#123456",
      "--also-good": "12px",
      "bad key!": "#000",
      "bad:key": "#000",
      injectBreak: "red; } body { display:none }",
      externalUrl: "url(https://evil.example/a.png)",
      protocolRel: "url(//evil.example/a.png)",
      importVal: "@import url('https://evil.example/a.css')",
      exprVal: "expression(alert(1))",
      styleBreak: "red</style><script>alert(1)</script>",
      escapedUrl: "\\75rl(https://evil.example/a.png)",
    });

    expect(tokenCss).toContain("--good_key:#123456;");
    expect(tokenCss).toContain("--also-good:12px;");
    expect(tokenCss).not.toContain("bad key");
    expect(tokenCss).not.toContain("bad:key");
    expect(tokenCss).not.toContain("evil.example");
    expect(tokenCss).not.toContain("@import");
    expect(tokenCss).not.toContain("expression");
    expect(tokenCss).not.toContain("</style");
    // ;{}<> stripped from injectBreak -> safe single declaration without breaking CSS rule
    expect(tokenCss).not.toContain("}");
    expect(tokenCss).not.toContain("{");

    const rawCss = `
      @import url("https://fonts.googleapis.com/css2?family=Inter");
      @IMPORT "http://evil.example/a;b.css";
      @import"https://evil.example/compact-double.css";
      @import'https://evil.example/compact-single.css';
      @import/**/url("https://evil.example/comment-fused.css");
      @import"https://evil.example/media.css" screen and (min-width: 1px);
      @\\69 mport url("https://evil.example/escaped.css");
      .card {
        background: url("https://evil.example/bg.png");
        border-image: url(//evil.example/border.png);
        mask-image: \\75rl(http://evil.example/mask.png);
        content: "ok";
        width: expression(alert(1));
        color: var(--foreground);
      }
      /* hidden */</st/**/yle><script>alert(1)</script>
      .icon { background: url("data:image/png;base64,AAAA"); }
    `;
    const clean = sanitizeCustomCss(rawCss);
    expect(clean).not.toMatch(/@import/i);
    expect(clean).not.toMatch(/https?:\/\//i);
    expect(clean).not.toContain("//evil.example");
    expect(clean).not.toMatch(/<\/style/i);
    expect(clean).not.toMatch(/expression\s*\(/i);
    expect(clean).toContain("color: var(--foreground);");
    expect(clean).toContain('url("data:image/png;base64,AAAA")');
  });

  it("caches with a 60s TTL, invalidates on syncNow, and supports remote hosts via files.read", async () => {
    let clock = 10_000;
    const { bb, harness } = createFakePluginHost({
      pluginId: "agent-loop",
      sdk: {
        system: { config: async () => ({ primaryHostId: "host-local" }) as never },
        projects: {
          get: async ({ projectId }) =>
            projectId === "proj_local"
              ? ({ id: projectId, name: "Local", sources: [{ isDefault: true, hostId: "host-local", path: projectDir }] } as never)
              : ({ id: projectId, name: "Remote", sources: [{ isDefault: true, hostId: "host-remote", path: "/srv/app" }] } as never),
        },
        files: {
          read: async ({ path }) => {
            if (path === "/srv/app/.bb/preview.json") {
              const content = JSON.stringify({
                tokens: { light: { primary: "#0f766e" } },
                cssFiles: ["../escape.css", "theme.css"],
              });
              return { content, contentEncoding: "utf8", sizeBytes: content.length, path } as never;
            }
            if (path === "/srv/app/theme.css") {
              const content = ".remote { background: url(https://cdn.invalid/x.png); color: var(--primary); }";
              return { content, contentEncoding: "utf8", sizeBytes: content.length, path } as never;
            }
            throw new Error("ENOENT");
          },
        },
      },
    });
    try {
      await writeFile(
        join(projectDir, ".bb", "preview.json"),
        JSON.stringify({ tokens: { light: { primary: "#111111" } } }),
      );

      const loader = createPreviewThemeLoader(bb, { now: () => clock });
      const first = await loader.getProjectPreviewTheme("proj_local");
      expect(first).toMatchObject({ source: "file", lightCss: "--primary:#111111;" });

      // Update file on disk; still cached within 60s TTL
      await writeFile(
        join(projectDir, ".bb", "preview.json"),
        JSON.stringify({ tokens: { light: { primary: "#222222" } } }),
      );
      clock += 30_000;
      expect((await loader.getProjectPreviewTheme("proj_local")).lightCss).toBe("--primary:#111111;");

      // Explicit invalidate reloads immediately
      loader.invalidate("proj_local");
      expect((await loader.getProjectPreviewTheme("proj_local")).lightCss).toBe("--primary:#222222;");

      // TTL expiry reloads cleanly
      await writeFile(
        join(projectDir, ".bb", "preview.json"),
        JSON.stringify({ tokens: { light: { primary: "#333333" } } }),
      );
      clock += 60_001;
      expect((await loader.getProjectPreviewTheme("proj_local")).lightCss).toBe("--primary:#333333;");

      // Remote host uses bb.sdk.files.read with jail + sanitizer
      const remote = await loader.getProjectPreviewTheme("proj_remote");
      expect(remote).toMatchObject({
        projectId: "proj_remote",
        source: "file",
        lightCss: "--primary:#0f766e;",
      });
      expect(remote.customCss).toContain("color: var(--primary);");
      expect(remote.customCss).not.toContain("cdn.invalid");
      // ../escape.css must never be requested from files.read
      expect(harness.sdk.callsTo("files.read").map(([arg]) => (arg as { path: string }).path)).toEqual([
        "/srv/app/.bb/preview.json",
        "/srv/app/theme.css",
      ]);
    } finally {
      await harness.dispose();
    }
  });

  it("wires getProjectPreviewTheme RPC and invalidates on syncNow", async () => {
    await writeFile(
      join(projectDir, ".bb", "preview.json"),
      JSON.stringify({ tokens: { light: { primary: "#2563eb" } } }),
    );
    const { bb, harness } = createFakePluginHost({
      pluginId: "agent-loop",
      sdk: {
        subscribe: () => () => {},
        system: { config: async () => ({ primaryHostId: "host-local" }) as never },
        projects: {
          get: async ({ projectId }) => ({
            id: projectId,
            name: "Demo",
            sources: [{ isDefault: true, hostId: "host-local", path: projectDir }],
          }) as never,
        },
        threads: { list: async () => [], interactions: { list: async () => [] } },
      },
    });
    try {
      plugin(bb);
      const theme1 = await harness.callRpc("getProjectPreviewTheme", { projectId: "proj_rpc" });
      expect(theme1).toMatchObject({ projectId: "proj_rpc", source: "file", lightCss: "--primary:#2563eb;" });

      await writeFile(
        join(projectDir, ".bb", "preview.json"),
        JSON.stringify({ tokens: { light: { primary: "#dc2626" } } }),
      );
      await harness.callRpc("syncNow", { projectId: "proj_rpc" });
      const theme2 = await harness.callRpc("getProjectPreviewTheme", { projectId: "proj_rpc" });
      expect(theme2).toMatchObject({ projectId: "proj_rpc", source: "file", lightCss: "--primary:#dc2626;" });
    } finally {
      await harness.dispose();
    }
  });
});
