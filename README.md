# Agent Loop (`bb-plugin-agent-loop`)

Plugin ID: `agent-loop`

Compare agent decisions visually in one-click Loop or Inbox, jump to thread context, reverse expired picks, and check project health inside BB App (`>=0.49.0`).

## Install

From Git using a release semver range (requires a published `vX.Y.Z` tag):

```sh
bb plugin install git:https://github.com/apollostreetcompany/bb-agent-loop.git@^0.2.0
```

If a branch or tag collides with a bare range string, use the explicit `@semver:` prefix:

```sh
bb plugin install git:https://github.com/apollostreetcompany/bb-agent-loop.git@semver:^0.2.0
```

From a local checkout:

```sh
bb plugin install /path/to/bb-agent-loop
```

Git installs run `npm install --omit=dev --omit=optional --ignore-scripts` and compile `dist/` automatically using BB's bundled toolchain. To upgrade later compatible releases, run `bb plugin update agent-loop`.

## Features

- **Loop mode by default and 1-click pop-up:** Opening **Decisions** lands directly in card-by-card Loop triage (`Loop (N) | Inbox | Company`). Outside Agent Loop screens, click the floating `Loop` pill, press `Mod+Shift+L`, or click a card in the expanded dock strip to open the floating triage pop-up right over your current thread.
- **One-click A vs B picking with Undo:** One-click mode defaults to on (persisted per browser). On 2-option open `compare` cards in Loop or the pop-up, clicking Option A or Option B (or pressing `A` / `B`) shows an immediate sending notice with an up to 2-second cancelable Undo window before dispatching to the agent (switching cards or views, closing the pop-up, or unmounting flushes immediately). Single-option approval cards (`ship`) act in one click; 3-option cards with previews on all three default to `compare` (select then submit, no inline `Pick`), while `stage` cards preview on row click and expose an inline `Pick` button. Toggle 1-click off to return to select-then-submit.
- **Dual-pane Inbox and spatial comment pins:** Switch to **Inbox** for a dual-pane layout covering `Needs you`, `In progress`, and `Expired & decided`. Open any decision in full-screen inspect to review HTML/SVG mockups, images, videos, diffs, code, markdown, or structured cards, place coordinate-pinned comments, and send comment batches on active (`open` or `in_progress`) and `expired` decisions (`decided` and `reversed` cards cannot send comment batches).
- **Conversation anchor:** When a decision is created from `decision_request`, `interaction.pending`, `crew`, or `bb loop ask`, Agent Loop captures best-effort anchor metadata (`rowId`, `turnId`, `messageId`, `itemId`, `toolCallId`, `interactionId`, `seq`, `messageSeq`, `timestamp`, and a plain-text `excerpt`), which may be partial or `null`. **Jump to context** opens the originating thread and scrolls to and highlights the matched row when present, falling back to opening the thread.
- **Expired retention and reversal:** Async decisions default to a 60-minute expiry and blocking decisions to 30 minutes (or `null` / `--expires none` for no deadline). Expired cards remain in history so agents can log what they chose via `decision_update_expired`, and humans can reverse a decided or expired choice to another listed option (notifying the originating thread or crew seat when present; threadless CLI decisions save locally).
- **Automatic bridges:** Pending BB provider approvals and questions bridge into the same queue and settle natively (multi-question provider forms with additional required questions must be answered in the originating thread). When the `crew` plugin is installed, open human questions and merge requests sync automatically (with history fallback) and replies route back to the current seat address even after a handover.
- **Company and function health:** The **Company** view scores each active project and function (0 to 100) from thread state, open decisions, and optional `crew` and `automations` data. Configure display names, `functionAliases`, `functionOrder`, and `hidden` in `.bb/health.json`, and supply custom metrics via `.bb/health.json` or `bb loop metric`.
- **Standing visual instructions:** Agent Loop contributes standing instructions (`bb.agents.contributeInstructions`), static instructions on `decision_request`, and the bundled `agent-loop` skill instructing agents across every crew seat and thread to present decisions visually and default to 2 options (A vs B) with previews on both. Per BB's session lifecycle, updated instructions apply the next time a thread's provider session starts or restarts.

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
- `decision_status` — Inspect recent choices, notes, comment pins, and reversals for the current thread or crew seat.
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

Decisions, events, and metadata live locally in BB's plugin SQLite database (`<bb-data-dir>/plugins/agent-loop/data.db`). Image and video assets are stored content-addressed beside it. No external network service or account is required.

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
