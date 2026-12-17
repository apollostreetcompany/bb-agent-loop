import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, posix, resolve, sep, win32 } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { ProjectPreviewTheme } from "./contract";

const TTL_MS = 60_000;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_CSS_FILES = 8;
const MAX_TOTAL_CSS_BYTES = 512 * 1024;
const TOKEN_KEY = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_TOKEN_VALUE_LEN = 256;

const previewConfigSchema = z.object({
  tokens: z.object({
    light: z.record(z.string(), z.string()).optional(),
    dark: z.record(z.string(), z.string()).optional(),
  }).optional(),
  cssFiles: z.array(z.string()).optional(),
});

function emptyTheme(projectId: string): ProjectPreviewTheme {
  return { projectId, lightCss: "", darkCss: "", customCss: "", source: "none" };
}

function decodeCssEscapes(value: string): string {
  return value
    .replace(/\\([0-9a-f]{1,6})\s?/gi, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/\\([^\n\r\f])/g, "$1");
}

function isDangerousUrl(raw: string): boolean {
  const inner = raw.trim().replace(/^["']|["']$/g, "").trim();
  const decoded = decodeCssEscapes(inner).replace(/[\u0000-\u0020]+/g, "");
  return /^(?:https?:|\/\/|javascript:|vbscript:|file:|ftp:)/i.test(decoded);
}

export function sanitizeTokenMap(tokens?: Record<string, string>): string {
  if (!tokens) return "";
  const parts: string[] = [];
  for (const [rawKey, rawValue] of Object.entries(tokens)) {
    const key = rawKey.startsWith("--") ? rawKey.slice(2) : rawKey;
    if (!TOKEN_KEY.test(key)) continue;
    if (typeof rawValue !== "string") continue;
    if (/[\\]|\/\*|\*\/|<\/\s*style/i.test(rawValue)) continue;
    const stripped = rawValue
      .replace(/[\u0000-\u001f\u007f;{}<>]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!stripped || stripped.length > MAX_TOKEN_VALUE_LEN) continue;
    if (/(?:@import|expression\s*\(|javascript\s*:|vbscript\s*:|behavior\s*:|-moz-binding|<\/\s*style)/i.test(stripped)) {
      continue;
    }
    let unsafeUrl = false;
    for (const match of stripped.matchAll(/url\s*\(([^)]*)\)/gi)) {
      if (isDangerousUrl(match[1])) {
        unsafeUrl = true;
        break;
      }
    }
    if (unsafeUrl) continue;
    parts.push(`--${key}:${stripped};`);
  }
  return parts.join("");
}

export function sanitizeCustomCss(raw: string): string {
  // Replace CSS comments with a space so comments cannot split or fuse blocked tokens.
  let css = raw.replace(/\u0000/g, "").replace(/\/\*[\s\S]*?\*\//g, " ");
  for (let pass = 0; pass < 4; pass++) {
    const before = css;
    // Never allow breaking out of <style id="bb-project-theme">.
    css = css.replace(/<\/\s*style[^>]*>?/gi, "");
    // Strip @import (including compact quoted @import"..."/@import'...' and backslash-escaped forms).
    css = css.replace(
      /@((?:\\[0-9a-f]{1,6}\s?|\\[^\n\r\f]|[^\s;{}()"'])+)\s*(?:[^;{}'"]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')*(?:;|(?=\})|$)/gim,
      (full, ident: string) => (decodeCssEscapes(ident).toLowerCase() === "import" ? "" : full),
    );
    // Strip external or script url(...) references (including CSS-escaped url() forms).
    css = css.replace(
      /(?:u|\\0*75\s?)(?:r|\\0*72\s?)(?:l|\\0*6c\s?)\s*\(\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^)]*)\s*\)/gi,
      (match) => {
        const openIdx = match.indexOf("(");
        const inner = match.slice(openIdx + 1, -1);
        return isDangerousUrl(inner) ? "none" : match;
      },
    );
    // Strip external URLs inside image-set(...).
    css = css.replace(/image-set\s*\(([^)]*)\)/gi, (full, args: string) => {
      const cleaned = args.replace(/(["'])(?:(?!\1)[^\\]|\\.)*\1/g, (quoted) =>
        isDangerousUrl(quoted) ? '""' : quoted,
      );
      return `image-set(${cleaned})`;
    });
    // Strip legacy IE/Mozilla active CSS hooks.
    css = css.replace(/\bexpression\s*\([^)]*\)/gi, "none");
    css = css.replace(/\b(?:behavior|-moz-binding)\s*:[^;{}]*(?:;|$)/gi, "");
    if (css === before) break;
  }
  return css.trim();
}

export function isSafeRelativeCssPath(entry: string): boolean {
  if (!entry || entry.length > 512) return false;
  if (/[\u0000-\u001f\u007f\\]/.test(entry)) return false;
  if (isAbsolute(entry) || posix.isAbsolute(entry) || win32.isAbsolute(entry)) return false;
  const segments = entry.split("/");
  if (segments.some(seg => seg === "..")) return false;
  const normalized = posix.normalize(entry);
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
    return false;
  }
  return true;
}

function isInsideRoot(rootReal: string, target: string): boolean {
  const prefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  return target.startsWith(prefix) && target.length > prefix.length;
}

async function readLocalRegularFile(filePath: string): Promise<string | undefined> {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return undefined;
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

export async function loadLocalPreviewTheme(projectId: string, projectRoot: string): Promise<ProjectPreviewTheme> {
  if (!isAbsolute(projectRoot)) return emptyTheme(projectId);
  let rootReal: string;
  try {
    rootReal = await realpath(projectRoot);
  } catch {
    return emptyTheme(projectId);
  }

  let rawConfig: string | undefined;
  try {
    const bbDir = join(rootReal, ".bb");
    if (!(await lstat(bbDir)).isDirectory()) return emptyTheme(projectId);
    rawConfig = await readLocalRegularFile(join(bbDir, "preview.json"));
  } catch {
    return emptyTheme(projectId);
  }
  if (!rawConfig) return emptyTheme(projectId);

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawConfig);
  } catch {
    return emptyTheme(projectId);
  }
  const parsed = previewConfigSchema.safeParse(parsedJson);
  if (!parsed.success) return emptyTheme(projectId);

  const lightCss = sanitizeTokenMap(parsed.data.tokens?.light);
  const darkCss = sanitizeTokenMap(parsed.data.tokens?.dark);

  const cssChunks: string[] = [];
  let totalCssBytes = 0;
  for (const entry of (parsed.data.cssFiles ?? []).slice(0, MAX_CSS_FILES)) {
    if (!isSafeRelativeCssPath(entry)) continue;
    const candidate = resolve(rootReal, entry);
    if (!isInsideRoot(rootReal, candidate)) continue;
    let candidateReal: string;
    try {
      candidateReal = await realpath(candidate);
    } catch {
      continue;
    }
    if (!isInsideRoot(rootReal, candidateReal)) continue;
    let rawCss: string | undefined;
    try {
      rawCss = await readLocalRegularFile(candidateReal);
    } catch {
      continue;
    }
    if (!rawCss) continue;
    const sanitized = sanitizeCustomCss(rawCss);
    if (!sanitized) continue;
    const chunkBytes = Buffer.byteLength(sanitized, "utf8");
    if (totalCssBytes + chunkBytes > MAX_TOTAL_CSS_BYTES) break;
    totalCssBytes += chunkBytes;
    cssChunks.push(sanitized);
  }

  const customCss = cssChunks.join("\n");
  const hasContent = Boolean(lightCss || darkCss || customCss);
  return {
    projectId,
    lightCss,
    darkCss,
    customCss,
    source: hasContent ? "file" : "none",
  };
}

async function readRemoteUtf8(bb: BbPluginApi, hostId: string, filePath: string): Promise<string | undefined> {
  try {
    const file = await bb.sdk.files.read({ hostId, path: filePath });
    if (file.sizeBytes > MAX_FILE_BYTES) return undefined;
    const text = file.contentEncoding === "base64"
      ? Buffer.from(file.content, "base64").toString("utf8")
      : file.content;
    if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) return undefined;
    return text;
  } catch {
    return undefined;
  }
}

async function loadRemotePreviewTheme(
  bb: BbPluginApi,
  projectId: string,
  hostId: string,
  projectRoot: string,
): Promise<ProjectPreviewTheme> {
  if (!posix.isAbsolute(projectRoot)) return emptyTheme(projectId);
  const rootNorm = posix.normalize(projectRoot).replace(/\/+$/, "") || "/";
  const rootPrefix = rootNorm === "/" ? "/" : rootNorm + "/";

  const rawConfig = await readRemoteUtf8(bb, hostId, posix.join(rootNorm, ".bb", "preview.json"));
  if (!rawConfig) return emptyTheme(projectId);

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawConfig);
  } catch {
    return emptyTheme(projectId);
  }
  const parsed = previewConfigSchema.safeParse(parsedJson);
  if (!parsed.success) return emptyTheme(projectId);

  const lightCss = sanitizeTokenMap(parsed.data.tokens?.light);
  const darkCss = sanitizeTokenMap(parsed.data.tokens?.dark);

  const cssChunks: string[] = [];
  let totalCssBytes = 0;
  for (const entry of (parsed.data.cssFiles ?? []).slice(0, MAX_CSS_FILES)) {
    if (!isSafeRelativeCssPath(entry)) continue;
    const resolvedPath = posix.resolve(rootNorm, entry);
    if (!resolvedPath.startsWith(rootPrefix) || resolvedPath.length <= rootPrefix.length) continue;
    const rawCss = await readRemoteUtf8(bb, hostId, resolvedPath);
    if (!rawCss) continue;
    const sanitized = sanitizeCustomCss(rawCss);
    if (!sanitized) continue;
    const chunkBytes = Buffer.byteLength(sanitized, "utf8");
    if (totalCssBytes + chunkBytes > MAX_TOTAL_CSS_BYTES) break;
    totalCssBytes += chunkBytes;
    cssChunks.push(sanitized);
  }

  const customCss = cssChunks.join("\n");
  const hasContent = Boolean(lightCss || darkCss || customCss);
  return {
    projectId,
    lightCss,
    darkCss,
    customCss,
    source: hasContent ? "file" : "none",
  };
}

export function createPreviewThemeLoader(bb: BbPluginApi, options: { now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  const cache = new Map<string, { at: number; theme: ProjectPreviewTheme }>();

  async function getProjectPreviewTheme(projectId: string): Promise<ProjectPreviewTheme> {
    const at = now();
    const cached = cache.get(projectId);
    if (cached && at >= cached.at && at < cached.at + TTL_MS) {
      return cached.theme;
    }

    let theme = emptyTheme(projectId);
    try {
      const [project, primaryHostId] = await Promise.all([
        bb.sdk.projects.get({ projectId }).catch(() => null),
        bb.sdk.system.config().then(c => c.primaryHostId, () => null),
      ]);
      const source = project?.sources?.find(s => s.isDefault) ?? project?.sources?.[0];
      if (source?.path) {
        if (!primaryHostId || (source.hostId && source.hostId !== primaryHostId)) {
          if (source.hostId) {
            theme = await loadRemotePreviewTheme(bb, projectId, source.hostId, source.path);
          }
        } else {
          theme = await loadLocalPreviewTheme(projectId, source.path);
        }
      }
    } catch {
      theme = emptyTheme(projectId);
    }

    cache.set(projectId, { at, theme });
    return theme;
  }

  function invalidate(projectId?: string | null) {
    if (projectId) cache.delete(projectId);
    else cache.clear();
  }

  return { getProjectPreviewTheme, invalidate };
}
