---
name: agent-loop
description: Request a visual 2-option (A vs B) choice or approval from a human, check the answer, and report what you chose after expiry. Includes the bb loop commands for decisions and project health.
---

# Agent Loop

Use `decision_request` by default whenever the tool is available and the next step depends on a human choice or approval, in every crew seat and BB thread. Replace prose walls and `crew_send(to: "human", kind: "question")` with a decision card. Reserve `crew_send(to: "human", kind: "info")` for updates that need no reply.

## Default to 2 visual options (A vs B)

Present every decision visually so the reviewer can scan and pick without reading a paragraph (one-click picking applies to 2-option Compare cards in Loop and the pop-up; 3-option Compare cards and Inbox require submit).

- Default to 2 options (`A` vs `B`) whenever possible.
- Diverge first: make Option A and Option B two distinct approaches rather than cosmetic tweaks of the same layout. If the reviewer sends a `rethink` redirect, drop the rejected layout and propose a new approach.
- When the options are alternatives to look at, attach a `preview` to both Option A and Option B for side-by-side comparison in Compare view (stacking on narrow screens; split Inbox shows the selected option's preview).
- A question about one film, picture or page (GO or NO GO, is it ready) carries it as `visual_artifact` and gives the options no previews. A film or picture on the card stays on the stage when an option's preview is of another kind.
- Give each option a distinct `id`, a crisp `label`, a short distinct tradeoff `summary`, and `recommended: true` on your pick.
- Keep `visual_artifact` visual (cards, image, diff, code, or self-contained HTML/SVG) instead of a text dump. Do not repeat the same line across `subject`, `header`, and option summaries.
- Use 3 to 5 options only when the choice is genuinely irreducible.
- Use 1 option with `variant: "ship"` and `primary_action_verb` only for single-action approval gates (use 2 options when you need a recorded decline).

## Ready-to-copy 2-option patterns

### HTML/SVG UI mockup

Use self-contained CSS and inline SVG with no external URLs, `<base>`, or redirect `<meta>` tags. Tag editable text elements with `data-copy-slot="<id>"` (and optional `data-copy-label="<label>"`) so reviewers can edit wording inline in Inspect `Edit` mode and return whitespace-normalized `before -> after` wording diffs (up to 50 edits, 4,000 characters per side) with their pick. Style mockups with CSS variables (`var(--background)`, `var(--foreground)`, `var(--primary)`, `var(--card)`, `var(--border)`, `var(--radius)`), which inherit the project's `.bb/preview.json` design tokens when configured.

```json
{
  "subject": "Empty inbox state",
  "header": "Which layout should appear when zero tasks are open?",
  "visual_artifact": {
    "kind": "cards",
    "items": [
      { "label": "Surface", "value": "Main panel" },
      { "label": "Primary action", "value": "Open archive" }
    ]
  },
  "options": [
    {
      "id": "centered",
      "label": "Centered check",
      "summary": "Centers the checkmark above the Open archive button.",
      "recommended": true,
      "preview": {
        "kind": "html",
        "html": "<div style='font:14px system-ui;display:grid;place-items:center;height:160px;background:var(--background,#faf8f5);color:var(--foreground,#1f1d1a);border-radius:var(--radius,10px)'><div style='text-align:center'><svg width='24' height='24' viewBox='0 0 24 24' fill='none' stroke='var(--primary,#2d6a4f)' stroke-width='2'><path d='M20 6 9 17l-5-5'/></svg><div data-copy-slot='title' data-copy-label='Heading' style='font-weight:600;margin-top:6px'>All clear</div><button data-copy-slot='cta' data-copy-label='Primary CTA' style='margin-top:8px;padding:4px 10px;border:1px solid var(--border,#d6d1c9);border-radius:6px;background:var(--card,#fff);color:inherit'>Open archive</button></div></div>"
      }
    },
    {
      "id": "split",
      "label": "Inline bar",
      "summary": "Uses less space and keeps recent history visible.",
      "preview": {
        "kind": "html",
        "html": "<div style='font:14px system-ui;padding:16px;background:var(--background,#faf8f5);color:var(--foreground,#1f1d1a);border-radius:var(--radius,10px)'><div style='display:flex;justify-content:space-between;align-items:center;padding:10px 12px;background:var(--card,#fff);border:1px solid var(--border,#d6d1c9);border-radius:8px'><strong data-copy-slot='title' data-copy-label='Heading'>All clear</strong><button data-copy-slot='cta' data-copy-label='Primary CTA' style='padding:4px 10px;border:1px solid var(--border,#d6d1c9);border-radius:6px;background:var(--background,#f4f1ec);color:inherit'>Open archive</button></div><div data-copy-slot='meta' style='margin-top:10px;opacity:0.7;font-size:12px'>Last resolved 12m ago</div></div>"
      }
    }
  ],
  "mode": "async",
  "expires_in_minutes": 60,
  "fallback_option_id": "centered"
}
```

### Before/after diff

```json
{
  "subject": "Retry backoff",
  "header": "Which retry policy should replace the fixed 1s wait?",
  "visual_artifact": {
    "kind": "cards",
    "items": [
      { "label": "File", "value": "src/client.ts" },
      { "label": "Max attempts", "value": "4" }
    ]
  },
  "options": [
    {
      "id": "exp",
      "label": "Exponential with jitter",
      "summary": "Spreads load across workers during upstream spikes.",
      "recommended": true,
      "preview": {
        "kind": "diff",
        "filename": "src/client.ts",
        "diff": "@@ -12 +12 @@\n-const delayMs = 1000;\n+const delayMs = Math.round(500 * 2 ** attempt * (0.75 + Math.random() * 0.5));"
      }
    },
    {
      "id": "linear",
      "label": "Linear step",
      "summary": "Predictable timing and easier log inspection.",
      "preview": {
        "kind": "diff",
        "filename": "src/client.ts",
        "diff": "@@ -12 +12 @@\n-const delayMs = 1000;\n+const delayMs = 1000 * (attempt + 1);"
      }
    }
  ],
  "mode": "async"
}
```

### Metric/tradeoff cards

```json
{
  "subject": "Cache backend",
  "header": "Which store should back the read cache?",
  "visual_artifact": {
    "kind": "cards",
    "items": [
      { "label": "Peak QPS", "value": "180" },
      { "label": "Hosts", "value": "1 node" }
    ]
  },
  "options": [
    {
      "id": "sqlite",
      "label": "Local SQLite",
      "summary": "Zero extra services and survives restarts.",
      "recommended": true,
      "preview": {
        "kind": "cards",
        "items": [
          { "label": "Median read", "value": "0.8 ms", "tone": "positive" },
          { "label": "New infra", "value": "None", "tone": "positive" },
          { "label": "Multi-host", "value": "No", "tone": "warning" }
        ]
      }
    },
    {
      "id": "redis",
      "label": "Shared Redis",
      "summary": "Shared across hosts, adds one managed service.",
      "preview": {
        "kind": "cards",
        "items": [
          { "label": "Median read", "value": "1.6 ms", "tone": "neutral" },
          { "label": "New infra", "value": "1 container", "tone": "warning" },
          { "label": "Multi-host", "value": "Yes", "tone": "positive" }
        ]
      }
    }
  ],
  "mode": "async"
}
```

### Image screenshots

Use `path` (resolved on the requesting machine, up to 10 MiB), `url` (HTTP/HTTPS or `/api/v1/plugins/`), or `dataUri`.

```json
{
  "subject": "Issue 14 cover",
  "header": "Which treatment should go to print?",
  "visual_artifact": {
    "kind": "cards",
    "items": [
      { "label": "Print deadline", "value": "Friday, 14:00" },
      { "label": "Proofs", "value": "Both passed", "tone": "positive" }
    ]
  },
  "options": [
    {
      "id": "tin",
      "label": "Tin label",
      "summary": "Keeps the layout subscribers recognize.",
      "preview": { "kind": "image", "path": "proofs/tin.png", "alt": "Blue cover with a central label" }
    },
    {
      "id": "bold",
      "label": "Bold zine",
      "summary": "Gives the headline more space.",
      "recommended": true,
      "preview": { "kind": "image", "path": "proofs/bold.png", "alt": "Magenta cover with a large headline" }
    }
  ],
  "mode": "async",
  "expires_in_minutes": 60,
  "fallback_option_id": "bold"
}
```

### The human must watch something

When the choice depends on a film, cut, or recording, send the video itself as `visual_artifact`. The card plays it in place: it never autoplays, and pressing play, seeking, or tapping the player never picks an option. Leave the options without a `preview`, so the human watches first and then presses GO or NO GO.

```json
{
  "subject": "Lighthouse film",
  "header": "Can the Lighthouse film go out?",
  "visual_artifact": {
    "kind": "video",
    "path": "/srv/films/lighthouse/final.mp4",
    "title": "Lighthouse",
    "caption": "Final cut, 23 minutes",
    "poster": "/srv/films/lighthouse/poster.jpg"
  },
  "options": [
    { "id": "go", "label": "GO", "summary": "Publish this cut.", "recommended": true },
    { "id": "hold", "label": "NO GO", "summary": "Hold it and send fixes in the note." }
  ],
  "mode": "async",
  "expires_in_minutes": null
}
```

A `path` must be absolute and on the machine that runs BB's server. Agent Loop ingests the file once (MP4, MOV, or WebM, up to 4 GiB): it requires at least 256 MiB free before attempting `cp -c` (which on macOS can silently fall back to a regular copy when cloning is unavailable), and applies the 20 GiB free-space floor only if `cp -c` fails and Agent Loop runs its explicit fallback copy. If the file is elsewhere or the disk is short, pass `url` instead (HTTP/HTTPS or `/api/v1/plugins/`). When a newer cut replaces the card, withdraw the old one with `decision_withdraw` and a reason.

## Field reference

- `subject`: 3 to 120 characters. `header`: 5 to 280 characters. Put extra background in `context_markdown`.
- `estimated_minutes`: 1 to 30. `urgency`: `normal` or `urgent`. `function_name`: overrides the inferred crew role.
- `variant`: `compare` (2 to 5 options, automatic when 2 to 3 options all have a `preview`; a card with a video shows as `stage`), `stage` (2 to 5 options), or `ship` (1 to 5 options, pair with `primary_action_verb` such as `"Publish"`).
- Optional option fields: `key` (`A` to `E`), `notes`, `recommended`, `votes`, and `preview`.
- Supported artifact kinds: `html` (`html`), `image` (`alt` plus one of `path`, `url`, or `dataUri`), `diff` (`diff`, optional `filename`), `code` (`code`, `language`), `markdown` (`markdown`), `cards` (`items` of `label`, `value`, optional `detail` and `tone`), `preview_url` (`url`), and `video` (one of `path` or `url`, optional `title`, `caption`, and `poster`, an absolute image path or a URL).
- `mode`: `async` (default) returns `decision_id`, `short_num`, `status`, `expires_at`, and `panel_path` so you keep working. Use `blocking` only when you must wait.
- `expires_in_minutes`: defaults to 60 for `async` and 30 for `blocking`, up to 10080, or `null` for no deadline. Set `fallback_option_id` to the option you intend to take if time runs out.
- Conversation context anchoring from the active BB thread is attempted automatically (best effort) when called via `decision_request` or `bb loop ask`.

## Act on the answer

Check `decision_status` with `{"decision_id":"#14"}` or filter recent cards with `{"status":"open","limit":5}` (max 10). Read the note, pinned comments, `copy_edits` (`before -> after` wording diffs), `redirect_direction` (`refine` or `rethink`), `critique_tags`, and attached sketch image (`sketch_url` and image content parts) returned with the response, and apply the returned copy edits and sketch redlines in your next pass. Tool results are bounded: `decision_status` caps `copy_edits` at 20 items (500 characters per `before` and `after`), unresolved `pins` at 5 items (240 characters per pin), `note` at 500 characters, `summary` at 500 characters, `reversal_message` at 1,000 characters, and attached sketch images at up to 3 distinct sketches totaling 10 MiB across returned cards. On blocking `decision_request`, expired responses return the receipt, `fallback_option_id`, and expiry instructions while omitting unresolved pins; non-expired JSON responses up to 64 KiB include full unresolved pins and copy edits, while larger JSON responses shorten unresolved pins and copy edits, preserve `note`, and include `full_comments` (`bb loop show <id> --json`), with image parts bounded separately. Run `bb loop show <id> --json` whenever you need omitted or full untruncated feedback (edits, pins, notes, summaries, or reversal details). When `redirect_direction` is `rethink`, drop the rejected layout and propose a new approach instead of tweaking the same one. A reversal supersedes the earlier choice. Switch to `reversed_to_option_id` immediately and follow `reversal_message`.

After expiry, proceed with your best judgment and immediately call `decision_update_expired`. The human can inspect your choice and reverse it to another listed option.

```json
{
  "decision_id": "#14",
  "chosen_option_id": "bold",
  "summary": "Sent the bold proof to print because the headline fit at full size.",
  "artifact": { "kind": "image", "path": "proofs/final.png", "alt": "Final magenta proof" }
}
```

For a different approach, replace `chosen_option_id` with `custom_choice_label`. Include exactly one. The updated `artifact` is optional.

If an `open` or `in_progress` native decision (`decision_request` or `bb loop ask`) no longer applies, call `decision_withdraw` with `{"decision_id":"#14","reason":"Sent a newer cut"}`. Only the thread or crew seat that asked can withdraw it; threadless decisions created outside a thread can be withdrawn from a terminal via `bb loop withdraw` without an originating thread or crew seat. The card leaves the active queue, moves to withdrawn history with the recorded reason, and records no choice.

## Use the CLI

All commands accept `--json`. Use a full ID, a number such as `14`, or a quoted `'#14'`. Run `ask` inside the requesting thread for automatic delivery and conversation anchoring. Pass `--turn-id`, `--message-id`, or `--excerpt` to set explicit anchor metadata. Outside a thread, pass `--project` and read the result with `show`.

```sh
bb loop ask --project proj_1 --subject "Print date" --header "When should we print?" \
  --options-json '[{"id":"fri","label":"Friday","summary":"Meet the current schedule"},{"id":"mon","label":"Monday","summary":"Allow another proof"}]' \
  --artifact-json '{"kind":"cards","items":[{"label":"Proofs","value":"2 passed"}]}' \
  --mode async --expires 60 --urgency normal --json
bb loop list --tab needs_you --project proj_1 --limit 20 --json
bb loop list --expired-only --json
bb loop show 14 --json
bb loop answer 14 --option fri --note "Use matte stock" --json
bb loop update-expired 15 --option mon --summary "Requested another proof" --json
bb loop update-expired 16 --custom "Wednesday" --summary "Reserved the next press slot" --json
bb loop reverse 15 --option fri --message "Keep the Friday slot" --json
bb loop withdraw 17 --reason "Sent a newer cut" --json
bb loop health --project proj_1 --include-dormant --json
bb loop metric set --project proj_1 --function design --key proofs --label "Approved proofs" \
  --value 2 --delta +1 --provenance measured --href https://example.org/proofs --ttl-hours 48 --json
bb loop metric delete --project proj_1 --function design --key proofs --json
bb loop sync --project proj_1 --json
```

List tabs are `needs_you`, `in_progress`, `expired_decided`, and `all`. Use `--expires none` for no deadline. Metric provenance can be `measured`, `owner-reported`, or `cited-not-observed`.
