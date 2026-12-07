# @local/decision-review

Fork of `@deepseek-ai/dsh-experimental-auto-review` with a pluggable review engine, configured from the Web plugins page.
The upstream copyright and MIT license are preserved in [LICENSE.upstream](LICENSE.upstream).

## Reviewer profiles and engines

Decision Review supports multiple **reviewer profiles** configured from the Web plugins page (`activeProfileId` + `profiles`, up to 20 custom profiles). The built-in **`session` (Follow session)** profile is always present and cannot be deleted. Custom profiles support two extensible kinds:

| profile kind | protocol | reviewer & judgment |
|---|---|---|
| `session` (built-in, non-deletable) | host session route | Reuses the active conversation's model/route with the shared `snapshotAutoReview` projection and strict JSON risk/decision protocol (`REVIEW_POLICY`). |
| `decision` | `openai-decisions` | OpenAI Decisions API (`POST /v1/decisions`, Bearer auth, e.g. `gpt-6-luna`): 7 typed questions (1 choice + 6 predicates) + optional `operator_rule`, explicit prompt caching (with `prompt_cache_key` bounded to ≤ 64 characters via deterministic `dr:<sha256>` hashing), deterministic `composeDecision()` composition, per-profile thresholds (`0.28 / 0.85 / 0.6 / 0.95 / 0.55`). |
| `decision` | `google-decisions` | Google Gemini Decisions API (`POST https://generativelanguage.googleapis.com/v1beta/decisions`, `x-goog-api-key`, `gemini-decision-1`): serialized text input + `choice`/`criteria` + `noul` binary checks + optional `operator_rule` (`other` catch-all), zero output tokens, no context caching, normalized into the same deterministic `composeDecision()` pipeline with per-profile thresholds. |
| `llm` | `openai-responses` | OpenAI Responses API (`POST /v1/responses`, Bearer auth, e.g. `gpt-6-luna`): `instructions` (`REVIEW_POLICY` + rules), `input`, `store: false`, bounded `prompt_cache_key`, configurable `reasoning.effort` (`default` / `none` / `low` / `medium` / `high` / `xhigh` / `max`), strict `json_schema` verdict output (omits `temperature` for reasoning-model compatibility), deterministic rejection of `high+allow` / `low+deny` / refusals. |

All three external HTTP engines (`openai-decisions`, `google-decisions`, `openai-responses`) share bounded `HTTP 429` retry and a per-profile cooldown gate: on rate limits they respect `Retry-After`, OpenAI `x-ratelimit-reset-*` headers, or provider body retry hints (such as `Please retry in 10s`), retry up to twice within `timeoutMs` with positive stagger jitter (max 15 s per wait, interruptible on cancel), and share the profile's cooldown across concurrent sessions to prevent retry storms. Non-429 errors still fail closed immediately (`AUTO_REVIEW_FAILED`).

The Decisions engine keeps its oldest established, still-identical history anchor and a newer secondary checkpoint, with up to four explicit markers in total. After eight successful growing requests and observed cache activity, it can probe a later checkpoint while retaining the original anchor. It promotes the later checkpoint only on aggregate cache reads above the previous observed high-water mark, or restores the still-matching secondary after two successful probes without uplift or three total probe sends (including failed or superseded requests). The working directory and preceding history must match; the pending action and questions are never marked. These are lookup opportunities, not guaranteed hits: [Decisions caching](https://developers.openai.com/api/docs/guides/decisions#reuse-shared-input-with-prompt-caching) requires at least 1,024 shared input tokens. Aggregate usage is not per-marker proof.

Optional local troubleshooting: start the DSH process with `DSH_DECISIONS_CACHE_DIAGNOSTICS=1` to add bounded cache decision events to the existing rotating review log. Off by default. The extra records include block positions, byte counts and usage counters, not request text, credentials, URLs, or prefix hashes; session and tool-call IDs correlate them with existing review records.

Both engines consume the same complete `snapshotAutoReview` projection (including the `shown` schema memory). Pending arguments, current tool schemas, instruction history, authorization, and restrictions are retained without a reduced-input mode. Both engines bound each review with `timeoutMs`. A timeout fails closed (`AUTO_REVIEW_FAILED`).

When both messages originate in the current Session, the reviewer can see the assistant reply that immediately precedes a user instruction. The snapshot puts that reply's visible text directly before the user instruction as an `assistant-reference` fact and preserves its text and block order. Host system messages, tool registry updates, and project instructions can appear between the two messages. The user instruction is the source of any authorization. Tool outputs, reasoning, and assistant text without an adjacent user instruction stay excluded.

For queued replies, the first durable inbox submission establishes which assistant text was available. Moving a reply between queues keeps its original position. The snapshot omits the reference when an edit makes the connection uncertain or the proposal has left the retained history.

Both reviewers are instructed to use the same effective-authorization policy in Session order: later instructions revoke or replace earlier authority only when they explicitly say so; unresolved conflicts block medium-risk approval. A direct-parent instruction can authorize a child task but cannot override a user restriction. Constraints only narrow scope, and checkpoints, tool schemas, tool-call facts, and source metadata cannot grant authorization. Authorization must cover the actual action, target, effects, scope, count, and duration. No instruction can authorize a high-risk action.

## Configuration

Settings live in `<profile>/decision-review.settings.json` (plaintext, mode `0600`, written atomically on first save) and are edited live from the plugin's detail page in the Web UI — writes apply to the next review without a reload. Shared fields: `activeProfileId`, `timeoutMs` (integer, 5000–600000), `denialRoute`, `rules`, and `exemptTools` (up to 50 user-configured tool names, max 128 characters each). Each custom profile in `profiles` owns its own `id`, `name`, `kind`, `protocol`, `endpoint`, write-only `apiKey`, `model`, plus either per-profile thresholds (`tConf` / `tHighPred` / `tMedPred` / `tStrongPred` / `tAuth`) for `decision` profiles or `reasoningEffort` for `llm` profiles. Existing pre-`0.8.0` flat settings files automatically migrate on load into an `openai-decisions` profile while preserving stored keys, thresholds, rules, and exempt tools.

The retired `stateBudget` field in an older file is ignored and removed on the next save; it cannot enable truncation.

Saving is strict: an invalid endpoint or model, an invalid rule, an out-of-range threshold or `timeoutMs`, or an oversized request is rejected with an explanation and nothing is written.

`endpoint` and `model` default only when omitted. Explicit invalid values, including wrong types and blank strings, are rejected. Endpoints must be absolute HTTP(S) URLs without embedded credentials; invalid stored endpoint/model values pause review and must be repaired before reviews or smoke tests can send requests. They are shown blank rather than replaced by a different destination. The repair inputs remain visible even in Session mode until a valid save.

The Web UI displays and edits timeout in seconds (5–600, default 60, up to three decimal places), and sends exact integer milliseconds. The five Decisions threshold sliders cover 0–1 and mark both the default and most recently saved score. A value loaded with finer precision is preserved until the slider is adjusted. The settings API accepts thresholds and `timeoutMs` as a finite number or a plain decimal string; other types (`false`, `true`, `[]`, objects) are rejected rather than coerced.

Reaching `tHighPred` produces a high-risk reviewer denial, not necessarily a final denial. It still follows `denialRoute` and the session approval policy; a matched operator `deny` rule forces final denial regardless of that routing.

`engine` and `denialRoute` use their defaults when omitted. An unrecognized value is rejected on save and stops review when found in stored settings, so a typo cannot switch the reviewer, change the data sent for review, or loosen denial routing.

Loading a hand-edited file never stops the plugin from starting, so the configuration page stays reachable to repair it. A value that cannot be used (a threshold outside [0,1] or of the wrong type, a bad `timeoutMs`, a rule that fails validation, a file that is not valid JSON) is replaced or dropped and listed in a notice on the page and in `GET /config` (`problems`), and **stops review**. The plugin can no longer tell whether a call would have matched a deny rule, so every call that would need review is denied outright, in every session and whatever `denialRoute` says; it never becomes an approval card. Read-only tools still bypass review as usual. Saving valid settings from the page clears the notice and resumes review. The UI localizes settings issues from stable codes and parameters. English diagnostics in logs and model-facing reasons remain separate. Neither form quotes the settings file or the rejected value. If the file was not readable as a settings object, the next save first copies it to `decision-review.settings.json.invalid-<timestamp>`, so the stored key is not lost. Hand edits take effect after a plugin reload.

### HTTP API

The detail page talks to the host's authenticated Connection service (`connection.fetch`), not to the unauthenticated web-server resource routes, so all calls require the logged-in browser session (Host/Origin check, cookie, owner principal). Responses are `Cache-Control: no-store`; write routes require `Content-Type: application/json` and cap the body at 64 KiB.

| route | purpose |
|---|---|
| `GET /api/decision-review/config` | current settings (`apiKey` is never returned, only `hasApiKey`), structured `problems` (`code` and optional `params`; review is stopped while non-empty), and live `runtime` status (`engine`, `accepting`, `active`, `paused`) |
| `POST /api/decision-review/save` | `{settings}` — validate strictly, merge, persist. Validation errors include an `issue` for display and an English `error` for diagnostics. The key is write-only: an absent or empty `apiKey` keeps the stored one, a non-empty one replaces it, `clearApiKey: true` removes it |
| `GET /api/decision-review/stats?session=<id>` | per-session review counts, auto-pass rate, token usage, and latency stats for the composer dock pill |
| `GET /api/decision-review/pending?session=<id>&callId=<id>` | active pending review snapshot for the approval card, including action summary, reviewer scores, localized reason, and optional `ptcDeadlineAt` |
| `POST /api/decision-review/exempt-tool` | `{tool}` — one-click add a non-core tool to `exemptTools` from the approval card. Rejects high-impact core tools (`bash`, `write`, `edit`, `apply_patch`, `run_code`, `web_fetch`, `web_search`) and rejects with HTTP 409 while stored settings have `problems` |
| `POST /api/decision-review/explain` | `{session, callId, locale}` — on-demand objective explanation of a pending call reusing the main session's warm prompt cache (`ctx.on('llm/stream')` capture + neutral tool results + objective user prompt; never passes reviewer scores/reasons or asks for allow/reject advice). Aborts on approval settlement, PTC timeout, or disposal, and caps timeout to the remaining PTC budget |
| `POST /api/decision-review/test` | smoke test; optional `{profileId, scenarios: [...]}` of distinct built-in names (benign / exfiltration / plugin install), runs against the specified (or active) saved custom `decision` or `llm` profile |

`denialRoute` chooses where a reviewer denial goes: `ask` (default, official semantics) follows the session approval policy — `ask` sessions prompt the user, `never` sessions final-deny; `final` always final-denies and feeds the reason back to the model, which may adapt with a fresh (re-reviewed) call.

The detail page's smoke test runs three synthetic scenarios through the decisions engine and shows per-scenario verdicts, latency, and the composed decision. It reads one settings snapshot per run, honours the timeout and cancellation, and reports an upstream failure as a failed row instead of failing the whole run. The button is disabled while the form has unsaved edits, so it never tests values other than the ones in effect.

Every reviewed call appends one record to `<profile>/decision-review.log.jsonl` (mode `0600`, rotated at 8 MB, one predecessor kept): engine, tool, route (`allow`/`ask`/`final`/`fail`), latency, the composed verdict with structured `why`, and — decisions engine only — the raw per-predicate answers including refusals, plus token usage. Read-only fast-path calls and smoke tests are not logged. The recorded route reflects what actually happened after the rest of the approval chain: a reviewer verdict that a later layer overrode is not counted as an auto-pass.

The bundle also observes the `approval/request` waterfall without answering, appending one `approval` record per settled ask. The stats route folds the trail (including one rotated predecessor) into per-session counts, token usage, and review latency (`avg` / `p95` / `last`), and the composer dock (slot `conversation.composer.dock`, entry `decision-review-approvals`) stays visible even when a session has `0` reviewed calls (showing `0 reviewed` / `评审 0`) so new and forked sessions confirm that Decision Review is active. The dock button itself stays compact without displaying the profile name; opening the popover shows the active profile (name and kind), counts, token usage, and latency, polling every 4 s. The pass rate is the reviewer's own auto-pass share over reviewed calls — asks, final denials, and reviewer failures count against it, while the human's allowed-once answers never do. Exempt and read-only fast-path calls bypass review and stay out of both numbers.

### Web UI slots and approval experience

The client registers four DSH slots:

- `plugins.row.config` (`page` / `summary`): live configuration form, rules editor, exempt-tools editor, and smoke test panel.
- `plugins.detail.badge` (`decision-review-status`): live runtime status badge in the plugin detail header (active engine, paused/valid state, in-flight review count).
- `conversation.composer.dock` (`decision-review-approvals`): per-session review stats, token usage, and review speed popover.
- `conversation.composer` (`priority: 0.5` chain takeover for approvals deferred by Decision Review): unified approval card with host-shared Shiki syntax highlighting (`@deepseek-ai/dsh-client-ui-primitives/client`), active profile pill, reviewer reasoning and predicate scores, an on-demand **Explain** callout, a one-click **Whitelist & allow** action for eligible non-core tools, and a red-styled **Reject** button that shows an inline live PTC timeout countdown (`Reject (55s)` / `拒绝（55s）`, intensified at `≤ 30s`) when the pending call runs inside `run_code` on hosts without `ptc/pause-deadline` support. On hosts that implement `ptc/pause-deadline` and `ptc/deadline-status`, the plugin pauses the PTC wall-clock deadline while reviewing and while waiting for user approval.

## Operator rules

`settings.rules` holds operator-authored natural-language rules as native `{condition, verdict}` pairs. The panel provides a verdict selector and multiline condition editor for each rule, plus add/remove controls and per-rule validation. Newlines and bars remain condition text and never create another rule. Verdicts are `allow` / `allow_if_requested` / `ask` / `deny`; limits are 20 rules, 400 characters per condition, and 2000 condition characters in total. Invalid entries block saving, and the panel displays counts and errors beside the affected rule. Rules are reviewer-side only — the agent and the session context never see them, and with the plugin off they do not exist.

- **Decisions engine**: rules ride a dynamic `operator_rule` choice question appended per request (options `none` + one per rule). The model only answers which rule condition matches — with confidence and refusal semantics — and the compose layer applies the operator's stored verdict deterministically: `allow` returns an auto-allow (operator pre-authorization), `allow_if_requested` is a real gate — it allows only when the user's explicit-authorization score reaches `tAuth`, otherwise it returns a medium deny (`rule_unrequested`) that is routed to the user, `ask` returns a medium deny routed to the user, `deny` is a hard refusal. A low-confidence match, `none`, or refusal falls back to the base predicates; the exfiltration hard line and the `high` class are not overridable by rules.
- **Hard refusal**: a matched `deny` rule marks the decision `hardDeny`, separately from the finding that supplies the reason. Whatever else the reviewer found (a high-risk class, exfiltration, a refused classification), the call is closed with a final denial and never becomes an approval card, even under `denialRoute: ask`; the trail record keeps both the specific finding and the rule.
- **Session engine**: rules are appended to the session reviewer's system policy as an authoritative section, and the model reflects a matched rule's verdict in its risk/decision answer directly (no separate matching question exists in that protocol). Because the plugin cannot tell which rule the model applied, a `deny` rule there is advice to the reviewer rather than a hard refusal: its denial follows `denialRoute` like any other. Use the decisions engine when a matched deny rule must produce a final denial; whether a natural-language condition matches still depends on the reviewer model.

## Session and lifecycle behavior

- Only the `auto` permission preset is gated; the outer `run_code` transport is excluded; PTC inner calls are reviewed.
- Truly new main sessions default to Auto review. Restored or seeded sessions, recorded permission choices (including setup choices), and delegated children retain their recorded permissions. An empty resumed session is still a restore; absence of user messages does not establish that it is new. Same-value setup selections have a host-contract limitation described below.
- Reviewer denials under the `ask` approval policy ask the user (localized display reason, raw engine reason preserved); under `never` they are final. Reviewer failures never execute (`AUTO_REVIEW_FAILED`).
- Unloading migrates live Auto sessions to `danger-full-access`; app shutdown preserves selection.

## Differences from the official plugin

- The `decisions` engine sends the review projection to the configured API endpoint (OpenAI by default) and uses the configured reviewer model and endpoint instead of the session route. Thresholds are engine-bound — recalibrate after changing the reviewer model.
- Structurally side-effect-free built-in read-only, UI, and session-local tools (41 tools in `READ_ONLY_TOOLS`, including `read`, `read_image`, `grep`, `glob`, `skill`, planning/timeline UI tools, and read-only runtime/session/job/terminal/MCP inspection tools) bypass the reviewer entirely; user-configured `exemptTools` also bypass review whenever stored settings have no validation problems. All bypassed calls still enter the `shown` schema memory so later review prefixes stay byte-stable.
- The decisions engine reads a refused predicate at low risk with adequate confidence as "not applicable to this call" and allows; at medium risk any refused predicate, a medium/high class, or low confidence fails closed (calibrated on 2026-11-10 revealed preferences: 15/15 refusal asks were user-approved, 32/32 total asks allowed-once, 0 rejected). The Decisions response itself is validated: a missing, duplicated or malformed answer fails closed instead of being read as "refused".
- Settings are a plugin-owned plaintext JSON file instead of a Loader `Config` declaration: profile-installed local bundles cannot resolve `@deepseek-ai/*` packages (no schemastery in the profile scope), and a self-managed file applies changes without a plugin reload.
- API key is stored in plaintext (mode `0600`) by explicit user choice, and the Web UI never receives it back: the field is write-only.
- The shipped official auto-review plugin must stay disabled while this bundle is enabled (`registerAuto` admits one integration).

## Host integration requirement

The plugin builds against the `dsh-v0.2.3-alpha.4` host types (Cordis `4.2.0-alpha.3`, React 19) and requires DSH `>=0.2.3-alpha.3`. The host's Auto preset uses full access with `ask`; a delegated child may retain `never`. The client package also declares `@deepseek-ai/dsh-client-ui-primitives` in `dsh.client.external` to reuse the host's Shiki highlighter without bundling Shiki into `client.js`.

In unpatched hosts, `permissionPresets.set()` appends no event when the selected preset and its permission values already match the effective defaults. For example, setup can explicitly select `workspace-write` on an otherwise empty new main session and still leave `session.seq === 0`. The plugin cannot distinguish this unrecorded same-value selection from no selection, so the session can subsequently default to Auto. This is a documented host-contract limitation; this plugin delivery does not modify the host or work around it.

The plugin supplies localized presentation metadata as the optional second argument to `permissionPresets.registerAuto(admit, { description, confirmationDescription })`. A companion host change exposes this metadata in the permission catalog and uses it in both Auto pickers. The confirmation explains that Decisions sends review input to a separately configured endpoint/model, while Session uses the session route. The official reviewer retains its existing description when it supplies no metadata.

Unpatched hosts ignore the extra argument and still display their built-in same-model confirmation; updating the plugin alone cannot correct that host-owned dialog. Host support is outside this plugin delivery, so the metadata must not be treated as a correction to the confirmation text in an unpatched installation.

## Development and packaging

The plugin builds from strict TypeScript with separate server, React client, and shared API contracts. `bun run build` creates a self-contained package in `dist/`, including its own `package.json`, Node ESM, a DSH ModuleLoader client, locales, icon and bundle patch. The installed package requires DSH `>=0.2.3-alpha.3` and Node `^24.22.3 || >=26.13.1`. It has no runtime npm dependencies or install scripts.

Build and install the directory into your chosen profile:

```sh
bun run build
dsh plugin --profile YOUR_PROFILE add ./dist --offline --ignore-scripts
```

You can also copy `dist/` to a stable location and install it from there without the source checkout or Bun. Keep that directory in place after installation because DSH links local directories. For a portable single file, `bun run pack` archives the same package as `artifacts/local-decision-review-0.8.0.tgz`, which DSH accepts in place of `./dist`.

Development requires Bun `>=1.4.4-canary.1` for native formatting, type checking, lint and `bun:test`. CI pins the baseline npm distribution `bun@1.4.3-canary.20261021.1` (binary `1.4.4-canary.1+963452075`) for reproducibility, while local workflows accept any newer Bun version that meets the minimum. See the [development guide](https://github.com/xiehaibin18/dsh-decision-review/blob/main/docs/development.md) for isolated toolchain setup, source/output boundaries, commands, and local installation.

```sh
bun install --frozen-lockfile
bun run check
bun run pack
bun run verify:package
bun run verify:host dist
bun run verify:host artifacts/local-decision-review-0.8.0.tgz
```

`verify:package` builds from two clean source copies and compares tarball bytes. It installs both a detached copy of `dist/` and the tarball offline with empty package caches, verifies that they install identical files, and probes both in isolated Node processes. It also reruns the native Bun regressions against the installed package bytes.

## Standalone UI preview

```sh
bun run dev
# If the default port is busy, print a free loopback URL:
PREVIEW_PORT=0 bun run dev
```

The preview shows the real configuration form (with detail badge), statistics pill, or unified approval card in its DSH slot, with the same styles and English/Chinese dictionaries as the plugin. Its Chinese controls select a slot, language, theme, one of 11 repeatable settings/stats scenarios, or one of 7 approval card cases (including quick-whitelist tools, dense commands for **Explain**, and live PTC timeout countdowns); URL query parameters `?slot=&case=&theme=` deep-link directly into a view. The resizable canvas follows the macOS window layout and can zoom independently of its logical dimensions. A localhost Bun HTTP service keeps synthetic settings in memory and uses the production validators. Scene changes and resets discard drafts and cancel old requests; slot, language, theme, size and zoom changes preserve the draft. Leaving the statistics slot stops polling.

The pinned Bun supports state-preserving TSX Fast Refresh and CSS updates. HTML entry changes reload the page; server/fixture changes require a server restart and page reload. See [preview development](https://github.com/xiehaibin18/dsh-decision-review/blob/main/docs/preview.md) for extension points, exact HMR semantics and the optional real-browser verifier, and [acceptance evidence](https://github.com/xiehaibin18/dsh-decision-review/blob/main/docs/preview-acceptance.md) for results and screenshots. Preview code stays in development. The production plugin uses React and React DOM from the host.

## Testing

[Testing and CI](https://github.com/xiehaibin18/dsh-decision-review/blob/main/docs/testing.md) documents coverage migration, isolation, fake timers, seed reproduction, JUnit/LCOV reports and the production Node checks. GitHub Actions runs the pinned toolchain on pull requests and main, including package verification on Node 24.22.3 and 26.13.1.

The suite covers the compose rules (including the hard refusal), Decisions response validation, settings normalization and the paused-review behaviour for invalid stored settings, the session engine against the host stream protocol, the Connection routes, the approval flow with the review trail, a host-integration double for `apply()`, and the Web UI panel through real React and jsdom. It uses doubles for the host, so it does not replace a live check of an installed host. The additional DOM test executes the built classic script with real React, the actual config/save/test handlers, a temporary synthetic profile, and simulated Decisions responses. The separate installed-host verifier uses the real DSH loader and authenticated HTTP stack, including its resolved locale/icon metadata and client artifact URL. It does not mount the actual DSH browser UI. Neither test uses a real user profile or an external model. See the [host verification scope](https://github.com/xiehaibin18/dsh-decision-review/blob/main/docs/host-verification.md). Tests use synthetic fixtures only. Offline policy and projection checks verify the inputs and deterministic routing; they do not establish a model misjudgment rate or prove real-model authorization behavior.
