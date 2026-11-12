# Agents.md

Guidance for coding agents working in this repository. Verified against the
actual source tree and `package.json`; ignore stale claims in older docs
(see [Documentation drift](#documentation-drift)). This file supersedes
`CLAUDE.md`.

## What this repo is

HAG (Home Assistant aGentic HVAC Automation) is a **Bun + TypeScript** CLI
service that reads temperature sensors from Home Assistant and drives Mitsubishi
climate entities (heat / cool / off, WindFree presets, defrost cycles). The
decision engine is deterministic (XState v5); `useAi` is optional and disabled in
all committed configs.

- Runtime: Bun (`>=1.0.0`), TypeScript with `experimentalDecorators`.
- DI: `@needle-di/core`. State machines: `xstate` v5.
- Config: YAML parsed by `yaml`, validated with `zod`.
- Entry point: `src/main.ts` (guarded by `import.meta.main`).
- Not Deno. README files that mention `deno task` are stale.

## Commands

Always use `bun` / `bunx`, never `npm` / `npx`.

| Task                                    | Command                                                                                   |
| --------------------------------------- | ----------------------------------------------------------------------------------------- |
| Install                                 | `bun install`                                                                             |
| Run dev (config `hvac_config_dev.yaml`) | `bun run dev`                                                                             |
| Watch dev                               | `bun run dev:watch`                                                                       |
| Validate a config only                  | `bun run src/main.ts validate --config config/hvac_config_dev.yaml`                       |
| One-shot status                         | `bun run src/main.ts status --config config/hvac_config_dev.yaml`                         |
| Manual override                         | `bun run src/main.ts override heat --temperature 22 --config config/hvac_config_dev.yaml` |
| Environment info                        | `bun run src/main.ts env`                                                                 |
| Help                                    | `bun run src/main.ts --help`                                                              |
| All tests (includes network e2e)        | `bun test`                                                                                |
| Offline tests                           | `bun run test:fast` (= unit + integration)                                                |
| Unit / integration / perf / e2e         | `bun run test:unit` / `test:integration` / `test:performance` / `bun test tests/e2e/`     |
| Watch / coverage                        | `bun run test:watch` / `bun run test:coverage`                                            |
| Type check                              | `bun run check` (`tsc --noEmit`)                                                          |
| Format                                  | `bun run fmt` (Prettier)                                                                  |
| Lint                                    | `bun run lint` (`eslint src/ tests/`)                                                     |
| Full CI                                 | `bun run ci` (all tests + check + lint)                                                   |

Bun test timeout is 1000 ms (`--timeout 1000` in every script). There is **no**
`build`, `prod:build`, or `prod:start` script. `bun run prod` just re-installs
dependencies and runs the app; production actually starts via `start_hag.sh`.

**Definition of done for code changes:** `bun run check && bun run lint && bun run test:fast`.

## Architecture and data flow

```
src/main.ts (CLI: start | validate | status | override | env)
  └─ ConfigLoader.loadSettings()
       ├─ dotenv (.env optional)
       ├─ resolve ${ENV_VAR} placeholders in YAML
       ├─ apply HASS_* / HAG_* / OPENAI_API_KEY overrides
       └─ SettingsSchema.parse()                        src/config/config.ts
  └─ createContainer(settings)                         src/core/container.ts
       ├─ ConfigLoader, LoggerService, EventBus, ModuleRegistry
       ├─ HomeAssistantClient                          src/home-assistant/client.ts
       ├─ HvacModule                                   src/hvac/hvac-module.ts
       │    ├─ SensorHealthMonitor (+ Telegram/Null notifier)
       │    ├─ HVACStateMachine                        src/hvac/state-machine.ts
       │    └─ HVACController                          src/hvac/controller.ts
       └─ HVACAgent (only if useAi)                    src/ai/agent.ts
  └─ controller.start(): connect, start state machine, subscribe to
     state_changed, read initial sensors, then evaluate on each change
     (CyclingMonitor is created inside the state machine)
```

### Key modules

- `src/config/loader.ts` — config discovery, env resolution, env overrides,
  Zod validation. Explicit `--config` wins; otherwise `HAG_CONFIG_FILE`, then
  `config/hvac_config_${env}.yaml`, `config/hvac_config.yaml`,
  `hvac_config.yaml`, `~/.config/hag/hvac_config.yaml`,
  `/etc/hag/hvac_config.yaml`.
- `src/home-assistant/client.ts` — `HomeAssistantClient` wraps an XState
  connection machine (disconnected/connecting/connected/reconnecting/error).
  WebSocket is used for service calls and event subscription; state reads go
  over REST. Reconnect handling drives `HA_RECONNECTED` reconciliation.
- `src/hvac/state-machine.ts` — the decision core: `createHVACMachine()`,
  `HVACStrategy`, active-hours logic, heating/cooling thresholds, heating
  rules (`includeUnits`), defrost timing/restoration, and a serialized
  `HvacCommandQueue` with fail-safe `off` commands. It owns the
  `CyclingMonitor`. The controller must not duplicate this logic.
- `src/hvac/controller.ts` — lifecycle, HA event wiring, initial sensor
  readings, sensor calibration, reconnect reconciliation, status reporting,
  manual overrides. Evaluation is event-driven; there is no polling loop.
- `src/hvac/sensor-health.ts` — per-role (hall/outdoor) freshness tracking,
  debounced degraded mode, daily reminders, recovery callbacks, and connection
  outage tracking. Fallback values keep control running in degraded mode. One
  instance is shared by the state machine and the controller.
- `src/hvac/notifier.ts` — `TelegramNotifier` / `NullNotifier`, selected by
  `selectNotifier()`; alert transport failures must never break HVAC control.
- `src/hvac/cycling-monitor.ts` — short-cycle detection used by aggressive
  cycling handling.
- `src/types/common.ts` — `SystemMode` (`auto|heat_only|cool_only|off`) vs
  `HVACMode` (`heat|cool|off|auto`), shared HVAC/HA types.

## Domain rules that are easy to get wrong

- **System mode gates everything.** `off` disables evaluation; `heat_only` /
  `cool_only` restrict the strategy; `auto` chooses heat or cool from sensor and
  outdoor thresholds.
- **Outdoor temperature gates heating/cooling.** Indoor thresholds alone are not
  enough; respect `outdoorMin` / `outdoorMax`.
- **Heating rules** (`heating.rules[].conditions.outdoorTemp.gt`) restrict which
  enabled units run; use `actions.includeUnits`.
- **Defrost** is per-entity (`hvacEntities[].defrost`) and configured under
  `heating.defrost` (`temperatureThreshold`, `periodSeconds`, `durationSeconds`).
  It must restore the previous mode/temperature afterward. Timers are one-shot
  XState timers, which the tests drive with a fake clock.
- **Active hours** use `start`, `startWeekday`, and `end`; weekday and weekend
  starts differ. Evaluate in local wall-clock time.
- **Degraded mode**: a stale/invalid sensor must not produce unsafe commands.
  Retain the last valid reading where configured, notify once per episode after
  the grace period, and re-evaluate on recovery or HA reconnect.
- **Command ordering matters.** Do not bypass `HvacCommandQueue`; an `off`
  fail-safe must supersede earlier batches and later commands must not land
  after it.

## Configuration

- `src/config/config.ts` — Zod schemas (`SettingsSchema`, HVAC/app options).
- `config/hvac_config_dev.yaml`, `hvac_config_prod.yaml`,
  `hvac_config_test.yaml`, `hvac_config_unit_test.yaml` — environment configs.
  `hvac_config_prod.yaml` is tracked and production-facing; `hvac_config_test.yaml`
  is used by e2e tests.
- `.env` (optional, gitignored) plus env overrides applied by the loader:
  `HASS_WS_URL`, `HASS_REST_URL`, `HASS_TOKEN`, `HAG_LOG_LEVEL`, `HAG_USE_AI`,
  `OPENAI_API_KEY`, `HAG_TEMP_SENSOR`, `HAG_OUTDOOR_SENSOR`,
  `HAG_SYSTEM_MODE`, `HAG_CONFIG_FILE`.
- Tracked YAML uses `${ENV_VAR}` placeholders; see
  [Production configuration and secret policy](#production-configuration-and-secret-policy).
- `package.json` — scripts and dependencies; lockfile is `bun.lockb`.
- `tsconfig.json` — key options are `strict`, `types: ["bun-types"]`,
  `experimentalDecorators`, `emitDecoratorMetadata`, `noEmit`,
  `allowImportingTsExtensions`, `moduleResolution: "bundler"`.

When adding configuration, update the Zod schema in `src/config/config.ts`, the
relevant `config/hvac_config_*.yaml`, and (if it affects them) the config tests.

## Testing

Tests use Bun's Jest-compatible runner (`bun:test`) and live in `tests/`:

```
tests/
├── unit/
│   ├── ai/                # AI agent tests
│   ├── config/            # loader / settings / prod-config policy
│   ├── core/              # container, event bus, exceptions
│   ├── deploy/            # start_hag.sh launcher contract
│   ├── home-assistant/    # HA client tests
│   ├── hvac/              # state machine, strategies, defrost, sensors
│   └── types/             # shared type tests
├── integration/           # HA client + HVAC system integration
├── performance/           # state-machine benchmark
├── e2e/                   # real-Home-Assistant end-to-end tests
└── test-helpers.ts
```

- `tests/unit/hvac/harness.ts` is the offline harness for state-machine work:
  `FakeClock`, `FakeHomeAssistantClient`, `makeOptions()`, `Harness`,
  `RecordingNotifier`, `makeSensorHealth()`, `advance()`. It pins the wall clock
  with `setSystemTime()` and contacts no network or device.
- Prefer extending this harness over mocking ad hoc. Assert intent via
  `ha.calls`, `ha.wire`, `ha.attempts`, and virtual time via `harness.advance()`.
- Unit/integration tests must stay offline. They are fast and run in CI.
- `tests/e2e/*.e2e.test.ts` need a real Home Assistant (config
  `config/hvac_config_test.yaml`, token via `HASS_HassOptions__Token`) and will
  fail without connectivity. Do not use them as the default verification loop.
- `tests/unit/config/prod-config-policy.test.ts` pins the committed production
  contract (active hours, alert enablement/placeholders, no token-shaped
  literals). Update it together with `config/hvac_config_prod.yaml`.
- `tests/unit/deploy/start-hag-launcher.test.ts` pins launcher behavior: the
  secret-free contract, missing-variable failures, `HAG_DRY_RUN=1` rehearsal and
  the credential-migration recipe.
- Add new tests next to the closest existing category, keep the 1000 ms timeout
  in mind, and avoid real timers where the fake clock can be used.

## Development guidelines

### Dependency injection

`@needle-di/core` is used for type-safe registration and injection:

```typescript
// Registration
container.bind({ provide: TYPES.Service, useClass: ServiceClass });
container.bind({ provide: TYPES.Config, useValue: configObject });

// Injection
constructor(
  @inject(TYPES.Service) private service: ServiceType,
) {}
```

DI decorators (`@injectable`, `@inject`) require `experimentalDecorators` +
`emitDecoratorMetadata`.

### Type safety and decorators

- Use `import type` for types used only in decorator signatures/annotations to
  avoid decorator metadata issues.
- Cast to `any` only where library compatibility demands it (e.g. LangChain).
- Add `override` for inherited properties such as `Error.cause`.

### Error handling

- Use the project helpers: `toError`, `getErrorMessage`, `extractErrorDetails`,
  and typed exceptions in `src/core/exceptions.ts`.
- Loggers take the error as the second argument; check `error instanceof Error`
  before reading `.name` / `.message`.

### Home Assistant WebSocket

- The native WebSocket API requires event listeners rather than async iteration.
- Connection state must be tracked manually (the XState connection machine does
  this in `HomeAssistantClient`).

### Expected warning

- The TypeScript `experimentalDecorators` deprecation warning is expected and
  unavoidable while `@needle-di/core` relies on legacy decorators.

## Conventions

- Imports use explicit `.ts` extensions (Bun/bundler resolution); tests import
  source via relative paths.
- Match existing formatting (Prettier, double quotes, semicolons). Do not add
  explanatory comments unless they capture a non-obvious invariant.
- Run typecheck and lint after each batch of code changes.
- Keep domain logic in the state machine; the controller wires events and
  lifecycle only.

## Performance

The design is intentionally lean rather than micro-optimized:

- XState v5 handles all mode/threshold/defrost transitions declaratively.
- Evaluation is event-driven (no polling loop); HA state reads go over REST and
  are only made when needed.
- DI and module registry keep startup wiring explicit and cheap.
- Bun's native TypeScript execution removes any build step.

## Production configuration and secret policy

Durable rules for this repository. They exist because production drifted from
Git: the deployed server carried an active window (09:00-22:00) and enabled
Telegram fault alerts that were committed nowhere, and the credentials needed
to start the service lived in an untracked launcher script.

### Intended non-secret configuration lives in Git

- Every _intended_ non-secret production setting (active hours, enabled units,
  thresholds, presets, alert enablement, chat destination, ...) must be
  reviewed, committed and pushed in the same change that intends it. See
  `config/hvac_config_prod.yaml`; its committed values are pinned by
  `tests/unit/config/prod-config-policy.test.ts`.
- Production must match the tracked effective non-secret settings. A deployment
  that differs from Git is drift to be reconciled, never a second source of
  truth.
- Before deploying: inspect the deployed revision and the on-server `git diff`;
  reconcile intentional non-secret drift by committing it here. Preserve edits
  that belong to another change instead of stashing them indefinitely, and stage
  the exact files you mean to change - never a blanket `git add -A`.
- Never `git reset --hard`, `git checkout --` or `git clean` over deployed files
  while unreconciled local data exists: back up first (see below).
- `bun.lockb` and other dependency/environment rewrites are reported and
  preserved separately: commit them only as an explicit, reviewed dependency
  change, never as a side effect of a deploy.

### Secrets never enter Git

- Tracked configuration carries `${ENV_VAR}` placeholders only, e.g.
  `token: "${HASS_HassOptions__Token}"` and
  `botToken: "${HASS_TelegramBotToken}"`.
- Real values live only in deployment-local env files that are gitignored and
  mode 0600:
  - `~/.hag_ha_token.env` - Home Assistant long-lived token;
  - `~/.hag_telegram.env` - Telegram bot token of the alert route.

  Tracked templates with placeholder values live at
  `.hag_ha_token.env.example` and `.hag_telegram.env.example`.

- Launchers, cron entries and logs must never contain credentials, and no secret
  value may be printed or copied off the server during a migration. Migrate a
  credential by transforming it server-side into the protected env file.
- Before publishing, scan the staged diff for token-shaped content; the scan must
  return nothing:
  `git diff --cached | grep -nE 'eyJ[A-Za-z0-9_.-]{10,}|[0-9]{8,10}:[A-Za-z0-9_-]{30,}'`

### Deployment is verified by readback, not by pushing

- A successful push is not evidence that production runs the change. Evidence
  required per deploy: the deployed revision (`git rev-parse HEAD` == published
  hash), the deployed config hash (`sha256sum config/hvac_config_prod.yaml`),
  the effective settings loaded through the real `ConfigLoader`, and process /
  Home Assistant readback.
- Rehearse launcher changes offline first: `HAG_DRY_RUN=1 sh start_hag.sh` with
  sandbox overrides, plus `bun test`, `bun run lint` and `bun run check`
  compared against a baseline of the previous revision.

### Production deployment surface

| Purpose                                  | Path                                                                                         |
| ---------------------------------------- | -------------------------------------------------------------------------------------------- |
| Checkout / working copy                  | `/home/jiri/apps/hag_ts` (server `jiri@192.168.0.119`)                                       |
| Launcher (tracked, secret-free)          | `/home/jiri/apps/hag_ts/start_hag.sh`, started by the deployment's root `@reboot` cron entry |
| Production config (tracked)              | `/home/jiri/apps/hag_ts/config/hvac_config_prod.yaml`                                        |
| Bun runtime                              | `/home/jiri/.bun/bin/bun`                                                                    |
| Home Assistant token (0600, ignored)     | `/home/jiri/.hag_ha_token.env`                                                               |
| Telegram bot token (0600, ignored)       | `/home/jiri/.hag_telegram.env`                                                               |
| Service log (`tee`, truncated per start) | `/home/jiri/apps/hag_ts/log.log`                                                             |

The launcher reads every path above from its environment defaults, so it can be
pointed at a sandbox for rehearsal without editing it. The `@reboot` entry
itself lives in the root user's crontab, which the deployment user cannot read:
report that limitation rather than asserting an unverified cron.

## Documentation drift

- `CLAUDE.md` predates this file and contains stale claims (e.g. `prod:build`,
  `client-xs.ts`, `scripts/call_service.ts`, `scripts/check_hvac_status.ts`,
  Deno commands). This file supersedes it.
- `scripts/README.md`, `tests/README.md` and `README.md` are also stale (Deno
  paths/files that no longer exist, removed commands). Trust `package.json`, the
  source tree, and this file.
- `scripts/deploy-prod.sh` is legacy (it copies `deno.json` / `deno.lock`); the
  real production launcher is `start_hag.sh`.
- If you correct a stale claim elsewhere, keep the change focused and mention it
  in your summary.
