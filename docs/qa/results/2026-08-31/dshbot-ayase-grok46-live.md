# dshbot · ayase / grok-4.6 full live QA — 2026-08-31

Official `@deepseek-ai/dsh@0.1.1-rc.2` (not Desktop Electron) + dshbot, isolated
`$DSH_HOME`, custom OpenAI-compatible route `llm-pi-ai.providers.ayase` and
default model `ayase` / `grok-4.6` at `https://ayase.cn/v1`. Credentials were
supplied only via process env (`AYASE_API_KEY`); **not** stored in this tree.

Previously blocked items this run closed: live group member rotation (needed a
working gateway **and** `send_room_message` `output.render` on official
`dsh-tools`). Windows NSIS TC-EXT-007 remains out of scope on this Linux host.

## Environment

| Item | Value |
| --- | --- |
| Date | 2026-08-31 |
| Host | Cloud Linux x64, X11 `DISPLAY=:1`, Google Chrome 148 (CDP / puppeteer-core, headed) |
| Node | v22.22.2 (`engines.node >= 22.15`) |
| CLI | `@deepseek-ai/dsh@0.1.1-rc.2` in `/tmp/dsh-official-cli` |
| `$DSH_HOME` | `/tmp/dshbot-live-home-20260831` (fresh) |
| Install spec (first pass) | `file:/tmp/dsh-src/vendor/dshbot` (monorepo export source) |
| Install spec (after fix) | `file:/workspace` (this branch) |
| Workspace | `/tmp/dshbot-ws` |
| Provider | `ayase` · `openai-completions` · `compat.supportsDeveloperRole: false` · `maxTokensField: max_tokens` |
| Model | `grok-4.6` |

## Results

| Step | Result | Evidence |
| --- | --- | --- |
| Gateway reachable | **PASS** | `GET /v1/models` lists `grok-4.6` (6 models); chat completions ping returned `GROK_OK` |
| Headless one-shot | **PASS** | `dsh --profile headless` connectivity probe → stdout `GROK_OK` (bare “Reply with exactly: GROK_OK” was refused by the model; framed as a harness probe succeeded) |
| Official install + list | **PASS** | `dshbot@0.2.0`; profile `dependencies` + `dsh.profile.bundles` |
| Preset self-install | **PASS** | `$DSH_HOME/.agent-presets/dshbot-room/{preset.yml,agent.cordis.yml}` after `dsh web` |
| Plugin inject | **PASS** | `index.html` includes `/plugins/dshbot/client.js?rev=…`; client 200 |
| Bots footer trigger | **PASS** | `data-dshbot-official-trigger` aria-label `Bots`; empty state “No bots yet” |
| Create Alpha + Beta | **PASS** | Both `ayase` / `grok-4.6`; roster [dshbot_ayase_bots_roster.png](/opt/cursor/artifacts/dshbot_ayase_bots_roster.png) |
| 1:1 live turn | **PASS** | Alpha replied exact `BOT_LIVE_OK` on Grok 4.6 (~7s TTFT) [dshbot_ayase_one_to_one.png](/opt/cursor/artifacts/dshbot_ayase_one_to_one.png) |
| Group create | **PASS** | `RoomLive` with Alpha + Beta members |
| Group rotation (pre-fix) | **FAIL** | Members called `send_room_message` with `ALPHA_SPEAK` / `BETA_SPEAK`, but official `dsh-tools` rejected the result: `output.render failed: userRender is not a function`. Room showed six error rows; parent treated deliveries as empty. |
| Group rotation (post-fix) | **PASS** | After adding `output.render` on `send_room_message` and reinstalling `file:/workspace`: Alpha and Beta both delivered visible bubbles containing `ROUND2_LIVE` + `ALPHA_SPEAK` / `BETA_SPEAK`. [dshbot_ayase_group_rotation.png](/opt/cursor/artifacts/dshbot_ayase_group_rotation.png) |
| Uninstall | **PASS** | `dsh plugin remove dshbot`: deps/bundles/`node_modules/dshbot` gone; web no longer injects client.js; footer trigger absent [dshbot_ayase_uninstalled.png](/opt/cursor/artifacts/dshbot_ayase_uninstalled.png) |
| Uninstall preset residue | **expected** | `.agent-presets/dshbot-room` remains — official CLI has no desktop `removeDshbotPreset` |
| `github:ChisaAlter/dshbot` from `main` | still empty until this PR merges | placeholder README only on `main` |
| npm `dshbot@0.2.0` | **BLOCKED** | registry 404; no `NPM_TOKEN` |
| Windows NSIS TC-EXT-007 | **BLOCKED** | Linux cloud host, no wine / NSIS GUI |

## Bug fixed this run

Official `@deepseek-ai/dsh-tools` `defineTool` always wraps `options.output.render` and invokes it. `send_room_message` declared `output.schema` without `render`, so every member delivery failed validation and never became a room bubble.

Fix: `lib/ask-participant.js` now provides `output.render`. `scripts/check-publish.mjs` gates that the tool still has a `render:` function.

`remember` and `send_to_agent` already had `render`; `ask_participant` already had `render` (that is why the parent tool itself did not throw — only the child `send_room_message` did).

## Notes

- Official 0.1 web shows an “Internal Testing Notice” on first load; it must be dismissed before the Bots footer is clickable.
- Official Bots entry is a **footer.action** panel, not a region tab (unchanged Known limitation).
- Group rooms still schedule via chained `ask_participant`; after the render fix, visible member text lands as `ask_participant` result text blocks (Grok talking-circle).
- Peer `missing-peer` warnings still appear under official `dsh plugin` (pnpm); install succeeds.
- Do not commit API keys. Rotate the test key if it was pasted into chat.

## Machine-readable

- [ui-drive-report.json](ui-drive-report.json) — first UI pass (group FAIL)
- [ui-retest-report.json](ui-retest-report.json) — post-fix roster / 1:1 confirm / group round-2 PASS
