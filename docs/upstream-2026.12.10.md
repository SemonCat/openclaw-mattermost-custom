# OpenClaw 2026.12.10 upstream review

The comparison uses shipped tags `v2026.12.9`
(`1ffc7c24dd1d7def70742d88cb6137c91f8f2d39`) and `v2026.12.10`
(`0f68edcaed4adacaf1ce2df4d887bf603949b664`). The downstream base is
`60f21a77c74579fe0ef6d56c925bc4050739741c`, which includes ordered attachment
batching for resumed replies.

The standalone package, minimum host, plugin API and build stamp advance to
2026.12.10. npm published `openclaw@2026.12.10` on December 12, 2026 at
03:35:04 UTC. GitHub published the stable release at 03:48:37 UTC and reports
the annotated tag signature as verified. The npm package has 376 export entries
and requires Node `>=24.16.0 <25 || >=26.1.0`. Both the npm tarball and the
installed SDK identify the peeled tag in `dist/build-info.json`. The registry,
lockfile and tarball bytes agree on
`sha512-oERunOShJYs4NPndCVGsui/QwZAKuDCgTC8UprOh4tC6Ifk9ZutMIqHVVHlEb8zyBKUyI+MZiyZdmE0V4WEliQ==`.

## Channel audit

The bundled Mattermost diff advances the package version, peer dependency,
plugin API and build stamp. The other channel extensions ship package version
metadata, with an additional Matrix changelog entry. OpenAI, Codex and the
shared host own the Astra model, context, speed, and reasoning updates.

## Model picker contract

- The Mattermost `/model` and `/models` picker still selects a model and runtime.
  `models-provider-runtime` supplies the session-aware catalog and the exact
  advertised runtime IDs. An empty runtime list is authoritative and
  `undefined` means the SDK has no choices for the model.
- `buildPreparedModelsProviderData` returns route metadata in `modelCatalog`.
  The picker supplies it as `thinkingCatalog` to
  `model-session-runtime.applySessionModelSelection`. Its existing
  `byProvider` allowlist still gates selections before application. The host
  can use the prepared routes for selection, context and queued thinking
  refresh. The selection request still contains only model/runtime fields.
- `persistent` is the new canonical thinking level for capable
  `openai/gpt-6.3-astra` routes. The published native
  `command-auth-native.resolveCommandArgChoices` exposes it through `/think`
  for `openclaw` on native OpenAI Responses when the route advertises it in
  `compat.thinkingLevels`, and for `codex` when the route advertises it in
  `compat.supportedReasoningEfforts`. A fixed-effort Codex route and an
  OpenAI-compatible proxy omit it. Core owns `sessions.patch` validation and
  the reasoning budget. Embedded OpenClaw carries a single 24-hour deadline
  across the turn and its tool calls, replay, and compaction. Codex owns its
  native budget. Upstream bundles Codex `0.177.3`, and GPT-6.3 Astra requires
  Codex `0.177.0` or newer when using that runtime.
- The Gateway model picker contract projects reasoning choices as
  `thinkingLevels: [{ id, label }]` and speed capabilities as `serviceTiers`
  on the model and its `runtimeChoices`. `default`, `priority` and `ultrafast`
  are service-tier identifiers. An Astra route can advertise only a subset of
  them. Mattermost delegates speed and context policy to the host.

The picker tests use the published runtime-choice and native `/think` exports
with synthetic route fixtures and a mocked session write. Paired-host managed
ingress, hosted questions, restart recovery, and live posts require an install
and a fresh Mattermost turn with the intended Core build. The downstream host
contracts from the [12.9 review](upstream-2026.12.9.md#core-pairing) still apply.

## Standalone verification

- On Node `26.12.1`, the focused gate passed 106 tests in six files. It covers
  the picker, slash config, package identity, and the 12-attachment split
  across host payload, inbound reply, and message action.
- The full standalone gate passed 2,030 tests in 131 files. It logged the
  existing `patchSessionEntry` and `getSessionEntry` SDK deprecations, which
  remain supported through December 31, 2026.
- `npm run build` and the `npm pack --omit=dev` prepack verified 285 named
  exports across 88 public SDK subpaths for 12 runtime entries. All 39 packed
  files match the local bytes. The packed runtime and setup entries loaded
  against the exact npm SDK.
- Artifact `.artifacts/releases/adapt-2026.12.10/openclaw-mattermost-custom-2026.12.10.tgz`
  - SHA-256 `8754aa9b14a65a9f8ec2a5e2fdbf373c3d7f989d2214e2412ac06c32794dfaaf`
  - SHA-512 `a77e830b08325cf910e9c90ba7721e0c73f26c94991e21c083df75c743b61c28922573e82fc29bcf66222a218b27c8b4cf10a99905edb541bcb6e6d0c9a9aceb`
