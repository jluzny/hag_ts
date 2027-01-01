/**
 * HVAC state machine implementation for HAG JavaScript variant.
 *
 * XState-powered state machine with heating/cooling strategies.
 */

import { ActorRefFrom, assign, cancel, createActor, createMachine, sendTo } from "xstate";
import { injectable } from "@needle-di/core";
import { type HvacOptions } from "../config/config.ts";
import {
  HVACContext,
  HVACMode,
  StateChangeData,
  SystemMode,
  type HvacEntity,
} from "../types/common.ts";
import { StateError } from "../core/exceptions.ts";
import { LoggerService } from "../core/logging.ts";
import {
  HomeAssistantClient,
  deriveTemperatureSensor,
} from "../home-assistant/client.ts";
import { CyclingMonitor } from "./cycling-monitor.ts";
import {
  SensorHealthMonitor,
  type DegradedStatus,
  type SensorHealthState,
} from "./sensor-health.ts";
import {
  RoomLimits,
  type RoomLimitsStatus,
  type RoomReadingSnapshot,
} from "./room-limits.ts";
import { isRoomReadingExpired, roomReadingMaxAgeMs } from "./room-freshness.ts";
import { selectNotifier } from "./notifier.ts";

/**
 * Simplified HVAC events that can trigger state transitions
 */
export type HVACEvent =
  | {
      type: "MODE_CHANGE";
      mode: HVACMode;
      temperature?: number;
      presetMode?: string;
    }
  | { type: "AUTO_EVALUATE" }
  | { type: "DEFROST_NEEDED" }
  | { type: "DEFROST_COMPLETE" }
  /** One-shot defrost reevaluation (post-completion and after the configured period). */
  | { type: "DEFROST_REEVALUATE" }
  | { type: "OFF" }
  | {
      type: "UPDATE_CONDITIONS";
      data: Partial<HVACContext>;
      eventSource?: {
        type: string;
        entityId?: string;
        newValue?: string;
        [key: string]: any;
      };
    }
  | { type: "MANUAL_OVERRIDE"; mode: HVACMode; temperature?: number }
  /**
   * Home Assistant became reachable again: the controller hands over the unit
   * states it actually observed, and the machine reconciles them with the
   * current schedule and the normal/fallback rules.
   */
  | {
      type: "HA_RECONNECTED";
      observedUnits?: Array<{ entityId: string; state: string }>;
    }
  /**
   * Live climate-unit mode observation. Used to clear an off-dedupe account
   * when a manual/device change turns the unit back on (it never establishes a
   * new `off` account) and to detect a room-limit self-off. The receive clock
   * (not HA's timestamp) is authoritative.
   */
  | {
      type: "UNIT_MODE_OBSERVED";
      entityId: string;
      mode: string;
      /** Ignored by the ledger; retained for test/event compatibility. */
      observedAt?: number;
    }
  /**
   * One atomic snapshot of the configured room sensors. `evaluate: false`
   * records the readings without triggering control (startup/reconnect order).
   */
  | {
      type: "ROOM_READINGS";
      readings: RoomReadingSnapshot[];
      evaluate?: boolean;
      /** Unit modes observed in the same initialization snapshot, if any. */
      observedUnits?: Record<string, string>;
    }
  /** One-shot supersession/cooldown/staleness reevaluation for room limits. */
  | { type: "ROOM_LIMITS_TICK" };

/**
 * State machine type definitions
 */
export type HVACMachine = ReturnType<typeof createHVACMachine>;
export type HVACMachineActor = ActorRefFrom<HVACMachine>;

/**
 * HVAC evaluation result
 */
export interface HVACEvaluation {
  shouldHeat: boolean;
  shouldCool: boolean;
  needsDefrost: boolean;
  shouldTurnOff: boolean;
  reason: string;
}

/**
 * Unified HVAC strategy for heating and cooling logic
 */
export class HVACStrategy {
  private lastDefrost?: Date;
  private logger = new LoggerService("HAG.hvac.strategy");
  private evaluationCache?: {
    input: string;
    result: HVACEvaluation;
    timestamp: number;
  };
  public cyclingMonitor: CyclingMonitor;

  constructor(private hvacOptions: HvacOptions) {
    this.cyclingMonitor = new CyclingMonitor(this.logger);
  }

  public getCyclingMonitor(): CyclingMonitor {
    return this.cyclingMonitor;
  }

  public logCyclingHealth(): void {
    this.cyclingMonitor.logHealthStatus();
  }

  /**
   * Unified evaluation method that returns all condition checks
   */
  evaluateConditions(data: StateChangeData): HVACEvaluation {
    interface HVACReason {
      code: string;
      description: string;
      getLogData?: (data: StateChangeData) => Record<string, unknown>;
    }

    const inputKey = JSON.stringify(data);
    const now = Date.now();

    // Cache check
    if (
      this.evaluationCache?.input === inputKey &&
      now - this.evaluationCache.timestamp < this.hvacOptions.evaluationCacheMs
    ) {
      return this.evaluationCache.result;
    }

    // Core evaluation
    const shouldHeat = this.shouldHeat(data);
    const shouldCool = this.shouldCool(data);
    const needsDefrost = this.needsDefrost(data);
    const shouldTurnOff = this.shouldTurnOff(data);

    // Unified reason construction
    const reason = ((): HVACReason => {
      const baseLogData = {
        currentConditions: {
          indoorTemp: `${data.currentTemp}°C`,
          outdoorTemp: `${data.weatherTemp}°C`,
          timeOfDay: `${data.hour}:00 ${data.isWeekday ? "weekday" : "weekend"}`,
        },
      };

      if (shouldTurnOff) {
        // Determine specific turn-off reason
        let turnOffReason = "comfortable temperature maintained";

        if (!this.isActiveHour(data.hour, data.isWeekday)) {
          turnOffReason = `outside active hours (${data.hour}:00)`;
        } else if (this.hasReachedMaximumTemperature(data) && !shouldCool) {
          turnOffReason = `heating target reached (${data.currentTemp}°C >= ${this.hvacOptions.heating.temperatureThresholds.indoorMax}°C)`;
        } else if (shouldCool && this.hasReachedMinimumCoolingTemperature(data)) {
          // Only check cooling threshold if cooling was actually active
          turnOffReason = `cooling target reached (${data.currentTemp}°C <= ${this.hvacOptions.cooling.temperatureThresholds.indoorMin}°C)`;
        } else if (!shouldHeat && !shouldCool) {
          // More specific reason based on current temperature vs thresholds
          const heatingMin = this.hvacOptions.heating.temperatureThresholds.indoorMin;
          const heatingMax = this.hvacOptions.heating.temperatureThresholds.indoorMax;
          const coolingMin = this.hvacOptions.cooling.temperatureThresholds.indoorMin;
          const coolingMax = this.hvacOptions.cooling.temperatureThresholds.indoorMax;

          if (data.currentTemp >= heatingMin && data.currentTemp <= heatingMax) {
            turnOffReason = `temperature within heating hysteresis band (${data.currentTemp}°C between ${heatingMin}°C - ${heatingMax}°C)`;
          } else if (data.currentTemp >= coolingMin && data.currentTemp <= coolingMax) {
            turnOffReason = `temperature within cooling hysteresis band (${data.currentTemp}°C between ${coolingMin}°C - ${coolingMax}°C)`;
          } else if (data.currentTemp > heatingMax && data.currentTemp < coolingMin) {
            turnOffReason = `temperature in comfortable range (${data.currentTemp}°C between heating max ${heatingMax}°C and cooling min ${coolingMin}°C)`;
          } else {
            turnOffReason = `temperature maintained - no heating or cooling needed (${data.currentTemp}°C)`;
          }
        }

        return {
          code: "turning_off",
          description: `Turning off required - ${turnOffReason}`,
          getLogData: () => ({
            ...baseLogData,
            mode: "OFF",
            turnOffReason,
            activeHours: this.hvacOptions.activeHours,
            heatingRange: `${this.hvacOptions.heating.temperatureThresholds.indoorMin}°C - ${this.hvacOptions.heating.temperatureThresholds.indoorMax}°C`,
            coolingRange: `${this.hvacOptions.cooling.temperatureThresholds.indoorMin}°C - ${this.hvacOptions.cooling.temperatureThresholds.indoorMax}°C`,
          }),
        };
      }

      if (needsDefrost)
        return {
          code: "defrost_required",
          description: `Defrost needed - outdoor temp ${data.weatherTemp}°C below threshold`,
          getLogData: () => ({
            ...baseLogData,
            mode: "DEFROST",
          }),
        };

      if (shouldHeat) {
        const targetTemp = this.hvacOptions.heating.temperature;
        const minThreshold =
          this.hvacOptions.heating.temperatureThresholds.indoorMin;
        const maxThreshold =
          this.hvacOptions.heating.temperatureThresholds.indoorMax;
        const maxDiff = maxThreshold - data.currentTemp;

        return {
          code: "heating_required",
          description: `Heating - indoor ${data.currentTemp}°C is ${maxDiff.toFixed(1)}°C below maximum threshold (${maxThreshold}°C)`,
          getLogData: () => ({
            ...baseLogData,
            mode: "HEAT",
            thresholds: {
              targetTemp: `${targetTemp}°C`,
              minIndoor: `${minThreshold}°C`,
              maxIndoor: `${maxThreshold}°C`,
              outdoorRange: `${this.hvacOptions.heating.temperatureThresholds.outdoorMin}°C - ${this.hvacOptions.heating.temperatureThresholds.outdoorMax}°C`,
            },
            hysteresisBehavior: `Will continue heating until reaching ${maxThreshold}°C maximum threshold (target: ${targetTemp}°C)`,
          }),
        };
      }

      if (shouldCool) {
        const tempDiff =
          data.currentTemp -
          this.hvacOptions.cooling.temperatureThresholds.indoorMin;
        return {
          code: "cooling_required",
          description: `Cooling - indoor ${data.currentTemp}°C is ${tempDiff.toFixed(1)}°C above max`,
          getLogData: () => ({
            ...baseLogData,
            mode: "COOL",
            thresholds: {
              maxIndoor: `${this.hvacOptions.cooling.temperatureThresholds.indoorMin}°C`,
              outdoorRange: `${this.hvacOptions.cooling.temperatureThresholds.outdoorMin}°C - ${this.hvacOptions.cooling.temperatureThresholds.outdoorMax}°C`,
            },
          }),
        };
      }

      return {
        code: "no_action_needed",
        description: "All conditions satisfied - no HVAC action required",
      };
    })();

    // Unified logging with cycling detection
    const logData = reason.getLogData?.(data) || { data };

    // Add cycling prevention metrics
    if (
      reason.code === "no_action_needed" &&
      data.currentTemp >=
        this.hvacOptions.heating.temperatureThresholds.indoorMin &&
      data.currentTemp <=
        this.hvacOptions.heating.temperatureThresholds.indoorMax
    ) {
      logData.hysteresisStatus = "COMFORT_ZONE";
      logData.cyclingRisk = "LOW";
      logData.stabilityInfo = `Temperature in stable range (${this.hvacOptions.heating.temperatureThresholds.indoorMin}°C - ${this.hvacOptions.heating.temperatureThresholds.indoorMax}°C)`;
    } else if (reason.code === "heating_required") {
      logData.hysteresisStatus = "HEATING_ACTIVE";
      logData.cyclingRisk = "MONITORING";
      logData.stabilityInfo = `Heating initiated below minimum threshold (${this.hvacOptions.heating.temperatureThresholds.indoorMin}°C)`;
    }

    this.logger.info("🔍 HVAC Evaluation Result", {
      decision: reason.description,
      ...logData,
      timestamp: new Date().toISOString(),
    });

    // Result construction
    const result = {
      shouldHeat,
      shouldCool,
      needsDefrost,
      shouldTurnOff,
      reason: reason.code,
    };

    // Cache update
    this.evaluationCache = { input: inputKey, result, timestamp: now };
    return result;
  }

  private shouldHeat(data: StateChangeData): boolean {
    const { heating } = this.hvacOptions;
    const thresholds = heating.temperatureThresholds;
    const targetTemp = heating.temperature;

    // Check temperature conditions - comprehensive validation
    if (data.currentTemp >= thresholds.indoorMax) {
      this.logger.debug(
        "❌ Heating not activated - indoor temp at/above maximum",
        {
          currentTemp: `${data.currentTemp}°C`,
          maxThreshold: `${thresholds.indoorMax}°C`,
          targetTemp: `${targetTemp}°C`,
          reason: "Indoor temperature is already at or above maximum threshold",
        },
      );
      return false;
    }

    // Check if conditions are valid for heating
    if (!this.isValidCondition(data, thresholds)) {
      const timeReason = !this.isActiveHour(data.hour, data.isWeekday)
        ? `outside active hours (current: ${data.hour}:00)`
        : "within active hours";
      const tempReason = !this.isWithinTemperatureRange(data, thresholds)
        ? `outdoor temp ${data.weatherTemp}°C outside range ${thresholds.outdoorMin}°C-${thresholds.outdoorMax}°C`
        : "outdoor temp within range";

      this.logger.debug("❌ Heating not activated - invalid conditions", {
        currentTemp: `${data.currentTemp}°C`,
        targetTemp: `${targetTemp}°C`,
        outdoorTemp: `${data.weatherTemp}°C`,
        timeCheck: timeReason,
        temperatureCheck: tempReason,
        reason: "Operating conditions not suitable for heating",
      });
      return false;
    }

    const shouldHeat = data.currentTemp < thresholds.indoorMin;

    if (shouldHeat) {
      this.logger.debug("✅ Heating conditions met", {
        currentTemp: `${data.currentTemp}°C`,
        targetTemp: `${targetTemp}°C`,
        minThreshold: `${thresholds.indoorMin}°C`,
        tempDeficit: `${(targetTemp - data.currentTemp).toFixed(1)}°C below target`,
        outdoorTemp: `${data.weatherTemp}°C (within ${thresholds.outdoorMin}°C-${thresholds.outdoorMax}°C range)`,
        timeOfDay: `${data.hour}:00 ${data.isWeekday ? "weekday" : "weekend"}`,
        hysteresisInfo: `Heating will continue until reaching ${thresholds.indoorMax}°C maximum threshold (target: ${targetTemp}°C)`,
      });
    } else {
      this.logger.debug("ℹ️ Heating not needed", {
        currentTemp: `${data.currentTemp}°C`,
        targetTemp: `${targetTemp}°C`,
        minThreshold: `${thresholds.indoorMin}°C`,
        reason:
          data.currentTemp >= targetTemp
            ? "Temperature at or above target"
            : "Temperature above minimum threshold",
      });
    }

    return shouldHeat;
  }

  private shouldCool(data: StateChangeData): boolean {
    const { cooling } = this.hvacOptions;
    const thresholds = cooling.temperatureThresholds;

    // Check temperature conditions
    if (data.currentTemp <= thresholds.indoorMin) {
      this.logger.debug(
        "❌ Cooling not activated - indoor temp at/below minimum",
        {
          currentTemp: `${data.currentTemp}°C`,
          minThreshold: `${thresholds.indoorMin}°C`,
          reason:
            "Indoor temperature is already at or below minimum cooling threshold",
        },
      );
      return false;
    }

    // Check if conditions are valid for cooling
    if (!this.isValidCondition(data, thresholds)) {
      const timeReason = !this.isActiveHour(data.hour, data.isWeekday)
        ? `outside active hours (current: ${data.hour}:00)`
        : "within active hours";
      const tempReason = !this.isWithinTemperatureRange(data, thresholds)
        ? `outdoor temp ${data.weatherTemp}°C outside range ${thresholds.outdoorMin}°C-${thresholds.outdoorMax}°C`
        : "outdoor temp within range";

      this.logger.debug("❌ Cooling not activated - invalid conditions", {
        currentTemp: `${data.currentTemp}°C`,
        outdoorTemp: `${data.weatherTemp}°C`,
        timeCheck: timeReason,
        temperatureCheck: tempReason,
        reason: "Operating conditions not suitable for cooling",
      });
      return false;
    }

    const shouldCool = data.currentTemp > thresholds.indoorMin;

    if (shouldCool) {
      this.logger.debug("✅ Cooling conditions met", {
        currentTemp: `${data.currentTemp}°C`,
        minThreshold: `${thresholds.indoorMin}°C`,
        tempExcess: `${(data.currentTemp - thresholds.indoorMin).toFixed(1)}°C above minimum`,
        outdoorTemp: `${data.weatherTemp}°C (within ${thresholds.outdoorMin}°C-${thresholds.outdoorMax}°C range)`,
        timeOfDay: `${data.hour}:00 ${data.isWeekday ? "weekday" : "weekend"}`,
      });
    } else {
      this.logger.debug("ℹ️ Cooling not needed", {
        currentTemp: `${data.currentTemp}°C`,
        minThreshold: `${thresholds.indoorMin}°C`,
        tempBelowMin: `${(thresholds.indoorMin - data.currentTemp).toFixed(1)}°C below minimum`,
      });
    }

    return shouldCool;
  }

  /**
   * Continuation semantics for an already-running heating cycle.
   *
   * The outdoor operating range gates heating *starts*; it must not stop a
   * cycle that is already running. `true` therefore means: this evaluation no
   * longer qualifies for a heating start, no stop condition applies either, and
   * the machine may stay in `heating` without issuing new commands (the running
   * units keep their existing targets — settings are not rewritten just to hold
   * the cycle).
   *
   * It returns `false` (the ordinary paths decide) when:
   *  - the evaluation is start-eligible (`shouldHeat`): the ordinary heating
   *    path re-asserts the settings and applies room selection;
   *  - the schedule window has closed: the schedule cutoff stays binding;
   *  - the indoor stop threshold (indoorMax) has been reached: the turn-off
   *    path ends the cycle with explicit off commands;
   *  - cooling demand takes precedence.
   *
   * An out-of-range outdoor reading, an in-band indoor reading and a
   * temporarily unreadable sensor are deliberately *not* stop conditions.
   */
  public shouldContinueHeating(
    data: StateChangeData,
    options: { hallDegraded?: boolean } = {},
  ): boolean {
    const thresholds = this.hvacOptions.heating.temperatureThresholds;

    // Start-eligible evaluations belong to the ordinary heating path.
    if (this.shouldHeat(data)) return false;

    // Schedule cutoff: the cycle must not survive the active-hours window.
    if (!this.isActiveHour(data.hour, data.isWeekday)) return false;

    // Indoor stop threshold reached: the cycle is over (and the turn-off path
    // commands the units off, regardless of outdoor start eligibility).
    //
    // Not while the hall sensor is failed: the approved retention policy
    // removes hall-based stopping until recovery, so a stale indoor reading
    // must not end the cycle (the schedule cutoff still does).
    if (
      !options.hallDegraded &&
      Number.isFinite(data.currentTemp) &&
      data.currentTemp >= thresholds.indoorMax
    ) {
      return false;
    }

    // Cooling demand takes precedence over a running heating cycle.
    if (this.shouldCool(data)) return false;

    this.logger.debug("🔥 Heating cycle continues", {
      currentTemp: `${data.currentTemp}°C`,
      outdoorTemp: `${data.weatherTemp}°C`,
      hour: `${data.hour}:00 ${data.isWeekday ? "weekday" : "weekend"}`,
      stopThreshold: `${thresholds.indoorMax}°C`,
      hallDegraded: !!options.hallDegraded,
      reason:
        "no start eligibility and no stop condition: the outdoor range gates starts, it does not end a running cycle (no commands sent)",
    });

    return true;
  }

  /** Reached indoor stop threshold for heating (independent of outdoor input). */
  public hasReachedHeatingStopThreshold(currentTemp: number): boolean {
    return (
      Number.isFinite(currentTemp) &&
      currentTemp >= this.hvacOptions.heating.temperatureThresholds.indoorMax
    );
  }

  /**
   * Start eligibility for automatic heating: the schedule window is open and
   * the outdoor reading is inside the configured operating range (both
   * inclusive). Deliberately independent of the indoor reading, so the
   * thermostat-controlled fallback start during a hall-sensor fault uses the
   * same range gate as a normal start.
   */
  public isHeatingStartEligible(
    weatherTemp: number,
    hour: number,
    isWeekday: boolean,
  ): boolean {
    if (!Number.isFinite(weatherTemp)) return false;
    if (!this.isActiveHour(hour, isWeekday)) return false;
    return this.isWithinTemperatureRange(
      { weatherTemp } as StateChangeData,
      this.hvacOptions.heating.temperatureThresholds,
    );
  }

  private needsDefrost(data: StateChangeData): boolean {
    const defrost = this.hvacOptions.heating.defrost;

    if (!defrost) {
      return false;
    }

    // A missing/non-finite outdoor reading is never a defrost signal
    // (zero and negative finite values are valid readings).
    if (!Number.isFinite(data.weatherTemp)) {
      return false;
    }

    // Check temperature threshold (at/below is defrost territory)
    if (data.weatherTemp > defrost.temperatureThreshold) {
      return false;
    }

    // Check time since last defrost (recorded at cycle completion, as legacy)
    if (this.lastDefrost) {
      const timeSinceDefrost = Date.now() - this.lastDefrost.getTime();
      const periodMs = defrost.periodSeconds * 1000;

      if (timeSinceDefrost < periodMs) {
        return false;
      }
    }

    return true;
  }

  /**
   * Defrost entry eligibility (restored legacy Kameo behaviour).
   *
   * Legacy `need_defrost_cycle` + `can_operate` gating:
   * - from an off/idle evaluation (`fromHeating === false`) heating demand is
   *   required as well (legacy `is_temp_too_low`);
   * - from an actively heating system only the operating conditions apply.
   *
   * Operating conditions are the active-hours window and a valid outdoor
   * reading inside the heating outdoor range — legacy `can_operate`. The
   * outdoor temperature must additionally be at/below the defrost threshold and
   * the configured period must have elapsed since the last completion.
   */
  public isDefrostEntryEligible(
    data: StateChangeData,
    fromHeating: boolean,
  ): boolean {
    const defrost = this.hvacOptions.heating.defrost;
    if (!defrost) {
      return false;
    }

    const reasons: string[] = [];
    const eligible = ((): boolean => {
      if (!Number.isFinite(data.weatherTemp)) {
        reasons.push("outdoor reading not finite");
        return false;
      }
      if (!this.isActiveHour(data.hour, data.isWeekday)) {
        reasons.push(`outside active hours (${data.hour}:00)`);
        return false;
      }
      if (
        !this.isWithinTemperatureRange(
          data,
          this.hvacOptions.heating.temperatureThresholds,
        )
      ) {
        reasons.push(
          `outdoor ${data.weatherTemp}°C outside operating range ${this.hvacOptions.heating.temperatureThresholds.outdoorMin}°C - ${this.hvacOptions.heating.temperatureThresholds.outdoorMax}°C`,
        );
        return false;
      }
      if (!this.needsDefrost(data)) {
        reasons.push(
          `outdoor ${data.weatherTemp}°C above threshold ${defrost.temperatureThreshold}°C or cycle period not elapsed`,
        );
        return false;
      }
      if (!fromHeating && !this.shouldHeat(data)) {
        reasons.push("no heating demand from off/idle");
        return false;
      }
      return true;
    })();

    this.logger.debug("🔍 Defrost eligibility check", {
      eligible,
      fromHeating,
      origin: fromHeating ? "active heating" : "off/idle",
      indoorTemp: `${data.currentTemp}°C`,
      outdoorTemp: `${data.weatherTemp}°C`,
      hour: data.hour,
      isWeekday: data.isWeekday,
      threshold: `${defrost.temperatureThreshold}°C`,
      periodSeconds: defrost.periodSeconds,
      lastDefrost: this.lastDefrost?.toISOString() ?? "never",
      reason: eligible ? "defrost cycle eligible" : reasons.join("; "),
    });

    return eligible;
  }

  /**
   * Entering a defrost cycle. The last-defrost timestamp is deliberately NOT
   * recorded here: legacy records it when the cycle completes, so the next
   * cycle's minimum interval is measured from completion.
   */
  startDefrost(): void {
    // Clear evaluation cache since internal state changed
    this.evaluationCache = undefined;

    this.logger.info("❄️ Defrost cycle started", {
      durationSeconds: this.hvacOptions.heating.defrost?.durationSeconds ?? 300,
    });
  }

  /**
   * Completing a defrost cycle: this is where the last-defrost timestamp is
   * recorded (legacy `stop_defrost`).
   */
  completeDefrost(): void {
    this.lastDefrost = new Date();
    // Clear evaluation cache since internal state changed
    this.evaluationCache = undefined;

    this.logger.info("✅ Defrost cycle completed", {
      completedAt: this.lastDefrost.toISOString(),
      nextEligibleInSeconds: this.hvacOptions.heating.defrost?.periodSeconds,
    });
  }

  /**
   * Ending a defrost cycle early (abort: manual off, explicit stop, schedule or
   * operating constraint violated).
   *
   * Legacy has no abort path — `Defrosting` only exits through `stop_defrost` —
   * so a cycle always recorded `defrost_last` when it ended. Recording it here
   * preserves that invariant: an aborted cycle must not allow the next cycle to
   * start immediately, and the next cycle's minimum interval is measured from
   * this end either way.
   */
  abortDefrostCycle(): void {
    this.lastDefrost = new Date();
    this.evaluationCache = undefined;

    this.logger.info("⏹️ Defrost cycle ended early", {
      endedAt: this.lastDefrost.toISOString(),
      nextEligibleInSeconds: this.hvacOptions.heating.defrost?.periodSeconds,
    });
  }

  /**
   * Unified validation logic for temperature and time conditions
   */
  private isValidCondition(
    data: StateChangeData,
    thresholds: { outdoorMin: number; outdoorMax: number },
  ): boolean {
    return (
      this.isWithinTemperatureRange(data, thresholds) &&
      this.isActiveHour(data.hour, data.isWeekday)
    );
  }

  private isWithinTemperatureRange(
    data: StateChangeData,
    thresholds: { outdoorMin: number; outdoorMax: number },
  ): boolean {
    return (
      data.weatherTemp >= thresholds.outdoorMin &&
      data.weatherTemp <= thresholds.outdoorMax
    );
  }

  /** Public so machine guards can enforce the schedule window (e.g. during defrost). */
  public isActiveHour(hour: number, isWeekday: boolean): boolean {
    const activeHours = this.hvacOptions.activeHours;
    if (!activeHours) return true;

    const start = isWeekday ? activeHours.startWeekday : activeHours.start;
    return hour >= start && hour < activeHours.end;
  }

  /**
   * Check if maximum temperature threshold has been reached (for proper hysteresis)
   */
  private hasReachedMaximumTemperature(data: StateChangeData): boolean {
    const maxThreshold =
      this.hvacOptions.heating.temperatureThresholds.indoorMax;
    const hasReachedMax = data.currentTemp >= maxThreshold;

    if (hasReachedMax) {
      this.logger.debug(
        "🎯 Maximum temperature reached - heating cycle complete",
        {
          currentTemp: `${data.currentTemp}°C`,
          maxThreshold: `${maxThreshold}°C`,
          targetTemp: `${this.hvacOptions.heating.temperature}°C`,
          difference: `${(data.currentTemp - maxThreshold).toFixed(1)}°C above maximum threshold`,
          hysteresisInfo: `Heating started at ${this.hvacOptions.heating.temperatureThresholds.indoorMin}°C, stopping at ${maxThreshold}°C`,
        },
      );
    }

    return hasReachedMax;
  }

  /**
   * Check if we should turn off all entities
   */
  shouldTurnOff(data: StateChangeData): boolean {
    // Turn off if outside active hours
    if (!this.isActiveHour(data.hour, data.isWeekday)) {
      this.logger.debug("🕐 Turn off required - outside active hours", {
        currentHour: data.hour,
        isWeekday: data.isWeekday,
        activeHours: this.hvacOptions.activeHours,
      });
      return true;
    }

    // Turn off if maximum heating threshold reached (proper hysteresis)
    // But only if cooling is NOT needed — when it's hot enough to need cooling,
    // reaching the heating max is irrelevant and should not block the cooling transition
    if (this.hasReachedMaximumTemperature(data) && !this.shouldCool(data)) {
      this.logger.debug("🎯 Turn off heating - maximum threshold reached", {
        currentTemp: `${data.currentTemp}°C`,
        maxThreshold: `${this.hvacOptions.heating.temperatureThresholds.indoorMax}°C`,
        targetTemp: `${this.hvacOptions.heating.temperature}°C`,
        reason: "Heating cycle completed - maximum threshold reached for anti-cycling",
      });
      return true;
    }

    // Turn off if minimum cooling threshold reached (proper hysteresis)
    // Only check if cooling is actually needed (system is in cooling mode)
    if (this.shouldCool(data) && this.hasReachedMinimumCoolingTemperature(data)) {
      this.logger.debug("🎯 Turn off cooling - minimum threshold reached", {
        currentTemp: `${data.currentTemp}°C`,
        minThreshold: `${this.hvacOptions.cooling.temperatureThresholds.indoorMin}°C`,
        targetTemp: `${this.hvacOptions.cooling.temperature}°C`,
        reason: "Cooling cycle completed - minimum threshold reached for anti-cycling",
      });
      return true;
    }

    // FIXED: Don't turn off when in comfortable range between thresholds
    // This prevents rapid cycling at boundary conditions
    this.logger.debug("🔄 Continue current operation - temperature within hysteresis range", {
      currentTemp: `${data.currentTemp}°C`,
      heatingRange: `${this.hvacOptions.heating.temperatureThresholds.indoorMin}°C - ${this.hvacOptions.heating.temperatureThresholds.indoorMax}°C`,
      coolingRange: `${this.hvacOptions.cooling.temperatureThresholds.indoorMin}°C - ${this.hvacOptions.cooling.temperatureThresholds.indoorMax}°C`,
      reason: "Temperature maintained within hysteresis bands - preventing rapid cycling",
    });

    return false;
  }

  /**
   * Check if minimum cooling temperature threshold has been reached
   */
  private hasReachedMinimumCoolingTemperature(data: StateChangeData): boolean {
    const minThreshold = this.hvacOptions.cooling.temperatureThresholds.indoorMin;
    const hasReachedMin = data.currentTemp <= minThreshold;

    if (hasReachedMin) {
      this.logger.debug("🎯 Minimum cooling temperature reached - cooling cycle complete", {
        currentTemp: `${data.currentTemp}°C`,
        minThreshold: `${minThreshold}°C`,
        targetTemp: `${this.hvacOptions.cooling.temperature}°C`,
        difference: `${(minThreshold - data.currentTemp).toFixed(1)}°C below minimum threshold`,
        hysteresisInfo: `Cooling started at ${this.hvacOptions.cooling.temperatureThresholds.indoorMax}°C, stopping at ${minThreshold}°C`,
      });
    }

    return hasReachedMin;
  }
}

/**
 * Send id of the cancellable one-shot defrost period timer.
 */
const DEFROST_PERIOD_SEND_ID = "defrost-period";

/** Attempts for a fail-safe "off" command (initial attempt + retries). */
const OFF_COMMAND_MAX_ATTEMPTS = 3;
/** Pause between fail-safe "off" attempts. */
const OFF_COMMAND_RETRY_DELAY_MS = 100;
/** Send id of the cancellable one-shot room-limit reevaluation timer. */
const ROOM_LIMITS_SEND_ID = "room-limits-tick";
/**
 * Delay used when room limits have no pending deadline. It is intentionally
 * far beyond any realistic run; the timer is replaced (and cancelled with the
 * actor) by the next room event instead of polling.
 */
// Kept below the Node/Web timer ceiling (2^31-1 ms) so the runtime does not
// clamp it to 1 ms and turn an idle timer into a polling loop.
const ROOM_LIMITS_IDLE_DELAY_MS = 2_000_000_000;
/** One-shot bounded retry for a global off batch that failed to deliver. */
const OFF_RETRY_SEND_ID = "off-command-retry";
const OFF_RETRY_DELAY_MS = 60_000;
/**
 * Maximum retry rounds after a failed global off. Each round is one serialized
 * evaluation/batch; it never becomes an unbounded per-evaluation off storm.
 */
const OFF_RETRY_MAX_ROUNDS = 3;

/**
 * Per-machine command serializer.
 *
 * The Home Assistant client's `controlEntity` awaits a `getState` round-trip
 * (and the "off" path awaits a dynamic import) before its service call reaches
 * the wire, while other paths do not. Without serialization two commands issued
 * by different transitions can therefore reach the device out of order — e.g. a
 * defrost abort's `off` arriving before an in-flight entry `cool` would leave
 * the unit in forced COOL, and a manual heat arriving before the abort's `off`
 * would leave the unit OFF.
 *
 * Every HVAC command batch of one machine goes through one FIFO chain, so wire
 * order always matches transition order.
 *
 * A queued batch can also be *abandoned* (`abandonOutstanding`): a fail-safe
 * `off` batch marks every batch enqueued before it as superseded, so a command
 * stuck in a hung state read stops there instead of delaying the `off` commands
 * (or landing after them, which would leave the unit in the superseded mode).
 */
export class HvacCommandQueue {
  private tail: Promise<unknown> = Promise.resolve();
  /** Batches enqueued and not finished yet (running and waiting) with their kind. */
  private outstanding = new Map<AbortController, "off" | "command">();

  /** True when a command batch is still running or queued. */
  hasOutstanding(): boolean {
    return this.outstanding.size > 0;
  }

  /** Any in-flight non-off batch: its units may have changed state unacknowledged. */
  hasOutstandingNonOff(): boolean {
    for (const kind of this.outstanding.values()) {
      if (kind !== "off") return true;
    }
    return false;
  }

  /** A global off batch is already in flight; do not duplicate it. */
  hasOutstandingOff(): boolean {
    for (const kind of this.outstanding.values()) {
      if (kind === "off") return true;
    }
    return false;
  }

  /**
   * Run `task` after every previously enqueued task has settled.
   *
   * `task` receives the batch's abort signal and must pass it to the client
   * calls it makes. `abandoned` is the value returned when the batch was
   * abandoned before it even started — nothing is sent to the device in that
   * case.
   */
  run<T>(
    task: (signal: AbortSignal) => Promise<T>,
    abandoned: T,
    kind: "off" | "command" = "command",
  ): Promise<T> {
    const controller = new AbortController();
    this.outstanding.set(controller, kind);

    const entry = async (): Promise<T> => {
      if (controller.signal.aborted) return abandoned;
      return task(controller.signal);
    };

    const result = this.tail.then(entry, entry);
    // Keep the chain alive whatever the batch outcome.
    const release = (): void => {
      this.outstanding.delete(controller);
    };
    this.tail = result.then(release, release);
    return result;
  }

  /**
   * Abandon every batch enqueued so far (running and waiting).
   *
   * Called by a fail-safe `off` batch before it enqueues itself: the `off`
   * commands must not wait behind a hung command, and a superseded command must
   * not reach the device after them.
   */
  abandonOutstanding(): void {
    for (const controller of [...this.outstanding.keys()]) {
      controller.abort();
    }
  }
}

/**
 * Witness of the `off` commands the machine actually issued.
 *
 * Review round 1 F4: the controller's post-reconnect read-back must claim only
 * the units that were really commanded off — never a computed set of "all
 * enabled units outside active hours" while the machine deliberately commanded
 * nothing (running defrost cycle, active manual override). The machine records
 * every successfully delivered off command here; the reset happens before the
 * reconnect reconcile event and the flush after the queued batches settle.
 *
 * Under-claiming is the safe direction: a batch failure is not recorded, so
 * the read-back never asserts an effect for a command that did not go out.
 */
export class OffCommandWitness {
  private offCommands: string[] = [];

  /** Start a fresh recording window (the controller calls this per reconcile). */
  begin(): void {
    this.offCommands = [];
  }

  /** Record one successfully delivered off command. */
  recordOff(entityId: string): void {
    if (!this.offCommands.includes(entityId)) {
      this.offCommands.push(entityId);
    }
  }

  /** Consume the recorded ids (in first-command order) and clear the window. */
  take(): string[] {
    const out = this.offCommands;
    this.offCommands = [];
    return out;
  }
}

/**
 * Reliable per-unit off-command accounting for opt-in global deduplication.
 *
 * An entity is skipped by a global `turn_off` batch only when the latest
 * reliable evidence says it is off and no off attempt is pending. Evidence is
 * deliberately asymmetric:
 *  - a successful off acknowledgement or a fresh startup/reconnect snapshot
 *    saying `off` may *establish* the account;
 *  - a live state observation may only *clear* the account on heat/cool, never
 *    establish it, so a stale `off` event cannot hide a later manual heat;
 *  - failed/abandoned/ambiguous attempts remain pending and are always retried.
 */
type OffDedupeMode = "heat" | "cool" | "off";

interface OffDedupeRecord {
  offAccounted: boolean;
  pendingOff: boolean;
  lastDeliveredMode?: OffDedupeMode;
  lastDeliveredAt?: number;
}

class OffCommandLedger {
  private readonly records = new Map<string, OffDedupeRecord>();

  constructor(private readonly enabled: boolean) {}

  private record(entityId: string): OffDedupeRecord {
    let record = this.records.get(entityId);
    if (!record) {
      record = { offAccounted: false, pendingOff: false };
      this.records.set(entityId, record);
    }
    return record;
  }

  /** Fresh startup/reconnect snapshot: a real observed mode, ordered by read. */
  noteSnapshot(entityId: string, mode: string, _at: number): void {
    if (!this.enabled) return;
    const record = this.record(entityId);
    if (mode === "off") {
      record.offAccounted = true;
      record.pendingOff = false;
    } else if (
      mode === "heat" ||
      mode === "cool" ||
      mode === "auto" ||
      mode === "dry" ||
      mode === "fan_only"
    ) {
      record.offAccounted = false;
      record.pendingOff = false;
    } else {
      // unavailable/unknown/unrecognised: the unit state is not reliable, so a
      // required off must not be deduped away.
      record.offAccounted = false;
      record.pendingOff = true;
    }
  }

  /** A command mode reached the device (acknowledged), whatever settings followed. */
  noteDelivered(entityId: string, mode: OffDedupeMode, at: number): void {
    if (!this.enabled) return;
    const record = this.record(entityId);
    record.lastDeliveredMode = mode;
    record.lastDeliveredAt = at;
    record.pendingOff = false;
    record.offAccounted = mode === "off";
  }

  /** Explicit failure after bounded retries: never account this as off. */
  noteOffFailed(entityId: string): void {
    if (!this.enabled) return;
    const record = this.record(entityId);
    record.offAccounted = false;
    record.pendingOff = true;
  }

  /** Abandoned/timeout/superseded: outcome unknown, so the off is still required. */
  noteAmbiguous(entityId: string): void {
    if (!this.enabled) return;
    const record = this.record(entityId);
    record.offAccounted = false;
    record.pendingOff = true;
  }

  /** Live observation may clear an off account on any non-off, never establish off. */
  noteObserved(entityId: string, mode: string, at: number): void {
    if (!this.enabled) return;
    const record = this.record(entityId);
    // Both delivery and observation ordering use the same local receive clock;
    // HA timestamps are never mixed into this comparison.
    if (record.lastDeliveredAt !== undefined && at < record.lastDeliveredAt) return;
    if (mode === "off") {
      // A live `off` event still never establishes an account.
      return;
    }
    // PH2: any non-off mode clears an acknowledged off. Unknown/unavailable is
    // uncertainty, not evidence of off: the required off stays pending.
    if (mode === "unavailable" || mode === "unknown") {
      record.offAccounted = false;
      record.pendingOff = true;
      return;
    }
    record.offAccounted = false;
    // A non-snapshot non-off observation does not clear a pending failed retry.
  }

  /** Should this unit receive a global off right now? Unknown/pending = yes. */
  shouldSendOff(entityId: string): boolean {
    if (!this.enabled) return true;
    const record = this.records.get(entityId);
    if (!record) return true;
    if (record.pendingOff) return true;
    return !record.offAccounted;
  }

  /** Invalidate every unit whose in-flight command may have changed state. */
  noteAllAmbiguous(entityIds: string[]): void {
    for (const entityId of entityIds) this.noteAmbiguous(entityId);
  }
}

/**
 * True only for present, finite numbers. Zero is a legitimate temperature, so
 * falsy checks (`!value`) must not be used for temperature validity.
 */
function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Settle with `promise`, but stop as soon as `signal` aborts.
 *
 * Mirrors the client's own abandoned-batch handling for the state reads a
 * command batch performs directly: the batch must not hold the machine's command
 * queue (and any fail-safe `off` behind it) until a transport answers. Late
 * settlement is swallowed — the caller has already moved on.
 */
function raceAbandoned<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error("command batch abandoned"));
    if (signal.aborted) {
      promise.then(
        () => {},
        () => {},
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
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Command HVAC entities to a per-entity mode.
 *
 * Used by the custom defrost cycle (defrost=true -> cool, defrost=false -> off,
 * completion/abort -> off) and by turnOff. Disabled/unmanaged entities are left
 * untouched. Commands are attempted independently: a failing command is logged
 * and reported to the caller, never silently swallowed.
 *
 * `entities` restricts the batch to the given units (default: every enabled
 * entity) — room selection uses it to stop exactly the units the effective
 * outdoor reading no longer selects (issue 3).
 *
 * `offCommandWitness` records each successfully delivered `off` command at the
 * call site, so the controller can read back exactly what was commanded
 * (review round 1 F4). Only successful sends are recorded.
 *
 * Fail-safe `off` commands (completion, abort, stop, turn off) are retried a
 * bounded number of times: leaving a unit in forced cool (or heating) because a
 * single command was lost is the failure mode this guards against. Only the
 * fail-safe direction is retried — a failed `cool`/`heat` simply leaves the unit
 * as it was. After the bounded retries the failure is reported to the caller and
 * logged; no automatic recovery is claimed.
 *
 * All work runs inside the machine's command queue so that the order in which
 * commands reach the device matches the order in which transitions requested
 * them.
 *
 * @returns entity ids whose command failed after every allowed attempt
 */
async function commandHvacEntities(
  haClient: HomeAssistantClient | undefined,
  hvacOptions: HvacOptions,
  logger: LoggerService,
  resolveMode: (entity: HvacEntity) => "cool" | "off",
  reason: string,
  queue?: HvacCommandQueue,
  // A fail-safe `off` batch supersedes the batches enqueued before it (see
  // HvacCommandQueue.abandonOutstanding): its `off` commands must not wait
  // behind a hung command, and a superseded command must not land after them.
  failSafeOff = false,
  // Optional explicit target set (default: every enabled entity).
  entities?: HvacEntity[],
  // Truthful reconcile read-back (F4): records the off commands that were
  // actually issued and delivered.
  offCommandWitness?: OffCommandWitness,
  // Truthful per-unit delivery result for global/defrost batches: only a
  // successfully acknowledged command is recorded, with the mode it delivered.
  deliveredModes?: Map<string, "cool" | "off">,
): Promise<string[]> {
  const runBatch = async (signal: AbortSignal): Promise<string[]> => {
    if (!haClient) {
      logger.warning("⚠️ No Home Assistant client available for HVAC commands", {
        reason,
      });
      return [];
    }

    const enabledEntities =
      entities ?? hvacOptions.hvacEntities.filter((e) => e.enabled);
    const failedEntities: string[] = [];

    for (const entity of enabledEntities) {
      if (signal.aborted) break;

      const mode = resolveMode(entity);
      const maxAttempts = mode === "off" ? OFF_COMMAND_MAX_ATTEMPTS : 1;
      let lastError: unknown;
      let commanded = false;

      for (let attempt = 1; attempt <= maxAttempts && !commanded; attempt++) {
        if (signal.aborted) break;
        try {
          await controlHVACEntity(
            haClient,
            entity.entityId,
            mode,
            undefined,
            undefined,
            logger,
            signal,
          );
          // The client returns without sending when the batch was abandoned
          // during its state read: that is not a successful command.
          if (signal.aborted) break;
          commanded = true;
        } catch (error) {
          lastError = error;
          if (attempt < maxAttempts) {
            logger.warning("⚠️ Retrying failed HVAC command", {
              entityId: entity.entityId,
              mode,
              attempt,
              maxAttempts,
              reason,
            });
            await new Promise((resolve) =>
              setTimeout(resolve, OFF_COMMAND_RETRY_DELAY_MS),
            );
          }
        }
      }

      if (signal.aborted) break;

      if (commanded) {
        logger.debug("✅ HVAC entity commanded", {
          entityId: entity.entityId,
          mode,
          reason,
        });
        // Successful off command delivered to the client: recorded so the
        // post-reconnect read-back claims only what was issued (F4).
        if (mode === "off") offCommandWitness?.recordOff(entity.entityId);
        deliveredModes?.set(entity.entityId, mode);
      } else {
        failedEntities.push(entity.entityId);
        logger.error("❌ Failed to command HVAC entity", lastError, {
          entityId: entity.entityId,
          mode,
          attempts: maxAttempts,
          reason,
        });
      }
    }

    if (signal.aborted) {
      // Superseded by a later fail-safe batch: whatever is still unsent is
      // deliberately dropped, and the batch that superseded this one commands
      // every enabled unit itself.
      logger.warning(
        "⏹️ HVAC command batch abandoned - superseded by a fail-safe batch; unsent commands dropped",
        { reason, failedBeforeAbandon: failedEntities },
      );
      return failedEntities;
    }

    if (failedEntities.length > 0) {
      logger.warning(
        "⚠️ HVAC commands failed - no automatic recovery is attempted; the affected unit may not reflect the requested mode until a later successful command",
        { reason, failedEntities, attemptsPerCommand: OFF_COMMAND_MAX_ATTEMPTS },
      );
    }

    return failedEntities;
  };

  if (failSafeOff) queue?.abandonOutstanding();
  return queue
    ? queue.run(runBatch, [], failSafeOff ? "off" : "command")
    : runBatch(new AbortController().signal);
}

/**
 * Entity shape of the configured HVAC units (the config schema's inferred type,
 * which carries the optional per-unit `temperatureCorrection`).
 */
type ConfiguredHvacEntity = HvacOptions["hvacEntities"][number];

/**
 * Send `off` to an explicit entity set inside an already-running command batch.
 *
 * Used by the room-limit reconciliation *inside* the heating batch (a nested
 * `HvacCommandQueue.run` would deadlock) and by room-selection exclusions on
 * that path. Bounded retries and the truthful witness match the fail-safe off
 * path; a batch superseded by a newer fail-safe off stops before its next
 * command and everything still unsent is reported as not delivered.
 */
async function sendOffBatch(
  haClient: HomeAssistantClient | undefined,
  logger: LoggerService,
  entities: HvacEntity[],
  signal: AbortSignal,
  reason: string,
  offCommandWitness?: OffCommandWitness,
): Promise<string[]> {
  const failed: string[] = [];
  if (!haClient) return entities.map((entity) => entity.entityId);

  for (const entity of entities) {
    if (signal.aborted) {
      failed.push(entity.entityId);
      continue;
    }
    let delivered = false;
    for (let attempt = 1; attempt <= OFF_COMMAND_MAX_ATTEMPTS && !delivered; attempt++) {
      if (signal.aborted) break;
      try {
        await controlHVACEntity(
          haClient,
          entity.entityId,
          "off",
          undefined,
          undefined,
          logger,
          signal,
        );
        if (signal.aborted) break;
        delivered = true;
      } catch (error) {
        if (attempt < OFF_COMMAND_MAX_ATTEMPTS) {
          logger.warning("⚠️ Retrying failed HVAC off command", {
            entityId: entity.entityId,
            attempt,
            maxAttempts: OFF_COMMAND_MAX_ATTEMPTS,
            reason,
          });
          await new Promise((resolve) =>
            setTimeout(resolve, OFF_COMMAND_RETRY_DELAY_MS),
          );
        } else {
          logger.error("❌ Failed to command HVAC entity off", error, {
            entityId: entity.entityId,
            attempts: OFF_COMMAND_MAX_ATTEMPTS,
            reason,
          });
        }
      }
    }

    if (delivered) {
      offCommandWitness?.recordOff(entity.entityId);
      logger.debug("✅ HVAC entity commanded", {
        entityId: entity.entityId,
        mode: "off",
        reason,
      });
    } else {
      failed.push(entity.entityId);
    }
  }

  return failed;
}

/**
 * Units one heating evaluation selects (room selection).
 *
 * Enabled units are the base set; the first matching outdoor-temperature rule
 * narrows it (production configuration: `gt: 10` selects the living room only,
 * so −5 … 10 °C inclusive keeps every enabled unit and > 10 … 15 °C keeps the
 * living room). With no outdoor reading, no rule or no matching rule every
 * enabled unit stays selected — the pre-existing behaviour, unchanged.
 * Disabled/unmanaged units are never part of any selection.
 *
 * Extracted from `executeHeating` unchanged so the start path and the
 * room-selection reconciliation (issue 3) cannot drift apart.
 */
function selectHeatingEntities(
  hvacOptions: HvacOptions,
  context: HVACContext,
): { entities: ConfiguredHvacEntity[]; matchedRule: any } {
  const enabledEntities = hvacOptions.hvacEntities.filter((e) => e.enabled);
  const rules = hvacOptions.heating.rules;

  let heatingEntities = enabledEntities;
  let matchedRule: any = null;

  if (context.outdoorTemp !== undefined && rules?.length) {
    for (const rule of rules) {
      const cond = rule.conditions.outdoorTemp;
      if (!cond) continue;

      const { gt, gte, lt, lte } = cond;
      let matches = true;
      if (gt !== undefined && !(context.outdoorTemp > gt)) matches = false;
      if (gte !== undefined && !(context.outdoorTemp >= gte)) matches = false;
      if (lt !== undefined && !(context.outdoorTemp < lt)) matches = false;
      if (lte !== undefined && !(context.outdoorTemp <= lte)) matches = false;

      if (matches) {
        const ruleEntityIds = new Set(rule.actions.includeUnits);
        heatingEntities = enabledEntities.filter((e) =>
          ruleEntityIds.has(e.entityId),
        );
        matchedRule = rule;
        break;
      }
    }
  }

  return { entities: heatingEntities, matchedRule };
}

/**
 * Create HVAC state machine with XState
 */
export function createHVACMachine(
  hvacOptions: HvacOptions,
  logger: LoggerService,
  haClient?: HomeAssistantClient,
  commandQueue: HvacCommandQueue = new HvacCommandQueue(),
  // Shared with HVACStateMachine so that stop() can close an in-flight cycle
  // for the defrost period gate (the machine and its strategy survive a
  // controller stop/start in the same process).
  hvacStrategy: HVACStrategy = new HVACStrategy(hvacOptions),
  // Hall/outdoor failure detection and degraded-mode state (issue 2). Shared
  // with HVACStateMachine and the controller so command paths, guard decisions
  // and status reporting all read the same single source of truth.
  sensorHealth: SensorHealthMonitor = new SensorHealthMonitor({
    entityIds: { hall: hvacOptions.tempSensor, outdoor: hvacOptions.outdoorSensor },
    reportTimeoutMs: hvacOptions.sensorHealth?.reportTimeoutMs,
    dailyReminderMs:
      hvacOptions.sensorHealth?.dailyReminderHours !== undefined
        ? hvacOptions.sensorHealth.dailyReminderHours * 60 * 60 * 1000
        : undefined,
    notificationGraceMs:
      hvacOptions.sensorHealth?.notificationGraceMinutes !== undefined
        ? hvacOptions.sensorHealth.notificationGraceMinutes * 60 * 1000
        : undefined,
    logger,
  }),
  // Truthful post-reconnect read-back (review round 1, F4): the controller
  // begins this window before the reconcile event and consumes it after the
  // command batches settle, so `lastReconcile.commandedOff` names exactly the
  // units the machine commanded off — not a computed expectation.
  offCommandWitness?: OffCommandWitness,
  // Per-room warm limits (opt-in). Shared with HVACStateMachine for status.
  roomLimits: RoomLimits = new RoomLimits({
    hvacOptions,
    logger,
    notifier: selectNotifier(hvacOptions.alerts, logger),
  }),
) {
  /**
   * Room-selection ownership of the running heating cycle (issue 3), kept in
   * memory only.
   *
   * The entity ids HAG has commanded to *heat* and has not successfully
   * commanded off since — i.e. the units the current heating cycle is actually
   * driving. Room selection must stop an owned unit that the effective outdoor
   * reading no longer selects, and must never command a unit HAG did not start
   * (no blanket shutdown of disabled or unmanaged units, and no repeated stop
   * for a unit already stopped).
   *
   * This is outgoing *intent* only: it never claims a device state, and it dies
   * with the process (no persistence layer).
   */
  const heatingOwnedEntities = new Set<string>();

  /** Opt-in global off deduplication based on reliable mode evidence. */
  const offLedger = new OffCommandLedger(
    !!hvacOptions.offCommandDeduplication,
  );

  /** Enabled units still owed a global off according to the ledger. */
  const anyEnabledUnitOwedOff = (): boolean =>
    !!hvacOptions.offCommandDeduplication &&
    hvacOptions.hvacEntities.some(
      (entity) => entity.enabled && offLedger.shouldSendOff(entity.entityId),
    );

  /** Bounded rounds for the one-shot global-off retry timer. */
  let offRetryRounds = 0;
  const requestOffRetry = (
    self: { send: (event: { type: string }) => void },
    failedEntities: string[],
  ): void => {
    if (!hvacOptions.offCommandDeduplication) return;
    if (failedEntities.length === 0) {
      // A fully successful batch can still leave a unit owed: a live non-off
      // observation may have re-armed a unit during the batch, or an in-flight
      // command may target a unit outside this batch's original targets. The
      // ledger, not the per-batch failure list, decides whether to drain.
      if (!anyEnabledUnitOwedOff()) {
        offRetryRounds = 0;
        return;
      }
    } else if (offRetryRounds >= OFF_RETRY_MAX_ROUNDS) {
      logger.warning(
        "⚠️ Global off retry limit reached - no further automatic retry rounds",
        { failedEntities, rounds: offRetryRounds },
      );
      return;
    }
    if (failedEntities.length > 0) offRetryRounds += 1;
    self.send({ type: "OFF_RETRY_REQUEST" });
  };

  /**
   * Monotonic decision epoch. Every global superseding decision (fail-safe off,
   * defrost entry/abort/completion, manual mode change) advances it. An
   * execution path captures the epoch before its first `await`/enqueue and
   * refuses to send any command captured under an older epoch. This closes the
   * race where heat computed before a newer off is enqueued only after it.
   */
  let commandEpoch = 0;
  /**
   * Per-room epochs. A newer wrong/unusable room reading (warm or faulted)
   * invalidates an older heat/restart intent for that room only; it never
   * abandons valid work for unrelated rooms.
   */
  const roomEpoch = new Map<string, number>();
  const bumpRoomEpoch = (entityId: string): void => {
    roomEpoch.set(entityId, (roomEpoch.get(entityId) ?? 0) + 1);
  };

  /** Room limits apply only to automatic heating, never to manual heat. */
  const roomLimitsActive = (context: HVACContext): boolean =>
    roomLimits.enabled &&
    context.systemMode !== SystemMode.OFF &&
    context.systemMode !== SystemMode.COOL_ONLY &&
    !context.manualOverride;

  /**
   * Evidence of an active managed heating unit for the defrost gate: outgoing
   * intent that HAG is still heating at least one unit. A heating state whose
   * rooms are all suspended by their warm latches is not evidence.
   */
  const hasActiveManagedHeating = (): boolean =>
    !roomLimits.enabled || heatingOwnedEntities.size > 0;

  /**
   * Record only units whose global/defrost command was actually acknowledged.
   * Failed units keep their prior delivery state, pending room-stop retry and
   * heating ownership (their protection is still needed); a delivered `cool`
   * is not misreported as off.
   */
  const recordDeliveredGlobalModes = (
    delivered: Map<string, "cool" | "off">,
  ): void => {
    for (const [entityId, mode] of delivered) {
      heatingOwnedEntities.delete(entityId);
      offLedger.noteDelivered(entityId, mode, Date.now());
      if (mode === "off") roomLimits.noteExternalOff(entityId);
      else roomLimits.noteExternalCool(entityId);
    }
  };

  /**
   * Stop every controlled room whose fresh calibrated reading is at/above the
   * stop threshold. Deliberately independent of the outdoor start range: an
   * overheating room is stopped even after the range exit.
   */
  const stopWarmRooms = async (
    context: HVACContext,
    signal: AbortSignal,
  ): Promise<string[]> => {
    if (!roomLimitsActive(context) || !haClient) return [];
    const now = Date.now();
    // Simplified ownership: every enabled unit is managed, including an
    // observed running unit at startup/reconnect, whatever started it.
    const targets = hvacOptions.hvacEntities.filter(
      (entity) =>
        entity.enabled && roomLimits.wantsStop(entity.entityId, now),
    );
    if (targets.length === 0) return [];

    for (const entity of targets) {
      bumpRoomEpoch(entity.entityId);
      roomLimits.noteStopRequested(entity.entityId);
    }
    logger.info("🥵 [HVAC] Room warm limit - stopping managed heating", {
      outdoorTemp: effectiveOutdoorTemp(context),
      units: targets.map((entity) => entity.entityId),
      stopAtOrAbove: roomLimits.stopAtOrAbove,
      reason:
        "fresh calibrated room reading is at/above the stop threshold; an overheating room is stopped even outside the outdoor start range",
    });

    const failed = await sendOffBatch(
      haClient,
      logger,
      targets,
      signal,
      "room_limit_stop",
      offCommandWitness,
    );
    // Delivery timestamps are sampled AFTER the acknowledgement, never before
    // the batch: the cooldown must start when the unit actually accepted off.
    const deliveredAt = Date.now();

    for (const entity of targets) {
      if (failed.includes(entity.entityId)) {
        // Not delivered: ownership stays, the cooldown does not start, and the
        // next relevant evaluation retries the stop.
        roomLimits.noteOffFailed(entity.entityId);
        offLedger.noteOffFailed(entity.entityId);
      } else {
        roomLimits.noteOffDelivered(entity.entityId, deliveredAt);
        offLedger.noteDelivered(entity.entityId, "off", deliveredAt);
        heatingOwnedEntities.delete(entity.entityId);
      }
    }

    return failed;
  };

  /**
   * Rooms allowed to rejoin an already-running hall cycle from the continuation
   * path. A unit this feature stopped, or one that switched itself off while
   * HAG expected heat (e.g. its sleep timer), may rejoin there — a unit stopped
   * by outdoor room selection is not given a new start by the continuation
   * path.
   */
  const continuationRejoinAllowed = (entityId: string, now: number): boolean =>
    (roomLimits.wasRoomLimitStopped(entityId) ||
      roomLimits.wasSelfStopped(entityId)) &&
    roomLimits.wantsHeat(entityId, now);

  /**
   * Heat targets for this decision. `allowContinuationRejoin` restricts the
   * set to rooms released from a room-limit stop; the ordinary start path
   * (`executeHeating`) starts any selected room with fresh eligible data.
   */
  const selectRoomHeatTargets = (
    context: HVACContext,
    options: { allowContinuationRejoin: boolean },
  ): ConfiguredHvacEntity[] => {
    const now = Date.now();
    const outdoor = effectiveOutdoorTemp(context);
    const selected = selectHeatingEntities(hvacOptions, {
      ...context,
      outdoorTemp: outdoor,
    }).entities;

    if (!roomLimitsActive(context)) return selected;

    // Restart gate: room-limit restarts require a FRESH outdoor reading inside
    // the start range. The retained outdoor fallback is deliberately not
    // accepted for this new permission (legacy running-cycle policy untouched).
    // A finite context value alone is insufficient: it may be retained after the
    // outdoor sensor has already been declared degraded. The hall's own
    // hysteresis band is not a gate here (the cycle is active).
    if (
      sensorHealth.isDegraded("outdoor") ||
      !isFiniteNumber(context.outdoorTemp) ||
      !hvacStrategy.isHeatingStartEligible(
        context.outdoorTemp,
        context.currentHour,
        context.isWeekday,
      )
    ) {
      return [];
    }

    return selected.filter((entity) =>
      options.allowContinuationRejoin
        ? continuationRejoinAllowed(entity.entityId, now)
        : roomLimits.wantsHeat(entity.entityId, now),
    );
  };

  /**
   * Send heat to the decided targets inside a running batch.
   *
   * Re-checks the global decision epoch and this room's epoch before every
   * command: a newer global off/defrost, or a newer warm/faulted reading for
   * the room, drops that room's stale heat intent without touching unrelated
   * work. Delivery is recorded only after a successful command.
   */
  const applyHeatTargets = async (
    context: HVACContext,
    targets: ConfiguredHvacEntity[],
    signal: AbortSignal,
    epoch: number,
    roomEpochsAtDecision: Map<string, number>,
  ): Promise<{
    fullyDelivered: ConfiguredHvacEntity[];
    modeDelivered: ConfiguredHvacEntity[];
  }> => {
    if (!haClient) return { fullyDelivered: [], modeDelivered: [] };
    const presetMode =
      context.manualOverride?.presetMode ?? hvacOptions.heating.presetMode;
    const targetTemp =
      context.manualOverride?.temperature ?? hvacOptions.heating.temperature;
    const fullyDelivered: ConfiguredHvacEntity[] = [];
    const modeDelivered: ConfiguredHvacEntity[] = [];
    const stillValid = (entity: ConfiguredHvacEntity): boolean => {
      if (signal.aborted || epoch !== commandEpoch) return false;
      if (!roomLimitsActive(context)) return true;
      if (
        (roomEpoch.get(entity.entityId) ?? 0) !==
        (roomEpochsAtDecision.get(entity.entityId) ?? 0)
      ) {
        return false;
      }
      return roomLimits.wantsHeat(entity.entityId, Date.now());
    };
    // Follow-up settings steps only need the room to remain heat-eligible
    // (mayHeat): a live `heat` observation during the batch restores
    // lastDelivered="heat" (making wantsHeat false) but must not drop the
    // temperature/preset writes of the already-started heat command.
    const followUpValid = (entity: ConfiguredHvacEntity): boolean => {
      if (signal.aborted || epoch !== commandEpoch) return false;
      if (!roomLimitsActive(context)) return true;
      if (
        (roomEpoch.get(entity.entityId) ?? 0) !==
        (roomEpochsAtDecision.get(entity.entityId) ?? 0)
      ) {
        return false;
      }
      return roomLimits.mayHeat(entity.entityId, Date.now());
    };

    for (const entity of targets) {
      if (!stillValid(entity)) continue;
      try {
        const entityTargetTemp =
          targetTemp + (entity.temperatureCorrection ?? 0);
        const outcome = await controlHVACEntity(
          haClient,
          entity.entityId,
          "heat",
          entityTargetTemp,
          presetMode,
          logger,
          signal,
          () => followUpValid(entity),
        );
        if (outcome.modeDelivered) {
          // The mode reached the device: keep protection ownership even if a
          // later settings step failed or the decision was superseded, so a
          // later correction can still stop the unit. Do not claim the full
          // configured heat intent.
          modeDelivered.push(entity);
          heatingOwnedEntities.add(entity.entityId);
          // Mode delivery (not just full settings) clears any off account: a
          // fail-safe off must never be deduped away after the unit was
          // actually switched to heat.
          offLedger.noteDelivered(entity.entityId, "heat", Date.now());
        }
        if (outcome.settingsDelivered) {
          fullyDelivered.push(entity);
          if (roomLimits.enabled) {
            roomLimits.noteHeatDelivered(entity.entityId, {
              superseded: signal.aborted || epoch !== commandEpoch,
            });
          }
        } else if (outcome.modeDelivered && roomLimits.enabled) {
          // Mode heat reached the device but the settings did not: the unit is
          // no longer reliably off, so a later warm reading can still stop it.
          roomLimits.noteHeatModeDelivered(entity.entityId, {
            superseded: signal.aborted || epoch !== commandEpoch,
          });
        }
        if (outcome.modeDelivered) {
          logger.debug("✅ Heating entity controlled", {
            entityId: entity.entityId,
            baseTemp: targetTemp,
            correction: entity.temperatureCorrection ?? 0,
            targetTemp: entityTargetTemp,
            presetMode,
            fullyDelivered: outcome.settingsDelivered,
          });
        }
      } catch (error) {
        logger.error("❌ Failed to control heating entity", error, {
          entityId: entity.entityId,
        });
      }
    }

    return { fullyDelivered, modeDelivered };
  };

  /**
   * Hall-sensor failure: the indoor reading is not trustworthy, so no indoor
   * threshold decision is taken — not for stopping a running cycle, and not
   * for blocking a start (approved thermostat-controlled fallback).
   */
  const hallDegraded = (): boolean => sensorHealth.isDegraded("hall");

  /**
   * Effective outdoor reading: the current reading when it is readable,
   * otherwise the retained last-valid value (explicitly stale fallback data).
   * Never fabricated: with no retained value the result is `undefined` and no
   * new automatic heating starts.
   */
  const effectiveOutdoorTemp = (context: HVACContext): number | undefined => {
    if (isFiniteNumber(context.outdoorTemp)) return context.outdoorTemp;
    return sensorHealth.effectiveOutdoorTemp().value;
  };

  /**
   * Stop the previously started units the current evaluation no longer selects.
   *
   * Called from the ordinary heating start path and from the heating
   * continuation, so an outdoor crossing above 10 °C stops the other rooms on
   * the reevaluation that observed it, not after their cycle.
   *
   * Runs as its own serialized batch, reusing the fail-safe `off` path (bounded
   * retries, failures reported, never claimed as success). It issues **only**
   * stop commands: the retained targets of still-selected units are not
   * rewritten here.
   *
   * @returns entity ids whose stop command failed after every allowed attempt
   */
  const stopExcludedHeatingUnits = async (
    context: HVACContext,
  ): Promise<string[]> => {
    // No client, no command: ownership is left untouched rather than being
    // claimed as released.
    if (!haClient) return [];

    const outdoorTemp = effectiveOutdoorTemp(context);

    // Room selection is a correction *inside* the approved operating range.
    // An outdoor reading outside −5 … 15 °C (or an unreadable one with no
    // retained fallback) must not shut a running unit down — the separate
    // running-unit policy owns that decision — so no selection change is
    // applied here.
    if (
      !isFiniteNumber(outdoorTemp) ||
      outdoorTemp < hvacOptions.heating.temperatureThresholds.outdoorMin ||
      outdoorTemp > hvacOptions.heating.temperatureThresholds.outdoorMax
    ) {
      return [];
    }

    const selected = new Set(
      selectHeatingEntities(hvacOptions, context).entities.map(
        (entity) => entity.entityId,
      ),
    );
    const excluded = hvacOptions.hvacEntities.filter(
      (entity) =>
        entity.enabled &&
        heatingOwnedEntities.has(entity.entityId) &&
        !selected.has(entity.entityId),
    );

    // Nothing HAG started is excluded (or nothing is owned): no command at all.
    if (excluded.length === 0) return [];

    // Record HAG's off intent before the stop is sent so a live `off` event
    // racing the acknowledgement is not misclassified as a self-off.
    for (const entity of excluded) {
      roomLimits.noteExternalOffRequested(entity.entityId);
    }

    logger.info(
      "🚪 [HVAC] Room selection no longer selects running units - stopping them",
      {
        outdoorTemp: `${outdoorTemp}°C`,
        selectedUnits: [...selected],
        excludedUnits: excluded.map((entity) => entity.entityId),
        reason:
          "the effective outdoor reading excludes these rooms on this reevaluation; the running cycle must not keep them heating",
      },
    );

    const failedEntities = await commandHvacEntities(
      haClient,
      hvacOptions,
      logger,
      () => "off",
      "room_selection_exclusion",
      commandQueue,
      false,
      excluded,
      offCommandWitness,
    );

    // Ownership is dropped only for the units the stop was delivered to: a
    // failed fail-safe stop stays owned, so the next relevant evaluation
    // retries it instead of silently leaving the unit heating.
    for (const entity of excluded) {
      if (!failedEntities.includes(entity.entityId)) {
        heatingOwnedEntities.delete(entity.entityId);
        offLedger.noteDelivered(entity.entityId, "off", Date.now());
        // An outdoor exclusion is not a room-limit stop: no cooldown and no
        // continuation rejoin permission, but the room record must still
        // reflect that the unit was commanded off.
        roomLimits.noteExternalOff(entity.entityId);
      } else {
        // Unknown/failed fail-safe stop remains required; never dedupe it away.
        offLedger.noteOffFailed(entity.entityId);
      }
    }

    return failedEntities;
  };

  return createMachine(
    {
      id: "hvac",
      initial: "idle",
      context: {
        indoorTemp: undefined,
        outdoorTemp: undefined,
        currentHour: new Date().getHours(),
        isWeekday: new Date().getDay() >= 1 && new Date().getDay() <= 5,
        lastDefrost: undefined,
        systemMode: hvacOptions.systemMode,
        manualOverride: undefined,
      } satisfies HVACContext,
      on: {
        UNIT_MODE_OBSERVED: {
          actions: [
            "observeUnitMode",
            // A self-off observation starts its minimum-off cooldown: re-arm
            // the one-shot room-limits tick so the restart does not depend on
            // an unrelated sensor event.
            "scheduleRoomLimitsTick",
            "armRoomLimitsTick",
          ],
        },
        OFF_RETRY_REQUEST: {
          actions: ["cancelOffRetry", "armOffRetry"],
        },
        OFF_RETRY_TICK: {
          actions: "offRetryEvaluate",
        },
      },
      states: {
        idle: {
          entry: "init",
          on: {
            MODE_CHANGE: [
              {
                target: "heating",
                guard: ({ context, event }) =>
                  event.mode === HVACMode.HEAT &&
                  context.systemMode !== SystemMode.COOL_ONLY &&
                  context.systemMode !== SystemMode.OFF,
                actions: "storeManualOverride",
              },
              {
                target: "cooling",
                guard: ({ context, event }) =>
                  event.mode === HVACMode.COOL &&
                  context.systemMode !== SystemMode.HEAT_ONLY &&
                  context.systemMode !== SystemMode.OFF,
                actions: "storeManualOverride",
              },
            ],
            AUTO_EVALUATE: {
              target: "evaluating",
            },
            // One-shot defrost event: refresh the wall clock, then ordinary evaluation
            DEFROST_REEVALUATE: {
              actions: ["refreshClock", "eventAutoEvaluate"],
            },
            UPDATE_CONDITIONS: {
              actions: ["updateConditions", "eventAutoEvaluate"],
            },
            ROOM_READINGS: {
              actions: [
                "updateRoomReadings",
                "scheduleRoomLimitsTick",
                "armRoomLimitsTick",
                "reconcileRoomLimitsIdle",
                "roomLimitsEvaluate",
              ],
            },
            ROOM_LIMITS_TICK: {
              actions: [
                "expireRoomLimits",
                "scheduleRoomLimitsTick",
                "armRoomLimitsTick",
                "reconcileRoomLimitsIdle",
                "roomLimitsEvaluate",
              ],
            },
            // Home Assistant came back: reconcile the observed unit states with
            // the current schedule (fresh clock), then evaluate normally.
            HA_RECONNECTED: {
              actions: ["recordObservedUnits", "refreshClock", "eventAutoEvaluate"],
            },
            MANUAL_OVERRIDE: {
              target: "evaluating",
              actions: "processManualOverride",
            },
          },
        },
        evaluating: {
          entry: "init",
          always: [
            {
              target: "idle",
              guard: "isManualOff",
            },
            {
              target: "idle",
              guard: "shouldTurnOff",
              actions: "turnOff",
            },
            {
              target: "heating",
              guard: "isManualHeat",
            },
            {
              target: "cooling",
              guard: "isManualCool",
            },
            // Legacy: from Off requires heating demand as well
            {
              target: "defrosting",
              guard: "shouldAutoDefrost",
            },
            {
              target: "heating",
              guard: "shouldAutoHeat",
            },
            {
              target: "cooling",
              guard: "shouldAutoCool",
            },
            {
              target: "idle",
            },
          ],
          on: {
            UPDATE_CONDITIONS: {
              actions: "updateConditions",
            },
            ROOM_READINGS: {
              actions: [
                "updateRoomReadings",
                "scheduleRoomLimitsTick",
                "armRoomLimitsTick",
              ],
            },
            ROOM_LIMITS_TICK: {
              actions: [
                "expireRoomLimits",
                "scheduleRoomLimitsTick",
                "armRoomLimitsTick",
              ],
            },
            // Self-transition re-runs the always transitions with fresh context
            DEFROST_REEVALUATE: {
              target: "evaluating",
              actions: "refreshClock",
            },
            HA_RECONNECTED: {
              target: "evaluating",
              actions: ["recordObservedUnits", "refreshClock"],
            },
          },
        },
        heating: {
          entry: ["init", "executeHeating"],
          on: {
            OFF: "idle",
            DEFROST_NEEDED: {
              target: "defrosting",
              guard: "canDefrost",
            },
            AUTO_EVALUATE: [
              // Legacy: from active heating only operating conditions apply
              {
                target: "defrosting",
                guard: "canDefrost",
              },
              // Continuation: a running heating cycle survives an evaluation
              // that no longer qualifies for a start (outdoor range exit,
              // indoor hysteresis band, temporarily unreadable sensor). This is
              // an internal transition — no entry actions, no settings are
              // rewritten — so the running units keep their existing targets.
              // Room-selection exclusions (issue 3) are still applied here: a
              // room the effective outdoor reading excludes is stopped *on the
              // reevaluation*, not after its cycle. Only stop commands are
              // issued, and only for excluded units HAG started.
              {
                guard: "heatingContinues",
                actions: [
                  "reconcileRoomSelection",
                  "reconcileRoomLimitsContinuation",
                  "logHeatingContinuation",
                ],
              },
              {
                target: "evaluating",
              },
            ],
            // One-shot defrost event: refresh the wall clock first, then evaluate
            DEFROST_REEVALUATE: {
              actions: ["refreshClock", "eventAutoEvaluate"],
            },
            UPDATE_CONDITIONS: {
              actions: ["updateConditions", "eventAutoEvaluate"],
            },
            ROOM_READINGS: {
              actions: [
                "updateRoomReadings",
                "scheduleRoomLimitsTick",
                "armRoomLimitsTick",
                "roomLimitsEvaluate",
              ],
            },
            ROOM_LIMITS_TICK: {
              actions: [
                "expireRoomLimits",
                "scheduleRoomLimitsTick",
                "armRoomLimitsTick",
                "roomLimitsEvaluate",
              ],
            },
            // Reconnected: re-read state is already in the event; reconcile on
            // the ordinary AUTO_EVALUATE path (continuation/cutoff semantics).
            HA_RECONNECTED: {
              actions: ["recordObservedUnits", "refreshClock", "eventAutoEvaluate"],
            },
            MANUAL_OVERRIDE: {
              target: "evaluating",
              actions: "processManualOverride",
            },
          },
        },
        cooling: {
          entry: ["init", "executeCooling"],
          on: {
            OFF: "idle",
            DEFROST_REEVALUATE: {
              actions: ["refreshClock", "eventAutoEvaluate"],
            },
            UPDATE_CONDITIONS: {
              actions: ["updateConditions", "eventAutoEvaluate"],
            },
            // Room limits are heating-only: readings update the latch for a
            // later heating cycle, but they never command cooling.
            ROOM_READINGS: {
              actions: [
                "updateRoomReadings",
                "scheduleRoomLimitsTick",
                "armRoomLimitsTick",
              ],
            },
            ROOM_LIMITS_TICK: {
              actions: [
                "expireRoomLimits",
                "scheduleRoomLimitsTick",
                "armRoomLimitsTick",
              ],
            },
            HA_RECONNECTED: {
              target: "evaluating",
              actions: ["recordObservedUnits", "refreshClock"],
            },
            AUTO_EVALUATE: {
              target: "evaluating",
            },
            MANUAL_OVERRIDE: {
              target: "evaluating",
              actions: "processManualOverride",
            },
          },
        },
        defrosting: {
          entry: ["init", "cancelDefrostPeriod", "startDefrost"],
          on: {
            // Explicit stop: units must not stay in the forced cool mode
            OFF: {
              target: "idle",
              actions: "abortDefrost",
            },
            // Explicit one-shot completion (the duration timer normally fires it)
            DEFROST_COMPLETE: {
              target: "idle",
              actions: ["cancelDefrostPeriod", "completeDefrost", "scheduleDefrostPeriod"],
            },
            // Manual off/heat/cool during the cycle: leave the forced cool mode
            // and let ordinary (manual) evaluation decide, never a stale cycle
            MANUAL_OVERRIDE: {
              target: "evaluating",
              actions: ["abortDefrost", "processManualOverride"],
            },
            UPDATE_CONDITIONS: {
              actions: ["updateConditions", "eventDefrostReevaluate"],
            },
            // Room-control heat/restart actions are suspended during defrost.
            // Fresh readings still update the latch; no room command is sent.
            ROOM_READINGS: {
              actions: [
                "updateRoomReadings",
                "scheduleRoomLimitsTick",
                "armRoomLimitsTick",
              ],
            },
            ROOM_LIMITS_TICK: {
              actions: [
                "expireRoomLimits",
                "scheduleRoomLimitsTick",
                "armRoomLimitsTick",
              ],
            },
            // Reconnect during a defrost cycle: record what the units actually
            // report, then evaluate the cycle against the CURRENT schedule with
            // a freshly read clock (review round 1 F3/D3) — the same rules a
            // spontaneous DEFROST_REEVALUATE goes through. Inside active hours
            // the cycle continues undisturbed; past the cutoff the abort path
            // switches the cycle-controlled units off immediately instead of
            // leaving them in cool until the duration timer completes the cycle.
            HA_RECONNECTED: {
              actions: ["recordObservedUnits", "refreshClock", "eventDefrostReevaluate"],
            },
            DEFROST_REEVALUATE: [
              // Spontaneous events never restart or duplicate the cycle
              {
                guard: "defrostCanContinue",
                actions: "continueDefrost",
              },
              // Schedule/operating constraint violated: abort and leave units off
              {
                target: "idle",
                actions: "abortDefrost",
              },
            ],
          },
          after: {
            // One-shot completion event after durationSeconds, independent of sensors
            [`${hvacOptions.heating.defrost?.durationSeconds ?? 300}000`]: {
              target: "idle",
              actions: ["cancelDefrostPeriod", "completeDefrost", "scheduleDefrostPeriod"],
            },
          },
        },
      },
    },
    {
      actions: {
        init: ({ context, event }) => {
          const eventType = (event as unknown as { type?: string })?.type;
          if (
            eventType &&
            !["UPDATE_CONDITIONS", "AUTO_EVALUATE"].includes(eventType)
          ) {
            logger.debug("🔄 [HVAC] State transition", {
              event: eventType,
              indoorTemp: context.indoorTemp,
              outdoorTemp: context.outdoorTemp,
              systemMode: context.systemMode,
            });
          } else {
            logger.debug("🔄 [HVAC] State entry", {
              event: eventType,
              indoorTemp: context.indoorTemp,
              outdoorTemp: context.outdoorTemp,
            });
          }
        },
        processManualOverride: assign(({ context, event }) => {
          if (event.type !== "MANUAL_OVERRIDE") return context;

          logger.info(`🎯 [HVAC] Manual override activated`, {
            mode: (event as any).mode,
            temperature: (event as any).temperature,
          });

          return {
            ...context,
            manualOverride: {
              mode: (event as any).mode,
              temperature: (event as any).temperature,
              timestamp: new Date(),
            },
          } as any;
        }),

        storeManualOverride: assign(({ context, event }) => {
          if (event.type !== "MODE_CHANGE") return context;

          logger.info(`🎯 [HVAC] Manual override stored from MODE_CHANGE`, {
            mode: (event as any).mode,
            temperature: (event as any).temperature,
            presetMode: (event as any).presetMode,
          });

          return {
            ...context,
            manualOverride: {
              mode: (event as any).mode,
              temperature: (event as any).temperature,
              presetMode: (event as any).presetMode,
              timestamp: new Date(),
            },
          } as any;
        }),

        updateConditions: assign(({ context, event }) => {
          if (event.type !== "UPDATE_CONDITIONS") return context;

          // Log the event source generically
          if (event.eventSource) {
            const { type, entityId, newValue, ...extraData } =
              event.eventSource;
            logger.info("📊 Sensor event triggering HVAC evaluation", {
              eventType: type,
              eventEntity: entityId,
              eventValue: newValue,
              ...extraData,
              updatedConditions: event.data,
            });
          }

          return { ...context, ...event.data };
        }),

        updateRoomReadings: assign(({ context, event }) => {
          if (event.type !== "ROOM_READINGS") return context;

          const results = roomLimits.ingest(event.readings);
          const now = Date.now();
          for (const result of results) {
            // A newer unusable (warm/faulted/latched) reading invalidates only
            // this room's older heat intent; unrelated rooms keep their work.
            if (
              result.fault ||
              result.warm ||
              (roomLimits.enabled && !roomLimits.mayHeat(result.entityId, now))
            ) {
              bumpRoomEpoch(result.entityId);
            }
          }
          // First completed snapshot of a fresh process starts the conservative
          // minimum-off window once; reconnects do not reset it. A unit observed
          // running in that same snapshot is exempt and claimed as managed.
          // Claim observed mode ownership ONLY when this event carries a fresh
          // initialization snapshot. Replaying `context.observedUnits` on an
          // ordinary room/probe update would resurrect ownership after a real
          // stop and create phantom defrost evidence.
          const snapshotObserved: Record<string, string> =
            (event as { observedUnits?: Record<string, string> }).observedUnits ??
            {};
          for (const [entityId, mode] of Object.entries(snapshotObserved)) {
            roomLimits.noteObservedMode(entityId, mode);
            offLedger.noteSnapshot(entityId, mode, now);
            if (mode === "heat" || mode === "cool") {
              heatingOwnedEntities.add(entityId);
            }
          }
          roomLimits.initializeIfNeeded(snapshotObserved, now);
          roomLimits.processNotifications(now);
          const clock = new Date();

          return {
            ...context,
            // A room-only event must still enforce schedule/mode gates against
            // the current wall clock, not a stale context hour.
            currentHour: clock.getHours(),
            isWeekday: clock.getDay() >= 1 && clock.getDay() <= 5,
            observedUnits: { ...(context.observedUnits ?? {}), ...snapshotObserved },
            roomLimits: roomLimits.summary(),
          } as HVACContext;
        }),

        expireRoomLimits: assign(({ context }) => {
          const now = Date.now();
          roomLimits.markStale(now);
          roomLimits.processNotifications(now);
          const clock = new Date();
          return {
            ...context,
            currentHour: clock.getHours(),
            isWeekday: clock.getDay() >= 1 && clock.getDay() <= 5,
            roomLimits: roomLimits.summary(),
          } as HVACContext;
        }),

        scheduleRoomLimitsTick: cancel(ROOM_LIMITS_SEND_ID),

        /** Bounded one-shot retry for a failed global off batch. */
        cancelOffRetry: cancel(OFF_RETRY_SEND_ID),
        armOffRetry: sendTo(
          ({ self }) => self,
          { type: "OFF_RETRY_TICK" },
          { id: OFF_RETRY_SEND_ID, delay: OFF_RETRY_DELAY_MS },
        ),
        offRetryEvaluate: ({ self }) => {
          self.send({ type: "AUTO_EVALUATE" });
        },

        /**
         * One-shot reevaluation at the next cooldown/staleness/notification
         * deadline. A timer is permission to re-evaluate, not permission to
         * start: every gate is rechecked with fresh wall time when it fires.
         */
        armRoomLimitsTick: sendTo(
          ({ self }) => self,
          { type: "ROOM_LIMITS_TICK" },
          {
            id: ROOM_LIMITS_SEND_ID,
            delay: () => {
              if (!roomLimits.enabled) return ROOM_LIMITS_IDLE_DELAY_MS;
              const now = Date.now();
              const next = roomLimits.nextWakeAt(now);
              return next === undefined
                ? ROOM_LIMITS_IDLE_DELAY_MS
                : Math.max(0, next - now);
            },
          },
        ),

        /**
         * Idle warm-stop reconciliation: an observed running unit (e.g. after a
         * reconnect) is managed and stopped when its room is warm even though
         * the hall requests no cycle. No restart is ever decided here.
         */
        reconcileRoomLimitsIdle: async ({ context, self }) => {
          if (!roomLimitsActive(context) || !haClient) return;
          // Only enqueue a batch when there is something to reconcile: an
          // unconditional no-op batch is a phantom outstanding non-off batch
          // that makes the next global off mark every unit ambiguous.
          const now = Date.now();
          const anyWarmStop = hvacOptions.hvacEntities.some(
            (entity) =>
              entity.enabled && roomLimits.wantsStop(entity.entityId, now),
          );
          if (!commandQueue.hasOutstanding() && !anyWarmStop) return;
          const epoch = commandEpoch;
          await commandQueue.run(async (signal) => {
            if (signal.aborted || epoch !== commandEpoch) return;
            const failed = await stopWarmRooms(context, signal);
            if (failed.length > 0) self.send({ type: "ROOM_LIMITS_TICK" });
          }, undefined);
        },

        roomLimitsEvaluate: ({ event, self }) => {
          if (event.type === "ROOM_READINGS" && event.evaluate === false) return;
          self.send({ type: "AUTO_EVALUATE" });
        },

        eventAutoEvaluate: ({ context, self }) => {
          logger.debug("🎯 Starting HVAC auto-evaluate logic", {
            indoorTemp: context.indoorTemp,
            outdoorTemp: context.outdoorTemp,
            systemMode: context.systemMode,
          });
          // Event evaluation now that conditions are met
          self.send({ type: "AUTO_EVALUATE" });
        },

        startDefrost: async () => {
          // Supersede any pending heat decision before the forced-cool batch is
          // enqueued. The warm latch and any prior room-limit cooldown are kept;
          // a defrost off is not a room-limit stop.
          commandEpoch++;
          roomLimits.noteGlobalOff();
          hvacStrategy.startDefrost();

          // Legacy start_defrost: every enabled unit gets a mode command —
          // defrost=true -> cool, defrost=false -> off. No temperature/preset.
          // (Off is issued through the existing climate.turn_off path, the same
          // service the rest of hag_ts uses for "off"; legacy set_hvac_mode
          // with value "off" is equivalent in Home Assistant.)
          const deliveredModes = new Map<string, "cool" | "off">();
          const failedEntities = await commandHvacEntities(
            haClient,
            hvacOptions,
            logger,
            (entity) => (entity.defrost ? "cool" : "off"),
            "defrost_start",
            commandQueue,
            undefined,
            undefined,
            offCommandWitness,
            deliveredModes,
          );

          logger.info(`❄️ [HVAC] Defrost cycle started`, {
            durationSeconds:
              hvacOptions.heating.defrost?.durationSeconds || 300,
            defrostUnits: hvacOptions.hvacEntities
              .filter((e) => e.enabled && e.defrost)
              .map((e) => e.entityId),
            switchedOffUnits: hvacOptions.hvacEntities
              .filter((e) => e.enabled && !e.defrost)
              .map((e) => e.entityId),
            failedEntities,
          });

          // Only acknowledged commands release protection ownership. A failed
          // command keeps the unit owned; a delivered cool is recorded as cool.
          recordDeliveredGlobalModes(deliveredModes);
          for (const entityId of failedEntities) {
            offLedger.noteAmbiguous(entityId);
          }
        },

        completeDefrost: async ({ self }) => {
          commandEpoch++;
          roomLimits.noteGlobalOff();
          // 1. Record completion here (not at start): the next cycle's minimum
          //    interval is measured from completion, as in legacy stop_defrost.
          hvacStrategy.completeDefrost();

          // 2. Cycle-controlled enabled units are commanded off.
          const deliveredModes = new Map<string, "cool" | "off">();
          const failedEntities = await commandHvacEntities(
            haClient,
            hvacOptions,
            logger,
            () => "off",
            "defrost_complete",
            commandQueue,
            true,
            undefined,
            offCommandWitness,
            deliveredModes,
          );

          logger.info(`✅ [HVAC] Defrost cycle completed`, {
            failedEntities,
            note: "ordinary evaluation now decides whether heating resumes",
          });

          // Only acknowledged offs release ownership; failed units stay owned
          // so a later correction can still stop them.
          recordDeliveredGlobalModes(deliveredModes);
          for (const entityId of failedEntities) {
            offLedger.noteAmbiguous(entityId);
          }
          requestOffRetry(self, failedEntities);

          // 3. Ordinary evaluation (with a freshly read wall clock) decides
          //    whether heat resumes — there is no unconditional return to heating.
          self.send({ type: "DEFROST_REEVALUATE" });
        },

        abortDefrost: async ({ event, self }) => {
          commandEpoch++;
          roomLimits.noteGlobalOff();
          // A cycle that ends early is still a cycle end (legacy invariant):
          // record it so the next cycle cannot start before the period elapses.
          hvacStrategy.abortDefrostCycle();

          logger.warning(
            "⚠️ [HVAC] Defrost cycle aborted - switching enabled units off",
            {
              abortingEvent: (event as { type?: string })?.type,
              reason:
                "abort/stop/manual-off must not leave a unit in forced cool mode",
            },
          );

          const deliveredModes = new Map<string, "cool" | "off">();
          const failedEntities = await commandHvacEntities(
            haClient,
            hvacOptions,
            logger,
            () => "off",
            "defrost_abort",
            commandQueue,
            true,
            undefined,
            offCommandWitness,
            deliveredModes,
          );

          // Only acknowledged offs release ownership; failed units stay owned.
          recordDeliveredGlobalModes(deliveredModes);
          for (const entityId of failedEntities) {
            offLedger.noteAmbiguous(entityId);
          }
          requestOffRetry(self, failedEntities);
        },

        cancelDefrostPeriod: cancel(DEFROST_PERIOD_SEND_ID),

        // One-shot next eligibility evaluation after periodSeconds (legacy
        // schedules a state publication after the configured period).
        scheduleDefrostPeriod: sendTo(
          ({ self }) => self,
          { type: "DEFROST_REEVALUATE" },
          {
            id: DEFROST_PERIOD_SEND_ID,
            delay: (hvacOptions.heating.defrost?.periodSeconds ?? 7200) * 1000,
          },
        ),

        refreshClock: assign(({ context }) => {
          const now = new Date();
          return {
            ...context,
            currentHour: now.getHours(),
            isWeekday: now.getDay() >= 1 && now.getDay() <= 5,
          };
        }),

        /**
         * Reconnect reconciliation (issue 2): replace HAG's in-memory belief
         * about which units it is driving with the states the controller
         * actually observed on the device.
         *
         * Outgoing intent only — an observed `heat`/`cool` mode is treated as
         * "HAG-managed and running" so a later room-selection correction can
         * stop a unit HAG did not itself start in this process; every other
         * observed mode releases ownership. Nothing is claimed about command
         * success; the controller reads the units back after the reconcile.
         */
        /**
         * Live unit-mode observation: clear (never establish) the off account
         * on a manual/device heat/cool change. Also keeps the room-limit
         * observed mode fresh, classifies a self-off (releasing managed
         * ownership) and restores ownership when the unit is observed running
         * again after a brief false off.
         */
        observeUnitMode: ({ event }) => {
          if (event.type !== "UNIT_MODE_OBSERVED") return;
          const unit = hvacOptions.hvacEntities.find(
            (entity) => entity.enabled && entity.entityId === event.entityId,
          );
          if (!unit) return;
          // PH1: delivery and live observations are ordered by the same local
          // receive clock. HA's own timestamps may be skewed and are ignored.
          offLedger.noteObserved(event.entityId, event.mode, Date.now());
          const observation = roomLimits.noteObservedMode(
            event.entityId,
            event.mode,
          );
          // Only a classified self-off means the unit is no longer heating and
          // releases managed ownership; an observed heat after a brief
          // false off restores the ownership the self-off released.
          if (observation === "self-off") {
            heatingOwnedEntities.delete(event.entityId);
            const cooldownUntil = roomLimits.cooldownUntil(event.entityId);
            logger.info(
              "🔌 Unit switched off by itself - restartable after minimum-off",
              {
                entityId: event.entityId,
                mode: event.mode,
                cooldownUntil:
                  cooldownUntil !== undefined
                    ? new Date(cooldownUntil).toISOString()
                    : undefined,
                minimumOffSeconds: roomLimits.minimumOffMs / 1000,
              },
            );
          } else if (observation === "resumed") {
            heatingOwnedEntities.add(event.entityId);
            logger.info(
              "🔌 Unit observed running again after self-off - managed heating ownership restored",
              { entityId: event.entityId, mode: event.mode },
            );
          }
        },

        recordObservedUnits: assign(({ context, event }) => {
          if (event.type !== "HA_RECONNECTED") return context;
          const observed = event.observedUnits ?? [];
          const enabled = new Set(
            hvacOptions.hvacEntities
              .filter((entity) => entity.enabled)
              .map((entity) => entity.entityId),
          );

          heatingOwnedEntities.clear();
          const observedModes: Record<string, string> = {};
          const observedIds = new Set(
            observed.map((unit: { entityId: string }) => unit.entityId),
          );
          for (const entityId of enabled) {
            if (!observedIds.has(entityId)) {
              // The reconnect snapshot could not read this unit: its state is
              // unknown, so never dedupe a required off for it.
              offLedger.noteAmbiguous(entityId);
            }
          }
          for (const unit of observed) {
            if (!enabled.has(unit.entityId)) continue;
            observedModes[unit.entityId] = unit.state;
            roomLimits.noteObservedMode(unit.entityId, unit.state);
            offLedger.noteSnapshot(unit.entityId, unit.state, Date.now());
            if (unit.state === "heat" || unit.state === "cool") {
              heatingOwnedEntities.add(unit.entityId);
            }
          }

          logger.info(
            "🔄 [HVAC] Home Assistant reconnect - reconciling observed unit states",
            {
              observedUnits: observedModes,
              claimedAsRunning: [...heatingOwnedEntities],
              reason:
                "observed device state replaces the in-memory belief; the current schedule and rules then decide what to command",
            },
          );

          return { ...context, observedUnits: observedModes };
        }),

        eventDefrostReevaluate: ({ self }) => {
          self.send({ type: "DEFROST_REEVALUATE" });
        },

        continueDefrost: () => {
          logger.debug(
            "❄️ [HVAC] Defrost cycle continues - schedule/operating constraints still satisfied",
          );
        },

        // Issue 3 on a continuation: only the exclusion runs — the running
        // units keep their settings, nothing is re-asserted here.
        reconcileRoomSelection: async ({ context }) => {
          await stopExcludedHeatingUnits(context);
        },

        /**
         * Room limits on a continuation (hall cycle active but not
         * start-eligible, e.g. hall in its hysteresis band or outdoor range
         * exit). Warm managed rooms are still stopped even outside the outdoor
         * start range; only a unit this feature stopped may rejoin here.
         */
        reconcileRoomLimitsContinuation: async ({ context, self }) => {
          if (!roomLimitsActive(context) || !haClient) return;
          // Same phantom-batch guard as the idle reconciliation: enqueue only
          // when a room needs a warm stop, a previous batch is still in flight
          // (its delivery may change what needs stopping), or a room can
          // actually rejoin the running hall cycle.
          const now = Date.now();
          const anyWarmStop = hvacOptions.hvacEntities.some(
            (entity) =>
              entity.enabled && roomLimits.wantsStop(entity.entityId, now),
          );
          if (
            !commandQueue.hasOutstanding() &&
            !anyWarmStop &&
            selectRoomHeatTargets(context, { allowContinuationRejoin: true })
              .length === 0
          ) {
            return;
          }
          const epoch = commandEpoch;
          const roomEpochsAtDecision = new Map(
            roomLimits.entityIds().map((id) => [id, roomEpoch.get(id) ?? 0]),
          );
          let roomStopFailed = false;
          await commandQueue.run(async (signal) => {
            if (signal.aborted) return;
            const failed = await stopWarmRooms(context, signal);
            roomStopFailed = failed.length > 0;
            if (signal.aborted || epoch !== commandEpoch) return;
            const rejoin = selectRoomHeatTargets(context, {
              allowContinuationRejoin: true,
            });
            if (rejoin.length === 0) return;
            logger.info("♻️ [HVAC] Room limit rejoin in the active hall cycle", {
              units: rejoin.map((entity) => entity.entityId),
              indoorTemp: context.indoorTemp,
              outdoorTemp: context.outdoorTemp,
              reason:
                "fresh release reading at/below the resume threshold, cooldown elapsed, hall cycle already active",
            });
            const delivered = await applyHeatTargets(
              context,
              rejoin,
              signal,
              epoch,
              roomEpochsAtDecision,
            );
            if (!signal.aborted && epoch === commandEpoch) {
              // Same truthful claim as the ordinary start path: a room that was
              // just rejoined is driven by this cycle and must be protected by
              // room-selection exclusions/defrost evidence like any other.
              for (const entity of delivered.fullyDelivered) {
                heatingOwnedEntities.add(entity.entityId);
              }
              for (const entity of delivered.modeDelivered) {
                heatingOwnedEntities.add(entity.entityId);
              }
            }
          }, undefined);
          if (roomStopFailed) self.send({ type: "ROOM_LIMITS_TICK" });
        },

        // Continuation of a running heating cycle: deliberately no commands.
        // The units keep their existing targets/settings, so the cycle is not
        // held by rewriting them.
        logHeatingContinuation: ({ context }) => {
          logger.info("🔥 [HVAC] Heating cycle continues", {
            indoorTemp: context.indoorTemp,
            outdoorTemp: context.outdoorTemp,
            hour: `${context.currentHour}:00 ${context.isWeekday ? "weekday" : "weekend"}`,
            reason:
              "no stop condition applied and the evaluation is not start-eligible (outdoor range exit / indoor hysteresis band / unreadable reading); running settings kept, no commands sent",
          });
        },


        executeHeating: async ({ context, self }: { context: HVACContext; self: any }) => {
          // One decision epoch for the whole batch: a superseding off/defrost
          // arriving during any await below invalidates every not-yet-sent heat.
          const epoch = commandEpoch;
          const roomEpochsAtDecision = new Map(
            roomLimits.entityIds().map((id) => [id, roomEpoch.get(id) ?? 0]),
          );

          // Serialized: these commands must not overtake an earlier batch
          // (e.g. a defrost abort's off commands) and are dropped when a
          // fail-safe off batch supersedes them.
          await commandQueue.run(async (signal) => {
            if (!haClient) {
              logger.warning(
                "⚠️ No Home Assistant client available for heating control",
              );
              return;
            }
            if (signal.aborted || epoch !== commandEpoch) {
              logger.warning(
                "⏹️ Heating command batch abandoned before it ran - superseded by a newer decision",
              );
              return;
            }

            const { matchedRule } = selectHeatingEntities(hvacOptions, {
              ...context,
              // Room selection uses the effective outdoor value: a current
              // reading, or the retained last-valid fallback while the
              // outdoor sensor is failed.
              outdoorTemp: effectiveOutdoorTemp(context),
            });

            // Issue 3 exclusions run inside this same batch: a unit the
            // effective outdoor reading no longer selects is stopped before any
            // heat is (re)asserted, and there is no await/enqueue gap in which
            // a newer global off could be overtaken.
            const outdoorTemp = effectiveOutdoorTemp(context);
            if (
              isFiniteNumber(outdoorTemp) &&
              outdoorTemp >=
                hvacOptions.heating.temperatureThresholds.outdoorMin &&
              outdoorTemp <=
                hvacOptions.heating.temperatureThresholds.outdoorMax
            ) {
              const selectedIds = new Set(
                selectHeatingEntities(hvacOptions, {
                  ...context,
                  outdoorTemp,
                }).entities.map((entity) => entity.entityId),
              );
              const excluded = hvacOptions.hvacEntities.filter(
                (entity) =>
                  entity.enabled &&
                  heatingOwnedEntities.has(entity.entityId) &&
                  !selectedIds.has(entity.entityId),
              );
              if (excluded.length > 0) {
                logger.info(
                  "🚪 [HVAC] Room selection no longer selects running units - stopping them",
                  { excludedUnits: excluded.map((entity) => entity.entityId) },
                );
                // Record HAG's off intent before the stop is sent so a live
                // `off` event racing the acknowledgement is not a self-off.
                for (const entity of excluded) {
                  roomLimits.noteExternalOffRequested(entity.entityId);
                }
                const failed = await sendOffBatch(
                  haClient,
                  logger,
                  excluded,
                  signal,
                  "room_selection_exclusion",
                  offCommandWitness,
                );
                for (const entity of excluded) {
                  if (failed.includes(entity.entityId)) continue;
                  heatingOwnedEntities.delete(entity.entityId);
                  // An outdoor exclusion is not a room-limit stop: no cooldown
                  // and no continuation rejoin permission.
                  roomLimits.noteExternalOff(entity.entityId);
                }
              }
            }
            if (signal.aborted || epoch !== commandEpoch) return;

            // H2: warm managed rooms are stopped independently of the outdoor
            // start range and of the exclusion early-return above.
            const roomStopFailed = await stopWarmRooms(context, signal);
            if (roomStopFailed.length > 0) {
              // Re-arm the one-shot tick for the failed stop's bounded retry.
              self.send({ type: "ROOM_LIMITS_TICK" });
            }
            if (signal.aborted || epoch !== commandEpoch) return;

            const heatingEntities = selectRoomHeatTargets(context, {
              allowContinuationRejoin: false,
            });

            // Record state change for cycling monitoring (two recordings kept
            // from the pre-existing production path).
            if (isFiniteNumber(context.indoorTemp)) {
              hvacStrategy.cyclingMonitor.recordStateChange(
                "OFF",
                "HEAT",
                context.indoorTemp,
              );
            }
            if (isFiniteNumber(context.indoorTemp)) {
              hvacStrategy
                .getCyclingMonitor()
                .recordStateChange("OFF", "HEAT", context.indoorTemp);
            }

            logger.info("🔥 Executing heating mode on entities", {
              targetTemp:
                context.manualOverride?.temperature ??
                hvacOptions.heating.temperature,
              presetMode:
                context.manualOverride?.presetMode ??
                hvacOptions.heating.presetMode,
              totalEntities: heatingEntities.length,
              matchedRule: matchedRule
                ? `rule-${hvacOptions.heating.rules?.indexOf(matchedRule)}`
                : "fallback (all enabled)",
              isManualOverride: !!context.manualOverride,
              roomLimits: roomLimits.enabled
                ? roomLimitsActive(context)
                  ? "enabled"
                  : "bypassed (manual override / non-heating system mode)"
                : "disabled",
              cyclingStatus:
                "Heating cycle started - monitoring for rapid cycling",
            });

            const delivered = await applyHeatTargets(
              context,
              heatingEntities,
              signal,
              epoch,
              roomEpochsAtDecision,
            );

            if (!signal.aborted && epoch === commandEpoch) {
              // The cycle drives these units now — outgoing intent only, in
              // memory. A unit whose full settings failed but whose mode heat
              // was delivered is still claimed for protection. Units whose
              // stop was not delivered stay owned, so a later evaluation
              // retries it. Legacy configs keep claiming the selected set
              // (unchanged behaviour).
              const claimed = roomLimits.enabled
                ? [...delivered.fullyDelivered, ...delivered.modeDelivered]
                : heatingEntities;
              for (const entity of claimed) {
                heatingOwnedEntities.add(entity.entityId);
              }
            }
          }, undefined);
        },

        executeCooling: async ({ context }: { context: HVACContext }) =>
          // Serialized: these commands must not overtake an earlier
          // batch (e.g. a defrost abort's off commands) and are dropped when a
          // fail-safe off batch supersedes them.
          commandQueue.run(async (signal) => {
            if (!haClient) {
              logger.warning(
                "⚠️ No Home Assistant client available for cooling control",
              );
              return;
            }
            if (signal.aborted) {
              logger.warning(
                "⏹️ Cooling command batch abandoned before it ran - superseded by a fail-safe batch",
              );
              return;
            }

            const enabledEntities = hvacOptions.hvacEntities.filter(
              (e) => e.enabled,
            );

            // Use the calibrated indoor temperature (hall sensor) for the
            // overall system decision — per-unit sensors are only used as a
            // safety floor to avoid over-cooling already-cold rooms.
            const systemIndoorTemp = context?.indoorTemp;
            const shouldCoolSystem =
              systemIndoorTemp !== undefined &&
              systemIndoorTemp > hvacOptions.cooling.temperatureThresholds.indoorMin;

            // Same age policy as the heating room limits
            const stalenessMs = roomReadingMaxAgeMs(hvacOptions.sensorStalenessMs);
            const now = Date.now();

            logger.info("❄️ Executing cooling control on entities", {
              systemIndoorTemp: systemIndoorTemp ?? "unknown",
              shouldCoolSystem,
              targetTemp: hvacOptions.cooling.temperature,
              presetMode: hvacOptions.cooling.presetMode,
              enabledEntities: enabledEntities.length,
              stalenessThresholdMs: stalenessMs,
              systemThresholds: {
                indoorMin: hvacOptions.cooling.temperatureThresholds.indoorMin,
                indoorMax: hvacOptions.cooling.temperatureThresholds.indoorMax,
              },
            });

            for (const entity of enabledEntities) {
              if (signal.aborted) break;
              try {
                // Derive temperature sensor for this unit
                const tempSensorId = deriveTemperatureSensor(entity.entityId);

                // Get current room temperature and check staleness
                const tempState = await raceAbandoned(
                  haClient.getState(tempSensorId, signal),
                  signal,
                );
                if (signal.aborted) break;
                const roomTemp = parseFloat(tempState.state);

                // Check if the sensor reading is stale
                const reportedAt = (
                  tempState.lastReported ?? tempState.lastUpdated
                )?.getTime();
                const sensorAge =
                  reportedAt !== undefined ? now - reportedAt : Infinity;
                // An unavailable room reading must not authorize cooling by
                // itself, whatever the age policy: use the hall as well.
                const isStale =
                  !Number.isFinite(roomTemp) ||
                  isRoomReadingExpired(reportedAt, stalenessMs, now);

                // When stale, fall back to the system (hall) sensor temperature
                const effectiveRoomTemp = isStale ? (systemIndoorTemp ?? roomTemp) : roomTemp;

                // Apply calibration if configured for this sensor
                const calibratedRoomTemp = isStale
                  ? effectiveRoomTemp // Hall sensor already calibrated in context
                  : (hvacOptions.temperatureCalibration?.[tempSensorId]
                      ? effectiveRoomTemp + hvacOptions.temperatureCalibration[tempSensorId]
                      : effectiveRoomTemp);

                if (isStale) {
                  logger.info("🕰️ Stale or unavailable room sensor — using hall sensor fallback", {
                    entityId: entity.entityId,
                    tempSensorId,
                    staleTemp: roomTemp,
                    sensorAgeMs: sensorAge,
                    stalenessThresholdMs: stalenessMs,
                    fallbackTemp: effectiveRoomTemp,
                    lastUpdated: tempState.lastUpdated?.toISOString(),
                  });
                }

                logger.debug("🌡️ Room temperature check", {
                  entityId: entity.entityId,
                  tempSensorId,
                  roomTemp,
                  effectiveRoomTemp,
                  calibratedRoomTemp,
                  isStale,
                  sensorAgeMs: sensorAge,
                });

                // Decision logic:
                // 1. If system says cool (hall sensor above threshold), turn on
                //    units UNLESS the individual room is already comfortably cool
                //    (below a safety floor of cooling.temperature - 2°C).
                // 2. If system says no cooling needed, turn off units that are running.
                // Stale per-unit sensors are replaced by hall sensor readings so
                // they don't falsely block cooling when units have been off.

                // Apply per-unit temperature correction if configured
                const entityTargetTemp =
                  hvacOptions.cooling.temperature +
                  (entity.temperatureCorrection ?? 0);

                if (shouldCoolSystem) {
                  // System-wide decision is to cool (hall sensor above threshold)
                  // Check if this specific room is already too cold to warrant cooling
                  const coolingSafetyFloor =
                    hvacOptions.cooling.temperature - 2; // e.g. 24.3 - 2 = 22.3°C

                  if (calibratedRoomTemp < coolingSafetyFloor) {
                    // Room is already cool enough — skip cooling this unit
                    logger.info(
                      "⏭️ Unit skipped - room already cool enough",
                      {
                        entityId: entity.entityId,
                        roomTemp,
                        effectiveRoomTemp,
                        calibratedRoomTemp,
                        safetyFloor: coolingSafetyFloor,
                        isStale,
                        reason: `Room at ${calibratedRoomTemp}°C is below safety floor ${coolingSafetyFloor}°C`,
                      },
                    );
                  } else {
                    // Room is warm enough to warrant cooling
                    const outcome = await controlHVACEntity(
                      haClient,
                      entity.entityId,
                      "cool",
                      entityTargetTemp,
                      hvacOptions.cooling.presetMode,
                      logger,
                      signal,
                    );
                    if (outcome.modeDelivered) {
                      offLedger.noteDelivered(entity.entityId, "cool", Date.now());
                    }
                    logger.info("❄️ Unit turned ON for cooling", {
                      entityId: entity.entityId,
                      roomTemp,
                      effectiveRoomTemp,
                      calibratedRoomTemp,
                      targetTemp: entityTargetTemp,
                      isStale,
                    });
                  }
                } else {
                  // System-wide: no cooling needed — turn off any running units
                  const outcome = await controlHVACEntity(
                    haClient,
                    entity.entityId,
                    "off",
                    undefined,
                    undefined,
                    logger,
                    signal,
                  );
                  if (outcome.modeDelivered) {
                    offLedger.noteDelivered(entity.entityId, "off", Date.now());
                  }
                  logger.info("🔴 Unit turned OFF - system cooling not needed", {
                    entityId: entity.entityId,
                    systemIndoorTemp,
                    threshold:
                      hvacOptions.cooling.temperatureThresholds.indoorMin,
                  });
                }
              } catch (error) {
                logger.error(
                  "❌ Failed to control cooling entity individually",
                  error,
                  {
                    entityId: entity.entityId,
                  },
                );
              }
            }
          }, undefined),

        turnOff: async ({ self }) => {
          if (!haClient) {
            logger.warning(
              "⚠️ No Home Assistant client available for turn off control",
            );
            return;
          }

          // A global off supersedes every not-yet-sent heat decision. It is not
          // a room-limit stop: no cooldown starts, the latch is kept.
          commandEpoch++;
          roomLimits.noteGlobalOff();

          const enabledEntities = hvacOptions.hvacEntities.filter(
            (e) => e.enabled,
          );

          // A global off is already in flight: it already covers every unit
          // that was not reliably off when it started. Do not enqueue a
          // duplicate; its eventual acknowledgement/failure updates the ledger.
          if (
            hvacOptions.offCommandDeduplication &&
            commandQueue.hasOutstandingOff()
          ) {
            logger.debug(
              "⏭️ Global off already in flight - duplicate off batch suppressed",
            );
            return;
          }

          // A fail-safe off supersedes every in-flight non-off batch. Those
          // units may have received a mode that was never acknowledged, so they
          // are ambiguous and must not be deduped away on this pass.
          if (commandQueue.hasOutstandingNonOff()) {
            offLedger.noteAllAmbiguous(
              enabledEntities.map((entity) => entity.entityId),
            );
          }

          const targets = enabledEntities.filter(
            (entity) =>
              !hvacOptions.offCommandDeduplication ||
              offLedger.shouldSendOff(entity.entityId),
          );
          const skipped = enabledEntities.length - targets.length;

          logger.info("🔴 Turning off enabled HVAC entities", {
            totalEntities: hvacOptions.hvacEntities.length,
            enabledEntities: enabledEntities.length,
            commandedEntities: targets.length,
            skippedAlreadyOff: skipped,
            reason: "Turning off conditions met",
            cyclingStatus: "Heating cycle ended - monitoring for rapid cycling",
          });

          if (targets.length === 0) {
            // Nothing reliably needs an off; the decision epoch/supersession
            // above is still applied and no redundant service call is sent.
            requestOffRetry(self, []);
            return;
          }

          const deliveredModes = new Map<string, "cool" | "off">();
          const failedEntities = await commandHvacEntities(
            haClient,
            hvacOptions,
            logger,
            () => "off",
            "turn_off",
            commandQueue,
            true,
            targets,
            offCommandWitness,
            deliveredModes,
          );

          // Only acknowledged offs release ownership. A failed off leaves the
          // unit possibly heating, so it stays owned and its ledger entry stays
          // pending for a later retry.
          recordDeliveredGlobalModes(deliveredModes);
          for (const entityId of failedEntities) {
            offLedger.noteOffFailed(entityId);
          }
          // Prompt, bounded serialized drain: do not wait for an unrelated
          // 30-minute sensor event. The one-shot evaluation re-checks every
          // gate; only still-owed offs are commanded.
          requestOffRetry(self, failedEntities);
        },
      },
      guards: {
        /**
         * Manual override guards
         */
        isManualOff: ({ context }) => {
          return (context as any).manualOverride?.mode === HVACMode.OFF;
        },

        isManualHeat: ({ context }) => {
          return (context as any).manualOverride?.mode === HVACMode.HEAT;
        },

        isManualCool: ({ context }) => {
          return (context as any).manualOverride?.mode === HVACMode.COOL;
        },

        /**
         * Simplified guards that delegate to strategy methods
         * Complex logic stays in the strategy, not in guards
         */

        shouldAutoHeat: ({ context }) => {
          if (context.systemMode !== SystemMode.AUTO) return false;

          // Start eligibility always uses a valid outdoor reading or the
          // approved retained fallback (never a fabricated value). With
          // neither, no new automatic heating starts.
          const effectiveOutdoor = effectiveOutdoorTemp(context);
          if (!isFiniteNumber(effectiveOutdoor)) {
            logger.warning(
              "⚠️ No valid outdoor reading (current or retained) - no automatic heating start",
              {
                entityId: sensorHealth.sensorState("outdoor").entityId,
                outdoorSensor: sensorHealth.sensorState("outdoor"),
              },
            );
            return false;
          }

          // Hall-sensor failure: deliberate thermostat-controlled fallback
          // start. The indoor reading is not used (no fabricated temperature);
          // the AC's own thermostat holds the room temperature.
          if (hallDegraded() || !isFiniteNumber(context.indoorTemp)) {
            const eligible = hvacStrategy.isHeatingStartEligible(
              effectiveOutdoor,
              context.currentHour,
              context.isWeekday,
            );
            logger.info(
              "🔥 Auto heat guard - hall-sensor fault fallback evaluation",
              {
                eligible,
                hallDegraded: hallDegraded(),
                indoorTemp: context.indoorTemp,
                effectiveOutdoorTemp: effectiveOutdoor,
                outdoorRetained: sensorHealth.effectiveOutdoorTemp().staleFallback,
                reason: eligible
                  ? "starting eligible units on their own thermostats (schedule open, outdoor in range)"
                  : "not start-eligible (schedule closed or outdoor outside the operating range)",
              },
            );
            return eligible;
          }

          const evaluation = hvacStrategy.evaluateConditions({
            currentTemp: context.indoorTemp,
            weatherTemp: effectiveOutdoor,
            hour: context.currentHour,
            isWeekday: context.isWeekday,
          });

          logger.debug("🔍 Auto heat guard evaluation", {
            allowed: evaluation.shouldHeat,
            systemMode: context.systemMode,
            reason: evaluation.shouldHeat
              ? "Auto heating approved"
              : "Auto heating denied",
          });
          return evaluation.shouldHeat;
        },

        shouldAutoCool: ({ context }) => {
          if (context.systemMode !== SystemMode.AUTO) return false;
          // Zero is a valid temperature: only missing/non-finite readings block
          // evaluation (issue 1). A truthiness check would treat a finite 0 °C
          // reading as absent input and silently skip the cooling evaluation.
          if (
            !isFiniteNumber(context.indoorTemp) ||
            !isFiniteNumber(context.outdoorTemp)
          ) {
            return false;
          }

          const evaluation = hvacStrategy.evaluateConditions({
            currentTemp: context.indoorTemp,
            weatherTemp: context.outdoorTemp,
            hour: context.currentHour,
            isWeekday: context.isWeekday,
          });

          logger.debug("🔍 Auto cool guard evaluation", {
            allowed: evaluation.shouldCool,
            systemMode: context.systemMode,
            reason: evaluation.shouldCool
              ? "Auto cooling approved"
              : "Auto cooling denied",
          });
          return evaluation.shouldCool;
        },

        /** Defrost entry from an off/idle evaluation (legacy: Off requires heating demand). */
        shouldAutoDefrost: ({ context }) => {
          if (context.systemMode !== SystemMode.AUTO) return false;
          // Room-limit mode: suspended room demand alone is not evidence of an
          // active managed heating unit, so it must not enter the forced-cool
          // defrost cycle. Configs without limits keep legacy behaviour.
          if (!hasActiveManagedHeating()) {
            logger.debug(
              "🔍 Auto defrost guard - no active managed heating unit",
              {
                roomLimits: "enabled",
                reason:
                  "all managed rooms are limited off; a demand-only defrost is not started",
              },
            );
            return false;
          }
          if (!isFiniteNumber(context.indoorTemp)) {
            return false;
          }

          // Owner decision (review round 1 F3/D1): while the outdoor sensor is
          // failed, the calibrated last-valid outdoor value drives the defrost
          // threshold AND the operating-range gate — the same retained input the
          // heating start already uses. It is explicitly stale fallback data (no
          // expiry, no persistence); with no retained value there is no defrost
          // entry. The hall-demand/validity gate above is NOT touched: the
          // indoor reading decides nothing while the hall sensor is failed.
          const effectiveOutdoor = effectiveOutdoorTemp(context);
          if (!isFiniteNumber(effectiveOutdoor)) {
            return false;
          }

          const eligible = hvacStrategy.isDefrostEntryEligible(
            {
              currentTemp: context.indoorTemp,
              weatherTemp: effectiveOutdoor,
              hour: context.currentHour,
              isWeekday: context.isWeekday,
            },
            false,
          );

          logger.debug("🔍 Auto defrost guard evaluation", {
            eligible,
            origin: "off/idle",
            systemMode: context.systemMode,
            outdoorTemp: `${effectiveOutdoor}°C`,
            outdoorSource: isFiniteNumber(context.outdoorTemp)
              ? "live reading"
              : `retained last-valid fallback (stale${
                  sensorHealth.effectiveOutdoorTemp().staleFallback ? "" : " label unavailable"
                })`,
            reason: eligible ? "Auto defrost approved" : "Auto defrost denied",
          });
          return eligible;
        },

        /**
         * Defrost entry while the machine is in active heating. Legacy:
         * `can_operate && need_defrost_cycle`, no additional demand check.
         */
        canDefrost: ({ context }) => {
          if (
            context.systemMode === SystemMode.COOL_ONLY ||
            context.systemMode === SystemMode.OFF
          ) {
            return false;
          }
          // Room-limit mode: only evidence of an active managed heating unit
          // may enter defrost; a hall cycle whose rooms are all suspended is
          // not evidence.
          if (!hasActiveManagedHeating()) {
            logger.debug(
              "🔍 Defrost guard - no active managed heating unit",
              {
                roomLimits: "enabled",
                reason:
                  "all managed rooms are limited off; scheduled defrost is not started",
              },
            );
            return false;
          }
          if (!isFiniteNumber(context.indoorTemp)) {
            return false;
          }

          // Same retained-outdoor policy as `shouldAutoDefrost` (owner decision,
          // review round 1 F3/D1): a failed outdoor sensor must not silently
          // disable custom defrost for the whole outage, and the value used is
          // the explicitly stale-labelled calibrated last-valid reading.
          const effectiveOutdoor = effectiveOutdoorTemp(context);
          if (!isFiniteNumber(effectiveOutdoor)) {
            return false;
          }

          const eligible = hvacStrategy.isDefrostEntryEligible(
            {
              currentTemp: context.indoorTemp,
              weatherTemp: effectiveOutdoor,
              hour: context.currentHour,
              isWeekday: context.isWeekday,
            },
            true,
          );

          logger.debug("🔍 Defrost guard evaluation", {
            eligible,
            origin: "active heating",
            outdoorTemp: `${effectiveOutdoor}°C`,
            outdoorSource: isFiniteNumber(context.outdoorTemp)
              ? "live reading"
              : `retained last-valid fallback (stale${
                  sensorHealth.effectiveOutdoorTemp().staleFallback ? "" : " label unavailable"
                })`,
            reason: eligible ? "Defrost cycle required" : "Defrost not needed",
          });
          return eligible;
        },

        /**
         * During an active defrost cycle: only the schedule window (and, through
         * MANUAL_OVERRIDE/OFF, an explicit stop) can abort it. The duration
         * timer — not spontaneous sensor events — completes the cycle.
         *
         * Only the active-hours window is checked here, matching the legacy
         * runtime behaviour (legacy `continue_defrost` leaves the outdoor
         * operating range unenforced for a running cycle; only entry requires
         * it).
         */
        defrostCanContinue: ({ context }) =>
          hvacStrategy.isActiveHour(context.currentHour, context.isWeekday),

        /**
         * Continuation guard used from the `heating` state only: an already
         * running heating cycle may stay in `heating` when an evaluation no
         * longer qualifies for a start but no stop condition applies. Manual
         * decisions and non-AUTO system modes keep the pre-existing paths.
         */
        heatingContinues: ({ context }) => {
          if (context.systemMode !== SystemMode.AUTO) return false;
          // Manual overrides keep their own (re-asserting) path.
          if (context.manualOverride) return false;

          const continues = hvacStrategy.shouldContinueHeating(
            {
              // Unreadable readings are passed through: they are not a reason to
              // end a running cycle (issue 2 owns the fallback policy).
              currentTemp: context.indoorTemp ?? NaN,
              weatherTemp: effectiveOutdoorTemp(context) ?? NaN,
              hour: context.currentHour,
              isWeekday: context.isWeekday,
            },
            // A failed hall sensor removes hall-based stopping until recovery.
            { hallDegraded: hallDegraded() },
          );

          logger.debug("🔍 Heating continuation guard evaluation", {
            continues,
            indoorTemp: context.indoorTemp,
            outdoorTemp: context.outdoorTemp,
            reason: continues
              ? "Running heating cycle continues - no stop condition applies"
              : "Ordinary evaluation decides",
          });
          return continues;
        },

        shouldTurnOff: ({ context }) => {
          // Don't turn off if manual override is active
          if (context.manualOverride) {
            logger.debug("🔍 Turn off guard - manual override active", {
              manualMode: context.manualOverride.mode,
              manualTemp: context.manualOverride.temperature,
              reason: "Manual override takes precedence",
            });
            return false;
          }

          // Schedule window closed: enforcement is a time-only decision, so it
          // precedes the finiteness gate below. Keeping the units heating past
          // the cutoff because a sensor failed is the orphaned-heating defect
          // this card removes (approved decisions Issue 4: "enforce the current
          // schedule even with failed sensor input"). Mirrors the clause order
          // of HVACStrategy.shouldTurnOff, which checks the active hours first.
          if (!hvacStrategy.isActiveHour(context.currentHour, context.isWeekday)) {
            logger.debug("🕐 Turn off guard - outside active hours", {
              currentHour: context.currentHour,
              isWeekday: context.isWeekday,
              indoorTemp: context.indoorTemp,
              outdoorTemp: context.outdoorTemp,
              reason: "Outside active hours - schedule enforced without sensor input",
            });
            return true;
          }

          // Zero is a valid temperature: only missing/non-finite readings block
          // evaluation (full zero-validity handling is issue 1's scope).
          if (!isFiniteNumber(context.indoorTemp)) {
            return false;
          }

          // Deliberately NOT hall-fault aware: the shared turn-off guard is also
          // on the cooling and defrost evaluation paths, and issue 2's approved
          // policy is a *heating* runtime policy only. Retention of a running
          // heating cycle is owned by `heatingContinues` on the heating state's
          // own evaluation path, which is where a hall fault must be honoured.
          if (!isFiniteNumber(context.outdoorTemp)) {
            const reached =
              hvacStrategy.hasReachedHeatingStopThreshold(context.indoorTemp);

            logger.info(
              "🔥 Turn off guard - outdoor reading unusable, indoor stop threshold only",
              {
                indoorTemp: context.indoorTemp,
                stopThresholdReached: reached,
                reason:
                  "heating must not survive the indoor stop threshold just because the outdoor sensor failed",
              },
            );
            return reached;
          }

          const evaluation = hvacStrategy.evaluateConditions({
            currentTemp: context.indoorTemp,
            weatherTemp: context.outdoorTemp,
            hour: context.currentHour,
            isWeekday: context.isWeekday,
          });

          logger.debug("🔍 Turn off guard evaluation", {
            required: evaluation.shouldTurnOff,
            reason: evaluation.shouldTurnOff
              ? "System shutdown required"
              : "System can continue operating",
          });
          return evaluation.shouldTurnOff;
        },
      },
    },
  );
}

/**
 * Outcome of one `controlHVACEntity` call. A mode command can be delivered even
 * when a later settings command fails or the decision is superseded; callers
 * must claim protection ownership for that unit without pretending the full
 * configured settings were confirmed.
 */
interface HVACControlOutcome {
  modeDelivered: boolean;
  settingsDelivered: boolean;
}

/**
 * Generic HVAC entity control helper using the new generic controlEntity method
 */
async function controlHVACEntity(
  haClient: HomeAssistantClient,
  entityId: string,
  mode: string,
  targetTemp?: number,
  presetMode?: string,
  logger?: LoggerService,
  // Batch signal: when the batch that requested this command was abandoned
  // (superseded by a fail-safe batch), nothing further may reach the device.
  signal?: AbortSignal,
  // Re-checked before every awaited service step: a newer warm/faulted room
  // decision must not let stale temperature/preset follow-up calls through
  // after the mode command already awaited.
  stillValid?: () => boolean,
): Promise<HVACControlOutcome> {
  if (!haClient) return { modeDelivered: false, settingsDelivered: false };
  const valid = (): boolean =>
    !signal?.aborted && (stillValid ? stillValid() : true);
  if (!valid()) {
    logger?.debug("⏭️ HVAC entity control skipped - batch abandoned", {
      entityId,
      mode,
    });
    return { modeDelivered: false, settingsDelivered: false };
  }

  if (mode === "off") {
    // Turn off entity - turn_off service doesn't need additional parameters
    // Import HassServiceCallImpl dynamically to avoid circular dependency
    const { HassServiceCallImpl } = await import("../home-assistant/models.ts");
    if (!valid()) return { modeDelivered: false, settingsDelivered: false };
    const offCall = HassServiceCallImpl.climate("turn_off", entityId, {});
    await haClient.callService(offCall, signal);
    logger?.debug("🎯 HVAC entity control completed", {
      entityId,
      mode,
    });
    return { modeDelivered: true, settingsDelivered: true };
  }

  // Set HVAC mode (heat, cool, etc.)
  await haClient.controlEntity(
    entityId,
    "climate",
    "set_hvac_mode",
    { type: "state", key: "hvac_mode" },
    mode,
    signal,
  );
  let settingsDelivered = true;

  // Set temperature if provided
  if (targetTemp !== undefined) {
    if (!valid()) {
      settingsDelivered = false;
      logger?.debug(
        "⏹️ HVAC temperature step skipped - decision superseded after mode delivery",
        { entityId, mode },
      );
    } else {
      try {
        await haClient.controlEntity(
          entityId,
          "climate",
          "set_temperature",
          { type: "attribute", key: "temperature" },
          targetTemp,
          signal,
        );
      } catch (error) {
        settingsDelivered = false;
        if (signal?.aborted) {
          logger?.debug(
            "⏹️ HVAC temperature step abandoned after mode delivery",
            { entityId, mode },
          );
        } else {
          logger?.warning(
            "⚠️ HVAC mode delivered but temperature step failed - unit remains owned for protection",
            {
              entityId,
              mode,
              error: error instanceof Error ? error.message : String(error),
            },
          );
        }
      }
    }
  }

  // Set preset mode if provided
  if (presetMode) {
    if (!valid()) {
      settingsDelivered = false;
      logger?.debug(
        "⏹️ HVAC preset step skipped - decision superseded after mode delivery",
        { entityId, mode },
      );
    } else {
      try {
        await haClient.controlEntity(
          entityId,
          "climate",
          "set_preset_mode",
          { type: "attribute", key: "preset_mode" },
          presetMode,
          signal,
        );
      } catch (error) {
        settingsDelivered = false;
        if (signal?.aborted) {
          logger?.debug(
            "⏹️ HVAC preset step abandoned after mode delivery",
            { entityId, mode },
          );
        } else {
          logger?.warning(
            "⚠️ HVAC mode delivered but preset step failed - unit remains owned for protection",
            {
              entityId,
              mode,
              error: error instanceof Error ? error.message : String(error),
            },
          );
        }
      }
    }
  }

  logger?.debug("🎯 HVAC entity control completed", {
    entityId,
    mode,
    temperature: targetTemp,
    presetMode,
    settingsDelivered,
  });
  return { modeDelivered: true, settingsDelivered };
}

/**
 * HVAC state machine service
 */
@injectable()
export class HVACStateMachine {
  private machine: HVACMachine;
  private actor?: HVACMachineActor;
  private logger: LoggerService;
  private hvacOptions?: HvacOptions;
  private haClient?: HomeAssistantClient;
  /**
   * One command queue per state-machine instance: every HVAC command of this
   * machine (including the ones `stop()` issues) is serialized through it, so
   * the order of commands on the wire matches the order transitions requested
   * them.
   */
  private commandQueue = new HvacCommandQueue();
  /**
   * Shared with the machine so `stop()` can close an in-flight defrost cycle
   * for the period gate: this instance (and its last-defrost timestamp) is
   * reused across a controller stop/start in the same process.
   */
  private strategy: HVACStrategy;
  /** Hall/outdoor failure detection (issue 2) - shared with the controller. */
  private sensorHealth: SensorHealthMonitor;
  /**
   * Witness of the off commands this machine actually issued (review round 1
   * F4). The controller opens the window before the reconnect reconcile event
   * and consumes it after the queued batches settle; `lastReconcile` then
   * truthfully names the units that were commanded off.
   */
  private offCommandWitness = new OffCommandWitness();
  /** Per-room warm-limit state (opt-in; shared with the controller/status). */
  private roomLimits: RoomLimits;

  constructor(
    hvacOptions?: HvacOptions,
    haClient?: HomeAssistantClient,
    sensorHealth?: SensorHealthMonitor,
  ) {
    this.logger = new LoggerService("HAG.hvac.state-machine");
    this.hvacOptions = hvacOptions;
    this.haClient = haClient;
    this.strategy = new HVACStrategy(hvacOptions!);
    this.sensorHealth =
      sensorHealth ??
      new SensorHealthMonitor({
        entityIds: {
          hall: hvacOptions!.tempSensor,
          outdoor: hvacOptions!.outdoorSensor,
        },
        reportTimeoutMs: hvacOptions?.sensorHealth?.reportTimeoutMs,
        dailyReminderMs:
          hvacOptions?.sensorHealth?.dailyReminderHours !== undefined
            ? hvacOptions.sensorHealth.dailyReminderHours * 60 * 60 * 1000
            : undefined,
        notificationGraceMs:
          hvacOptions?.sensorHealth?.notificationGraceMinutes !== undefined
            ? hvacOptions.sensorHealth.notificationGraceMinutes * 60 * 1000
            : undefined,
        logger: this.logger,
      });
    this.roomLimits = new RoomLimits({
      hvacOptions: hvacOptions!,
      logger: this.logger,
      notifier: selectNotifier(hvacOptions!.alerts, this.logger),
    });
    this.machine = createHVACMachine(
      hvacOptions!,
      this.logger,
      haClient,
      this.commandQueue,
      this.strategy,
      this.sensorHealth,
      this.offCommandWitness,
      this.roomLimits,
    );
  }

  /** Shared per-room warm-limit state (opt-in heating feature). */
  getRoomLimits(): RoomLimits {
    return this.roomLimits;
  }

  /** Shared hall/outdoor failure detection state (issue 2). */
  getSensorHealth(): SensorHealthMonitor {
    return this.sensorHealth;
  }

  /**
   * Is the current (freshly read) local time inside the configured active-hours
   * window? Used by the controller to know whether a post-reconnect reconcile
   * was required to command the managed units off.
   */
  isWithinActiveHours(): boolean {
    const now = new Date();
    return this.strategy.isActiveHour(
      now.getHours(),
      now.getDay() >= 1 && now.getDay() <= 5,
    );
  }

  /**
   * Wait until every HVAC command batch enqueued so far has settled.
   *
   * Used by the controller after a reconnect: the commands it issues are
   * queued, so it must not read a unit back (nor report an effect) before they
   * have actually been attempted.
   */
  async awaitPendingCommands(): Promise<void> {
    await this.commandQueue.run(async () => undefined, undefined);
  }

  /**
   * Open the off-command witness window (review round 1 F4).
   *
   * Called by the controller immediately before it delivers the reconnect
   * reconcile event, so everything the machine commands while processing that
   * event (and its follow-on evaluations) is captured.
   */
  beginReconcileWitness(): void {
    this.offCommandWitness.begin();
  }

  /**
   * Consume the ids the machine actually commanded off in the open witness
   * window (clearing it). Only successful sends are included; an inconclusive
   * or failed command is never claimed.
   *
   * Must be called after `awaitPendingCommands()` so every batch settled.
   */
  takeReconciledOffCommands(): string[] {
    return this.offCommandWitness.take();
  }

  /**
   * Start the state machine
   */
  start(): void {
    this.logger.info("🚀 Starting HVAC state machine", {
      machineId: this.machine.id,
      initialState: "idle", // XState v5 doesn't expose initial directly
      alreadyRunning: !!this.actor,
    });

    if (this.actor) {
      throw new StateError("State machine is already running");
    }

    this.actor = createActor(this.machine);

    // Add state transition logging
    this.actor.subscribe((snapshot) => {
      this.logger.debug("🔄 State machine transition", {
        toState: snapshot.value,
        context: snapshot.context,
        status: snapshot.status,
        timestamp: new Date().toISOString(),
      });
    });

    this.actor.start();

    const initialSnapshot = this.actor.getSnapshot();

    this.logger.info("✅ HVAC state machine started", {
      initialState: initialSnapshot.value,
      initialContext: initialSnapshot.context,
      machineStatus: initialSnapshot.status,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Stop the state machine.
   *
   * Stopping during a defrost cycle switches the managed units off first: the
   * cycle leaves units in a forced cool mode and the actor (with its timers)
   * is about to disappear, so nothing else would correct them.
   */
  async stop(): Promise<void> {
    this.logger.info("🛑 Stopping HVAC state machine", {
      currentState: this.actor?.getSnapshot().value || "not_running",
      isRunning: !!this.actor,
    });

    if (this.actor) {
      const finalSnapshot = this.actor.getSnapshot();

      this.logger.debug("📋 Final state machine status", {
        finalState: finalSnapshot.value,
        finalContext: finalSnapshot.context,
        machineStatus: finalSnapshot.status,
      });

      if (finalSnapshot.value === "defrosting" && this.hvacOptions) {
        this.logger.warning(
          "⚠️ Stopping during a defrost cycle - switching enabled units off",
          {
            reason:
              "controller stop must not leave a unit in forced cool mode",
          },
        );
        // Queued behind any in-flight defrost command, so the off commands are
        // the last thing that reaches the device for these units.
        // These offs are deliberately NOT recorded in the command witness:
        // stopping tears the controller down, no reconcile read-back runs.
        await commandHvacEntities(
          this.haClient,
          this.hvacOptions,
          this.logger,
          () => "off",
          "state_machine_stop",
          this.commandQueue,
          true,
        );
        // Stopping ends the cycle: record it so a restart in this process cannot
        // start the next defrost before the period elapses (same invariant as
        // the in-machine abort paths).
        this.strategy.abortDefrostCycle();
      }

      this.actor.stop();
      this.actor = undefined;

      this.logger.info("✅ HVAC state machine stopped");
    } else {
      this.logger.debug("🔄 State machine was not running");
    }
  }

  /**
   * Send event to state machine
   */
  send(event: HVACEvent): void {
    if (!this.actor) {
      this.logger.error(
        "❌ Cannot send event: state machine not running",
        new Error("State machine not running"),
        {
          eventType: event.type,
        },
      );
      throw new StateError("State machine is not running");
    }

    const beforeSnapshot = this.actor.getSnapshot();

    this.logger.debug("📤 Sending event to state machine", {
      event,
      eventType: event.type,
      currentState: beforeSnapshot.value,
      context: beforeSnapshot.context,
      timestamp: new Date().toISOString(),
    });

    this.actor.send(event);

    const afterSnapshot = this.actor.getSnapshot();

    if (beforeSnapshot.value !== afterSnapshot.value) {
      this.logger.debug("⚙️ Event triggered state transition", {
        event,
        fromState: beforeSnapshot.value,
        toState: afterSnapshot.value,
        contextChanged:
          JSON.stringify(beforeSnapshot.context) !==
          JSON.stringify(afterSnapshot.context),
      });
    } else {
      this.logger.debug("🔄 Event processed without state change", {
        event,
        currentState: afterSnapshot.value,
        contextChanged:
          JSON.stringify(beforeSnapshot.context) !==
          JSON.stringify(afterSnapshot.context),
      });
    }
  }

  /**
   * Get current state
   */
  getCurrentState(): string {
    if (!this.actor) {
      return "stopped";
    }
    return this.actor.getSnapshot().value as string;
  }

  /**
   * Get current context
   */
  getContext(): HVACContext {
    if (!this.actor) {
      throw new StateError("State machine is not running");
    }
    return this.actor.getSnapshot().context;
  }

  /**
   * Manual HVAC override
   */
  manualOverride(mode: HVACMode, temperature?: number): void {
    const currentState = this.getCurrentState();
    const context = this.getContext();

    this.logger.info("🎯 Manual override initiated", {
      requestedMode: mode,
      requestedTemperature: temperature,
      currentState,
      currentContext: context,
      systemMode: context.systemMode,
      timestamp: new Date().toISOString(),
    });

    this.send({
      type: "MANUAL_OVERRIDE",
      mode,
      temperature,
    });

    this.logger.debug("✅ Manual override event sent", {
      mode,
      temperature,
      newState: this.getCurrentState(),
    });
  }

  /**
   * Get comprehensive status
   */
  getStatus(): {
    currentState: string;
    context: HVACContext;
    canHeat: boolean;
    canCool: boolean;
    systemMode: SystemMode;
    degraded: DegradedStatus;
    sensorHealth: SensorHealthState[];
    roomLimits: RoomLimitsStatus;
  } {
    const currentState = this.getCurrentState();
    const context = this.getContext();
    const health = this.sensorHealth.status();
    const bypassed = !!context.manualOverride;

    return {
      currentState,
      context,
      canHeat:
        context.systemMode !== SystemMode.COOL_ONLY &&
        context.systemMode !== SystemMode.OFF,
      canCool:
        context.systemMode !== SystemMode.HEAT_ONLY &&
        context.systemMode !== SystemMode.OFF,
      systemMode: context.systemMode,
      // Explicit degraded status, separate from the HVAC state: the machine can
      // be `heating`/`idle`/`evaluating` while a sensor fault is active.
      degraded: health,
      sensorHealth: health.sensors,
      roomLimits: this.roomLimits.status(bypassed),
    };
  }
}
