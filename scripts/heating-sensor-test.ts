#!/usr/bin/env bun

import minimist from "minimist";
import { ConfigLoader } from "../src/config/loader.ts";

export const TARGET_ENTITY_ID = "climate.living_room_ac";
export const TARGET_TEMPERATURE = 21;
export const DEFAULT_DURATION_MINUTES = 30;
export const MAX_DURATION_MINUTES = 60;
export const TEMPERATURE_LIMIT = 24;
export const DEFAULT_STARTUP_TIMEOUT_MS = 60_000;
export const DEFAULT_POLL_INTERVAL_MS = 30_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
export const DEFAULT_OFF_WINDOW_MS = 10 * 60_000;
export const DEFAULT_CLEANUP_BUDGET_MS = 60_000;
export const DEFAULT_CLEANUP_READBACK_MS = 10_000;
export const DEFAULT_CLEANUP_POLL_MS = 2_000;
export const DEFAULT_CLEANUP_ATTEMPTS = 3;
export const DEFAULT_CLEANUP_RETRY_DELAY_MS = 2_000;
export const DEFAULT_LATE_SETTLE_MS = 5_000;

export type Phase =
  | "preflight"
  | "cooldown"
  | "start"
  | "settle"
  | "observe"
  | "cleanup"
  | "done";

export type RunOutcome = "completed" | "failed" | "cancelled" | "early_stop";

export type CleanupOutcome = "restored" | "failed" | "not_required";

export type RequestStage =
  | "read_state"
  | "start_heat"
  | "restore_off"
  | "cleanup_readback";

export type DiagnosticCategory =
  | "ok"
  | "http_4xx"
  | "http_5xx"
  | "http_other"
  | "timeout"
  | "transport"
  | "cancelled"
  | "invalid_json"
  | "invalid_shape";

export interface RequestDiagnostic {
  stage: RequestStage;
  entityId: string;
  status?: number;
  category: DiagnosticCategory;
}

export interface SensorSummary {
  entityId: string;
  baseline: number | null;
  samples: number;
  changes: number;
  changedValues: number[];
  firstReportLatencyMs: number | null;
  min: number | null;
  max: number | null;
  last: number | null;
}

export interface HeatingSensorTestSummary {
  outcome: RunOutcome;
  reason: string;
  heatAttempted: boolean;
  heatConfirmed: boolean;
  cleanup: CleanupOutcome;
  cleanupAttempts: number;
  lateHeatObserved: boolean;
  serverCancellation: "unverified_without_independent_supervision";
  sensor: SensorSummary;
  observationMs: number;
  firstSensorReportLatencyMs: number | null;
  exitCode: number;
}

export type HeatingSensorTestEvent =
  | { type: "phase"; phase: Phase; at: number; reason?: string }
  | { type: "diagnostic"; diagnostic: RequestDiagnostic }
  | { type: "summary"; summary: HeatingSensorTestSummary };

export interface HeatingSensorTestConfig {
  restUrl: string;
  token: string;
  targetEntityId: string;
  sensorEntityId: string;
  otherEnabledEntityIds: string[];
  durationMs: number;
  startupTimeoutMs: number;
  pollIntervalMs: number;
  requestTimeoutMs: number;
  offWindowMs: number;
  temperatureLimit: number;
  cleanupBudgetMs: number;
  cleanupReadbackMs: number;
  cleanupPollMs: number;
  cleanupAttempts: number;
  cleanupRetryDelayMs: number;
  lateSettleMs: number;
  targetTemperature: number;
}

export interface FetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export interface HeatingSensorTestDeps {
  fetch: (input: string, init?: FetchInit) => Promise<Response>;
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  emit: (event: HeatingSensorTestEvent) => void;
  scheduleTimeout?: (callback: () => void, ms: number) => () => void;
}

export interface RunConfigInput {
  restUrl: string;
  token: string;
  sensorEntityId: string;
  otherEnabledEntityIds?: string[];
  targetEntityId?: string;
  durationMinutes?: number;
  startupTimeoutMs?: number;
  pollIntervalMs?: number;
  requestTimeoutMs?: number;
  offWindowMs?: number;
  temperatureLimit?: number;
  cleanupBudgetMs?: number;
  cleanupReadbackMs?: number;
  cleanupPollMs?: number;
  cleanupAttempts?: number;
  cleanupRetryDelayMs?: number;
  lateSettleMs?: number;
  targetTemperature?: number;
}

export interface CliArgs {
  help: boolean;
  execute: boolean;
  controllerPaused: boolean;
  configPath: string | null;
  durationMinutes: number;
  durationError: "duration_invalid" | null;
}

export type CliGate =
  | { mode: "help" }
  | { mode: "dry_run" }
  | { mode: "refused"; reason: "controller_paused_missing" }
  | { mode: "error"; reason: "config_missing" | "duration_invalid" }
  | { mode: "execute" };

interface HaState {
  entityId: string;
  state: string;
  attributes: Record<string, unknown>;
  lastChanged: number;
  lastUpdated: number;
  lastReported: number;
}

interface Baseline {
  target: HaState;
  sensor: HaState;
  sensorValue: number;
  otherModes: Map<string, string>;
  fanMode: string | null;
  presetMode: string | null;
  targetTemperature: number;
}

interface InternalState {
  heatAttempted: boolean;
  heatConfirmed: boolean;
  heatStartedAt: number | null;
  startSettled: Promise<void> | null;
  heatAllowed: boolean;
}

interface CoreResult {
  outcome: RunOutcome;
  reason: string;
  sensor: SensorSummary;
  observationMs: number;
}

interface ReadSuccess {
  ok: true;
  state: HaState;
}

interface ReadFailure {
  ok: false;
  diagnostic: RequestDiagnostic;
}

type ReadResult = ReadSuccess | ReadFailure;

interface FetchSuccess {
  kind: "response";
  response: Response;
  diagnostic: RequestDiagnostic;
  settled: Promise<void>;
  signal: AbortSignal;
  dispose: () => void;
}

interface FetchFailure {
  kind: "failure";
  diagnostic: RequestDiagnostic;
  settled: Promise<void>;
}

type FetchOutcome = FetchSuccess | FetchFailure;

type Settled<T> =
  | { kind: "value"; value: T }
  | { kind: "error" }
  | { kind: "timeout" };

interface CleanupResult {
  outcome: CleanupOutcome;
  attempts: number;
  lateHeatObserved: boolean;
}

interface Context {
  config: HeatingSensorTestConfig;
  deps: HeatingSensorTestDeps;
  signal?: AbortSignal;
  startedAt: number;
  hardDeadline: number;
  state: InternalState;
  phase: (phase: Phase, reason?: string) => void;
}

export function createRunConfig(
  input: RunConfigInput,
): HeatingSensorTestConfig {
  const durationMinutes = input.durationMinutes ?? DEFAULT_DURATION_MINUTES;
  if (
    !Number.isInteger(durationMinutes) ||
    durationMinutes < 1 ||
    durationMinutes > MAX_DURATION_MINUTES
  ) {
    throw new RangeError("duration_invalid");
  }
  return {
    restUrl: input.restUrl,
    token: input.token,
    targetEntityId: input.targetEntityId ?? TARGET_ENTITY_ID,
    sensorEntityId: input.sensorEntityId,
    otherEnabledEntityIds: [...(input.otherEnabledEntityIds ?? [])],
    durationMs: durationMinutes * 60_000,
    startupTimeoutMs: input.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
    pollIntervalMs: input.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    requestTimeoutMs: input.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    offWindowMs: input.offWindowMs ?? DEFAULT_OFF_WINDOW_MS,
    temperatureLimit: input.temperatureLimit ?? TEMPERATURE_LIMIT,
    cleanupBudgetMs: input.cleanupBudgetMs ?? DEFAULT_CLEANUP_BUDGET_MS,
    cleanupReadbackMs: input.cleanupReadbackMs ?? DEFAULT_CLEANUP_READBACK_MS,
    cleanupPollMs: input.cleanupPollMs ?? DEFAULT_CLEANUP_POLL_MS,
    cleanupAttempts: input.cleanupAttempts ?? DEFAULT_CLEANUP_ATTEMPTS,
    cleanupRetryDelayMs:
      input.cleanupRetryDelayMs ?? DEFAULT_CLEANUP_RETRY_DELAY_MS,
    lateSettleMs: input.lateSettleMs ?? DEFAULT_LATE_SETTLE_MS,
    targetTemperature: input.targetTemperature ?? TARGET_TEMPERATURE,
  };
}

export function parseCliArgs(argv: string[]): CliArgs {
  const parsed = minimist(argv, {
    boolean: ["execute", "controller-paused", "help"],
    string: ["config", "duration"],
    alias: { h: "help" },
  });
  let durationMinutes = DEFAULT_DURATION_MINUTES;
  let durationError: CliArgs["durationError"] = null;
  if (parsed.duration !== undefined) {
    if (typeof parsed.duration === "string") {
      const value = Number(parsed.duration);
      if (
        !Number.isInteger(value) ||
        value < 1 ||
        value > MAX_DURATION_MINUTES
      ) {
        durationError = "duration_invalid";
      } else {
        durationMinutes = value;
      }
    } else {
      durationError = "duration_invalid";
    }
  }
  return {
    help: parsed.help === true,
    execute: parsed.execute === true,
    controllerPaused: parsed["controller-paused"] === true,
    configPath: typeof parsed.config === "string" ? parsed.config : null,
    durationMinutes,
    durationError,
  };
}

export function evaluateCliGate(args: CliArgs): CliGate {
  if (args.help) return { mode: "help" };
  if (args.durationError) return { mode: "error", reason: args.durationError };
  if (!args.execute) return { mode: "dry_run" };
  if (!args.controllerPaused) {
    return { mode: "refused", reason: "controller_paused_missing" };
  }
  if (!args.configPath) return { mode: "error", reason: "config_missing" };
  return { mode: "execute" };
}

export async function runHeatingSensorTest(
  config: HeatingSensorTestConfig,
  deps: HeatingSensorTestDeps,
  signal?: AbortSignal,
): Promise<HeatingSensorTestSummary> {
  const startedAt = deps.now();
  const state: InternalState = {
    heatAttempted: false,
    heatConfirmed: false,
    heatStartedAt: null,
    startSettled: null,
    heatAllowed: true,
  };
  const runController = new AbortController();
  let externalAbort = signal?.aborted === true;
  let deadlineHit = false;
  const onExternalAbort = (): void => {
    externalAbort = true;
    runController.abort();
  };
  signal?.addEventListener("abort", onExternalAbort, { once: true });
  if (signal?.aborted) runController.abort();
  const hardDeadline = startedAt + config.startupTimeoutMs + config.durationMs;
  const cancelDeadlineTimer = scheduleTimeout(
    deps,
    () => {
      deadlineHit = true;
      runController.abort();
    },
    Math.max(0, hardDeadline - deps.now() + 1_000),
  );
  const ctx: Context = {
    config,
    deps,
    signal: runController.signal,
    startedAt,
    hardDeadline,
    state,
    phase: (phase, reason) => {
      deps.emit({
        type: "phase",
        phase,
        at: deps.now(),
        ...(reason ? { reason } : {}),
      });
    },
  };

  let core: CoreResult;
  try {
    core = await executeCore(ctx);
  } catch {
    core = {
      outcome: "failed",
      reason: "internal_error",
      sensor: emptySensorSummary(config.sensorEntityId),
      observationMs: 0,
    };
  }
  if (deadlineHit && !externalAbort) {
    core = { ...core, outcome: "failed", reason: "deadline_exceeded" };
  }

  let cleanup: CleanupResult = {
    outcome: "not_required",
    attempts: 0,
    lateHeatObserved: false,
  };
  let cleanupPromise: Promise<CleanupResult> | null = null;
  const cleanupOnce = (): Promise<CleanupResult> => {
    cleanupPromise ??= performCleanup(ctx);
    return cleanupPromise;
  };
  if (state.heatAttempted) {
    ctx.phase("cleanup");
    try {
      cleanup = await cleanupOnce();
    } catch {
      cleanup = { outcome: "failed", attempts: 0, lateHeatObserved: false };
    }
  }
  cancelDeadlineTimer();
  signal?.removeEventListener("abort", onExternalAbort);

  const exitCode =
    cleanup.outcome === "failed"
      ? 2
      : core.outcome === "completed" && cleanup.outcome === "restored"
        ? 0
        : 1;

  const summary: HeatingSensorTestSummary = {
    outcome: core.outcome,
    reason: core.reason,
    heatAttempted: state.heatAttempted,
    heatConfirmed: state.heatConfirmed,
    cleanup: cleanup.outcome,
    cleanupAttempts: cleanup.attempts,
    lateHeatObserved: cleanup.lateHeatObserved,
    serverCancellation: "unverified_without_independent_supervision",
    sensor: core.sensor,
    observationMs: core.observationMs,
    firstSensorReportLatencyMs: core.sensor.firstReportLatencyMs,
    exitCode,
  };
  deps.emit({ type: "summary", summary });
  return summary;
}

async function executeCore(ctx: Context): Promise<CoreResult> {
  ctx.phase("preflight");
  const baselineResult = await preflight(ctx);
  if (!baselineResult.ok) {
    return {
      outcome: baselineResult.outcome,
      reason: baselineResult.reason,
      sensor: emptySensorSummary(ctx.config.sensorEntityId),
      observationMs: 0,
    };
  }

  const baseline = baselineResult.value;
  const started = await startAndSettleHeat(ctx, baseline);
  if (!started.ok) {
    return {
      outcome: started.outcome,
      reason: started.reason,
      sensor: emptySensorSummary(ctx.config.sensorEntityId),
      observationMs: 0,
    };
  }

  return observe(ctx, baseline, started.value);
}

async function preflight(
  ctx: Context,
): Promise<
  | { ok: true; value: Baseline }
  | { ok: false; outcome: RunOutcome; reason: string }
> {
  if (ctx.signal?.aborted) return fail("cancelled", "cancelled");

  const startupDeadline = ctx.startedAt + ctx.config.startupTimeoutMs;
  const targetRead = await readState(
    ctx,
    ctx.config.targetEntityId,
    "read_state",
  );
  if (!targetRead.ok)
    return ctx.signal?.aborted
      ? fail("cancelled", "cancelled")
      : fail("failed", "preflight_read_failed");
  const target = targetRead.state;
  const targetProblem = validateTargetBaseline(ctx, target);
  if (targetProblem) return targetProblem;

  const sensorRead = await readState(
    ctx,
    ctx.config.sensorEntityId,
    "read_state",
  );
  if (!sensorRead.ok) return fail("failed", "preflight_read_failed");
  const sensorValue = numericState(sensorRead.state);
  if (sensorValue === null) return fail("failed", "baseline_sensor_invalid");

  const otherModes = new Map<string, string>();
  for (const entityId of ctx.config.otherEnabledEntityIds) {
    const read = await readState(ctx, entityId, "read_state");
    if (!read.ok) return fail("failed", "preflight_read_failed");
    otherModes.set(entityId, read.state.state);
  }

  let currentTarget = target;
  let currentSensor = sensorRead.state;
  let currentSensorValue = sensorValue;
  const offSince = target.lastChanged;
  const offDeadline = offSince + ctx.config.offWindowMs;
  if (ctx.deps.now() < offDeadline) {
    ctx.phase("cooldown", "off_window_incomplete");
    const wait = Math.min(
      offDeadline - ctx.deps.now(),
      startupDeadline - ctx.deps.now(),
    );
    if (wait <= 0) return fail("failed", "startup_overrun");
    const slept = await safeSleep(ctx, wait, ctx.signal);
    if (!slept || ctx.signal?.aborted) return fail("cancelled", "cancelled");
    if (ctx.deps.now() >= startupDeadline) {
      return fail("failed", "baseline_off_recent");
    }

    const reTarget = await readState(
      ctx,
      ctx.config.targetEntityId,
      "read_state",
    );
    if (!reTarget.ok) return fail("failed", "preflight_read_failed");
    currentTarget = reTarget.state;
    const reProblem = validateTargetBaseline(ctx, currentTarget);
    if (reProblem) return reProblem;

    const reSensor = await readState(
      ctx,
      ctx.config.sensorEntityId,
      "read_state",
    );
    if (!reSensor.ok) return fail("failed", "preflight_read_failed");
    currentSensor = reSensor.state;
    const reValue = numericState(currentSensor);
    if (reValue === null) return fail("failed", "baseline_sensor_invalid");
    currentSensorValue = reValue;

    for (const [entityId, mode] of otherModes) {
      const read = await readState(ctx, entityId, "read_state");
      if (!read.ok) return fail("failed", "preflight_read_failed");
      if (read.state.state !== mode) {
        return fail("failed", "baseline_changed");
      }
    }

    if (ctx.deps.now() < currentTarget.lastChanged + ctx.config.offWindowMs) {
      return fail("failed", "baseline_off_recent");
    }
  }

  return {
    ok: true,
    value: {
      target: currentTarget,
      sensor: currentSensor,
      sensorValue: currentSensorValue,
      otherModes,
      fanMode: normalizeOptionalString(currentTarget.attributes.fan_mode),
      presetMode: normalizeOptionalString(currentTarget.attributes.preset_mode),
      targetTemperature: ctx.config.targetTemperature,
    },
  };
}

function validateTargetBaseline(
  ctx: Context,
  target: HaState,
): { ok: false; outcome: RunOutcome; reason: string } | null {
  if (target.state !== "off") return fail("failed", "baseline_not_off");
  const modes = stringArray(target.attributes.hvac_modes);
  if (!modes || !modes.includes("heat") || !modes.includes("off")) {
    return fail("failed", "baseline_unsupported");
  }
  const temperature = numberAttribute(target.attributes, "temperature");
  if (temperature !== ctx.config.targetTemperature) {
    return fail("failed", "baseline_target_mismatch");
  }
  return null;
}

async function startAndSettleHeat(
  ctx: Context,
  baseline: Baseline,
): Promise<
  | { ok: true; value: number }
  | { ok: false; outcome: RunOutcome; reason: string }
> {
  if (ctx.signal?.aborted) return fail("cancelled", "cancelled");
  if (ctx.deps.now() >= ctx.startedAt + ctx.config.startupTimeoutMs) {
    return fail("failed", "startup_overrun");
  }
  if (!ctx.state.heatAllowed) return fail("cancelled", "cancelled");

  ctx.state.heatAttempted = true;
  ctx.state.heatStartedAt = ctx.deps.now();
  ctx.phase("start");
  const start = await performRequest(ctx, {
    stage: "start_heat",
    entityId: ctx.config.targetEntityId,
    method: "POST",
    body: {
      entity_id: ctx.config.targetEntityId,
      hvac_mode: "heat",
    },
    signal: ctx.signal,
    timeoutMs: ctx.config.requestTimeoutMs,
    deadline: ctx.startedAt + ctx.config.startupTimeoutMs,
  });
  ctx.state.startSettled = start.settled;
  ctx.deps.emit({ type: "diagnostic", diagnostic: start.diagnostic });

  if (start.kind === "response") {
    if (isHttp4xx(start.diagnostic.status)) {
      return fail("failed", "http_4xx");
    }
    if (!start.response.ok && !isHttp5xx(start.diagnostic.status)) {
      return fail("failed", "http_other");
    }
  }

  if (ctx.signal?.aborted || start.diagnostic.category === "cancelled") {
    await waitForSettlement(
      ctx,
      start.settled,
      Math.min(
        ctx.config.lateSettleMs,
        Math.max(
          0,
          ctx.startedAt + ctx.config.startupTimeoutMs - ctx.deps.now(),
        ),
      ),
    );
    return fail("cancelled", "cancelled");
  }

  if (
    start.diagnostic.category === "timeout" ||
    start.diagnostic.category === "transport" ||
    start.diagnostic.category === "http_5xx"
  ) {
    await waitForSettlement(
      ctx,
      start.settled,
      Math.min(
        ctx.config.lateSettleMs,
        Math.max(
          0,
          ctx.startedAt + ctx.config.startupTimeoutMs - ctx.deps.now(),
        ),
      ),
    );
  }

  return settleHeat(ctx, baseline);
}

async function settleHeat(
  ctx: Context,
  baseline: Baseline,
): Promise<
  | { ok: true; value: number }
  | { ok: false; outcome: RunOutcome; reason: string }
> {
  ctx.phase("settle");
  const deadline = ctx.startedAt + ctx.config.startupTimeoutMs;
  const pollMs = Math.min(ctx.config.pollIntervalMs, 5_000);
  while (ctx.deps.now() < deadline) {
    if (ctx.signal?.aborted) return fail("cancelled", "cancelled");
    const read = await readState(ctx, ctx.config.targetEntityId, "read_state");
    if (read.ok) {
      if (read.state.state === "heat") {
        if (!settingsUnchanged(ctx, baseline, read.state)) {
          return fail("failed", "settings_changed");
        }
        ctx.state.heatConfirmed = true;
        return { ok: true, value: ctx.deps.now() };
      }
      if (read.state.state !== "off") {
        return fail("failed", "heat_not_confirmed");
      }
    }
    const remaining = deadline - ctx.deps.now();
    if (remaining <= 0) break;
    const slept = await safeSleep(ctx, Math.min(pollMs, remaining), ctx.signal);
    if (!slept || ctx.signal?.aborted) return fail("cancelled", "cancelled");
  }
  return fail("failed", "startup_overrun");
}

async function observe(
  ctx: Context,
  baseline: Baseline,
  settledAt: number,
): Promise<CoreResult> {
  ctx.phase("observe");
  const sensor = makeSensorSummary(
    ctx.config.sensorEntityId,
    baseline.sensorValue,
  );
  const observationDeadline = Math.min(
    settledAt + ctx.config.durationMs,
    ctx.hardDeadline,
  );
  let lastValue = baseline.sensorValue;

  while (true) {
    if (ctx.deps.now() >= observationDeadline) {
      return {
        outcome: "completed",
        reason: "planned_duration_completed",
        sensor,
        observationMs: ctx.deps.now() - settledAt,
      };
    }
    if (ctx.signal?.aborted) {
      return {
        outcome: "cancelled",
        reason: "cancelled",
        sensor,
        observationMs: ctx.deps.now() - settledAt,
      };
    }

    const targetRead = await readState(
      ctx,
      ctx.config.targetEntityId,
      "read_state",
      USE_RUN_SIGNAL,
      observationDeadline,
    );
    if (!targetRead.ok) {
      const cancelled = ctx.signal?.aborted === true;
      return {
        outcome: cancelled ? "cancelled" : "failed",
        reason: cancelled ? "cancelled" : "observation_read_failed",
        sensor,
        observationMs: ctx.deps.now() - settledAt,
      };
    }
    if (targetRead.state.state !== "heat") {
      return {
        outcome: "failed",
        reason: "heat_lost",
        sensor,
        observationMs: ctx.deps.now() - settledAt,
      };
    }
    if (!settingsUnchanged(ctx, baseline, targetRead.state)) {
      return {
        outcome: "failed",
        reason: "settings_changed",
        sensor,
        observationMs: ctx.deps.now() - settledAt,
      };
    }

    const sensorRead = await readState(
      ctx,
      ctx.config.sensorEntityId,
      "read_state",
      USE_RUN_SIGNAL,
      observationDeadline,
    );
    if (!sensorRead.ok) {
      const cancelled = ctx.signal?.aborted === true;
      return {
        outcome: cancelled ? "cancelled" : "failed",
        reason: cancelled ? "cancelled" : "observation_read_failed",
        sensor,
        observationMs: ctx.deps.now() - settledAt,
      };
    }
    const value = numericState(sensorRead.state);
    if (value === null) {
      return {
        outcome: "failed",
        reason: "sensor_invalid",
        sensor,
        observationMs: ctx.deps.now() - settledAt,
      };
    }
    recordSensorSample(ctx, sensor, sensorRead.state, value, lastValue);
    lastValue = value;

    for (const [entityId, mode] of baseline.otherModes) {
      const read = await readState(
        ctx,
        entityId,
        "read_state",
        USE_RUN_SIGNAL,
        observationDeadline,
      );
      if (!read.ok) {
        return {
          outcome: "failed",
          reason: "observation_read_failed",
          sensor,
          observationMs: ctx.deps.now() - settledAt,
        };
      }
      if (read.state.state !== mode) {
        return {
          outcome: "early_stop",
          reason: "other_unit_changed",
          sensor,
          observationMs: ctx.deps.now() - settledAt,
        };
      }
    }

    if (value >= ctx.config.temperatureLimit) {
      return {
        outcome: "completed",
        reason: "temperature_limit_reached",
        sensor,
        observationMs: ctx.deps.now() - settledAt,
      };
    }

    if (ctx.deps.now() >= observationDeadline) {
      return {
        outcome: "completed",
        reason: "planned_duration_completed",
        sensor,
        observationMs: ctx.deps.now() - settledAt,
      };
    }

    const remaining = observationDeadline - ctx.deps.now();
    const slept = await safeSleep(
      ctx,
      Math.min(ctx.config.pollIntervalMs, remaining),
      ctx.signal,
    );
    if (!slept || ctx.signal?.aborted) {
      return {
        outcome: "cancelled",
        reason: "cancelled",
        sensor,
        observationMs: ctx.deps.now() - settledAt,
      };
    }
  }
}

async function performCleanup(ctx: Context): Promise<CleanupResult> {
  ctx.state.heatAllowed = false;
  const deadline = ctx.deps.now() + ctx.config.cleanupBudgetMs;
  let attempts = 0;
  let lateHeatObserved = false;

  if (ctx.state.startSettled) {
    const remaining = Math.min(
      ctx.config.lateSettleMs,
      Math.max(0, deadline - ctx.deps.now()),
    );
    await waitForSettlement(ctx, ctx.state.startSettled, remaining);
  }

  while (attempts < ctx.config.cleanupAttempts && ctx.deps.now() < deadline) {
    attempts += 1;
    const remaining = deadline - ctx.deps.now();
    const ack = await performRequest(ctx, {
      stage: "restore_off",
      entityId: ctx.config.targetEntityId,
      method: "POST",
      body: {
        entity_id: ctx.config.targetEntityId,
        hvac_mode: "off",
      },
      timeoutMs: Math.min(ctx.config.requestTimeoutMs, remaining),
      deadline,
    });
    ctx.deps.emit({ type: "diagnostic", diagnostic: ack.diagnostic });

    const observation = await observeCleanupState(ctx, deadline);
    if (observation.reappeared) {
      lateHeatObserved = true;
    }
    if (observation.off && !observation.reappeared) {
      return { outcome: "restored", attempts, lateHeatObserved };
    }

    if (attempts < ctx.config.cleanupAttempts) {
      const delay = Math.min(
        ctx.config.cleanupRetryDelayMs,
        Math.max(0, deadline - ctx.deps.now()),
      );
      if (delay > 0) await safeSleep(ctx, delay);
    }
  }

  return { outcome: "failed", attempts, lateHeatObserved };
}

async function observeCleanupState(
  ctx: Context,
  deadline: number,
): Promise<{ off: boolean; reappeared: boolean }> {
  const settleDeadline = Math.min(
    deadline,
    ctx.deps.now() + ctx.config.cleanupReadbackMs,
  );
  let off = false;
  let sawOff = false;
  let reappeared = false;

  while (ctx.deps.now() < settleDeadline) {
    const read = await readState(
      ctx,
      ctx.config.targetEntityId,
      "cleanup_readback",
      null,
      settleDeadline,
    );
    off = read.ok && read.state.state === "off";
    if (off) sawOff = true;
    if (read.ok && read.state.state !== "off" && sawOff) {
      reappeared = read.state.state === "heat";
      return { off: false, reappeared };
    }
    const remaining = settleDeadline - ctx.deps.now();
    if (remaining <= 0) break;
    await safeSleep(ctx, Math.min(ctx.config.cleanupPollMs, remaining));
  }

  return { off, reappeared };
}

const USE_RUN_SIGNAL = Symbol("use_run_signal");

async function readState(
  ctx: Context,
  entityId: string,
  stage: RequestStage,
  signal: AbortSignal | null | typeof USE_RUN_SIGNAL = USE_RUN_SIGNAL,
  deadline = ctx.startedAt + ctx.config.startupTimeoutMs,
): Promise<ReadResult> {
  const requestDeadline = Math.min(
    deadline,
    ctx.deps.now() + ctx.config.requestTimeoutMs,
  );
  const effectiveSignal =
    signal === USE_RUN_SIGNAL ? ctx.signal : (signal ?? undefined);
  const result = await performRequest(ctx, {
    stage,
    entityId,
    method: "GET",
    signal: effectiveSignal,
    timeoutMs: ctx.config.requestTimeoutMs,
    deadline: requestDeadline,
  });
  ctx.deps.emit({ type: "diagnostic", diagnostic: result.diagnostic });
  if (result.kind === "failure" || !result.response.ok) {
    return { ok: false, diagnostic: result.diagnostic };
  }

  try {
    if (ctx.deps.now() >= requestDeadline) {
      const diagnostic: RequestDiagnostic = {
        stage,
        entityId,
        category: "timeout",
      };
      ctx.deps.emit({ type: "diagnostic", diagnostic });
      return { ok: false, diagnostic };
    }
    const parsed = await settleOrTimeout(
      raceAborted(
        Promise.resolve().then(() => result.response.json()),
        result.signal,
      ),
      requestDeadline - ctx.deps.now(),
      ctx.deps,
    );
    if (parsed.kind === "timeout" || ctx.deps.now() >= requestDeadline) {
      const diagnostic: RequestDiagnostic = {
        stage,
        entityId,
        status: result.response.status,
        category: "timeout",
      };
      ctx.deps.emit({ type: "diagnostic", diagnostic });
      return { ok: false, diagnostic };
    }
    if (parsed.kind === "error") {
      const diagnostic: RequestDiagnostic = {
        stage,
        entityId,
        status: result.response.status,
        category: effectiveSignal?.aborted
          ? "cancelled"
          : result.signal.aborted
            ? "timeout"
            : "invalid_json",
      };
      ctx.deps.emit({ type: "diagnostic", diagnostic });
      return { ok: false, diagnostic };
    }

    const state = parseHaState(parsed.value, entityId);
    if (!state) {
      const diagnostic: RequestDiagnostic = {
        stage,
        entityId,
        status: result.response.status,
        category: "invalid_shape",
      };
      ctx.deps.emit({ type: "diagnostic", diagnostic });
      return { ok: false, diagnostic };
    }
    return { ok: true, state };
  } finally {
    result.dispose();
  }
}

interface RequestSpec {
  stage: RequestStage;
  entityId: string;
  method: "GET" | "POST";
  body?: Record<string, unknown>;
  signal?: AbortSignal;
  timeoutMs: number;
  deadline: number;
}

async function performRequest(
  ctx: Context,
  spec: RequestSpec,
): Promise<FetchOutcome> {
  const remaining = Math.min(spec.timeoutMs, spec.deadline - ctx.deps.now());
  if (spec.signal?.aborted || remaining <= 0) {
    return {
      kind: "failure",
      diagnostic: {
        stage: spec.stage,
        entityId: spec.entityId,
        category: spec.signal?.aborted ? "cancelled" : "timeout",
      },
      settled: Promise.resolve(),
    };
  }

  const controller = new AbortController();
  let timedOut = false;
  let cancelled = false;
  const onAbort = (): void => {
    cancelled = true;
    controller.abort();
  };
  spec.signal?.addEventListener("abort", onAbort, { once: true });
  const cancelTimer = scheduleTimeout(
    ctx.deps,
    () => {
      timedOut = true;
      controller.abort();
    },
    remaining,
  );

  let retained = false;
  let responseBody: ReadableStream<Uint8Array> | null = null;
  const dispose = (): void => {
    cancelTimer();
    spec.signal?.removeEventListener("abort", onAbort);
    controller.abort();
    if (responseBody && !responseBody.locked) {
      void responseBody.cancel().catch(() => undefined);
    }
  };
  try {
    const url =
      spec.method === "GET"
        ? `${trimUrl(ctx.config.restUrl)}/states/${spec.entityId}`
        : `${trimUrl(ctx.config.restUrl)}/services/climate/set_hvac_mode`;
    const init: FetchInit = {
      method: spec.method,
      headers: {
        Authorization: `Bearer ${ctx.config.token}`,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
      ...(spec.body ? { body: JSON.stringify(spec.body) } : {}),
    };
    const raw = ctx.deps.fetch(url, init);
    const settled = raw.then(
      () => undefined,
      () => undefined,
    );
    try {
      const response = await raceAborted(raw, controller.signal);
      responseBody = response.body;
      retained = spec.method === "GET" && response.ok;
      return {
        kind: "response",
        response,
        settled,
        signal: controller.signal,
        dispose,
        diagnostic: {
          stage: spec.stage,
          entityId: spec.entityId,
          status: response.status,
          category: statusCategory(response.status),
        },
      };
    } catch {
      return {
        kind: "failure",
        settled,
        diagnostic: {
          stage: spec.stage,
          entityId: spec.entityId,
          category: cancelled
            ? "cancelled"
            : timedOut
              ? "timeout"
              : "transport",
        },
      };
    }
  } catch {
    return {
      kind: "failure",
      settled: Promise.resolve(),
      diagnostic: {
        stage: spec.stage,
        entityId: spec.entityId,
        category: cancelled ? "cancelled" : timedOut ? "timeout" : "transport",
      },
    };
  } finally {
    if (!retained) dispose();
  }
}

function raceAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error("aborted"));
    if (signal.aborted) {
      promise.then(
        () => undefined,
        () => undefined,
      );
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        reject(new Error("transport"));
      },
    );
  });
}

function settleOrTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  deps: HeatingSensorTestDeps,
): Promise<Settled<T>> {
  return new Promise<Settled<T>>((resolve) => {
    let done = false;
    const cancelTimer = scheduleTimeout(
      deps,
      () => {
        if (done) return;
        done = true;
        resolve({ kind: "timeout" });
      },
      Math.max(0, timeoutMs),
    );
    promise.then(
      (value) => {
        if (done) return;
        done = true;
        cancelTimer();
        resolve({ kind: "value", value });
      },
      () => {
        if (done) return;
        done = true;
        cancelTimer();
        resolve({ kind: "error" });
      },
    );
  });
}

function scheduleTimeout(
  deps: HeatingSensorTestDeps,
  callback: () => void,
  ms: number,
): () => void {
  if (deps.scheduleTimeout) return deps.scheduleTimeout(callback, ms);
  const timer = setTimeout(callback, ms);
  return () => clearTimeout(timer);
}

async function waitForSettlement(
  ctx: Context,
  settled: Promise<void>,
  maxMs: number,
): Promise<void> {
  if (maxMs <= 0) return;
  const controller = new AbortController();
  try {
    await Promise.race([settled, safeSleep(ctx, maxMs, controller.signal)]);
  } finally {
    controller.abort();
  }
}

async function safeSleep(
  ctx: Context,
  ms: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (ms <= 0) return !signal?.aborted;
  if (signal?.aborted) return false;
  try {
    await ctx.deps.sleep(ms, signal);
    return !signal?.aborted;
  } catch {
    return false;
  }
}

function parseHaState(data: unknown, expectedEntityId: string): HaState | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  if (record.entity_id !== expectedEntityId) return null;
  if (typeof record.state !== "string") return null;
  if (
    !record.attributes ||
    typeof record.attributes !== "object" ||
    Array.isArray(record.attributes)
  ) {
    return null;
  }
  const lastChanged = parseTimestamp(record.last_changed);
  if (lastChanged === null) return null;
  const lastUpdated = parseTimestamp(record.last_updated) ?? lastChanged;
  const lastReported = parseTimestamp(record.last_reported) ?? lastUpdated;
  return {
    entityId: expectedEntityId,
    state: record.state,
    attributes: record.attributes as Record<string, unknown>,
    lastChanged,
    lastUpdated,
    lastReported,
  };
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function numericState(state: HaState): number | null {
  const value = Number.parseFloat(state.state);
  return Number.isFinite(value) ? value : null;
}

function numberAttribute(
  attributes: Record<string, unknown>,
  key: string,
): number | null {
  const value = attributes[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.every((item) => typeof item === "string")
    ? (value as string[])
    : null;
}

function normalizeOptionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function settingsUnchanged(
  ctx: Context,
  baseline: Baseline,
  target: HaState,
): boolean {
  if (
    numberAttribute(target.attributes, "temperature") !==
    baseline.targetTemperature
  ) {
    return false;
  }
  if (
    normalizeOptionalString(target.attributes.fan_mode) !== baseline.fanMode
  ) {
    return false;
  }
  if (
    normalizeOptionalString(target.attributes.preset_mode) !==
    baseline.presetMode
  ) {
    return false;
  }
  return true;
}

function makeSensorSummary(entityId: string, baseline: number): SensorSummary {
  return {
    entityId,
    baseline,
    samples: 0,
    changes: 0,
    changedValues: [],
    firstReportLatencyMs: null,
    min: baseline,
    max: baseline,
    last: baseline,
  };
}

function emptySensorSummary(entityId: string): SensorSummary {
  return {
    entityId,
    baseline: null,
    samples: 0,
    changes: 0,
    changedValues: [],
    firstReportLatencyMs: null,
    min: null,
    max: null,
    last: null,
  };
}

function recordSensorSample(
  ctx: Context,
  summary: SensorSummary,
  sample: HaState,
  value: number,
  previousValue: number,
): void {
  summary.samples += 1;
  summary.last = value;
  summary.min = summary.min === null ? value : Math.min(summary.min, value);
  summary.max = summary.max === null ? value : Math.max(summary.max, value);
  if (value !== previousValue) {
    summary.changes += 1;
    if (summary.changedValues.length < 100) {
      summary.changedValues.push(value);
    }
  }
  const heatStartedAt = ctx.state.heatStartedAt ?? ctx.startedAt;
  if (
    summary.firstReportLatencyMs === null &&
    sample.lastReported > heatStartedAt
  ) {
    summary.firstReportLatencyMs = sample.lastReported - heatStartedAt;
  }
}

function statusCategory(status: number): DiagnosticCategory {
  if (status >= 200 && status < 300) return "ok";
  if (status >= 400 && status < 500) return "http_4xx";
  if (status >= 500) return "http_5xx";
  return "http_other";
}

function isHttp4xx(status: number | undefined): boolean {
  return status !== undefined && status >= 400 && status < 500;
}

function isHttp5xx(status: number | undefined): boolean {
  return status !== undefined && status >= 500;
}

function trimUrl(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

function fail(
  outcome: RunOutcome,
  reason: string,
): { ok: false; outcome: RunOutcome; reason: string } {
  return { ok: false, outcome, reason };
}

function deriveSensorEntityId(targetEntityId: string): string {
  return `sensor.${targetEntityId.slice("climate.".length)}_temperature`;
}

function realSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, Math.max(0, ms));
    signal?.addEventListener("abort", finish, { once: true });
    if (signal?.aborted) finish();
  });
}

function printSafe(event: HeatingSensorTestEvent): void {
  if (event.type === "phase") {
    console.log(
      JSON.stringify({
        event: "phase",
        phase: event.phase,
        at: new Date(event.at).toISOString(),
        ...(event.reason ? { reason: event.reason } : {}),
      }),
    );
    return;
  }
  if (event.type === "diagnostic") {
    console.log(
      JSON.stringify({
        event: "diagnostic",
        stage: event.diagnostic.stage,
        entityId: event.diagnostic.entityId,
        ...(event.diagnostic.status !== undefined
          ? { status: event.diagnostic.status }
          : {}),
        category: event.diagnostic.category,
      }),
    );
    return;
  }
  console.log(JSON.stringify({ event: "summary", summary: event.summary }));
}

function usage(): void {
  console.log(
    [
      "Usage: bun run scripts/heating-sensor-test.ts --config <path> --execute --controller-paused [--duration 30]",
      "",
      "Without --execute this is a dry run and performs no Home Assistant calls.",
      "--controller-paused acknowledges that HAG has been paused externally.",
      "Duration defaults to 30 minutes and is bounded to 1..60.",
    ].join("\n"),
  );
}

async function main(argv: string[]): Promise<number> {
  const args = parseCliArgs(argv);
  const gate = evaluateCliGate(args);

  if (gate.mode === "help") {
    usage();
    return 0;
  }
  if (gate.mode === "dry_run") {
    console.log(
      JSON.stringify({
        event: "dry_run",
        targetEntityId: TARGET_ENTITY_ID,
        durationMinutes: args.durationMinutes,
        execute: false,
        controllerPaused: args.controllerPaused,
      }),
    );
    return 0;
  }
  if (gate.mode === "refused" || gate.mode === "error") {
    console.error(JSON.stringify({ event: "refused", category: gate.reason }));
    return 2;
  }

  let settings: Awaited<ReturnType<typeof ConfigLoader.loadSettings>>;
  try {
    settings = await ConfigLoader.loadSettings(args.configPath ?? undefined);
  } catch {
    console.error(JSON.stringify({ event: "error", category: "config_load" }));
    return 2;
  }

  const target = settings.hvacOptions.hvacEntities.find(
    (entity) => entity.entityId === TARGET_ENTITY_ID,
  );
  if (!target || !target.enabled) {
    console.error(
      JSON.stringify({ event: "error", category: "target_unavailable" }),
    );
    return 1;
  }
  if (settings.hvacOptions.heating.temperature !== TARGET_TEMPERATURE) {
    console.error(
      JSON.stringify({
        event: "error",
        category: "target_temperature_mismatch",
      }),
    );
    return 1;
  }

  const sensorEntityId =
    target.heatingTemperatureSensor ?? deriveSensorEntityId(TARGET_ENTITY_ID);
  const otherEnabledEntityIds = settings.hvacOptions.hvacEntities
    .filter((entity) => entity.enabled && entity.entityId !== TARGET_ENTITY_ID)
    .map((entity) => entity.entityId);

  const config = createRunConfig({
    restUrl: settings.hassOptions.restUrl,
    token: settings.hassOptions.token,
    sensorEntityId,
    otherEnabledEntityIds,
    durationMinutes: args.durationMinutes,
  });

  const controller = new AbortController();
  const onSignal = (): void => {
    controller.abort();
    console.error(
      JSON.stringify({ event: "signal", category: "restore_pending" }),
    );
  };
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.on(signal, onSignal);

  try {
    const summary = await runHeatingSensorTest(
      config,
      {
        fetch: (input, init) => fetch(input, init),
        now: () => Date.now(),
        sleep: realSleep,
        emit: printSafe,
      },
      controller.signal,
    );
    return summary.exitCode;
  } catch {
    console.error(JSON.stringify({ event: "error", category: "internal" }));
    return 2;
  } finally {
    for (const signal of signals) process.off(signal, onSignal);
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
