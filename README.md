# Agent Loop (`bb-plugin-agent-loop`)

Plugin ID: `agent-loop`

Compare agent decisions visually in one-click Loop or Inbox, jump to thread context, reverse expired picks, and check project health inside BB App (`>=0.49.0`).

## Install

From Git using a release semver range (requires a published `vX.Y.Z` tag):

```sh
bb plugin install git:https://github.com/apollostreetcompany/bb-agent-loop.git@^0.4.0
```

If a branch or tag collides with a bare range string, use the explicit `@semver:` prefix:

```sh
bb plugin install git:https://github.com/apollostreetcompany/bb-agent-loop.git@semver:^0.4.0
```

From a local checkout:

```sh
bb plugin install /path/to/bb-agent-loop
```

Git installs run `npm install --omit=dev --omit=optional --ignore-scripts` and compile `dist/` automatically using BB's bundled toolchain. To upgrade later compatible releases, run `bb plugin update agent-loop`.

## Features

- **Loop mode by default and 1-click pop-up:** Opening **Decisions** lands directly in card-by-card Loop triage (`Loop (N) | Inbox | Company`). Outside Agent Loop screens, click the floating `Loop` pill, press `Mod+Shift+L`, or click a card in the expanded dock strip to open the floating triage pop-up right over your current thread.
- **One-click A vs B picking with Undo:** One-click mode defaults to on (persisted per browser). On 2-option open `compare` cards in Loop or the pop-up, clicking Option A or Option B (or pressing `A` / `B`) shows an immediate sending notice with an up to 2-second cancelable Undo window before dispatching to the agent (switching cards or views, closing the pop-up, or unmounting flushes immediately). Single-option approval cards (`ship`) act in one click; 3-option cards with previews on all three default to `compare` (select then submit, no inline `Pick`, except cards with any video or mismatched image previews, which render in `stage` layout), while open `stage` cards preview on row click and expose an inline `Pick` button when 1-click mode is on. Toggle 1-click off to return to select-then-submit.
- **Dual-pane Inbox, inline copy `Edit`, spatial pins, and `Draw`:** Switch to **Inbox** for a dual-pane layout covering `Needs you`, `In progress`, and `Expired & Decided`, or open full-screen Inspect to review HTML/SVG mockups, images, videos, diffs, code, markdown, and structured cards. On active (`open` or `in_progress`) cards, Inspect offers `Interact`, `Comment`, and `Draw` modes, with `Edit` available for HTML previews: edit HTML copy inline (`data-copy-slot` elements or supported text elements such as headings, paragraphs, and buttons in `Edit` mode) into whitespace-normalized `before -> after` wording diffs (up to 50 edits, 4,000 chars per side), place coordinate-pinned comments, or draw and paste (`Cmd+V`) PNG/JPEG/WebP sketches (up to 5 MiB).
- **Feedback delivery routes and size limits:** Direct BB thread replies deliver copy edits in text and attach sketches as native `localImage` parts (falling back to text with the local asset URL if attachment fails). Crew replies cap the entire message body at 20,000 chars, Crew merge notes cap at 2,000 chars, and bridged free-text answers cap at 4,096 chars (always keeping the local `Sketch:` asset URL when truncated); approval and non-free-text bridges send notes, edits, pins, or sketches as a separate follow-up message. Blocking `decision_request` abbreviates payloads above 64 KiB, and `decision_status` returns bounded summaries (20 edits at 500 chars/side, 5 pins at 240 chars/pin, 500-char notes, 1,000-char reversal messages, up to 3 sketches totaling 10 MiB); pass your decision ID or number to `bb loop show <id> --json` for full untruncated feedback.
- **Read-only and expired card feedback:** `expired` cards are read-only for `Edit` and `Draw` while still supporting comment pins and follow-up messages; `decided`, `reversed`, and `withdrawn` cards are read-only for `Edit`, `Draw`, and comment changes.
- **Structured redirects:** Click **None of these** (or **Not yet** on `ship` cards, shortcut `X`), choose `Refine` or `Rethink from scratch`, select any critique chips (`Too wordy`, `Too busy`, `Wrong tone`, `Off-brand`, `AI slop`, `Too generic`), optionally add a note or attach a sketch (`Sketch / paste`), and press `Send redirect`.
- **Per-project preview themes (`.bb/preview.json`):** Add an optional `.bb/preview.json` file (`tokens.light`, `tokens.dark`, and `cssFiles` pointing to CSS files stored inside the project folder) so HTML mockups inherit your project's CSS variables (`var(--background)`, `var(--foreground)`, `var(--primary)`, `var(--card)`, `var(--border)`, `var(--radius)`) in both light and dark modes. Theme loading enforces realpath containment inside the project's configured source folder for local sources, enforces normalized relative paths inside the source folder on remote project hosts, and strips `@import` rules and external `url(...)` references from injected theme CSS.
- **Conversation anchor:** When a decision is created from `decision_request`, `interaction.pending`, `crew`, or `bb loop ask`, Agent Loop captures best-effort anchor metadata (`rowId`, `turnId`, `messageId`, `itemId`, `toolCallId`, `interactionId`, `seq`, `messageSeq`, `timestamp`, and a plain-text `excerpt`), which may be partial or `null`. **Jump to context** opens the originating thread and scrolls to and highlights the matched row when present, falling back to opening the thread.
- **Expired retention and reversal:** Async decisions default to a 60-minute expiry and blocking decisions to 30 minutes (or `null` / `--expires none` for no deadline). Expired cards remain in history so agents can log what they chose via `decision_update_expired`, and humans can reverse a decided or expired choice to another listed option (notifying the originating thread or crew seat when present; threadless CLI decisions save locally).
- **Automatic bridges:** Pending BB provider approvals and questions bridge into the same queue and settle natively (multi-question provider forms with additional required questions must be answered in the originating thread). When the `crew` plugin is installed, open human questions and merge requests sync automatically (with history fallback) and replies route back to the current seat address even after a handover.
- **Company and function health:** The **Company** view scores each active project and function (0 to 100) from thread state, open decisions, and optional `crew` and `automations` data. Configure display names, `functionAliases`, `functionOrder`, and `hidden` in `.bb/health.json`, and supply custom metrics via `.bb/health.json` or `bb loop metric`.
- **Standing visual instructions:** Agent Loop contributes standing instructions via `bb.agents.contributeInstructions` (use `decision_request` by default, favor two distinct visual options with previews on both, propose a new approach after a `rethink` redirect, and apply returned copy edits), static `decision_request` tool instructions (adds `data-copy-slot` tagging, `.bb/preview.json` CSS variable styling, applying returned `copy_edits` and attached sketches, and using `bb loop show <id> --json` for untruncated wording), and the bundled `agent-loop` skill (2-option JSON templates with `data-copy-slot` and `.bb/preview.json` variables, tool-result caps, and applying returned copy edits and sketches). Per BB's session lifecycle, updated instructions apply the next time a thread's provider session starts or restarts.

## Optional crew file snippet

`bb.agents.contributeInstructions` applies automatically to every new or restarted BB thread, including crew seats. If your team also wants to pin the visual 2-option rule directly inside a `crew.yaml` file (remember BB enforces a 4,096-character total per seat for role plus instructions):

```yaml
instructions: |
  Use decision_request for every human choice instead of prose walls or
  crew_send(to: "human", kind: "question"). Default to 2 visual options
  (A vs B) with a preview on both (HTML/SVG mockup, image, diff, code, or
  cards), distinct tradeoff summaries, and recommended: true on your pick.
  Use 3-5 options only when irreducible, and 1 option (variant: ship) only
  for single-action approval gates (use 2 options to record a decline).
  Reserve crew_send(to: "human", kind: "info") for updates needing no reply.
```

## Agent tools

- `decision_request` — Create an `async` or `blocking` visual decision with `visual_artifact` and 1 to 5 options.
- `decision_update_expired` — Record the option (or `custom_choice_label`) chosen after expiry with a summary and optional artifact.
- `decision_status` — Inspect recent choices, notes, comment pins, copy edits, redirect signals, attached sketch images, and reversals for the current thread, crew seat, or threadless decisions in the current project.
- `decision_withdraw` — Withdraw your own open decision with a reason. It leaves Needs you and records no choice.

A `video` or `image` artifact plays/shows in the card (and omits mismatched option previews when showing one video or image). Decisions can be withdrawn via `decision_withdraw` or CLI (`bb loop withdraw`) which sets a `withdrawn` state, keeping it in history.

See [skills/agent-loop/SKILL.md](skills/agent-loop/SKILL.md) for the field reference and ready-to-copy 2-option templates (enforced character and validation limits live in [lib/agent-tools.ts](lib/agent-tools.ts)).

## CLI (`bb loop`)

Every subcommand supports `--json`.

```sh
bb loop ask --project proj_1 --subject "Print date" --header "When should we print?" \
  --options-json '[{"id":"fri","label":"Friday","summary":"Meet schedule"},{"id":"mon","label":"Monday","summary":"Add one review"}]' \
  --artifact-json '{"kind":"cards","items":[{"label":"Proofs","value":"2 passed"}]}' \
  --turn-id turn_12 --message-id msg_34 --excerpt "Final proof check" --json
bb loop list --tab needs_you --project proj_1 --limit 25 --json
bb loop list --expired-only --json
bb loop show 14 --json
bb loop answer 14 --option fri --note "Use matte stock" --json
bb loop update-expired 15 --option mon --summary "Added one review" --json
bb loop reverse 15 --option fri --message "Keep Friday" --json
bb loop withdraw 17 --reason "Sent a newer cut" --json
bb loop health --project proj_1 --include-dormant --json
bb loop metric set --project proj_1 --function design --key proofs --label "Approved proofs" --value 2 --json
bb loop metric delete --project proj_1 --function design --key proofs --json
bb loop sync --project proj_1 --json
```

## Storage and privacy

Decisions, events, and metadata live locally in BB's plugin SQLite database (`<bb-data-dir>/plugins/agent-loop/data.db`). Image, sketch, and video assets are stored content-addressed beside it. No external network service or account is required.

## Development

```sh
npm run typecheck
npm test
npm run check:copy
bb plugin types --check
npm run build
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, dependency rules, and pull request guidelines.

## License

[MIT](LICENSE)
