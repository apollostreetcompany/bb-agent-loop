import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, open, rename, statfs, unlink, writeFile } from "node:fs/promises";
import { dirname, join, posix, win32 } from "node:path";
import { Readable } from "node:stream";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

const execFileAsync = promisify(execFile);
import type Database from "better-sqlite3";
import { z } from "zod";
import { visualArtifactSchema, visualCardItemSchema, type VisualArtifact } from "./contract";

export class ArtifactInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArtifactInputError";
  }
}

const KNOWN_ROOTS = "(?:Users|home|var|tmp|private|etc|opt|srv|Volumes|Library|System|root|proc|dev|mnt|media|usr|bin|sbin)";
const WORD = "\\p{L}\\p{N}\\p{M}";
const APOS = "['\\u2019]";
const EMBED_APOS = `(?<=[${WORD}])'(?=[${WORD}%\\/])`;
const PAREN_CHUNK = `\\((?:[^()/\\\\\\r\\n"'` + "`" + `<>\\]\\uE000\\uE001]|(?<=[${WORD}])'(?=[${WORD}\\s%])){1,40}\\)`;
const BRACKET_CHUNK = `\\[(?:[^\\[\\]/\\\\\\r\\n"'` + "`" + `<>\\uE000\\uE001]|(?<=[${WORD}])'(?=[${WORD}\\s%])){1,40}\\]`;
const BRACE_CHUNK = `\\{(?:[^{}/\\\\\\r\\n"'` + "`" + `<>\\uE000\\uE001]|(?<=[${WORD}])'(?=[${WORD}\\s%])){1,40}\\}`;
const GROUP_CHUNK = `(?:${PAREN_CHUNK}|${BRACKET_CHUNK}|${BRACE_CHUNK})`;
const URL_EMBED_APOS = `(?<=[^\\s"'` + "`" + `<>\\]()\\[{}])'(?=[^\\s"'` + "`" + `<>\\]()\\[{}])`;
const URL_PATH_ATOM = `(?:[^\\s"'` + "`" + `<>\\]()\\[{}]|${GROUP_CHUNK}|${URL_EMBED_APOS})`;
const SAFE_URL_OR_ROUTE = new RegExp(
  `(?:https?:\\/\\/${URL_PATH_ATOM}+|(?<=^|[\\s(\\["'` + "`" + `=,{])\\/(?:api\\/v1\\/plugins|plugins)\\/${URL_PATH_ATOM}+)`,
  "giu",
);
const URL_EMBEDDED_LOCAL_PATH = new RegExp(
  `(?:(?:\\/|%2f)@fs(?:\\/|%2f)|(?:\\/|%2f)${KNOWN_ROOTS}(?:\\/|%2f)|(?:\\/|%2f|=)[A-Za-z](?::|%3a)(?:\\/|\\\\|%2f|%5c)|file(?::|%3a)(?:\\/|%2f){2})`,
  "i",
);
const SEG_CHAR = `[${WORD}_~#@$%=+&+,;!-]`;
const SEG_START = `[${WORD}_#@$%=+&+-]`;
const SHELL_ESC = `\\\\[\\s()\\[\\]{}'"\\u0026;,!#$@~]`;
const CLAUSE_AFTER_COMMA = "(?:then|and|or|but|so|before|after|while|when|where|see|open|check|use|please|review|update|keep|send|compare|replace|try|make|fix|also|just|still|next|now|instead|otherwise|plus|except|without|with|from|for|to|in|on|at|if|unless|because|since|until|not|no)\\b";
const EXT = "\\.[A-Za-z][A-Za-z0-9]{0,9}(?![A-Za-z0-9_/-])";
function buildPathRules(allowShellEsc: boolean) {
  const sep = allowShellEsc ? "\\/" : "[\\\\/]";
  const esc = allowShellEsc ? `|${SHELL_ESC}` : "";
  const segAtom = `(?:${SEG_CHAR}${esc}|\\.(?![A-Za-z])|(?<=[${WORD}])${APOS}(?=[${WORD}\\s\\\\/.]))`;
  const simpleDir = `(?:${GROUP_CHUNK}|[${WORD}._~#@$%=+&+,;!-]${esc})(?:${GROUP_CHUNK}|[${WORD}._~#@$%=+&+,;!-]${esc}|(?<=[${WORD}])${APOS}(?=[${WORD}\\\\/]))*${sep}`;
  const relStartDir = `(?:${GROUP_CHUNK}|[${WORD}._~#@$%=+&+-])(?:${GROUP_CHUNK}|[${WORD}._~#@$%=+&+,;!-]${esc}|(?<=[${WORD}])${APOS}(?=[${WORD}\\\\/]))*${sep}`;
  const pathWord = `(?:${GROUP_CHUNK}|${SEG_START}${esc})(?:${GROUP_CHUNK}|${segAtom})*`;
  const spacedDir = `(?:${simpleDir}|${pathWord}(?: ${pathWord}){1,6}${sep})`;
  // Fail-closed tail for unquoted extensionless, non-slash-terminated local paths: stops at clause punctuation, sentence-ending ./:, EOL, or shielded routes.
  const clauseAtom = `(?:${GROUP_CHUNK}${esc}|[^\\s/\\\\"'` + "`" + `<>\\]()\\[{}.,;:!?\\uE000\\uE001]|[.:](?=[^\\s,;!?\\])<>"'` + "`" + `\\uE000\\uE001])|(?<=[${WORD}])${APOS}(?=[${WORD}\\s\\\\/]))`;
  const clauseSeg = `${clauseAtom}+`;
  const clauseToken = `${clauseSeg}(?:${sep}${clauseSeg})*${sep}?`;
  const failClosedSeg = `${clauseToken}(?: +${clauseToken})*`;
  const singleFileExt = `(?:${GROUP_CHUNK}${esc}|[^\\s/\\\\"'` + "`" + `<>\\]()\\[{}.,\\uE000\\uE001]|\\.(?=[^\\s/\\\\"'` + "`" + `<>\\]()\\[{}.,\\uE000\\uE001])|(?<=[${WORD}])${APOS}(?=[${WORD}.]))+${EXT}`;
  const commaInFile = `,(?!\\s*(?:${CLAUSE_AFTER_COMMA}|~\\/|\\.\\.?\\/|\\/|\\uE000))`;
  const fileAtom = `(?:${GROUP_CHUNK}${esc}|[^\\s/\\\\"'` + "`" + `<>\\]()\\[{},\\uE000\\uE001]|${commaInFile}|(?<=[${WORD}])${APOS}(?=[${WORD}\\s.])| )`;
  const spacedFileExt = `(?:${GROUP_CHUNK}|${SEG_START}${esc})${fileAtom}{0,120}${EXT}`;
  const relSpacedFileExt = `(?:${GROUP_CHUNK}|${SEG_START}${esc})(?:${GROUP_CHUNK}|${segAtom})*(?: ${pathWord}){1,6}${EXT}`;
  const finalSeg = `(?:${spacedFileExt}|${singleFileExt}|${failClosedSeg}|)`;
  const relativeFilePath = `(?<![${WORD}_:/.-])${relStartDir}(?:${spacedDir})*(?:${singleFileExt}|${relSpacedFileExt})`;
  return { spacedDir, finalSeg, relativeFilePath };
}
const POSIX_RULES = buildPathRules(true);
const WIN_RULES = buildPathRules(false);
function quotedPathBody(notQuote: string, extraChar = "") {
  const ch = extraChar ? `(?:${notQuote}|${extraChar})` : notQuote;
  const noSlash = notQuote.replace("[^", "[^/");
  const seg = extraChar ? `(?:${noSlash}|${extraChar})` : noSlash;
  return (
    `(?:file:\\/\\/${ch}+` +
    `|\\\\\\\\[${WORD}._-]+\\\\${ch}+` +
    `|~\\/${ch}+` +
    `|[A-Za-z]:[\\\\/]${ch}+` +
    `|\\.\\.?\\/${ch}+` +
    `|\\/${KNOWN_ROOTS}(?:\\/${ch}*)?` +
    `|\\/(?:[^\\s/\\r\\n"'` + "`" + `]${seg}*\\/)+${ch}*` +
    `|[${WORD}._@~+-](?:[${WORD}._@~+-]|${EMBED_APOS})*\\/(?:${seg}*\\/)*${ch}*${EXT})`
  );
}
// Quoted full paths (may contain arbitrary spaces, apostrophes, and parentheses up to the closing quote).
const QUOTED_LOCAL_PATH = new RegExp(
  `(?:` +
    `(")${quotedPathBody('[^\\r\\n"]')}"` +
    `|(')${quotedPathBody("[^\\r\\n']", `(?:${EMBED_APOS}|\\\\')`)}'(?![${WORD}])` +
    "|(`)" + quotedPathBody("[^\\r\\n`]") + "`" +
  `)`,
  "giu",
);
// Unquoted paths split into small, factored regexes (file:// & ../, POSIX rooted, Windows/UNC rooted, multi-segment absolute, and relative dir/file.ext) so V8 compiles in milliseconds.
const POSIX_ROOTED_PREFIX =
  `(?:(?<![${WORD}_~])~\\/` +
  `|(?<![${WORD}_./:-])\\.\\.?\\/` +
  `|(?<![${WORD}_/.-])(?<!:\\/\\/)\\/${KNOWN_ROOTS}\\/)`;
const WIN_ROOTED_PREFIX = `(?:\\\\\\\\[${WORD}._-]+\\\\|[A-Za-z]:[\\\\/])`;
const UNQUOTED_LOCAL_PATHS = [
  new RegExp(`(?:file:\\/\\/${URL_PATH_ATOM}+|${URL_PATH_ATOM}*\\/\\.\\.\\/${URL_PATH_ATOM}*)`, "giu"),
  new RegExp(`(?:${POSIX_ROOTED_PREFIX}(?:${POSIX_RULES.spacedDir})*${POSIX_RULES.finalSeg}|(?<![${WORD}_/.-])(?<!:\\/\\/)\\/${KNOWN_ROOTS}(?![${WORD}_/.-]))`, "giu"),
  new RegExp(`${WIN_ROOTED_PREFIX}(?:${WIN_RULES.spacedDir})*${WIN_RULES.finalSeg}`, "giu"),
  new RegExp(`(?<![${WORD}_/.-])(?<!:\\/\\/)\\/(?:${POSIX_RULES.spacedDir})+${POSIX_RULES.finalSeg}`, "giu"),
  new RegExp(POSIX_RULES.relativeFilePath, "giu"),
];
const RAW_ERRNO_PATTERN = /\b(?:ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|ENOSPC|EROFS|EEXIST|ELOOP|EMFILE|ENFILE|EBUSY|EIO|SQLITE_[A-Z_]+)\b/i;

function isUnsafeLocalUrl(match: string): boolean {
  if (URL_EMBEDDED_LOCAL_PATH.test(match)) return true;
  let current = match;
  for (let i = 0; i < 2; i++) {
    try {
      const decoded = decodeURIComponent(current);
      if (decoded === current) break;
      if (URL_EMBEDDED_LOCAL_PATH.test(decoded)) return true;
      current = decoded;
    } catch {
      break;
    }
  }
  return false;
}

export function hasLocalPathOrErrno(text: string): boolean {
  let unsafeUrl = false;
  const stripped = text.replace(SAFE_URL_OR_ROUTE, (match) => {
    if (isUnsafeLocalUrl(match)) {
      unsafeUrl = true;
      return match;
    }
    return " ";
  });
  if (unsafeUrl) return true;
  QUOTED_LOCAL_PATH.lastIndex = 0;
  if (QUOTED_LOCAL_PATH.test(stripped) || RAW_ERRNO_PATTERN.test(stripped)) return true;
  for (const pattern of UNQUOTED_LOCAL_PATHS) {
    pattern.lastIndex = 0;
    if (pattern.test(stripped)) return true;
  }
  return false;
}

export function redactLocalPaths(text: string): string {
  const preserved: string[] = [];
  const shielded = text.replace(SAFE_URL_OR_ROUTE, (match) => {
    if (isUnsafeLocalUrl(match)) return "[redacted path]";
    const index = preserved.push(match) - 1;
    return `\uE000${index}\uE001`;
  });
  let redacted = shielded.replace(QUOTED_LOCAL_PATH, (_, q1?: string, q2?: string, q3?: string) => {
    const q = q1 || q2 || q3 || '"';
    return `${q}[redacted path]${q}`;
  });
  for (const pattern of UNQUOTED_LOCAL_PATHS) {
    redacted = redacted.replace(pattern, "[redacted path]");
  }
  return redacted.replace(/\uE000(\d+)\uE001/g, (_, idx: string) => preserved[Number(idx)] ?? "");
}

export function sanitizePublicError(error: unknown, fallback: string, maxLen = 500): string {
  if (!(error instanceof Error)) return fallback;
  const io = error as NodeJS.ErrnoException & { code?: string };
  if (io.syscall || io.errno !== undefined || io.path || /^SQLITE_/i.test(String(io.code ?? ""))) {
    return fallback;
  }
  const message = error.message.replace(/\s+/g, " ").trim();
  if (!message || hasLocalPathOrErrno(message)) return fallback;
  return message.slice(0, maxLen);
}

const MAX_BYTES = 10 * 1024 * 1024;
const MAX_BASE64 = 4 * Math.ceil(MAX_BYTES / 3);
const MAX_SKETCH_BYTES = 5 * 1024 * 1024;
const MAX_SKETCH_BASE64 = 4 * Math.ceil(MAX_SKETCH_BYTES / 3);
const MAX_VIDEO = 4 * 1024 ** 3;
const FREE_FLOOR = 20 * 1024 ** 3;
const videoTypes = { "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm" } as const;
type VideoMime = keyof typeof videoTypes;
// ISO media brands that hold a still image or audio alone, not a film.
const stillOrAudio = new Set(["avif", "avis", "heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1",
  "M4A ", "M4B ", "M4P ", "F4A ", "F4B ", "jp2 ", "jpx ", "crx "]);
const ANOTHER_MACHINE = "This video is on another machine than BB's server. Pass its address as url instead of path.";

/** Identify a film by its first bytes: an ISO media ftyp box (MP4, MOV) or a WebM EBML header. */
export function sniffVideo(head: Buffer): VideoMime | null {
  if (head.length >= 12 && head.toString("latin1", 4, 8) === "ftyp") {
    const brand = head.toString("latin1", 8, 12);
    if (stillOrAudio.has(brand)) return null;
    return brand === "qt  " ? "video/quicktime" : "video/mp4";
  }
  if (head.length >= 8 && head.readUInt32BE(0) === 0x1a45dfa3 && head.subarray(4, 64).includes("webm", 0, "latin1"))
    return "video/webm";
  return null;
}

/**
 * One satisfiable byte range, "all" for the whole file, or null for 416. Another
 * unit or several ranges (which media elements never send) get the whole file.
 */
export function byteRange(header: string | undefined, size: number): { start: number; end: number } | "all" | null {
  const spec = header === undefined ? null : /^\s*bytes\s*=(.*)$/i.exec(header);
  if (!spec || spec[1].includes(",")) return "all";
  const match = /^(\d*)-(\d*)$/.exec(spec[1].trim());
  if (!match || (!match[1] && !match[2])) return "all";
  if (size < 1) return null;
  const last = size - 1;
  const [start, end] = match[1]
    ? [Number(match[1]), match[2] ? Math.min(Number(match[2]), last) : last]
    : [Math.max(0, size - Number(match[2])), last];
  if (!Number.isSafeInteger(start) || start > end || start > last || (!match[1] && Number(match[2]) < 1)) return null;
  return { start, end };
}
const PREVIEW_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob: 'self'; font-src data:; frame-ancestors 'self'";
const extensions = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
} as const;
type ImageMime = keyof typeof extensions;
type SketchMime = "image/png" | "image/jpeg" | "image/webp";
const sketchMimes = new Set<string>(["image/png", "image/jpeg", "image/webp"]);
type Location = { hostId?: string; cwd?: string };

function isPreviewUrl(value: string) {
  if (/[\u0000-\u0020\u007f\\]/.test(value)) return false;
  try {
    if (/^https?:\/\/[^/?#]/i.test(value)) {
      const url = new URL(value);
      return Boolean(url.hostname) && !url.username && !url.password;
    }
    if (!value.startsWith("/api/v1/plugins/")) return false;
    const path = value.split(/[?#]/, 1)[0];
    return !/%(?:2e|2f|5c|25|00)/i.test(path) && new URL(value, "https://local").pathname === path;
  } catch {
    return false;
  }
}

const [html, image, diff, code, markdown, cards, preview, video] = visualArtifactSchema.options;
const urlSchema = preview.shape.url.refine(isPreviewUrl, "Use an HTTP, HTTPS or BB plugin URL.");
const nonblank = (schema: z.ZodString) => schema.regex(/\S/, "Add visible content.");
const documentInput = nonblank(html.shape.inlineHtml).optional();
const isAbsolute = (path: string) => posix.isAbsolute(path) || win32.isAbsolute(path);

// Inputs can come from the agent tool or the locked RPC contract. IDs and
// preview URLs for inline content are always derived here, never caller-supplied.
export const artifactInputSchema = z.discriminatedUnion("kind", [
  html.omit({ artifactId: true, previewUrl: true }).extend({
    html: documentInput,
    inlineHtml: documentInput,
  }).refine((v) => Boolean(v.html) !== Boolean(v.inlineHtml), "Supply one HTML document."),
  image.omit({ artifactId: true }).extend({
    alt: nonblank(image.shape.alt),
    path: nonblank(z.string().max(4096)).optional(),
    url: urlSchema.optional(),
    assetUrl: urlSchema.optional(),
    dataUri: nonblank(z.string().max(MAX_BASE64 + 128)).optional(),
  }).refine((v) => [v.path, v.url, v.assetUrl, v.dataUri].filter(Boolean).length === 1,
    "Supply one image path, URL or base64 data URI."),
  diff.extend({ diff: nonblank(diff.shape.diff) }),
  code.extend({ code: nonblank(code.shape.code), language: nonblank(code.shape.language) }),
  markdown.extend({ markdown: nonblank(markdown.shape.markdown) }),
  cards.extend({ items: z.array(visualCardItemSchema.extend({
    label: nonblank(visualCardItemSchema.shape.label), value: nonblank(visualCardItemSchema.shape.value),
  })).min(1).max(12) }),
  preview.extend({ url: urlSchema }),
  // A path is copied once into the plugin's assets by content address; a url is played where it is.
  video.omit({ artifactId: true, url: true, posterUrl: true }).extend({
    path: nonblank(z.string().max(4096)).optional(),
    url: urlSchema.optional(),
    /** Absolute image path on the asking machine, or an image URL. */
    poster: nonblank(z.string().max(4096)).optional(),
    posterUrl: urlSchema.optional(),
  }).refine((v) => Boolean(v.path) !== Boolean(v.url), "Supply one video path or URL.")
    .refine((v) => !(v.poster && v.posterUrl), "Supply one poster."),
]);
export type ArtifactInput = z.infer<typeof artifactInputSchema>;

/** True when ingesting this artifact reads a file on the asking machine. */
export function readsPath(input: ArtifactInput | null | undefined) {
  if (input?.kind === "image") return Boolean(input.path);
  if (input?.kind === "video") return Boolean(input.path) || Boolean(input.poster && !isPreviewUrl(input.poster));
  return false;
}

function hasScriptUrl(text: string) {
  if (!/[:&]/.test(text)) return false;
  const decoded = text.replace(/&#(x[\da-f]+|\d+);?/gi, (_, ref: string) => {
    const n = /^x/i.test(ref) ? Number.parseInt(ref.slice(1), 16) : Number.parseInt(ref, 10);
    return n < 128 ? String.fromCharCode(n) : " ";
  }).replace(/&colon;/gi, ":").replace(/&(?:Tab|NewLine);/gi, "");
  return /javascript:/i.test(decoded.replace(/[\u0000-\u0020]+/g, ""));
}

// Consume a tag once, including any '>' inside quotes. An unclosed tag
// cannot be safely repaired by guessing where the browser would end it.
function stripRedirects(source: string) {
  const tags = /<(base|meta)(?=[\s/>])/gi;
  const parts: string[] = [];
  let from = 0;
  for (let match; (match = tags.exec(source)); ) {
    let quote = "";
    let end = tags.lastIndex;
    for (; end < source.length; end++) {
      const c = source[end];
      if (quote) {
        if (c === quote) quote = "";
      } else if (c === '"' || c === "'") quote = c;
      else if (c === ">") break;
    }
    if (end === source.length) throw new Error("Close the HTML tag before sharing this preview.");
    tags.lastIndex = end + 1;
    if (match[1].toLowerCase() === "base" || /http-equiv/i.test(source.slice(match.index, end))) {
      parts.push(source.slice(from, match.index));
      from = end + 1;
    }
  }
  return parts.length ? parts.join("") + source.slice(from) : source;
}

// This output is for an opaque-origin sandbox. Inline scripts can drive the
// mockup there. The independent HTTP preview disables scripts with its CSP.
function sanitizeHtml(source: string) {
  const clean = stripRedirects(source)
    .replace(/=\s*(?:"[^"]*"|'[^']*'|[^\s>"']+)/g, (attr) => hasScriptUrl(attr) ? '="#"' : attr)
    .replace(/javascript\s*:/gi, "#");
  if (!clean.trim() || /<base(?=[\s/>])|<meta[^<>]*http-equiv/i.test(clean) || hasScriptUrl(clean)) {
    throw new Error("Provide HTML without base tags, redirects or script URLs.");
  }
  return clean;
}

function checkSvg(bytes: Buffer) {
  const svg = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const parts: string[] = [];
  let from = 0;
  for (let start; (start = svg.indexOf("<!--", from)) !== -1; ) {
    const end = svg.indexOf("-->", start + 4);
    if (end < 0) throw new Error("Unclosed SVG comment.");
    parts.push(svg.slice(from, start));
    from = end + 3;
  }
  const root = (parts.join("") + svg.slice(from)).replace(/^\s*<\?xml\s+[^?]*\?>/i, "").trim();
  // Check the original bytes for active content. Comment markers in CDATA
  // must never hide a script or event handler between two text nodes.
  if (!/^<svg(?=[\s/>])/i.test(root) || !(/<\/svg\s*>$/i.test(root) || /^<svg[^<>]*\/>$/i.test(root))
    || /<\?|<!DOCTYPE|<!ENTITY/i.test(root)
    || /<\s*(?:[\w.-]+:)?(?:script|foreignObject)\b/i.test(svg)
    || /[\s:/]on[\w.-]+\s*=|attributeName\s*=\s*["']on/i.test(svg)
    || /encoding\s*=\s*["'](?!utf-8["'])/i.test(svg) || hasScriptUrl(svg)) {
    throw new Error("Use a static SVG without scripts, event handlers or embedded documents.");
  }
}

function identifyImage(bytes: Buffer, declared?: string): ImageMime {
  if (!bytes.length || bytes.length > MAX_BYTES) throw new ArtifactInputError("Supply a nonempty image up to 10 MiB.");
  let mime: ImageMime;
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) mime = "image/png";
  else if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) mime = "image/jpeg";
  else if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") mime = "image/webp";
  else if (/^GIF8[79]a$/.test(bytes.toString("latin1", 0, 6))) mime = "image/gif";
  else {
    checkSvg(bytes);
    mime = "image/svg+xml";
  }
  if (declared && declared.split(";", 1)[0].trim().toLowerCase() !== mime) {
    throw new ArtifactInputError("The image content does not match its MIME type.");
  }
  return mime;
}

function decodeBase64(value: string, maxBytes = MAX_BYTES) {
  const maxEncoded = 4 * Math.ceil(maxBytes / 3);
  if (value.length > maxEncoded) throw new ArtifactInputError(`Images are limited to ${Math.round(maxBytes / (1024 * 1024))} MiB.`);
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) throw new ArtifactInputError("Invalid base64 image.");
  if (bytes.length > maxBytes) throw new ArtifactInputError(`Images are limited to ${Math.round(maxBytes / (1024 * 1024))} MiB.`);
  return bytes;
}

function remotePath(path: string, cwd?: string) {
  if (posix.isAbsolute(path) || win32.isAbsolute(path)) return path;
  if (cwd && posix.isAbsolute(cwd)) return posix.resolve(cwd, path);
  if (cwd && win32.isAbsolute(cwd)) return win32.resolve(cwd, path);
  throw new Error("Use an absolute image path on the thread's machine.");
}

async function readImage(input: { path?: string; dataUri?: string }, location: Location, bb: BbPluginApi) {
  if (input.dataUri) {
    const header = /^data:(image\/[\w+.-]+)(?:;charset=utf-8)?;base64,/i.exec(input.dataUri);
    if (!header || !Object.hasOwn(extensions, header[1].toLowerCase())) {
      throw new Error("Use a base64 PNG, JPEG, WebP, GIF or SVG data URI.");
    }
    const bytes = decodeBase64(input.dataUri.slice(header[0].length));
    return { bytes, mime: identifyImage(bytes, header[1]) };
  }
  if (!location.hostId || !input.path) throw new Error("Resolve the image's machine before loading a path.");
  const file = await bb.sdk.files.read({ hostId: location.hostId, path: remotePath(input.path, location.cwd) });
  if (file.sizeBytes > MAX_BYTES) throw new Error("Images are limited to 10 MiB.");
  const bytes = file.contentEncoding === "base64" ? decodeBase64(file.content) : Buffer.from(file.content, "utf8");
  return { bytes, mime: identifyImage(bytes, file.mimeType) };
}

function hash(bytes: Buffer | string) {
  return createHash("sha256").update(bytes).digest("hex");
}

function address(content: Buffer | string, mime: string) {
  const sha = hash(content);
  // The same SVG can also be submitted as an HTML fragment.
  return { sha, id: `art_${hash(mime + ":" + sha).slice(0, 60)}` };
}

type AssetRow = { sha256: string; mime_type: ImageMime; size_bytes: number };
type VideoRow = { sha256: string; mime_type: VideoMime; size_bytes: number };
type ArtifactOptions = { freeBytes?: (dir: string) => Promise<number> };

async function volumeFree(dir: string) {
  const stats = await statfs(dir);
  return stats.bavail * stats.bsize;
}

async function sha256File(path: string) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) digest.update(chunk as Buffer);
  return digest.digest("hex");
}

async function readHead(path: string) {
  // Never block on a FIFO or device. Only a regular, nonempty file up to 4 GiB is a film.
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || !info.size) throw new Error("Supply a nonempty video file.");
    if (info.size > MAX_VIDEO) throw new Error("Videos are limited to 4 GiB.");
    const head = Buffer.alloc(64);
    const { bytesRead } = await file.read(head, 0, head.length, 0);
    const mime = sniffVideo(head.subarray(0, bytesRead));
    if (!mime) throw new Error("Supply an MP4, MOV or WebM video.");
    return { mime, size: info.size };
  } finally {
    await file.close();
  }
}

export function createArtifacts(bb: BbPluginApi, db: Database.Database, options: ArtifactOptions = {}) {
  const freeBytes = options.freeBytes ?? volumeFree;
  // db.name points to <dataDir>/plugins/<id>/data.db, or the SDK test host's
  // isolated database. Never infer a user's BB home from the process environment.
  const assets = join(dirname(db.name), "assets");
  const route = `/api/v1/plugins/${bb.pluginId}/http`;
  const insert = db.prepare(`INSERT INTO artifacts
    (id, sha256, mime_type, storage_kind, content_text, file_path, size_bytes, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(sha256, mime_type) DO NOTHING`);
  const getHtml = db.prepare<[string], { content_text: string }>(
    "SELECT content_text FROM artifacts WHERE id = ? AND mime_type = 'text/html' AND storage_kind = 'inline'");
  const getAsset = db.prepare<[string], AssetRow>(
    "SELECT sha256, mime_type, size_bytes FROM artifacts WHERE id = ? AND storage_kind = 'file'");
  // Films use their own storage kind, so the image route never reads one whole into memory.
  const getVideo = db.prepare<[string], VideoRow>(
    "SELECT sha256, mime_type, size_bytes FROM artifacts WHERE id = ? AND storage_kind = 'video'");
  const filename = (sha: string, mime: ImageMime) => join(assets, `${sha}.${extensions[mime]}`);
  const videoFile = (sha: string, mime: VideoMime) => join(assets, `${sha}.${videoTypes[mime]}`);

  async function assetDirectory() {
    await mkdir(assets, { recursive: true, mode: 0o700 });
    if (!(await lstat(assets)).isDirectory()) throw new Error("Invalid asset directory.");
  }

  async function storeImage(bytes: Buffer, mime: ImageMime) {
    const { id, sha } = address(bytes, mime);
    const dest = filename(sha, mime);
    await assetDirectory();
    const existing = getAsset.get(id);
    if (!existing || !await loadAsset(existing).catch(() => null)) {
      // A reader sees a complete file even when two requests upload it together.
      const tmp = join(assets, `.${randomUUID()}`);
      try {
        await writeFile(tmp, bytes, { flag: "wx", mode: 0o600 });
        await rename(tmp, dest);
      } catch (error) {
        await unlink(tmp).catch(() => {});
        throw error;
      }
      insert.run(id, sha, mime, "file", null, dest, bytes.length, Date.now());
    }
    return { artifactId: id, assetUrl: `${route}/asset?id=${id}`, filePath: dest };
  }

  async function saveImage(bytes: Buffer, mime: ImageMime) {
    const { artifactId, assetUrl } = await storeImage(bytes, mime);
    return { artifactId, assetUrl };
  }

  async function saveSketchDataUri(dataUri: string): Promise<{
    artifactId: string;
    url: string;
    filePath: string;
    mimeType: SketchMime;
  }> {
    const header = /^data:(image\/(?:png|jpeg|webp))(?:;charset=utf-8)?;base64,/i.exec(dataUri);
    if (!header) {
      throw new ArtifactInputError("Use a base64 PNG, JPEG, or WebP sketch.");
    }
    const encoded = dataUri.slice(header[0].length);
    if (encoded.length > MAX_SKETCH_BASE64) {
      throw new ArtifactInputError("Sketches are limited to 5 MiB.");
    }
    const bytes = decodeBase64(encoded, MAX_SKETCH_BYTES);
    if (!bytes.length) {
      throw new ArtifactInputError("Supply a nonempty sketch image up to 5 MiB.");
    }
    if (bytes.length > MAX_SKETCH_BYTES) {
      throw new ArtifactInputError("Sketches are limited to 5 MiB.");
    }
    const mime = identifyImage(bytes, header[1]);
    if (!sketchMimes.has(mime)) {
      throw new ArtifactInputError("Use a base64 PNG, JPEG, or WebP sketch.");
    }
    const saved = await storeImage(bytes, mime);
    return {
      artifactId: saved.artifactId,
      url: saved.assetUrl,
      filePath: saved.filePath,
      mimeType: mime as SketchMime,
    };
  }

  async function readSketchAsset(artifactId: string): Promise<{
    artifactId: string;
    url: string;
    filePath: string;
    mimeType: SketchMime;
    bytes: Buffer;
  } | null> {
    const row = getAsset.get(artifactId);
    if (!row || !sketchMimes.has(row.mime_type) || row.size_bytes > MAX_SKETCH_BYTES) return null;
    const bytes = await loadAsset(row).catch(() => null);
    if (!bytes || bytes.length > MAX_SKETCH_BYTES) return null;
    return {
      artifactId,
      url: `${route}/asset?id=${artifactId}`,
      filePath: filename(row.sha256, row.mime_type),
      mimeType: row.mime_type as SketchMime,
      bytes,
    };
  }

  async function saveVideo(path: string, location: Location) {
    if (!posix.isAbsolute(path)) throw new Error("Use an absolute video path.");
    const server = await bb.sdk.system.config().then(c => c.primaryHostId, () => null);
    if (!server || location.hostId !== server) throw new Error(ANOTHER_MACHINE);
    const { mime, size } = await readHead(path);
    const sha = await sha256File(path);
    const id = `vid_${hash(mime + ":" + sha).slice(0, 60)}`;
    await assetDirectory();

    const existing = getVideo.get(id);
    const kept = existing ? await openVideo(existing).catch(() => null) : null;
    if (kept) {
      await kept.close();
      return { artifactId: id, url: `${route}/video?id=${id}` };
    }

    const freeAvail = await freeBytes(assets);
    if (freeAvail < 256 * 1024 * 1024) {
      throw new Error("Disk full: less than 256 MiB free.");
    }

    const tmp = join(assets, `.${randomUUID()}`);
    try {
      try {
        await execFileAsync("/bin/cp", ["-c", "-n", "--", path, tmp]);
      } catch (err) {
        if (freeAvail - size < FREE_FLOOR) {
          throw new Error("Copying this video would leave less than 20 GiB free on BB's disk. Pass a url instead.");
        }
        await copyFile(path, tmp, constants.COPYFILE_EXCL);
      }
      
      await chmod(tmp, 0o600);
      const finalHead = await readHead(tmp);
      const finalSha = await sha256File(tmp);
      const finalId = `vid_${hash(finalHead.mime + ":" + finalSha).slice(0, 60)}`;
      
      const finalExisting = getVideo.get(finalId);
      const finalKept = finalExisting ? await openVideo(finalExisting).catch(() => null) : null;
      if (finalKept) {
        await finalKept.close();
        await unlink(tmp).catch(() => {});
        return { artifactId: finalId, url: `${route}/video?id=${finalId}` };
      }

      await rename(tmp, videoFile(finalSha, finalHead.mime));
      insert.run(finalId, finalSha, finalHead.mime, "video", null, videoFile(finalSha, finalHead.mime), finalHead.size, Date.now());
      return { artifactId: finalId, url: `${route}/video?id=${finalId}` };
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
  }

  async function posterFor(poster: string, location: Location) {
    if (isPreviewUrl(poster)) return poster;
    if (!isAbsolute(poster)) throw new Error("Use an absolute poster image path.");
    const { bytes, mime } = await readImage({ path: poster }, location, bb);
    return (await saveImage(bytes, mime)).assetUrl;
  }

  async function openVideo(row: VideoRow) {
    if (!Object.hasOwn(videoTypes, row.mime_type) || !/^[a-f0-9]{64}$/.test(row.sha256)
      || !(row.size_bytes > 0) || row.size_bytes > MAX_VIDEO || !(await lstat(assets)).isDirectory()) return null;
    // Rebuild the path from the digest and check its size. Never re-hash a film per request.
    const file = await open(videoFile(row.sha256, row.mime_type),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat().catch(() => null);
    if (stat?.isFile() && stat.size === row.size_bytes) return file;
    await file.close();
    return null;
  }

  async function ingest(input: unknown, location: Location = {}): Promise<VisualArtifact> {
    const value = artifactInputSchema.parse(input);
    if (value.kind === "html") {
      const inlineHtml = sanitizeHtml(value.html ?? value.inlineHtml!);
      const { id, sha } = address(inlineHtml, "text/html");
      insert.run(id, sha, "text/html", "inline", inlineHtml, null, Buffer.byteLength(inlineHtml), Date.now());
      return visualArtifactSchema.parse({
        ...value, inlineHtml, artifactId: id, previewUrl: `${route}/preview?artifactId=${id}`,
      });
    }
    if (value.kind === "image") {
      const url = value.url ?? value.assetUrl;
      if (url) {
        const prefix = `${route}/asset?id=`;
        const id = url.startsWith(prefix) ? url.slice(prefix.length) : null;
        const reference = id && getAsset.get(id) ? { artifactId: id } : {};
        return visualArtifactSchema.parse({ ...value, ...reference, assetUrl: url });
      }
      const { bytes, mime } = await readImage(value, location, bb);
      return visualArtifactSchema.parse({ ...value, ...await saveImage(bytes, mime) });
    }
    if (value.kind === "video") {
      const { path, url, poster, posterUrl: givenPoster, ...rest } = value;
      let source: { artifactId?: string; url: string };
      if (url) {
        const prefix = `${route}/video?id=`;
        const id = url.startsWith(prefix) ? url.slice(prefix.length) : null;
        source = { ...(id && getVideo.get(id) ? { artifactId: id } : {}), url };
      } else source = await saveVideo(path!, location);
      const posterUrl = givenPoster ?? (poster ? await posterFor(poster, location) : undefined);
      return visualArtifactSchema.parse({ ...rest, ...source, ...(posterUrl ? { posterUrl } : {}) });
    }
    return value;
  }

  async function loadAsset(row: AssetRow) {
    if (!Object.hasOwn(extensions, row.mime_type) || !/^[a-f0-9]{64}$/.test(row.sha256)
      || row.size_bytes > MAX_BYTES || !(await lstat(assets)).isDirectory()) return null;
    // Rebuild the path from the digest, even after a data directory move.
    const file = await open(filename(row.sha256, row.mime_type),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size !== row.size_bytes) return null;
      const bytes = await file.readFile();
      return hash(bytes) === row.sha256 ? bytes : null;
    } finally {
      await file.close();
    }
  }

  function registerRoutes() {
    bb.http.route("GET", "/preview", (c) => {
      const row = getHtml.get(c.req.query("artifactId") ?? "");
      if (!row) return c.notFound();
      return new Response(row.content_text, { headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": PREVIEW_CSP,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, max-age=3600, immutable",
      } });
    }, { auth: "local" });
    bb.http.route("GET", "/asset", async (c) => {
      const row = getAsset.get(c.req.query("id") ?? "");
      if (!row) return c.notFound();
      const bytes = await loadAsset(row).catch(() => null);
      if (!bytes) return c.notFound();
      return new Response(bytes, { headers: {
        "Content-Type": row.mime_type,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "public, max-age=31536000, immutable",
        ...(row.mime_type === "image/svg+xml" ? { "Content-Security-Policy": "default-src 'none'" } : {}),
      } });
    }, { auth: "local" });
    // Streams one byte range at a time, so a 400 MB film never sits in memory.
    bb.http.route("GET", "/video", async (c) => {
      const row = getVideo.get(c.req.query("id") ?? "");
      const file = row ? await openVideo(row).catch(() => null) : null;
      if (!row || !file) return c.notFound();
      const size = row.size_bytes;
      const range = byteRange(c.req.header("range"), size);
      if (!range) {
        await file.close();
        return new Response(null, { status: 416, headers: { "Accept-Ranges": "bytes", "Content-Range": `bytes */${size}` } });
      }
      const { start, end } = range === "all" ? { start: 0, end: size - 1 } : range;
      const stream = file.createReadStream({ start, end, highWaterMark: 256 * 1024 });
      return new Response(Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>, {
        status: range === "all" ? 200 : 206,
        headers: {
          "Content-Type": row.mime_type,
          "Content-Length": String(end - start + 1),
          "Accept-Ranges": "bytes",
          ...(range === "all" ? {} : { "Content-Range": `bytes ${start}-${end}/${size}` }),
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "private, max-age=31536000, immutable",
        },
      });
    }, { auth: "local" });
  }

  async function gcUnusedAssets(dryRun = false) {
    let deletedCount = 0;
    try {
      const { readdir, stat, unlink } = await import("node:fs/promises");
      const files = await readdir(assets).catch(() => []);
      const activeRows = db.prepare("SELECT file_path FROM artifacts WHERE file_path IS NOT NULL").all() as { file_path: string }[];
      
      const activePaths = new Set(activeRows.map(r => r.file_path));
      const activeBasenames = new Set(activeRows.map(r => {
        const parts = r.file_path.split(/[/\\]/);
        return parts[parts.length - 1];
      }));

      const now = Date.now();
      
      for (const file of files) {
        const p = join(assets, file);
        if (activePaths.has(p) || activeBasenames.has(file)) continue;

        const info = await stat(p).catch(() => null);
        if (info && info.isFile() && (now - info.mtimeMs) > 5 * 60 * 1000) {
          if (!dryRun) {
            await unlink(p).catch(() => {});
          }
          deletedCount++;
        }
      }
    } catch (err) {}
    return { deletedCount };
  }

  return { ingest, saveSketchDataUri, readSketchAsset, registerRoutes, gcUnusedAssets };
}
