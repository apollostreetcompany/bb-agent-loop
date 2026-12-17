Keep agent choices moving without reading long thread messages or losing your place.

## What you get

- **Loop triage and pop-up:** Open Decisions into card triage, or click the corner pill (`Mod+Shift+L`) outside Agent Loop screens to open the pop-up. Pick 2-option Compare A or B in one click (up to 2s Undo), or toggle 1-click off.
- **Dual-pane Inbox, inline copy Edit, and Draw:** Browse decisions by status (`Needs you`, `In progress`, `Expired & Decided`). Open a decision to see its options beside the preview. On active cards, open Inspect to edit text directly in HTML previews (`Edit` mode), pin comments on a preview (`Comment` mode), or draw and paste (`Cmd+V`) PNG, JPEG, or WebP sketches up to 5 MiB (`Draw` mode). Expired, decided, reversed, and withdrawn cards are read-only for `Edit` and `Draw`.
- **Delivery and tool limits:** Direct BB thread replies attach sketches as native image parts (falling back to the local asset URL if attachment fails). Crew replies cap the entire message body at 20,000 chars while keeping the local sketch asset URL. Blocking tool responses abbreviate payloads above 64 KiB, and `decision_status` returns bounded summaries (20 edits at 500 chars/side, 5 pins, up to 3 sketches totaling 10 MiB); pass your decision number to `bb loop show` with `--json` for full untruncated feedback.
- **Structured redirects:** Click `None of these` (or `Not yet` on `ship` cards, shortcut `X`), pick `Refine` or `Rethink from scratch`, select any critique chips (`Too wordy`, `Too busy`, `Wrong tone`, `Off-brand`, `AI slop`, `Too generic`), optionally add a note or sketch, and press `Send redirect`.
- **Per-project preview themes:** Add optional `.bb/preview.json` design tokens (light and dark CSS variables such as `--background`, `--foreground`, `--primary`, `--card`, `--border`, `--radius`) and CSS files stored inside the project folder; theme loading strips `@import` and external `url(...)` rules from injected theme CSS.
- **Conversation anchors:** Jump back to thread context using best-effort row, turn, message, sequence, and excerpt metadata.
- **Expiry and reversal:** Timed-out decisions stay in history. Agents log picks via `decision_update_expired`; reverse decided or expired picks to another listed option (notifies thread/crew when present; threadless CLI entries save locally).
- **Project health:** Open Company for project and function scores (0 to 100) from threads, decisions, and optional Crew or Automations data, plus custom metrics and `.bb/health.json` aliases.

## How it works

Agent Loop registers `decision_request`, `decision_update_expired`, `decision_status`, and `decision_withdraw`, ships the `agent-loop` skill with 2-option visual templates, and adds standing instructions favoring two distinct visual options with previews on both and a new approach after a `rethink` redirect. A video or image artifact plays/shows in the card (and omits mismatched option previews when showing one video or image). Decisions can be withdrawn by the asking agent via `decision_withdraw` or CLI (`bb loop withdraw`), which sets a `withdrawn` state in `Expired & Decided` history. Data stays in BB's local SQLite database, with uploaded images, sketches, and videos in an `assets` folder beside it. The `bb loop` CLI provides `ask`, `list`, `show`, `answer`, `update-expired`, `reverse`, `withdraw`, `gc`, `health`, `metric`, and `sync`.

## Requirements

BB App `0.49.0+` and Node.js `22.18.0+`. No external account or service is required. Optional `crew`, `automations`, and `push-notifications` integrations activate automatically.
