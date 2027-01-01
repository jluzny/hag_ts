/**
 * Per-room warm limits for automatic heating (hall remains the master).
 *
 * This module owns only the deterministic room state: calibrated readings,
 * freshness, the warm-inhibition latch, the room-limit stop cooldown, command
 * intent and per-room fault reporting. It never talks to the device; the state
 * machine decides which commands to send and remains the single command owner.
 *
 * Policy (saved plan "Winter heating: hall master with per-room warm limits"):
 * - stop at/above `stopAtOrAbove`, release only at/below `resumeAtOrBelow`;
 * - retain the latch between the thresholds (no short cycling);
 * - a room-limit stop starts `minimumOffSeconds`, measured from the delivered
 *   off command (never from a failed one);
 * - a failed/stale reading freezes the room: a running unit keeps its device
 *   thermostat, an off unit is not newly started, and no hall substitution is
 *   used to authorize a restart;
 * - defrost/global offs are not room-limit stops and do not start the cooldown.
 */

import type { HvacOptions, RoomLimitsOptions } from "../config/config.ts";
import type { LoggerService } from "../core/logging.ts";
import type { Notifier } from "./notifier.ts";
import { NullNotifier } from "./notifier.ts";
import { isRoomReadingExpired, roomReadingMaxAgeMs } from "./room-freshness.ts";
import {
  PROBE_RETRY_BACKOFF_MS,
  parseSensorReading,
} from "./sensor-health.ts";

export type RoomCommandIntent = "none" | "heat" | "off";
export type RoomModeObservationOutcome = "none" | "self-off" | "resumed";
export type RoomFaultReason = "invalid" | "no-reading" | "silent";
export type RoomReportingMode = "heartbeat" | "change_only";
export type RoomAvailability =
  | "unknown"
  | "ok"
  | "unavailable"
  | "read_failed"
  | "disconnected";
export interface RoomLimitDefinition {
  entityId: string;
  sensorId: string;
  reportingMode?: RoomReportingMode;
}

export interface RoomReadingSnapshot {
  entityId: string;
  sensorId?: string;
  /** Raw Home Assistant state; absent when the read failed. */
  rawState?: string | null;
  /** Home Assistant `last_reported` (fallback `last_updated`) in epoch ms. */
  reportedAt?: number;
  /** False when no report could be read at all. */
  hasReading: boolean;
}

export interface RoomLimitSignal {
  sensorId: string;
  reportingMode: RoomReportingMode;
  health: RoomAvailability;
  calibratedTemp?: number;
  inhibited: boolean;
  fault?: RoomFaultReason;
  cooldownUntil?: string;
  lastDelivered?: "heat" | "cool" | "off";
  pendingOff: boolean;
  /** Unit switched itself off while HAG expected heat (restartable after minimum-off). */
  selfStopped?: boolean;
  decisionReason: string;
  /** Local time the current continuous below-resume window started. */
  resumeStableSince?: string;
  /** Earliest local time the latch may release if the reading stays valid. */
  resumeEligibleAt?: string;
}

export type RoomLimitSignalSummary = Record<string, RoomLimitSignal>;

export interface RoomLimitRoomStatus extends RoomLimitSignal {
  entityId: string;
  rawState?: string;
  reportedAt?: string;
  ageMs?: number;
  fresh: boolean;
  usable: boolean;
  observedMode?: string;
  stoppedAt?: string;
}

export interface RoomLimitsStatus {
  enabled: boolean;
  bypassed: boolean;
  rooms: RoomLimitRoomStatus[];
}

interface RoomRecord extends RoomLimitSignal {
  entityId: string;
  sensorId: string;
  desired: RoomCommandIntent;
  rawState?: string;
  reportedAt?: number;
  /** Highest report timestamp ever observed, including invalid/stale reads. */
  lastSeenReportedAt?: number;
  /** Last successful probe/read instant, used for change-only probe cadence. */
  lastProbeAt?: number;
  calibratedTemp?: number;
  stoppedAt?: number;
  cooldownUntilMs?: number;
  retryAtMs?: number;
  observedMode?: string;
  /** True only after a delivered room-limit stop (continuation rejoin right). */
  roomLimitStopped?: boolean;
  /**
   * True after the unit observed `off` on its own while HAG expected heat
   * (e.g. the windfree_sleep timer). Grants the continuation rejoin right and
   * starts a minimum-off window; cleared by any HAG delivery or observed run.
   */
  selfStopped?: boolean;
  /**
   * Local time the current continuous below-resume window started. Cached reads
   * and timer ticks never move this anchor; only a real ingested observation,
   * a warm/invalid reading, a fault or a disconnect reset it.
   */
  resumeStableSinceMs?: number;
  faultSince?: number;
  alertIssued?: boolean;
  lastReminderAt?: number;
  /** One-shot freshness/recovery probe bookkeeping (controller-owned read). */
  probeRetryArmed?: boolean;
  probeDeferredUntil?: number;
  probeRetryAtMs?: number;
}

export interface RoomProbeResult {
  /** The read itself succeeded (a successful read may still be stale). */
  ok: boolean;
  rawState?: string;
  reportedAt?: number;
}

export interface RoomProbeOutcome {
  /** A fresh, valid report was accepted (freshness and latch updated). */
  fresh: boolean;
  /** A fault episode ended on this probe. */
  recovered: boolean;
  changed: boolean;
}

export interface RoomLimitsDeps {
  hvacOptions: HvacOptions;
  logger: LoggerService;
  notifier?: Notifier;
  now?: () => number;
  definitions?: RoomLimitDefinition[];
  reportTimeoutMs?: number;
  notificationGraceMs?: number;
  dailyReminderMs?: number;
}

export const DEFAULT_ROOM_NOTIFICATION_GRACE_MS = 60 * 60 * 1000;
export const DEFAULT_ROOM_REMINDER_MS = 24 * 60 * 60 * 1000;

function isUnavailableState(raw: string | null | undefined): boolean {
  if (raw === null || raw === undefined) return true;
  const text = raw.trim().toLowerCase();
  return text === "unavailable" || text === "unknown";
}

/**
 * Explicit room identity mapping. Only enabled units are managed; an entity
 * without an explicit sensor is never guessed from its climate entity name.
 */
export function roomLimitDefinitions(
  hvacOptions: HvacOptions,
): RoomLimitDefinition[] {
  return hvacOptions.hvacEntities
    .filter((entity) => entity.enabled)
    .map((entity) => ({
      entityId: entity.entityId,
      sensorId: entity.heatingTemperatureSensor ?? "",
      reportingMode: entity.reportingMode ?? "heartbeat",
    }))
    .filter((definition) => definition.sensorId.startsWith("sensor."));
}

export class RoomLimits {
  private readonly config?: RoomLimitsOptions;
  private readonly logger: LoggerService;
  private readonly notifier: Notifier;
  private readonly now: () => number;
  private readonly calibration: Record<string, number>;
  private readonly reportTimeoutMs: number;
  /** Idle change_only reading expiry in ms; undefined means never by age. */
  private readonly readingMaxAgeMs?: number;
  private readonly notificationGraceMs: number;
  private readonly dailyReminderMs: number;
  private readonly rooms = new Map<string, RoomRecord>();
  /**
   * Fresh-process initialization marker. Starts the conservative minimum-off
   * window once, at the first completed room/unit snapshot; survives ordinary
   * reconnects and controller stop/start within the same process.
   */
  private initialized = false;
  /** True when the controller owns freshness probes (production wiring). */
  private controllerProbes = false;

  constructor(deps: RoomLimitsDeps) {
    this.config = deps.hvacOptions.heating.roomLimits;
    this.logger = deps.logger;
    this.notifier = deps.notifier ?? new NullNotifier();
    this.now = deps.now ?? (() => Date.now());
    this.calibration = deps.hvacOptions.temperatureCalibration ?? {};
    this.readingMaxAgeMs = roomReadingMaxAgeMs(deps.hvacOptions.sensorStalenessMs);
    this.reportTimeoutMs =
      deps.reportTimeoutMs ??
      deps.hvacOptions.sensorHealth?.reportTimeoutMs ??
      30 * 60 * 1000;
    this.notificationGraceMs =
      deps.notificationGraceMs ??
      (deps.hvacOptions.sensorHealth?.notificationGraceMinutes !== undefined
        ? deps.hvacOptions.sensorHealth.notificationGraceMinutes * 60 * 1000
        : DEFAULT_ROOM_NOTIFICATION_GRACE_MS);
    this.dailyReminderMs =
      deps.dailyReminderMs ??
      (deps.hvacOptions.sensorHealth?.dailyReminderHours !== undefined
        ? deps.hvacOptions.sensorHealth.dailyReminderHours * 60 * 60 * 1000
        : DEFAULT_ROOM_REMINDER_MS);

    const definitions =
      deps.definitions ?? roomLimitDefinitions(deps.hvacOptions);
    for (const definition of definitions) {
      if (!definition.sensorId) {
        this.logger.error(
          "❌ Room limits: enabled unit has no explicit heatingTemperatureSensor",
          undefined,
          { entityId: definition.entityId },
        );
        continue;
      }
      this.rooms.set(definition.entityId, {
        entityId: definition.entityId,
        sensorId: definition.sensorId,
        reportingMode: definition.reportingMode ?? "heartbeat",
        health: "unknown",
        inhibited: false,
        pendingOff: false,
        desired: "none",
        decisionReason: "awaiting first room reading",
      });
    }
  }

  get enabled(): boolean {
    return !!this.config?.enabled;
  }

  /**
   * The controller owns one-shot room freshness/recovery probes: internal
   * staleness ticks then only handle cooldown/fault notifications and never
   * pre-empt the probe with a silent fault or a deferred probe deadline.
   */
  useControllerProbes(): void {
    this.controllerProbes = true;
  }

  get stopAtOrAbove(): number {
    return this.config?.stopAtOrAbove ?? Number.POSITIVE_INFINITY;
  }

  get resumeAtOrBelow(): number {
    return this.config?.resumeAtOrBelow ?? Number.NEGATIVE_INFINITY;
  }

  get minimumOffMs(): number {
    return (this.config?.minimumOffSeconds ?? 0) * 1000;
  }

  get resumeStabilityMs(): number {
    return (this.config?.resumeStabilitySeconds ?? 0) * 1000;
  }

  /** Managed room ids, in configuration order. */
  entityIds(): string[] {
    return [...this.rooms.keys()];
  }

  sensorIdFor(entityId: string): string | undefined {
    return this.rooms.get(entityId)?.sensorId;
  }

  /** First configured sensor id per managed room (deduplicated by identity). */
  sensorIds(): string[] {
    return [...new Set([...this.rooms.values()].map((room) => room.sensorId))];
  }

  /**
   * Ingest one atomic snapshot set. A returned `changed` list is used only for
   * transition-oriented logging; all decisions are recomputed from state.
   */
  ingest(
    readings: RoomReadingSnapshot[],
    now: number = this.now(),
  ): { entityId: string; changed: boolean; warm: boolean; fault?: RoomFaultReason }[] {
    const results: {
      entityId: string;
      changed: boolean;
      warm: boolean;
      fault?: RoomFaultReason;
    }[] = [];

    for (const reading of readings) {
      const room = this.rooms.get(reading.entityId);
      if (!room) continue;

      if (!reading.hasReading || reading.rawState === null || reading.rawState === undefined) {
        room.health = "read_failed";
        const changed = this.enterFault(room, "no-reading", now);
        results.push({ entityId: room.entityId, changed, warm: false, fault: room.fault });
        continue;
      }

      const reportedAt = reading.reportedAt;
      if (!Number.isFinite(reportedAt)) {
        room.health = "read_failed";
        const changed = this.enterFault(room, "no-reading", now);
        results.push({ entityId: room.entityId, changed, warm: false, fault: room.fault });
        continue;
      }
      const lastSeen = Math.max(
        room.reportedAt ?? Number.NEGATIVE_INFINITY,
        room.lastSeenReportedAt ?? Number.NEGATIVE_INFINITY,
      );
      if ((reportedAt as number) <= lastSeen) {
        // Cached re-read: it can establish availability but never a new
        // measurement, freshness, fault recovery or latch change.
        const cached = parseSensorReading(reading.rawState);
        const wasHealthy = room.health === "ok" && !room.fault;
        room.health =
          cached !== undefined
            ? "ok"
            : isUnavailableState(reading.rawState)
              ? "unavailable"
              : "read_failed";
        // A cached read is not a real observation: it may establish
        // availability but it must never start or restart a below-resume dwell.
        // Losing availability does end the dwell because continuity is no
        // longer known.
        if (cached === undefined) room.resumeStableSinceMs = undefined;
        // PH5: a valid cached read that restores availability after a fault,
        // disconnect or unknown health begins a NEW local below-resume period
        // from the retained value. This is availability verification only: no
        // reportedAt/value/freshness is fabricated or rewritten.
        if (
          cached !== undefined &&
          !wasHealthy &&
          room.calibratedTemp !== undefined &&
          room.calibratedTemp <= this.resumeAtOrBelow
        ) {
          room.resumeStableSinceMs = now;
          room.decisionReason =
            "cached valid reading restored availability - new below-resume stability period";
        }
        if (room.reportingMode === "change_only") {
          room.lastProbeAt = now;
          let changed = false;
          if (cached !== undefined && room.fault) {
            // Any availability-class fault (invalid/no-reading/silent) is
            // resolved by a valid cached read; measurement age and value stay
            // untouched.
            this.clearFaultEpisode(room);
            this.clearProbeBookkeeping(room);
            room.decisionReason =
              "cached valid reading restored availability (measurement age unchanged)";
            changed = true;
          }
          results.push({
            entityId: room.entityId,
            changed,
            warm: this.isWarmRecord(room),
            fault: room.fault,
          });
          continue;
        }
        results.push({ entityId: room.entityId, changed: false, warm: this.isWarmRecord(room) });
        continue;
      }
      room.lastSeenReportedAt = reportedAt as number;

      // Parse AND age-validate before touching the fault episode, the latch or
      // the retained raw/calibrated value. An invalid or too-old newer report
      // must never terminate a fault episode, announce a recovery, or release
      // the warm latch.
      const parsed = parseSensorReading(reading.rawState);
      if (parsed === undefined) {
        room.health = isUnavailableState(reading.rawState) ? "unavailable" : "ok";
        const changed = this.enterFault(room, "invalid", now);
        results.push({ entityId: room.entityId, changed, warm: false, fault: room.fault });
        continue;
      }
      if (
        room.reportingMode === "heartbeat" &&
        now - (reportedAt as number) > this.reportTimeoutMs
      ) {
        room.health = "ok";
        const changed = this.enterFault(room, "silent", now);
        results.push({ entityId: room.entityId, changed, warm: false, fault: room.fault });
        continue;
      }

      room.health = "ok";
      if (room.reportingMode === "change_only") room.lastProbeAt = now;

      const wasWarm = this.isWarmRecord(room);
      const previousFault = room.fault;
      const faultSince = room.faultSince;
      const alertIssued = room.alertIssued;
      const recoveredAt = now;

      room.reportedAt = reportedAt as number;
      room.rawState = reading.rawState;
      this.clearFaultEpisode(room);
      this.clearProbeBookkeeping(room);

      if (previousFault) {
        this.announceRecovery(room, previousFault, faultSince, alertIssued, recoveredAt);
      }

      const offset = this.calibration[room.sensorId] ?? 0;
      const calibrated = parsed + offset;
      room.calibratedTemp = calibrated;
      this.applyLatch(room, calibrated, now);
      const warm = this.isWarmRecord(room);
      if (wasWarm !== warm || previousFault) {
        this.logger.info("🌡️ Room limit reading updated", {
          entityId: room.entityId,
          sensorId: room.sensorId,
          raw: `${parsed}°C`,
          calibrated: `${calibrated}°C`,
          inhibition: room.inhibited ? "inhibited (warm latch)" : "eligible",
          reason: room.decisionReason,
        });
      }
      results.push({
        entityId: room.entityId,
        changed: wasWarm !== warm || !!previousFault,
        warm,
        fault: room.fault,
      });
    }

    return results;
  }

  /** Mark unchanged sensors stale once their reporting timeout elapses.
   *
   * The first expiry is inconclusive: it arms a bounded freshness probe (the
   * controller reads HA's own report timestamp) instead of declaring the room
   * silent. A second expiry without a fresh report faults the room, mirroring
   * the hall monitor's one-retry-before-silent policy.
   */
  markStale(now: number = this.now()): void {
    // A timer wake-up may complete an already-started below-resume dwell on an
    // unchanged but still-usable measurement. This deliberately creates no new
    // measurement/freshness evidence.
    this.refreshRelease(now);
    if (this.controllerProbes) return;
    for (const room of this.rooms.values()) {
      if (room.fault) continue;
      if (room.reportingMode === "change_only") continue;
      if (room.reportedAt === undefined) continue;
      if (now - room.reportedAt < this.reportTimeoutMs) continue;
      if (room.probeDeferredUntil === undefined) {
        room.probeDeferredUntil = now + PROBE_RETRY_BACKOFF_MS;
        room.decisionReason =
          "reporting timeout reached - freshness probe requested before declaring silence";
        continue;
      }
      this.enterFault(room, "silent", now);
      room.probeRetryArmed = undefined;
      room.probeDeferredUntil = undefined;
      room.probeRetryAtMs = now + PROBE_RETRY_BACKOFF_MS;
    }
  }

  /**
   * Earliest one-shot room freshness/recovery probe deadline, if any.
   *
   * Faulted rooms are retried at the bounded backoff so a sensor that resumes
   * reporting the SAME value (only `last_reported` advances, no state_changed
   * event) can still recover. Healthy rooms are probed at their reporting
   * timeout; a failed probe defers the silent decision by the same backoff.
   */
  nextProbeAt(now: number = this.now()): number | undefined {
    let next: number | undefined;
    for (const room of this.rooms.values()) {
      let at: number | undefined;
      if (room.fault) {
        at = room.probeRetryAtMs ?? now + PROBE_RETRY_BACKOFF_MS;
      } else if (room.reportedAt !== undefined) {
        at = Math.max(
          room.reportedAt + this.reportTimeoutMs,
          room.reportingMode === "change_only"
            ? (room.lastProbeAt ?? 0) + this.reportTimeoutMs
            : 0,
          room.probeDeferredUntil ?? 0,
        );
      }
      if (at === undefined) continue;
      if (at <= now) return now;
      if (next === undefined || at < next) next = at;
    }
    return next;
  }

  /** Deduplicated sensor ids whose one-shot probe is due now. */
  dueProbeSensors(now: number = this.now()): string[] {
    const due = new Set<string>();
    for (const room of this.rooms.values()) {
      if (room.fault) {
        if ((room.probeRetryAtMs ?? now) <= now) due.add(room.sensorId);
        continue;
      }
      if (room.reportedAt === undefined) continue;
      const at = Math.max(
        room.reportedAt + this.reportTimeoutMs,
        room.reportingMode === "change_only"
          ? (room.lastProbeAt ?? 0) + this.reportTimeoutMs
          : 0,
        room.probeDeferredUntil ?? 0,
      );
      if (at <= now) due.add(room.sensorId);
    }
    return [...due];
  }

  /**
   * Apply one read-only freshness/recovery probe result to every room sharing
   * the sensor. The read's report timestamp is validated before any fault,
   * recovery or latch change: a newer-but-stale timestamp is never accepted.
   */
  noteProbeResult(
    sensorId: string,
    result: RoomProbeResult,
    now: number = this.now(),
  ): RoomProbeOutcome {
    const outcome: RoomProbeOutcome = {
      fresh: false,
      recovered: false,
      changed: false,
    };
    for (const room of this.rooms.values()) {
      if (room.sensorId !== sensorId) continue;
      const roomOutcome = this.applyProbe(room, result, now);
      outcome.fresh ||= roomOutcome.fresh;
      outcome.recovered ||= roomOutcome.recovered;
      outcome.changed ||= roomOutcome.changed;
    }
    return outcome;
  }

  /** Send due debounced fault onset/reminder alerts (never on every update). */
  processNotifications(now: number = this.now()): void {
    for (const room of this.rooms.values()) {
      if (!room.fault) continue;
      if (!room.alertIssued) {
        if (now - (room.faultSince ?? now) < this.notificationGraceMs) continue;
        room.alertIssued = true;
        this.send(this.faultMessage(room));
        room.lastReminderAt = now;
        continue;
      }
      if (
        room.lastReminderAt === undefined ||
        now - room.lastReminderAt >= this.dailyReminderMs
      ) {
        room.lastReminderAt = now;
        this.send(this.reminderMessage(room, now));
      }
    }
  }

  /** Next time the machine should re-evaluate room state (cooldown/staleness). */
  nextWakeAt(now: number = this.now()): number | undefined {
    let next: number | undefined;
    const consider = (at?: number): void => {
      if (at === undefined || !Number.isFinite(at) || at <= now) return;
      if (next === undefined || at < next) next = at;
    };

    for (const room of this.rooms.values()) {
      consider(room.cooldownUntilMs);
      consider(room.retryAtMs);
      consider(room.probeDeferredUntil);
      consider(room.probeRetryAtMs);
      if (room.resumeStableSinceMs !== undefined) {
        // The dwell deadline is a wake-up for every pending automatic start, not
        // only an inhibited latch: an unlatched room below resume may have
        // started a real dwell and needs the tick to start once the dwell and
        // the minimum-off window have elapsed. A unit already running heat is
        // not waiting for a start, and an already-expired deadline is ignored
        // by `consider`, so neither case can spin the timer.
        const pendingStart =
          !room.inhibited &&
          !room.fault &&
          !this.isRunningHeatRecord(room) &&
          room.calibratedTemp !== undefined &&
          room.calibratedTemp <= this.resumeAtOrBelow;
        if (room.inhibited || pendingStart) {
          consider(room.resumeStableSinceMs + this.resumeStabilityMs);
        }
      }
      if (
        this.readingMaxAgeMs !== undefined &&
        room.reportingMode === "change_only" &&
        room.reportedAt !== undefined &&
        !room.fault &&
        !this.isRunningHeatRecord(room)
      ) {
        consider(room.reportedAt + this.readingMaxAgeMs);
      }
      if (room.fault) {
        if (!room.alertIssued) {
          consider((room.faultSince ?? now) + this.notificationGraceMs);
        } else if (room.lastReminderAt !== undefined) {
          consider(room.lastReminderAt + this.dailyReminderMs);
        }
        continue;
      }
      if (room.reportedAt !== undefined && !this.controllerProbes) {
        const at =
          room.reportingMode === "change_only"
            ? Math.max(
                room.reportedAt + this.reportTimeoutMs,
                (room.lastProbeAt ?? 0) + this.reportTimeoutMs,
              )
            : room.reportedAt + this.reportTimeoutMs;
        consider(at);
      }
    }

    return next;
  }

  isFresh(entityId: string, now: number = this.now()): boolean {
    const room = this.rooms.get(entityId);
    if (!room || room.fault) return false;
    if (room.reportedAt === undefined) return false;
    return now - room.reportedAt <= this.reportTimeoutMs;
  }

  /** Fresh, valid, calibrated reading at/above the stop threshold. */
  isWarm(entityId: string, _now: number = this.now()): boolean {
    const room = this.rooms.get(entityId);
    if (!room) return false;
    return this.isWarmRecord(room);
  }

  /** Fresh, valid, calibrated reading at/below the release threshold. */
  isAtOrBelowResume(entityId: string, now: number = this.now()): boolean {
    const room = this.rooms.get(entityId);
    if (!room || !this.isUsable(room, now)) return false;
    return room.calibratedTemp !== undefined && room.calibratedTemp <= this.resumeAtOrBelow;
  }

  isInhibited(entityId: string): boolean {
    return !!this.rooms.get(entityId)?.inhibited;
  }

  isFaulted(entityId: string): boolean {
    return !!this.rooms.get(entityId)?.fault;
  }

  /**
   * Room data may authorize an automatic start/restart: enabled, usable, valid
   * and not latched. Outdoor/schedule/system gates are the state machine's.
   */
  mayHeat(entityId: string, now: number = this.now()): boolean {
    if (!this.enabled) return true;
    const room = this.rooms.get(entityId);
    if (!room) return false;
    if (!this.isUsable(room, now)) return false;
    const expired = this.isMeasurementExpired(room, now);
    if (room.inhibited && !expired) return false;
    if (room.calibratedTemp === undefined) return false;
    if (!expired && room.calibratedTemp >= this.stopAtOrAbove) return false;
    if (room.cooldownUntilMs !== undefined && now < room.cooldownUntilMs) {
      return false;
    }
    return true;
  }

  /**
   * Automatic OFF -> HEAT start eligibility (not ongoing heat).
   *
   * A room that is not already running may only be started when it has been
   * continuously usable at/below `resumeAtOrBelow` for
   * `resumeStabilitySeconds`, and the minimum-off cooldown has also elapsed.
   * A room between resume and stop therefore does not start just because it
   * was never latched. Running units are exempt (their ongoing heat is not
   * re-decided here) and are handled by `wantsHeat`.
   */
  mayStartAutomaticHeat(
    entityId: string,
    now: number = this.now(),
  ): boolean {
    if (!this.enabled) return true;
    const room = this.rooms.get(entityId);
    if (!room) return false;
    if (!this.mayHeat(entityId, now)) return false;
    if (room.calibratedTemp === undefined) return false;
    // An expired idle-sensor reading carries no evidence about the room: it
    // neither blocks nor authorizes on its own. The start is a bounded probe
    // (hall master, outdoor range, schedule and minimum-off still apply); the
    // next real report re-applies the warm latch.
    if (this.isMeasurementExpired(room, now)) return true;
    // Every automatic OFF -> HEAT start needs a real at/below-resume
    // observation; merely being below the stop threshold is not enough.
    if (room.calibratedTemp > this.resumeAtOrBelow) return false;
    if (room.resumeStableSinceMs === undefined) return false;
    if (now - room.resumeStableSinceMs < this.resumeStabilityMs) return false;
    return true;
  }

  /** True when the room is already running heat (observed or delivered). */
  private isRunningHeatRecord(room: RoomRecord): boolean {
    return room.lastDelivered === "heat" || room.observedMode === "heat";
  }

  /**
   * First completed room/unit snapshot of a fresh process. Off/unknown units
   * get a conservative minimum-off window before any otherwise allowed start;
   * units observed running do not. Idempotent for the life of this instance.
   */
  initializeIfNeeded(
    observedModes: Record<string, string> = {},
    now: number = this.now(),
  ): void {
    if (!this.enabled || this.initialized) return;
    this.initialized = true;
    for (const room of this.rooms.values()) {
      const observed = observedModes[room.entityId];
      if (observed === "heat" || observed === "cool") continue;
      room.cooldownUntilMs = now + this.minimumOffMs;
      room.decisionReason = `startup snapshot: conservative ${this.config?.minimumOffSeconds ?? 0}s minimum-off before an otherwise allowed start`;
    }
    this.logger.info(
      "🕒 Room limits initialized - conservative startup minimum-off applied",
      {
        rooms: [...this.rooms.keys()],
        observedRunning: Object.entries(observedModes)
          .filter(([, mode]) => mode === "heat" || mode === "cool")
          .map(([entityId]) => entityId),
        minimumOffSeconds: this.config?.minimumOffSeconds ?? 0,
      },
    );
  }

  /** A warm managed room still needs an explicit off (delivered or retry). */
  wantsStop(entityId: string, now: number = this.now()): boolean {
    const room = this.rooms.get(entityId);
    if (!room) return false;
    if (!this.isUsable(room, now)) return false;
    if (!this.isWarmRecord(room)) return false;
    // A failed stop waits for its bounded retry deadline instead of hammering
    // the device on every unrelated evaluation.
    if (room.pendingOff && room.retryAtMs !== undefined && now < room.retryAtMs) {
      return false;
    }
    return room.lastDelivered !== "off" || room.pendingOff;
  }

  /** Heat intent only when a delivered heat command is not already in place. */
  wantsHeat(entityId: string, now: number = this.now()): boolean {
    const room = this.rooms.get(entityId);
    if (!room) return false;
    if (!this.mayHeat(entityId, now)) return false;
    // Running heat is not an OFF -> HEAT start; leave it unchanged. A room
    // that is off must satisfy the continuous at/below-resume start gate.
    if (
      !this.isRunningHeatRecord(room) &&
      !this.mayStartAutomaticHeat(entityId, now)
    ) {
      return false;
    }
    return room.lastDelivered !== "heat";
  }

  /** True only when the last off for this room was a delivered room-limit stop. */
  wasRoomLimitStopped(entityId: string): boolean {
    return !!this.rooms.get(entityId)?.roomLimitStopped;
  }

  /** True when the unit switched itself off while HAG expected heat. */
  wasSelfStopped(entityId: string): boolean {
    return !!this.rooms.get(entityId)?.selfStopped;
  }

  cooldownUntil(entityId: string): number | undefined {
    return this.rooms.get(entityId)?.cooldownUntilMs;
  }

  isPendingOff(entityId: string): boolean {
    return !!this.rooms.get(entityId)?.pendingOff;
  }

  /** Note that an off command for this room is about to be attempted. */
  noteStopRequested(entityId: string): void {
    const room = this.rooms.get(entityId);
    if (!room) return;
    room.pendingOff = true;
    room.decisionReason = "room-limit stop requested (awaiting delivery)";
  }

  /** Delivered room-limit stop: only this starts the restart cooldown. */
  noteOffDelivered(entityId: string, now: number = this.now()): void {
    const room = this.rooms.get(entityId);
    if (!room) return;
    room.pendingOff = false;
    room.retryAtMs = undefined;
    room.lastDelivered = "off";
    room.desired = "off";
    room.stoppedAt = now;
    room.roomLimitStopped = true;
    room.selfStopped = false;
    room.cooldownUntilMs = now + this.minimumOffMs;
    room.decisionReason = `room-limit stop delivered; restart eligible at ${new Date(room.cooldownUntilMs).toISOString()}`;
  }

  /** Failed room off: remains owned/pending; the cooldown must not start. */
  noteOffFailed(entityId: string, now: number = this.now()): void {
    const room = this.rooms.get(entityId);
    if (!room) return;
    room.pendingOff = true;
    // Bounded retry: a one-shot tick re-attempts the still-pending stop rather
    // than waiting for an unrelated sensor report.
    room.retryAtMs = now + 60_000;
    room.decisionReason =
      "room-limit stop failed after retries; pending retry (no cooldown started)";
  }

  noteHeatDelivered(
    entityId: string,
    options: { superseded?: boolean } = {},
  ): void {
    const room = this.rooms.get(entityId);
    if (!room) return;
    room.lastDelivered = "heat";
    // A delivery recorded after a newer global off/defrost decision is kept
    // for stop protection, but must not overwrite the newer off intent (a
    // live off racing that off batch must not look like a self-off).
    if (!options.superseded) room.desired = "heat";
    room.roomLimitStopped = false;
    room.selfStopped = false;
    room.pendingOff = false;
    room.decisionReason = "room heating delivered";
  }

  /**
   * Heat mode reached the device but the follow-up settings did not: the unit
   * is no longer reliably `off`, so a later warm reading must still stop it.
   * The room-limit rejoin right is kept (only a full delivery clears it).
   */
  noteHeatModeDelivered(
    entityId: string,
    options: { superseded?: boolean } = {},
  ): void {
    const room = this.rooms.get(entityId);
    if (!room) return;
    room.lastDelivered = undefined;
    if (!options.superseded) room.desired = "heat";
    room.selfStopped = false;
    room.decisionReason =
      "heat mode delivered (settings not confirmed); unit remains protected for stop";
  }

  /**
   * An off command for a reason outside room limits (outdoor exclusion) is
   * about to be sent: record HAG's off intent so a live `off` event racing the
   * acknowledgement is not misclassified as a self-off.
   */
  noteExternalOffRequested(entityId: string): void {
    const room = this.rooms.get(entityId);
    if (!room) return;
    room.desired = "none";
  }

  /** Off delivered for a reason that is not a room-limit stop (no cooldown). */
  noteExternalOff(entityId: string): void {
    const room = this.rooms.get(entityId);
    if (!room) return;
    room.lastDelivered = "off";
    room.desired = "none";
    room.pendingOff = false;
    room.retryAtMs = undefined;
    // Outdoor selection/global offs do not grant the in-band rejoin right.
    room.roomLimitStopped = false;
    room.selfStopped = false;
    if (!room.inhibited) room.decisionReason = "stopped outside room limits";
  }

  /**
   * A defrost-relevant unit was actually commanded and delivered `cool`.
   * Truthful delivery: this is neither off nor a room-limit stop, so a failed
   * pending room stop/retry is preserved.
   */
  noteExternalCool(entityId: string): void {
    const room = this.rooms.get(entityId);
    if (!room) return;
    room.lastDelivered = "cool";
    room.desired = "none";
    room.roomLimitStopped = false;
    room.selfStopped = false;
    if (!room.inhibited) {
      room.decisionReason = "defrost cool delivered (not a room-limit stop)";
    }
  }

  /**
   * Global decision intent (turn-off/defrost entry/completion/abort).
   *
   * Deliberately only records the desired global direction. Per-unit delivery is
   * recorded by the successful command result: a failed global off must not
   * clear a pending room-limit stop/retry, and a unit actually commanded `cool`
   * must not be claimed as off.
   */
  noteGlobalOff(): void {
    for (const room of this.rooms.values()) {
      room.desired = "none";
    }
  }

  noteObservedMode(
    entityId: string,
    mode: string,
    now: number = this.now(),
  ): RoomModeObservationOutcome {
    const room = this.rooms.get(entityId);
    if (!room) return "none";
    room.observedMode = mode;
    if (mode === "off") {
      // A unit HAG did not command off (no pending room-limit stop, no global/
      // defrost/external stop intent) switched itself off, e.g. the
      // windfree_sleep timer. Make it restartable after the minimum-off window
      // instead of leaving lastDelivered "heat" forever.
      if (
        room.lastDelivered === "heat" &&
        !room.pendingOff &&
        room.desired === "heat"
      ) {
        room.lastDelivered = undefined;
        room.selfStopped = true;
        room.cooldownUntilMs = now + this.minimumOffMs;
        room.decisionReason = `unit switched off by itself (not commanded by HAG); minimum-off started; restart eligible at ${new Date(room.cooldownUntilMs).toISOString()}`;
        return "self-off";
      }
      return "none";
    }
    // A unit already running is not waiting for an otherwise allowed start:
    // release only the conservative *startup* / self-off window, never a
    // room-limit stop cooldown (that one is owned by the stop delivery
    // timestamp).
    if (mode === "heat" || mode === "cool") {
      const wasSelfStopped = !!room.selfStopped;
      room.selfStopped = false;
      // An observed heat after a brief false off restores the delivered-heat
      // state so the unit is not treated as an un-driven room.
      if (wasSelfStopped && mode === "heat") {
        room.lastDelivered = "heat";
      }
      if (!room.roomLimitStopped && room.cooldownUntilMs !== undefined) {
        room.cooldownUntilMs = undefined;
        room.decisionReason = wasSelfStopped
          ? "observed running again - self-off minimum-off released"
          : "observed running on reconnect - startup minimum-off released";
      } else if (wasSelfStopped) {
        room.decisionReason = "observed running again after self-off";
      }
      // Only an observed heat restores heating ownership; an observed cool
      // clears the self-off flag/cooldown like any other observed running mode.
      if (wasSelfStopped && mode === "heat") return "resumed";
    }
    return "none";
  }

  noteObservedOff(entityId: string): void {
    const room = this.rooms.get(entityId);
    if (room) room.observedMode = "off";
  }

  /**
   * Home Assistant connection lost: no room read can be trusted as current
   * availability. Starts and latch releases are blocked until a successful read
   * restores availability; retained measurements are not rewritten.
   */
  noteConnectionLost(now: number = this.now()): void {
    if (!this.enabled) return;
    for (const room of this.rooms.values()) {
      room.health = "disconnected";
      room.lastProbeAt = now;
      // Continuity is no longer known: a half-elapsed below-resume dwell must
      // not survive the disconnect and authorize a release after reconnect.
      room.resumeStableSinceMs = undefined;
      room.decisionReason =
        "Home Assistant disconnected - room measurement availability unknown";
    }
  }

  /**
   * Home Assistant reconnected: require a fresh successful read before starts
   * or latch releases; do not assume the connection proves device health.
   */
  noteConnectionRestored(): void {
    if (!this.enabled) return;
    for (const room of this.rooms.values()) {
      room.health = "unknown";
      room.decisionReason =
        "Home Assistant reconnected - awaiting a successful room read";
    }
  }

  summary(): RoomLimitSignalSummary {
    const out: RoomLimitSignalSummary = {};
    for (const room of this.rooms.values()) {
      out[room.entityId] = {
        sensorId: room.sensorId,
        reportingMode: room.reportingMode,
        health: room.health,
        calibratedTemp: room.calibratedTemp,
        inhibited: room.inhibited,
        fault: room.fault,
        cooldownUntil:
          room.cooldownUntilMs !== undefined
            ? new Date(room.cooldownUntilMs).toISOString()
            : undefined,
        lastDelivered: room.lastDelivered,
        pendingOff: room.pendingOff,
        decisionReason: room.decisionReason,
        selfStopped: room.selfStopped,
      };
    }
    return out;
  }

  status(bypassed = false, now: number = this.now()): RoomLimitsStatus {
    const rooms: RoomLimitRoomStatus[] = [];
    for (const room of this.rooms.values()) {
      rooms.push({
        entityId: room.entityId,
        sensorId: room.sensorId,
        reportingMode: room.reportingMode,
        health: room.health,
        rawState: room.rawState,
        calibratedTemp: room.calibratedTemp,
        inhibited: room.inhibited,
        fault: room.fault,
        reportedAt:
          room.reportedAt !== undefined
            ? new Date(room.reportedAt).toISOString()
            : undefined,
        ageMs: room.reportedAt !== undefined ? now - room.reportedAt : undefined,
        fresh: this.isFresh(room.entityId, now),
        usable: this.isUsable(room, now),
        cooldownUntil:
          room.cooldownUntilMs !== undefined
            ? new Date(room.cooldownUntilMs).toISOString()
            : undefined,
        stoppedAt:
          room.stoppedAt !== undefined
            ? new Date(room.stoppedAt).toISOString()
            : undefined,
        resumeStableSince:
          room.resumeStableSinceMs !== undefined
            ? new Date(room.resumeStableSinceMs).toISOString()
            : undefined,
        resumeEligibleAt:
          room.resumeStableSinceMs !== undefined
            ? new Date(
                room.resumeStableSinceMs + this.resumeStabilityMs,
              ).toISOString()
            : undefined,
        lastDelivered: room.lastDelivered,
        pendingOff: room.pendingOff,
        observedMode: room.observedMode,
        decisionReason: room.decisionReason,
        selfStopped: room.selfStopped,
      });
    }
    return { enabled: this.enabled, bypassed, rooms };
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private applyLatch(room: RoomRecord, calibrated: number, now: number): void {
    if (calibrated >= this.stopAtOrAbove) {
      // A warm observation ends any below-resume dwell. Warm stops themselves
      // never wait for the dwell; this branch is the immediate stop path.
      room.resumeStableSinceMs = undefined;
      if (!room.inhibited) {
        room.inhibited = true;
        room.decisionReason = `warm at ${calibrated}°C (>= ${this.stopAtOrAbove}°C): inhibited until <= ${this.resumeAtOrBelow}°C`;
        this.logger.info("🥵 Room warm limit reached - inhibiting automatic heating", {
          entityId: room.entityId,
          sensorId: room.sensorId,
          calibrated,
          stopAtOrAbove: this.stopAtOrAbove,
        });
      }
      return;
    }

    if (calibrated > this.resumeAtOrBelow) {
      if (room.resumeStableSinceMs !== undefined) {
        room.resumeStableSinceMs = undefined;
        if (room.inhibited) {
          room.decisionReason = `above resume at ${calibrated}°C - below-resume stability window reset`;
        }
      }
      return;
    }

    // A real valid observation at/below resume. This is the only place a
    // below-resume dwell may start; a later reading does not restart it.
    if (room.resumeStableSinceMs === undefined) {
      room.resumeStableSinceMs = now;
    }
    this.releaseIfStable(room, now);
  }

  /**
   * Release an inhibited latch only after the continuous below-resume dwell
   * has elapsed. Called by real observations and by the one-shot timer wake-up;
   * the latter may release an unchanged but still usable measurement without
   * inventing a new sample. Warm stops do not pass through here.
   */
  private releaseIfStable(room: RoomRecord, now: number): void {
    if (!room.inhibited) return;
    if (!this.isUsable(room, now)) {
      room.resumeStableSinceMs = undefined;
      room.decisionReason =
        "below-resume stability window reset - measurement availability/freshness lost";
      return;
    }
    if (room.calibratedTemp === undefined || room.calibratedTemp > this.resumeAtOrBelow) {
      room.resumeStableSinceMs = undefined;
      return;
    }
    if (room.resumeStableSinceMs === undefined) return;
    const eligibleAt = room.resumeStableSinceMs + this.resumeStabilityMs;
    if (now < eligibleAt) {
      room.decisionReason = `below resume at ${room.calibratedTemp}°C - stability window ${Math.ceil(
        (eligibleAt - now) / 1000,
      )}s remaining`;
      return;
    }

    room.inhibited = false;
    // Keep the at/below-resume anchor: release is also the start-eligibility
    // evidence for a later OFF -> HEAT rejoin. A newer above-resume/warm
    // reading, fault or disconnect is what clears it.
    const cooldown = room.cooldownUntilMs;
    room.decisionReason =
      cooldown !== undefined && now < cooldown
        ? `released at ${room.calibratedTemp}°C but still inside the minimum-off window`
        : `released at ${room.calibratedTemp}°C (<= ${this.resumeAtOrBelow}°C; continuous below-resume stability satisfied)`;
    this.logger.info("✅ Room warm latch released", {
      entityId: room.entityId,
      sensorId: room.sensorId,
      calibrated: room.calibratedTemp,
      resumeAtOrBelow: this.resumeAtOrBelow,
      resumeStabilitySeconds: this.resumeStabilityMs / 1000,
      cooldownUntil:
        cooldown !== undefined ? new Date(cooldown).toISOString() : undefined,
    });
  }

  /**
   * Timer wake-up: allow an already-started below-resume dwell to elapse on an
   * unchanged acceptable measurement. No new measurement timestamp is created;
   * an unavailable/stale/disconnected room blocks the release.
   */
  refreshRelease(now: number = this.now()): void {
    for (const room of this.rooms.values()) {
      if (room.inhibited) this.releaseIfStable(room, now);
    }
  }

  /**
   * change_only measurement that has not been re-reported within
   * `sensorStalenessMs` while the unit is not running heat. A running
   * unit keeps its reading authoritative (its sensor should be reporting).
   */
  private isMeasurementExpired(room: RoomRecord, now: number): boolean {
    if (room.reportingMode !== "change_only") return false;
    if (room.reportedAt === undefined) return false;
    if (this.isRunningHeatRecord(room)) return false;
    return isRoomReadingExpired(room.reportedAt, this.readingMaxAgeMs, now);
  }

  private isWarmRecord(room: RoomRecord): boolean {
    if (!this.isUsable(room, this.now())) return false;
    if (this.isMeasurementExpired(room, this.now())) return false;
    return (
      room.calibratedTemp !== undefined &&
      room.calibratedTemp >= this.stopAtOrAbove
    );
  }

  /**
   * A measurement can gate starts/stops only while connectivity is known good
   * and the room is not faulted. heartbeat additionally requires a report
   * inside reportTimeoutMs; change_only deliberately accepts a persisted valid
   * numeric reading regardless of age (availability is tracked separately).
   */
  private isUsable(room: RoomRecord, now: number): boolean {
    if (room.fault) return false;
    if (room.calibratedTemp === undefined) return false;
    if (room.reportingMode === "change_only") {
      if (room.health !== "ok") return false;
      return true;
    }
    if (
      room.reportedAt === undefined ||
      now - room.reportedAt > this.reportTimeoutMs
    ) {
      return false;
    }
    return true;
  }

  private clearFaultEpisode(room: RoomRecord): void {
    room.fault = undefined;
    room.faultSince = undefined;
    room.alertIssued = undefined;
    room.lastReminderAt = undefined;
  }

  private clearProbeBookkeeping(room: RoomRecord): void {
    room.probeRetryArmed = undefined;
    room.probeDeferredUntil = undefined;
    room.probeRetryAtMs = undefined;
  }

  private announceRecovery(
    room: RoomRecord,
    previousFault: RoomFaultReason,
    faultSince: number | undefined,
    alertIssued: boolean | undefined,
    now: number,
  ): void {
    this.logger.info("✅ Room temperature sensor recovered", {
      entityId: room.entityId,
      sensorId: room.sensorId,
      previousFault,
    });
    if (alertIssued) {
      this.send(
        `HAG: room sensor ${room.sensorId} recovered (${room.rawState} °C) — room limits are reevaluated.`,
      );
    } else if (faultSince !== undefined) {
      this.logger.debug(
        "ℹ️ Room fault resolved inside the notification grace window",
        {
          entityId: room.entityId,
          faultedForMs: now - faultSince,
        },
      );
    }
  }

  /**
   * First failed/inconclusive read defers the silent decision by the bounded
   * backoff; the next one faults. A room already faulted keeps that episode and
   * schedules its next recovery retry.
   */
  private deferProbe(room: RoomRecord, now: number): RoomProbeOutcome {
    if (room.fault) {
      room.probeRetryAtMs = now + PROBE_RETRY_BACKOFF_MS;
      return { fresh: false, recovered: false, changed: false };
    }
    if (!room.probeRetryArmed) {
      room.probeRetryArmed = true;
      room.probeDeferredUntil = now + PROBE_RETRY_BACKOFF_MS;
      room.decisionReason =
        "freshness probe inconclusive - bounded retry before declaring silence";
      return { fresh: false, recovered: false, changed: false };
    }
    const reason: RoomFaultReason =
      room.reportingMode === "change_only" ? "no-reading" : "silent";
    const changed = this.enterFault(room, reason, now);
    room.probeRetryArmed = undefined;
    room.probeDeferredUntil = undefined;
    room.probeRetryAtMs = now + PROBE_RETRY_BACKOFF_MS;
    return { fresh: false, recovered: false, changed };
  }

  private applyProbe(
    room: RoomRecord,
    result: RoomProbeResult,
    now: number,
  ): RoomProbeOutcome {
    if (
      !result.ok ||
      result.rawState === null ||
      result.rawState === undefined ||
      !Number.isFinite(result.reportedAt)
    ) {
      room.health = "read_failed";
      return this.deferProbe(room, now);
    }

    const reportedAt = result.reportedAt as number;
    const lastSeen = Math.max(
      room.reportedAt ?? Number.NEGATIVE_INFINITY,
      room.lastSeenReportedAt ?? Number.NEGATIVE_INFINITY,
    );
    if (reportedAt <= lastSeen) {
      // A repeated/cached read is not a new report: it can neither extend
      // freshness nor update the latch. It may only establish availability.
      const cached = parseSensorReading(result.rawState);
      const wasHealthy = room.health === "ok" && !room.fault;
      room.health =
        cached !== undefined
          ? "ok"
          : isUnavailableState(result.rawState)
            ? "unavailable"
            : "read_failed";
      // Cached/duplicate reads cannot fabricate a measurement timestamp or
      // restart the continuous below-resume dwell; loss of availability ends it.
      if (cached === undefined) room.resumeStableSinceMs = undefined;
      // PH5: valid cached availability recovery starts a NEW local
      // below-resume period from the retained value, without a new measurement
      // timestamp.
      if (
        cached !== undefined &&
        !wasHealthy &&
        room.calibratedTemp !== undefined &&
        room.calibratedTemp <= this.resumeAtOrBelow
      ) {
        room.resumeStableSinceMs = now;
        room.decisionReason =
          "cached valid probe restored availability - new below-resume stability period";
      }
      if (room.reportingMode === "change_only") {
        room.lastProbeAt = now;
        let changed = false;
        if (cached !== undefined && room.fault) {
          // Any availability-class fault (invalid/no-reading/silent) is
          // resolved by a valid cached read; measurement age and value stay
          // untouched.
          this.clearFaultEpisode(room);
          this.clearProbeBookkeeping(room);
          room.decisionReason =
            "cached valid probe restored availability (measurement age unchanged)";
          changed = true;
        } else if (cached !== undefined) {
          this.clearProbeBookkeeping(room);
        }
        return { fresh: false, recovered: changed, changed };
      }
      if (room.fault) {
        room.probeRetryAtMs = now + PROBE_RETRY_BACKOFF_MS;
        return { fresh: false, recovered: false, changed: false };
      }
      return this.deferProbe(room, now);
    }

    // Strict parse-age ordering: validate the value and its report age before
    // clearing a fault episode, announcing recovery or touching the latch.
    const parsed = parseSensorReading(result.rawState);
    if (parsed === undefined) {
      room.health = isUnavailableState(result.rawState) ? "unavailable" : "ok";
      const changed = this.enterFault(room, "invalid", now);
      room.probeRetryArmed = undefined;
      room.probeDeferredUntil = undefined;
      room.probeRetryAtMs = now + PROBE_RETRY_BACKOFF_MS;
      return { fresh: false, recovered: false, changed };
    }
    if (
      room.reportingMode === "heartbeat" &&
      now - reportedAt > this.reportTimeoutMs
    ) {
      room.health = "ok";
      const changed = this.enterFault(room, "silent", now);
      room.probeRetryArmed = undefined;
      room.probeDeferredUntil = undefined;
      room.probeRetryAtMs = now + PROBE_RETRY_BACKOFF_MS;
      return { fresh: false, recovered: false, changed };
    }

    room.health = "ok";
    if (room.reportingMode === "change_only") room.lastProbeAt = now;

    const wasWarm = this.isWarmRecord(room);
    const previousFault = room.fault;
    const faultSince = room.faultSince;
    const alertIssued = room.alertIssued;

    room.reportedAt = reportedAt;
    room.rawState = result.rawState;
    this.clearFaultEpisode(room);
    this.clearProbeBookkeeping(room);
    if (previousFault) {
      this.announceRecovery(room, previousFault, faultSince, alertIssued, now);
    }

    const offset = this.calibration[room.sensorId] ?? 0;
    room.calibratedTemp = parsed + offset;
    this.applyLatch(room, room.calibratedTemp, now);
    const warm = this.isWarmRecord(room);
    return {
      fresh: true,
      recovered: !!previousFault,
      changed: wasWarm !== warm || !!previousFault,
    };
  }

  private enterFault(
    room: RoomRecord,
    reason: RoomFaultReason,
    now: number,
  ): boolean {
    room.resumeStableSinceMs = undefined;
    if (room.fault === reason) return false;
    const wasFaulted = !!room.fault;
    if (!wasFaulted) {
      room.faultSince = now;
      room.alertIssued = false;
      room.lastReminderAt = undefined;
    }
    room.fault = reason;
    const recovery =
      room.reportingMode === "change_only"
        ? "no restart until a valid reading is available again"
        : "no restart without a fresh reading";
    room.decisionReason = `room sensor ${reason}: holding state (running unit keeps its device thermostat; ${recovery})`;
    this.logger.warning("🚨 Room temperature sensor fault - holding room state", {
      entityId: room.entityId,
      sensorId: room.sensorId,
      reason,
      lastValidValue: room.calibratedTemp,
      lastReportAt:
        room.reportedAt !== undefined
          ? new Date(room.reportedAt).toISOString()
          : "never",
      notificationGraceMs: this.notificationGraceMs,
      limitation:
        "state-preserving fault behaviour cannot guarantee an upper room-temperature bound while the sensor is failed",
    });
    return true;
  }

  private faultMessage(room: RoomRecord): string {
    const recovery =
      room.reportingMode === "change_only"
        ? "a valid reading is available again"
        : "a fresh reading arrives";
    return (
      `HAG: room temperature sensor fault (${room.fault}) for ${room.sensorId} ` +
      `(${room.entityId}) — room limits are holding state. A running unit keeps ` +
      `its device thermostat; a room-limit-stopped unit stays off until ${recovery}.`
    );
  }

  private reminderMessage(room: RoomRecord, now: number): string {
    const minutes = Math.round((now - (room.faultSince ?? now)) / 60000);
    const bound =
      room.reportingMode === "change_only"
        ? "the upper room-temperature bound is not guaranteed while the room sensor reading is unavailable."
        : "the upper room-temperature bound is not guaranteed without a fresh reading.";
    return (
      `HAG: room temperature sensor fault still active for ${room.entityId} ` +
      `(${room.sensorId}) after ${minutes} min — room limits remain held; ` +
      bound
    );
  }

  private send(message: string): void {
    this.notifier.send(message).catch((error) => {
      this.logger.warning(
        "⚠️ Room fault alert delivery failed - control continues without the notification",
        { error: error instanceof Error ? error.message : String(error) },
      );
    });
  }
}
