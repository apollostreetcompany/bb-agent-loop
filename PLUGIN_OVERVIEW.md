Keep agent choices moving without reading long thread messages or losing your place.

## What you get

- **Loop triage and pop-up:** Open Decisions into card triage, or click the corner pill (`Mod+Shift+L`) outside Agent Loop screens to open the pop-up. Pick 2-option Compare A or B in one click (up to 2s Undo), or toggle 1-click off.
- **Dual-pane Inbox:** Browse `Needs you`, `In progress`, and `Expired & decided` beside the artifact. Drop spatial comment pins on HTML/SVG mockups, images, diffs, or code and send batches on active or expired cards.
- **Conversation anchors:** Jump back to thread context using best-effort row, turn, message, sequence, and excerpt metadata.
- **Expiry and reversal:** Timed-out decisions stay in history. Agents log picks via `decision_update_expired`; reverse decided or expired picks to another listed option (notifies thread/crew when present; threadless CLI entries save locally).
- **Project health:** Open Company for project and function scores (0 to 100) from threads, decisions, and optional Crew or Automations data, plus custom metrics and `.bb/health.json` aliases.

## How it works

Agent Loop registers `decision_request`, `decision_update_expired`, `decision_status`, and `decision_withdraw`, ships the `agent-loop` skill with 2-option visual templates, and adds standing instructions favoring two visual options with previews on both. A video or image artifact plays/shows in the card (and omits mismatched option previews when showing one video or image). Decisions can be withdrawn by the asking agent via `decision_withdraw` or CLI (`bb loop withdraw`) which promotes the decision to a `withdrawn` state, keeping it in `Expired & decided` history. Data stays in BB's local SQLite database, with uploaded images and videos in an `assets` folder beside it. The `bb loop` CLI provides `ask`, `list`, `show`, `answer`, `update-expired`, `reverse`, `withdraw`, `gc`, `health`, `metric`, and `sync`.

## Requirements

BB App `0.49.0+` and Node.js `22.18.0+`. No external account or service is required. Optional `crew`, `automations`, and `push-notifications` integrations activate automatically.
