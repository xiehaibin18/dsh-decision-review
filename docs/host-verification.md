# Installed DSH host verification

Run the optional check with Python 3 and an installed DSH CLI. Pass either the generated `dist/` directory or a tarball produced by `bun run pack`.

```sh
python3 scripts/verify-host.py dist
python3 scripts/verify-host.py --dsh /usr/local/bin/dsh /path/to/local-decision-review-0.7.0.tgz
```

The verifier installs the bundle offline with install scripts disabled. For a directory it copies `dist/` out of the checkout before passing `./dist` to DSH, so the install cannot rely on the source package or its dependencies. It starts an ephemeral Web profile on loopback, exchanges the temporary launch token for a session cookie, and checks the authenticated settings read and save. It also checks that an unauthenticated settings request gets HTTP 401, that the advertised Client resource serves a ModuleLoader factory, and that the Host's plugin inventory resolves the active bundle and row with English and Chinese text and an SVG icon.

The process uses a temporary DSH home, agents directory, package manager storage, and working directory. It does not inherit credential environment variables. The verifier disables telemetry, configures a synthetic DeepSeek credential and loopback provider endpoint, and removes its temporary profile after shutting down the Host. It needs permission to bind and connect to a loopback port. The browser check is opt-in.

The installed-host check covers installation, activation, authenticated HTTP routes, metadata resolution, and delivery of the Client artifact. The automated suite exercises review behavior with synthetic host and provider data. Browser rendering of the Plugins configuration page and composer dock requires a separate check in a browser connected to an isolated DSH profile. The verifier sends no model requests.

## Release reference

Starting with `0.2.0`, the package declares support for DSH `>=0.2.3-alpha.3` (`engines.node`: `^24.22.3 || >=26.13.1`) and drops compatibility with `0.2.2-rc.*` and older prereleases. Current `0.7.0` builds against the `dsh-v0.2.3-alpha.4` TypeScript declarations (including Cordis `4.2.0-alpha.3` and React 19) while keeping `engines.dsh: ">=0.2.3-alpha.3"`. [Official 0.2.3-alpha.3 release](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.3)

Historical `0.1.x` verification records (before dropping `0.2.2-rc.*` compatibility): the previous tarball layout was verified on the installed `rc.1` host at build commit `c59d10a`, and the standalone directory and matching tarball were verified on `rc.2` at build commit `a6b1b85`. [Official rc.1 release](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.1)

On the installed macOS `rc.3` host (Web boot build `6b729fe`), the previous manifest was rejected before installation. The [official rc.2 to rc.3 tag comparison](https://github.com/deepseek-ai/deepseek-harness/compare/dsh-v0.2.2-rc.2...dsh-v0.2.2-rc.3) leaves the plugin-facing loader, shared React table, config and composer slots, Auto preset, agent/session and approval hooks, and Connection route registration source unchanged. The package adds the exact `rc.3` version to its manifest; no exemption or runtime code change is required. See the [rc.3 evidence](evidence/dsh-rc3-compat.md) for installation and browser results and their limits.

The official npm Web Host `0.2.2-rc.5` (build `3f85d88`) rejected the previous package at installation because its manifest excluded rc.5. After adding the exact version, the standalone directory and tarball each installed offline in a fresh profile and passed the client, settings and inventory checks above. The tarball also passed the configuration-page browser checks below. [Official rc.5 release](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.5)

The bundle manifest, patch, and installation flow follow the tagged [publishing guide](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/docs/user/develop/basic/publish.md). The Client is a classic script that registers a lazy factory under the package name. The Host supplies shared React, its JSX runtime, React DOM, and `@deepseek-ai/dsh-client-ui-primitives/client` (declared in `dsh.client.external` for shared Shiki highlighting) through the module table. [Client loader](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/client/modules/src/client/manifest.ts) · [Shared modules](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/client/web/src/seed.ts#L26-L35)

## Isolated rules browser check

Pass `--browser` to additionally mount the actual plugin configuration page in a fresh Chrome process driven by the pinned Bun WebView. The disposable profile's origin and the verifier's freshly issued browser cookie are passed on stdin; credentials are never written to the browser evidence. The check covers rule add/remove focus, keyboard opening, Escape and Tab, verdict selection and popup hit testing, validation, multiline save/reopen, live system-theme resolution and a 390px viewport after the host sidebar transition completes. Capture waits for animations and checks that the textarea is unobstructed at three points. It never runs a smoke test or model request. Browser screenshots and JSON are written to `artifacts/ui-evaluation/host/`; the profile is still stopped and removed on completion or failure.

```sh
bun run verify:host --dsh /usr/local/bin/dsh --browser dist
```

The disposable Chrome process uses a mock keychain/basic password store so the temporary HOME does not access the real macOS keychain. The browser check assumes a fresh Simplified Chinese profile, as created by this verifier on the evaluated installation. Browser keyboard evidence covers Tab/Shift+Tab, Enter, End and Escape. IME composition, touch and screen readers require separate checks. See [UI evaluation](ui-style-evaluation.md) for the exact observations and limitations.

Console `error`, `warn`, and `warning` events fail browser acceptance. On browser failure, the verifier replaces any old passing JSON before attempting a diagnostic screenshot. Screenshot or cleanup failures cannot replace the primary error; the process exits nonzero. Regression tests cover startup plus screenshot/cleanup failure with an existing passing record. The UI evaluation includes real-console warning and delayed-edit counterexamples against the original and repaired scripts.

## Local cache diagnostic package on DSH 0.2.3-alpha.2

The package also declares the exact `0.2.3-alpha.2` version. The local DSP Web Alpha build (`8cab9c8`) loaded the tarball from an isolated profile with Alpha runtime package links, and passed the authenticated settings, client-factory, and inventory checks. A separate fixture ran the built package with Alpha's Cordis, session, Auto permission, and native tool executor services: six mock Decisions approvals executed the synthetic tool, a hard deny did not, and a growing sequence retained the original anchor while probing a later secondary checkpoint. No external Decisions requests were sent. Alpha's Auto contribution API accepts only the admission callback, so the plugin's optional custom Auto description is not exercised on this host.
