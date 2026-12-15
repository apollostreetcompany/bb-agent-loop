#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ignored = new Set(["node_modules", "dist", "tests"]);

function* walk(dir, extension) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (ignored.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path, extension);
    else if (entry.isFile() && extension.test(entry.name)) yield path;
  }
}

const copyRules = {
  "reading-time": /\b(?:\d+[\s-]*min(?:ute)?s?\s+read\b|reading\s+time\s*:)/gi,
  "filler": /\b(?:review\s+and\s+manage|stay\s+on\s+top\s+of|centralized\s+hub|monitor\s+the\s+health\s+of|manage\s+all\s+your)\b/gi,
  "confirmation": /\b(?:are\s+you\s+sure|confirm\s+selection|cannot\s+be\s+undone|action\s+will\s+notify)\b/gi,
  "caution": /\b(?:AI[-\s]generated|review\s+carefully|always\s+verify|human\s+oversight|no\s+(?:dark\s+patterns|ad\s+trackers|account\s+walls)|privacy[-\s]first|zero\s+cookies|your\s+data\s+stays\s+private|use\s+at\s+your\s+own\s+risk|disclaimers?)\b/gi,
  "buzzword": /\b(?:AI[-\s]powered|supercharge|intelligent\s+routing|human-in-the-loop\s+orchestration|streamline|empower|delve|tapestry|seamless(?:ly)?|elevate|unlock|leverage|robust|game[-\s]changer|ever[-\s]evolving|harness\s+the\s+power|ordinary\s+Tuesday)\b/gi,
  "formulaic-copy": /\b(?:it(?:\s+is|['’]s)\s+not\b[^!?]{1,140}?[.,;-]\s*it(?:\s+is|['’]s)|most\s+people\s+(?:do\s+not|don['’]t))\b/gi,
  "project-tracking": /\b(?:story\s+points?|sprints?|burndown|velocity|gantt|kanban|backlogs?|epics?|ticket\s+queues?|sla\s+breach|roadmap\s+timeline|task\s+completion|milestone\s+tracker)\b/gi,
};

// The prose audit also rejects assigning literal physical properties to abstractions.
const abstract = /\b(?:ways?|words?|names?|prayers?|faith|hope|grace|doubts?|silence|truths?|meanings?|verses?|lines?|promises?|rules?|stories|story|methods?|moods?)\b/.source;
const categoryErrors = [
  String.raw`${abstract}[^.?!\n]{0,70}?\b(?:becomes?|became|grows?|grew|gets?|got|turns?|sounds?)\b[^.?!\n]{0,15}\b(?:loud(?:er)?|quiet(?:er)?|noisy|deafening)`,
  String.raw`${abstract}[^.?!\n]{0,45}\bhandles?|handles?\s+(?:to grab|for controlling)`,
  String.raw`(?:collect(?:ed|ing|s)?|clutch\w*|stack\w*|hoard\w*|stockpile\w*)\s+[^.?!\n]{0,30}?${abstract}|${abstract}[^.?!\n]{0,20}\b(?:collected|clutched|stacked|hoarded)`,
  String.raw`${abstract}[^.?!\n]{0,20}\b(?:gets?|got|grows?|grew|feels?|turns?|becomes?|runs?)\b[^.?!\n]{0,10}\b(?:thin(?:ner)?|thick(?:er)?)|(?:thin(?:ner)?|thick(?:er)?)\s+${abstract}`,
  String.raw`${abstract}[^.?!\n]{0,22}\b(?:light|heavy|heavier|lighter)\s+(?:enough\s+)?to\s+(?:lift|carry|hold|raise)`,
  String.raw`${abstract}\s+(?:that\s+)?(?:have\s+)?(?:carry|carries|carried|carrying)|carry\s+(?:your\s+)?prayer\s+life`,
  String.raw`(?:voices?|words?|silence)\b[^.?!\n]{0,30}\b(?:run|push|pump|force)\w*\s+air`,
  String.raw`${abstract}\s+(?:follow|chase|walk|trail|wander|march)\w*\s+(?:you|me|us|alongside|behind)`,
  String.raw`${abstract}\s+(?:are|is|becomes?|became)\s+(?:(?:a|an|the|our|your)\s+)?(?:windows?|candles?|doors?|keys?|levers?|bricks?|ladders?|handles?)`,
  String.raw`(?:candles?|bricks?|stones?|threads?|ladders?|locks?|keys?|doors?|windows?|handles?)\s+of\s+${abstract}`,
].map((pattern) => new RegExp(`\\b(?:${pattern})\\b`, "gi"));

// These substitutions keep offsets stable for file:line diagnostics.
const blank = (text) => text.replace(/[^\n]/g, " ");
const compact = (text) => text.replace(/\s+/g, " ").trim();
const keyLabel = /^(?:[A-E]|MON|TUE|WED|THU|FRI|SAT|SUN)$/;
const tracked = /\btracking-|\bletter-?spacing\s*:/i;
const small = /\btext-\[1[01]px\]|\btext-xs\b/;

// Check each separator independently. An approved receipt must not mask a
// second, unrelated tagline on the same line. Treat interpolated counts as digits.
function utilitySeparator(text, index, length) {
  const normalize = (value) => compact(value.replace(/\$?\{[^{}]*\}/g, "1"));
  const left = normalize(text.slice(Math.max(0, index - 240), index));
  const right = normalize(text.slice(index + length, index + length + 120));
  // A reversal also contains "sent to", so check it before ordinary receipts.
  if (/\bReversal sent to [^·•]*$/i.test(left)) {
    return /^switching to (?:[A-E]|\d+)(?:["'`<.,!?\s]|$)/.test(right);
  }
  return (/\bSent to [^·•]*$/i.test(left) && /^back at work\b/i.test(right))
    || (/\bWaiting on you$/.test(left) && right.startsWith("#"))
    || (/\bExpired$/.test(left) && /^(?:Agent )?[Cc]hose\b/.test(right))
    || (/\bDecided$/.test(left) && /^(?:[A-E]|\d+)(?:["'`<.,!?\s]|$)/.test(right))
    || (/\bLoop$/.test(left) && /^\d+\b/.test(right))
    || (/#\d+$/.test(left) && /^~\d+\s+min\b/.test(right));
}

export function scanSource(file, source) {
  const hits = [];
  const seen = new Set();
  function report(rule, match) {
    const key = `${rule}:${match.index}`;
    if (seen.has(key)) return;
    seen.add(key);
    const line = source.slice(0, match.index).split("\n").length;
    const excerpt = rule === "dot-tagline"
      ? source.slice(Math.max(0, match.index - 35), match.index + 35)
      : match[0];
    hits.push({ file, line, rule, match: compact(excerpt).slice(0, 120) });
  }
  function scan(text, rule, pattern) {
    for (const match of text.matchAll(pattern)) report(rule, match);
  }

  scan(source, "eyebrow-class", /\b(?:eyebrow|kicker|supertitle|section-tag|promo-pill)\b/gi);
  scan(source, "nominal-badge", /(?:[>"'`]|^)\s*(?:Healthy|Synced)\s*(?=[<"'`]|$)/gim);
  scan(source, "nominal-badge", /<(?:[\w.:-]*(?:badge|pill)\b|[\w.:-]+\b[^<>]*\b(?:badge|pill|rounded-full)\b)[^<>]*>\s*On track\s*</gi);
  const markup = source.replace(
    /<([\w.:-]+)\b[^<>]*>\s*(?:\{\s*["'])?([A-Z]{1,3})(?:["']\s*\})?\s*<\/\1>/g,
    (element, _, text) => keyLabel.test(text) ? blank(element) : element,
  );
  scan(markup, "uppercase-style", /\btext-?transform\s*:\s*["']?uppercase\b/gi);
  const classLists = /<[\w.:-]+\b[^<>]*>|\b(?:cn|clsx|cva)\([^()]*\)|@apply\s+[^;{}]+|["'`][^"'`<>]+["'`]|\b(?:uppercase|tracking-|text-\[1[01]px\])[^;\n<>"'`]+/g;
  for (const m of markup.matchAll(classLists)) {
    if (/\buppercase\b/.test(m[0]) && (tracked.test(m[0]) || small.test(m[0]))) {
      report("uppercase-label", m);
    }
  }
  const adjacent = markup.replace(/\{\/\*[\s\S]*?\*\/\}|<!--[\s\S]*?-->/g, blank);
  const beforeHeading = /<(span|p|div|small|label)\b([^<>]*)>((?:(?!<\/\1>)[\s\S]){1,240})<\/\1>\s*<h[1-4]\b/gi;
  for (const m of adjacent.matchAll(beforeHeading)) {
    const label = compact(m[3].replace(/<[^<>]*>/g, " "));
    if (label && label.length <= 80 && !keyLabel.test(label) && (
      (/\b(?:uppercase|rounded-full|badge|pill|tag)\b/.test(m[2]) || tracked.test(m[2]))
      || (/[A-Z]{2}/.test(label) && !/[a-z]/.test(label))
    )) report("label-before-heading", m);
  }

  // Scan both attributes (including accessible names) and phrases split by inline tags.
  const raw = source.replace(/[‐‑‒–—]/g, "-");
  const text = raw.replace(/<\/?(?:strong|em|b|i|span|small|mark|br)\b[^<>]*>|&nbsp;/gi, blank);
  for (const content of new Set([raw, text])) {
    for (const [rule, pattern] of Object.entries(copyRules)) scan(content, rule, pattern);
    for (const pattern of categoryErrors) scan(content, "broken-metaphor", pattern);
  }
  for (const m of raw.matchAll(/·|&middot;|&#(?:183|x0*b7);|\\u00b7|(?<=\s)•(?=\s)/gi)) {
    const context = text[m.index] === " " ? raw : text;
    if (!utilitySeparator(context, m.index, m[0].length)) report("dot-tagline", m);
  }
  return hits.sort((a, b) => a.line - b.line);
}

export function copyFiles() {
  return [
    "app.tsx", "app.css",
    ...["lib/agent-tools.ts", "lib/delivery.ts", "lib/contract.ts", "package.json", "README.md", "PLUGIN_OVERVIEW.md", "CONTRIBUTING.md"].filter(file => existsSync(file)),
    ...walk("components", /\.(?:ts|tsx|css)$/),
    ...walk("skills", /\.md$/),
  ].sort();
}

if (import.meta.main) {
  const files = copyFiles();
  const hits = files.flatMap((file) => scanSource(file, readFileSync(file, "utf8")));
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ files: files.length, count: hits.length, hits }, null, 2));
  } else {
    for (const { file, line, rule, match } of hits) console.error(`${file}:${line} [${rule}] ${match}`);
    console.log(`Copy check found ${hits.length} issues in ${files.length} files.`);
  }
  process.exitCode = hits.length ? 1 : 0;
}
