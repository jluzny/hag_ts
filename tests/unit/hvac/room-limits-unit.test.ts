/**
 * Direct unit tests for the room-limits tracker (no actor, no timers, no I/O).
 * These pin the delivery timestamp, latch, fault freshness and startup window
 * semantics independently of the state machine wiring.
 */

import { describe, expect, test } from "bun:test";
import type { HvacOptions } from "../../../src/config/config.ts";
import { LoggerService } from "../../../src/core/logging.ts";
import { RoomLimits } from "../../../src/hvac/room-limits.ts";
import { RecordingNotifier } from "./harness.ts";

const SENSOR_LIVING = "sensor.living_room_temperature";
const SENSOR_BEDROOM = "sensor.bedroom_temperature";

const options = (
  overrides: {
    enabled?: boolean;
    minimumOffSeconds?: number;
    resumeStabilitySeconds?: number;
    stopAtOrAbove?: number;
    resumeAtOrBelow?: number;
    calibration?: Record<string, number>;
    reportingMode?: "heartbeat" | "change_only";
  } = {},
): HvacOptions =>
  ({
    tempSensor: "sensor.hall_temperature",
    outdoorSensor: "sensor.outdoor_temperature",
    systemMode: "auto",
    hvacEntities: [
      {
        entityId: "climate.living_room_ac",
        enabled: true,
        defrost: false,
        heatingTemperatureSensor: SENSOR_LIVING,
        reportingMode: overrides.reportingMode,
      },
      {
        entityId: "climate.bedroom_ac",
        enabled: true,
        defrost: false,
        heatingTemperatureSensor: SENSOR_BEDROOM,
        reportingMode: overrides.reportingMode,
      },
      {
        entityId: "climate.disabled_ac",
        enabled: false,
        defrost: false,
        heatingTemperatureSensor: "sensor.disabled_temperature",
      },
    ],
    heating: {
      temperature: 21.0,
      presetMode: "wind_free_sleep",
      temperatureThresholds: {
        indoorMin: 21.2,
        indoorMax: 21.8,
        outdoorMin: -5,
        outdoorMax: 15,
      },
      roomLimits: {
        enabled: overrides.enabled ?? true,
        stopAtOrAbove: overrides.stopAtOrAbove ?? 21.3,
        resumeAtOrBelow: overrides.resumeAtOrBelow ?? 20.7,
        minimumOffSeconds: overrides.minimumOffSeconds ?? 600,
        resumeStabilitySeconds: overrides.resumeStabilitySeconds,
      },
    },
    cooling: {
      temperature: 25.0,
      presetMode: "wind_free",
      temperatureThresholds: {
        indoorMin: 23.7,
        indoorMax: 24.5,
        outdoorMin: 15,
        outdoorMax: 55,
      },
    },
    temperatureCalibration: overrides.calibration,
    evaluationCacheMs: 0,
  }) as HvacOptions;

const makeTracker = (opts: HvacOptions, now: { value: number }) =>
  new RoomLimits({
    hvacOptions: opts,
    logger: new LoggerService("test.room-limits"),
    now: () => now.value,
  });

const reading = (
  entityId: string,
  sensorId: string,
  raw: string,
  at: number,
) => [
  {
    entityId,
    sensorId,
    rawState: raw,
    reportedAt: at,
    hasReading: true,
  },
];

describe("RoomLimits - latch boundaries and calibration", () => {
  test("stops at exactly 21.3, retains inhibition at 21.0, releases at exactly 20.7", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options(), now);

    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "21.3", 1_001));
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(true);
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(false);

    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "21.0", 1_002));
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(true);

    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.7", 1_003));
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(false);
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(true);
  });

  test("applies calibration once and treats an unstable/unknown/non-finite reading as a fault", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(
      options({ calibration: { [SENSOR_LIVING]: 0.6 } }),
      now,
    );

    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.7", 1_001));
    expect(tracker.isWarm("climate.living_room_ac")).toBe(true);
    const status = tracker.status().rooms.find(
      (room) => room.entityId === "climate.living_room_ac",
    );
    expect(status?.calibratedTemp).toBeCloseTo(21.3, 5);

    tracker.ingest(reading("climate.bedroom_ac", SENSOR_BEDROOM, "unavailable", 1_002));
    expect(tracker.isFaulted("climate.bedroom_ac")).toBe(true);
    expect(tracker.mayHeat("climate.bedroom_ac")).toBe(false);
  });

  test("an unchanged report timestamp does not extend freshness", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options(), now);
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 1_001));
    now.value = 1_002;
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "22.0", 1_001));
    // The cached re-read is ignored: still eligible from the earlier value.
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(false);
    expect(tracker.isFresh("climate.living_room_ac")).toBe(true);
  });

  test("a silent sensor gets one probe retry, then becomes a fault", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options(), now);
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 1_001));
    now.value = 1_001 + 30 * 60 * 1000;
    tracker.markStale();
    // Inconclusive expiry: a bounded freshness probe is armed first.
    expect(tracker.isFaulted("climate.living_room_ac")).toBe(false);
    now.value += 60_000;
    tracker.markStale();
    expect(tracker.isFaulted("climate.living_room_ac")).toBe(true);
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(false);
  });

  test("a stale newer ingest reading never releases the warm latch", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options(), now);
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "22.0", 1_001));
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(true);

    now.value = 1_002 + 30 * 60 * 1000 + 1;
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 1_002));
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(true);
    expect(tracker.isFaulted("climate.living_room_ac")).toBe(true);
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(false);
  });

  test("repeated invalid readings and reason changes keep one fault episode", () => {
    const now = { value: 1_000 };
    const notifier = new RecordingNotifier();
    const tracker = new RoomLimits({
      hvacOptions: options(),
      logger: new LoggerService("test.room-limits"),
      notifier,
      now: () => now.value,
    });
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 1_001));
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "unavailable", 1_002));
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "unknown", 1_003));
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "nan", 1_004));
    tracker.processNotifications(1_000);
    expect(notifier.messages).toHaveLength(0);

    // Still the same episode after an hour: exactly one onset alert.
    now.value = 1_000 + 3_600_000;
    tracker.processNotifications();
    expect(notifier.messages).toHaveLength(1);
    expect(tracker.isFaulted("climate.living_room_ac")).toBe(true);
  });
});

describe("RoomLimits - cooldown only after delivered off", () => {
  test("requesting or failing an off does not start the cooldown", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options(), now);
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "22.0", 1_001));

    tracker.noteStopRequested("climate.living_room_ac");
    expect(tracker.cooldownUntil("climate.living_room_ac")).toBeUndefined();
    expect(tracker.isPendingOff("climate.living_room_ac")).toBe(true);

    tracker.noteOffFailed("climate.living_room_ac");
    expect(tracker.cooldownUntil("climate.living_room_ac")).toBeUndefined();
    expect(tracker.isPendingOff("climate.living_room_ac")).toBe(true);
    // Failed stop stays pending/retryable and schedules a bounded retry; it is
    // not re-attempted before that deadline.
    expect(tracker.wantsStop("climate.living_room_ac")).toBe(false);
    expect(tracker.nextWakeAt()).toBe(now.value + 60_000);

    now.value += 60_000;
    expect(tracker.wantsStop("climate.living_room_ac")).toBe(true);
    tracker.noteOffDelivered("climate.living_room_ac");
    expect(tracker.cooldownUntil("climate.living_room_ac")).toBe(now.value + 600_000);
    expect(tracker.isPendingOff("climate.living_room_ac")).toBe(false);
    expect(tracker.wantsStop("climate.living_room_ac")).toBe(false);
  });

  test("a released room cannot heat before the cooldown expires; expiry permits it", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options(), now);
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "22.0", 1_001));
    tracker.noteOffDelivered("climate.living_room_ac");
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.6", 1_002));

    expect(tracker.mayHeat("climate.living_room_ac")).toBe(false);
    now.value += 600_000;
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(true);
  });

  test("global intent does not erase a failed pending stop; delivered cool is not off", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options(), now);
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "22.0", 1_001));
    tracker.noteStopRequested("climate.living_room_ac");
    tracker.noteOffFailed("climate.living_room_ac");
    expect(tracker.isPendingOff("climate.living_room_ac")).toBe(true);

    tracker.noteGlobalOff();
    expect(tracker.isPendingOff("climate.living_room_ac")).toBe(true);
    expect(tracker.summary()["climate.living_room_ac"].lastDelivered).not.toBe("off");

    tracker.noteExternalCool("climate.living_room_ac");
    expect(tracker.summary()["climate.living_room_ac"].lastDelivered).toBe("cool");
    expect(tracker.isPendingOff("climate.living_room_ac")).toBe(true);

    tracker.noteExternalOff("climate.living_room_ac");
    expect(tracker.isPendingOff("climate.living_room_ac")).toBe(false);
    expect(tracker.summary()["climate.living_room_ac"].lastDelivered).toBe("off");
    expect(tracker.cooldownUntil("climate.living_room_ac")).toBeUndefined();
  });
});

describe("RoomLimits - self-off observation", () => {
  const ENTITY = "climate.living_room_ac";

  const seedDeliveredHeat = (tracker: RoomLimits, now: { value: number }) => {
    tracker.ingest(
      reading(ENTITY, SENSOR_LIVING, "20.0", now.value + 1),
    );
    tracker.noteHeatDelivered(ENTITY);
  };

  test("an off observed while HAG expected heat is a self-off with minimum-off", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options(), now);
    seedDeliveredHeat(tracker, now);

    expect(tracker.noteObservedMode(ENTITY, "off", 2_000)).toBe("self-off");

    expect(tracker.wasSelfStopped(ENTITY)).toBe(true);
    expect(tracker.summary()[ENTITY].lastDelivered).toBeUndefined();
    expect(tracker.cooldownUntil(ENTITY)).toBe(2_000 + 600_000);
    expect(tracker.wantsHeat(ENTITY, 2_000)).toBe(false);
    expect(tracker.wantsHeat(ENTITY, 2_000 + 600_000)).toBe(true);
  });

  test("HAG's own pending room-limit stop is not a self-off", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options(), now);
    seedDeliveredHeat(tracker, now);

    tracker.noteStopRequested(ENTITY);
    expect(tracker.noteObservedMode(ENTITY, "off", 2_000)).toBe("none");

    expect(tracker.wasSelfStopped(ENTITY)).toBe(false);
    expect(tracker.cooldownUntil(ENTITY)).toBeUndefined();
    expect(tracker.summary()[ENTITY].lastDelivered).toBe("heat");
  });

  test("a global/defrost stop intent is not a self-off", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options(), now);
    seedDeliveredHeat(tracker, now);

    tracker.noteGlobalOff();
    expect(tracker.noteObservedMode(ENTITY, "off", 2_000)).toBe("none");

    expect(tracker.wasSelfStopped(ENTITY)).toBe(false);
    expect(tracker.cooldownUntil(ENTITY)).toBeUndefined();
    expect(tracker.summary()[ENTITY].lastDelivered).toBe("heat");
  });

  test("an external exclusion stop request blocks self-off classification", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options(), now);
    seedDeliveredHeat(tracker, now);

    tracker.noteExternalOffRequested(ENTITY);
    expect(tracker.noteObservedMode(ENTITY, "off", 2_000)).toBe("none");

    expect(tracker.wasSelfStopped(ENTITY)).toBe(false);
    expect(tracker.cooldownUntil(ENTITY)).toBeUndefined();
    expect(tracker.summary()[ENTITY].lastDelivered).toBe("heat");
  });

  test("unavailable/unknown observations are ignored", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options(), now);
    seedDeliveredHeat(tracker, now);

    tracker.noteObservedMode(ENTITY, "unavailable", 2_000);
    tracker.noteObservedMode(ENTITY, "unknown", 2_100);

    expect(tracker.wasSelfStopped(ENTITY)).toBe(false);
    expect(tracker.cooldownUntil(ENTITY)).toBeUndefined();
    expect(tracker.summary()[ENTITY].lastDelivered).toBe("heat");
  });

  test("an observed heat/cool clears the self-off flag and releases its cooldown", () => {
    for (const observed of ["heat", "cool"]) {
      const now = { value: 1_000 };
      const tracker = makeTracker(options(), now);
      seedDeliveredHeat(tracker, now);
      tracker.noteObservedMode(ENTITY, "off", 2_000);

      expect(tracker.noteObservedMode(ENTITY, observed, 2_100)).toBe(
        observed === "heat" ? "resumed" : "none",
      );

      expect(tracker.wasSelfStopped(ENTITY)).toBe(false);
      expect(tracker.cooldownUntil(ENTITY)).toBeUndefined();
      if (observed === "heat") {
        expect(tracker.summary()[ENTITY].lastDelivered).toBe("heat");
      } else {
        expect(tracker.summary()[ENTITY].lastDelivered).toBeUndefined();
      }
    }
  });

  test("an observed heat without a preceding self-off is not reported as resumed", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options(), now);
    tracker.ingest(reading(ENTITY, SENSOR_LIVING, "20.0", 1_001));
    expect(tracker.noteObservedMode(ENTITY, "heat", 2_000)).toBe("none");
  });

  test("a superseded heat delivery keeps the newer off intent", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options(), now);
    seedDeliveredHeat(tracker, now);
    tracker.noteGlobalOff();

    tracker.noteHeatDelivered(ENTITY, { superseded: true });
    expect(tracker.summary()[ENTITY].lastDelivered).toBe("heat");

    // The live off racing the newer global off is still not a self-off.
    expect(tracker.noteObservedMode(ENTITY, "off", 2_000)).toBe("none");
    expect(tracker.wasSelfStopped(ENTITY)).toBe(false);
  });

  test("a superseded heat mode delivery keeps the newer off intent", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options(), now);
    seedDeliveredHeat(tracker, now);
    tracker.noteGlobalOff();

    tracker.noteHeatModeDelivered(ENTITY, { superseded: true });
    expect(tracker.summary()[ENTITY].lastDelivered).toBeUndefined();
    expect(tracker.noteObservedMode(ENTITY, "off", 2_000)).toBe("none");
  });

  test("every HAG delivery clears the self-off flag", () => {
    const deliveries: Array<[string, (tracker: RoomLimits) => void]> = [
      ["noteHeatDelivered", (t) => t.noteHeatDelivered(ENTITY)],
      ["noteHeatModeDelivered", (t) => t.noteHeatModeDelivered(ENTITY)],
      ["noteOffDelivered", (t) => t.noteOffDelivered(ENTITY, 3_000)],
      ["noteExternalOff", (t) => t.noteExternalOff(ENTITY)],
      ["noteExternalCool", (t) => t.noteExternalCool(ENTITY)],
    ];
    for (const [, deliver] of deliveries) {
      const now = { value: 1_000 };
      const tracker = makeTracker(options(), now);
      seedDeliveredHeat(tracker, now);
      tracker.noteObservedMode(ENTITY, "off", 2_000);
      expect(tracker.wasSelfStopped(ENTITY)).toBe(true);

      deliver(tracker);
      expect(tracker.wasSelfStopped(ENTITY)).toBe(false);
    }
  });

  test("noteHeatModeDelivered makes the room stoppable but keeps the rejoin right", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options(), now);
    tracker.ingest(reading(ENTITY, SENSOR_LIVING, "20.0", 1_001));
    // Earlier delivered room-limit stop, then a restart whose settings failed.
    now.value = 1_500;
    tracker.noteStopRequested(ENTITY);
    tracker.noteOffDelivered(ENTITY, 1_500);
    expect(tracker.wasRoomLimitStopped(ENTITY)).toBe(true);

    tracker.noteHeatModeDelivered(ENTITY);

    expect(tracker.summary()[ENTITY].lastDelivered).toBeUndefined();
    expect(tracker.wasRoomLimitStopped(ENTITY)).toBe(true);
    expect(tracker.wasSelfStopped(ENTITY)).toBe(false);

    // A warm reading now wants an explicit stop (lastDelivered is not "off").
    now.value = 1_600;
    tracker.ingest(reading(ENTITY, SENSOR_LIVING, "22.0", 1_600));
    expect(tracker.wantsStop(ENTITY, 1_600)).toBe(true);
  });
});

describe("RoomLimits - continuous below-resume stability", () => {
  const status = (tracker: RoomLimits) =>
    tracker.status().rooms.find(
      (room) => room.entityId === "climate.living_room_ac",
    );

  test("an unlatched room between resume and stop cannot start automatic heat", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(
      options({ resumeStabilitySeconds: 600 }),
      now,
    );
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "21.0", 1_001));
    // Ongoing-heat gating would allow this value, but it is not an off->heat
    // start: no at/below-resume dwell exists.
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(true);
    expect(tracker.mayStartAutomaticHeat("climate.living_room_ac")).toBe(false);
    expect(tracker.wantsHeat("climate.living_room_ac")).toBe(false);

    now.value = 2_000;
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.5", 2_001));
    expect(tracker.wantsHeat("climate.living_room_ac")).toBe(false);
    now.value = 601_999;
    expect(tracker.wantsHeat("climate.living_room_ac")).toBe(false);
    now.value = 602_000;
    expect(tracker.wantsHeat("climate.living_room_ac")).toBe(true);
  });

  test("a room already running heat is not blocked by the start gate", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(
      options({ resumeStabilitySeconds: 600 }),
      now,
    );
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "21.0", 1_001));
    tracker.noteObservedMode("climate.living_room_ac", "heat");
    expect(tracker.mayStartAutomaticHeat("climate.living_room_ac")).toBe(false);
    expect(tracker.wantsHeat("climate.living_room_ac")).toBe(true);
  });

  test("cached valid recovery after a change_only fault starts a new dwell", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(
      options({ resumeStabilitySeconds: 600, reportingMode: "change_only" }),
      now,
    );
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "22.0", 1_001));
    now.value = 2_000;
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 2_001));
    tracker.ingest(
      reading("climate.living_room_ac", SENSOR_LIVING, "unavailable", 2_002),
    );
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(true);
    expect(status(tracker)?.resumeStableSince).toBeUndefined();

    now.value = 3_000;
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 2_001));
    expect(status(tracker)?.resumeStableSince).toBe(new Date(3_000).toISOString());
    tracker.refreshRelease(602_999);
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(true);
    tracker.refreshRelease(603_000);
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(false);
  });

  test("a completed startup snapshot below resume seeds the dwell anchor", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(
      options({ resumeStabilitySeconds: 600, reportingMode: "change_only" }),
      now,
    );
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 1_001));
    expect(status(tracker)?.resumeStableSince).toBe(new Date(1_000).toISOString());

    // A real warm observation clears it; the startup anchor cannot survive.
    now.value = 2_000;
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "22.0", 2_001));
    expect(status(tracker)?.resumeStableSince).toBeUndefined();
  });

  test("warm stop is immediate; release waits for a continuous below-resume dwell", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(
      options({ resumeStabilitySeconds: 600 }),
      now,
    );

    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "22.0", 1_001));
    // The warm stop itself never waits for stability.
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(true);
    expect(tracker.wantsStop("climate.living_room_ac")).toBe(true);

    now.value = 2_000;
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 2_001));
    // A single real sub-threshold observation starts, but does not finish,
    // the dwell.
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(true);
    expect(status(tracker)?.resumeStableSince).toBe(new Date(2_000).toISOString());

    tracker.refreshRelease(601_999);
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(true);

    tracker.refreshRelease(602_000);
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(false);
  });

  test("an above-resume reading resets the dwell", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(
      options({ resumeStabilitySeconds: 600 }),
      now,
    );
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "22.0", 1_001));

    now.value = 2_000;
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 2_001));
    now.value = 3_000;
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "21.0", 3_001));
    expect(status(tracker)?.resumeStableSince).toBeUndefined();

    now.value = 4_000;
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.5", 4_001));
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(true);
    tracker.refreshRelease(604_000);
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(false);
  });

  test("a cached same-timestamp read cannot start the dwell or fabricate a sample", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(
      options({ resumeStabilitySeconds: 600, reportingMode: "change_only" }),
      now,
    );
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "22.0", 1_001));
    now.value = 2_000;
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 1_001));

    expect(tracker.isInhibited("climate.living_room_ac")).toBe(true);
    expect(status(tracker)?.resumeStableSince).toBeUndefined();

    now.value = 3_000;
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 3_001));
    expect(status(tracker)?.resumeStableSince).toBe(new Date(3_000).toISOString());
  });

  test("the dwell may elapse on an unchanged but still-usable measurement", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(
      options({ resumeStabilitySeconds: 600, reportingMode: "change_only" }),
      now,
    );
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "22.0", 1_001));
    now.value = 2_000;
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 2_001));

    // No new sensor report: the timer alone may complete the dwell because the
    // persisted change_only reading is still available and valid.
    tracker.refreshRelease(602_000);
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(false);
  });

  test("release time is the later of cooldown expiry and the stability deadline", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(
      options({ resumeStabilitySeconds: 600 }),
      now,
    );
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "22.0", 1_001));
    tracker.noteOffDelivered("climate.living_room_ac", 1_001);

    now.value = 500_000;
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 500_001));
    // Cooldown ended at 601_001; the dwell ends at 1_100_000, so the max wins.
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(true);
    tracker.refreshRelease(1_099_999);
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(true);
    tracker.refreshRelease(1_100_000);
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(false);
    now.value = 1_100_000;
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(true);
  });

  test("fault/disconnect reset the dwell; cached recovery starts a new local period", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(
      options({ resumeStabilitySeconds: 600, reportingMode: "change_only" }),
      now,
    );
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "22.0", 1_001));
    now.value = 2_000;
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 2_001));
    expect(status(tracker)?.resumeStableSince).toBeDefined();

    tracker.noteConnectionLost();
    expect(status(tracker)?.resumeStableSince).toBeUndefined();
    tracker.noteConnectionRestored();
    now.value = 3_000;
    // PH5: cached valid availability recovery starts a NEW local period from
    // the retained value; it does not revive the old half-elapsed dwell and it
    // does not fabricate a new measurement timestamp.
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 2_001));
    expect(status(tracker)?.resumeStableSince).toBe(new Date(3_000).toISOString());
    tracker.refreshRelease(602_999);
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(true);
    tracker.refreshRelease(603_000);
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(false);
  });

  test("the dwell deadline wakes an unlatched pending start, never an expired or running one", () => {
    const now = { value: 0 };
    const tracker = makeTracker(
      options({
        resumeStabilitySeconds: 600,
        stopAtOrAbove: 21.8,
        resumeAtOrBelow: 21.2,
      }),
      now,
    );
    // Controller-owned probes: internal report-age deadlines stay out of the way.
    tracker.useControllerProbes();

    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "21.5", 0));
    tracker.initializeIfNeeded({ "climate.living_room_ac": "off" }, now.value);
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(false);
    // Startup minimum-off only.
    expect(tracker.nextWakeAt()).toBe(600_000);

    now.value = 300_000;
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "21.0", 300_000));
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(false);
    expect(tracker.mayStartAutomaticHeat("climate.living_room_ac")).toBe(false);
    // Cooldown still comes first.
    expect(tracker.nextWakeAt()).toBe(600_000);

    now.value = 600_000;
    expect(tracker.mayStartAutomaticHeat("climate.living_room_ac")).toBe(false);
    // THE regression: the dwell of an unlatched candidate must arm a wake.
    expect(tracker.nextWakeAt()).toBe(900_000);

    now.value = 900_000;
    expect(tracker.mayStartAutomaticHeat("climate.living_room_ac")).toBe(true);
    // Eligible now: the expired deadline is not re-armed (no busy loop).
    expect(tracker.nextWakeAt()).toBeUndefined();

    // Already running heat: no start deadline is armed either.
    now.value = 0;
    const running = makeTracker(
      options({
        resumeStabilitySeconds: 600,
        stopAtOrAbove: 21.8,
        resumeAtOrBelow: 21.2,
      }),
      now,
    );
    running.useControllerProbes();
    running.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "21.0", 0));
    running.noteObservedMode("climate.living_room_ac", "heat");
    now.value = 300_000;
    expect(running.nextWakeAt()).toBeUndefined();
  });
});

describe("RoomLimits - startup window", () => {
  test("initialization starts a conservative minimum-off window once for off rooms", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options(), now);
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 1_001));
    tracker.initializeIfNeeded({}, 1_100);

    expect(tracker.mayHeat("climate.living_room_ac")).toBe(false);
    // Idempotent: a reconnect/second snapshot does not reset the window.
    now.value = 1_200;
    tracker.initializeIfNeeded({}, 1_200);
    expect(tracker.cooldownUntil("climate.living_room_ac")).toBe(1_100 + 600_000);

    now.value = 1_100 + 600_000;
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(true);
  });

  test("a unit observed running is exempt and releases the startup window", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options(), now);
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 1_001));
    tracker.initializeIfNeeded({ "climate.living_room_ac": "heat" }, 1_100);
    expect(tracker.cooldownUntil("climate.living_room_ac")).toBeUndefined();

    // A later reconnect observation also releases a startup-only window.
    const second = makeTracker(options(), now);
    second.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 1_001));
    second.initializeIfNeeded({}, 1_100);
    expect(second.mayHeat("climate.living_room_ac")).toBe(false);
    second.noteObservedMode("climate.living_room_ac", "heat");
    expect(second.mayHeat("climate.living_room_ac")).toBe(true);
  });
});

describe("RoomLimits - one-shot freshness/recovery probes", () => {
  const probeTracker = (
    now: { value: number },
    notifier = new RecordingNotifier(),
  ) =>
    new RoomLimits({
      hvacOptions: options(),
      logger: new LoggerService("test.room-limits-probe"),
      notifier,
      notificationGraceMs: 0,
      now: () => now.value,
    });

  test("advanced lastReported with an unchanged value keeps the room fresh", () => {
    const now = { value: 1_000 };
    const tracker = probeTracker(now);
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 1_001));

    now.value = 1_001 + 30 * 60 * 1000;
    const outcome = tracker.noteProbeResult(SENSOR_LIVING, {
      ok: true,
      rawState: "20.0",
      reportedAt: now.value,
    });
    expect(outcome.fresh).toBe(true);
    expect(tracker.isFresh("climate.living_room_ac")).toBe(true);
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(true);
  });

  test("state_reported-only recovery clears the fault and emits one recovery", () => {
    const now = { value: 1_000 };
    const notifier = new RecordingNotifier();
    const tracker = probeTracker(now, notifier);
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 1_001));
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "unavailable", 1_002));
    tracker.processNotifications();
    expect(tracker.isFaulted("climate.living_room_ac")).toBe(true);
    expect(notifier.messages).toHaveLength(1);

    const outcome = tracker.noteProbeResult(SENSOR_LIVING, {
      ok: true,
      rawState: "20.0",
      reportedAt: 1_003,
    });
    expect(outcome.recovered).toBe(true);
    expect(tracker.isFaulted("climate.living_room_ac")).toBe(false);
    expect(notifier.messages).toHaveLength(2);
    expect(notifier.messages[1]).toContain("recovered");

    // Exactly one recovery: a second probe with the same timestamp is a cached
    // re-read and cannot announce the episode again.
    tracker.noteProbeResult(SENSOR_LIVING, {
      ok: true,
      rawState: "20.0",
      reportedAt: 1_003,
    });
    expect(notifier.messages).toHaveLength(2);
  });

  test("same report timestamp or a failed read stays faulted", () => {
    const now = { value: 1_000 };
    const tracker = probeTracker(now);
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 1_001));
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "unavailable", 1_002));
    expect(tracker.isFaulted("climate.living_room_ac")).toBe(true);

    tracker.noteProbeResult(SENSOR_LIVING, {
      ok: true,
      rawState: "20.0",
      reportedAt: 1_002,
    });
    expect(tracker.isFaulted("climate.living_room_ac")).toBe(true);

    tracker.noteProbeResult(SENSOR_LIVING, { ok: false });
    expect(tracker.isFaulted("climate.living_room_ac")).toBe(true);
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(false);
  });

  test("a valid but stale newer timestamp cannot clear the fault or release the latch", () => {
    const now = { value: 1_000 };
    const notifier = new RecordingNotifier();
    const tracker = probeTracker(now, notifier);
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "22.0", 1_001));
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(true);
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "unavailable", 1_002));
    tracker.processNotifications();
    expect(tracker.isFaulted("climate.living_room_ac")).toBe(true);

    now.value = 1_003 + 30 * 60 * 1000 + 1;
    const outcome = tracker.noteProbeResult(SENSOR_LIVING, {
      ok: true,
      rawState: "20.0", // a release value, but the report is too old
      reportedAt: 1_003,
    });
    expect(outcome.fresh).toBe(false);
    expect(outcome.recovered).toBe(false);
    expect(tracker.isFaulted("climate.living_room_ac")).toBe(true);
    // The warm latch is preserved: stale newer data never releases it.
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(true);
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(false);
    expect(notifier.messages.some((message) => message.includes("recovered"))).toBe(false);
  });

  test("a failed probe is inconclusive once, then the next failure faults", () => {
    const now = { value: 1_000 };
    const tracker = probeTracker(now);
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 1_001));
    now.value = 1_001 + 30 * 60 * 1000;

    tracker.noteProbeResult(SENSOR_LIVING, { ok: false });
    expect(tracker.isFaulted("climate.living_room_ac")).toBe(false);

    now.value += 60_000;
    tracker.noteProbeResult(SENSOR_LIVING, { ok: false });
    expect(tracker.isFaulted("climate.living_room_ac")).toBe(true);
  });

  test("shared sensor ids are probed once", () => {
    const now = { value: 1_000 };
    const tracker = new RoomLimits({
      hvacOptions: options(),
      logger: new LoggerService("test.room-limits-probe"),
      now: () => now.value,
      definitions: [
        { entityId: "climate.a", sensorId: SENSOR_LIVING },
        { entityId: "climate.b", sensorId: SENSOR_LIVING },
      ],
    });
    tracker.ingest([
      { entityId: "climate.a", sensorId: SENSOR_LIVING, rawState: "20.0", reportedAt: 1_001, hasReading: true },
      { entityId: "climate.b", sensorId: SENSOR_LIVING, rawState: "20.0", reportedAt: 1_001, hasReading: true },
    ]);
    now.value = 1_001 + 30 * 60 * 1000;
    expect(tracker.dueProbeSensors()).toEqual([SENSOR_LIVING]);
  });
});

describe("RoomLimits - change-only reporting mode", () => {
  const TIMEOUT = 30 * 60 * 1000;

  const roomStatus = (tracker: RoomLimits) =>
    tracker.status().rooms.find(
      (room) => room.entityId === "climate.living_room_ac",
    );

  test("accepts an old persisted numeric reading and reports truthful age", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options({ reportingMode: "change_only" }), now);

    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "21.0", 1_001));
    now.value = 1_001 + 10 * 60 * 60 * 1000;

    expect(tracker.mayHeat("climate.living_room_ac")).toBe(true);
    expect(tracker.isFresh("climate.living_room_ac")).toBe(false);
    const status = roomStatus(tracker);
    expect(status?.reportingMode).toBe("change_only");
    expect(status?.health).toBe("ok");
    expect(status?.usable).toBe(true);
    expect(status?.fresh).toBe(false);
    expect(status?.ageMs).toBe(10 * 60 * 60 * 1000);
  });

  test("a cached older report cannot update the latch or value", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options({ reportingMode: "change_only" }), now);
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "21.0", 1_001));

    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "23.0", 1_001));

    const status = roomStatus(tracker);
    expect(status?.calibratedTemp).toBe(21);
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(false);
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(true);
  });

  test("read failure blocks starts until a cached valid read restores availability", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options({ reportingMode: "change_only" }), now);
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "21.0", 1_001));

    tracker.ingest([
      {
        entityId: "climate.living_room_ac",
        sensorId: SENSOR_LIVING,
        hasReading: false,
      },
    ]);
    expect(tracker.isFaulted("climate.living_room_ac")).toBe(true);
    expect(roomStatus(tracker)?.health).toBe("read_failed");
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(false);

    now.value = 1_002;
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "21.0", 1_001));

    expect(tracker.isFaulted("climate.living_room_ac")).toBe(false);
    expect(roomStatus(tracker)?.health).toBe("ok");
    expect(roomStatus(tracker)?.calibratedTemp).toBe(21);
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(true);
  });

  test("unknown/unavailable blocks starts and never releases the warm latch", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options({ reportingMode: "change_only" }), now);
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "22.0", 1_001));
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(true);
    expect(tracker.wantsStop("climate.living_room_ac")).toBe(true);

    tracker.ingest(
      reading("climate.living_room_ac", SENSOR_LIVING, "unavailable", 1_002),
    );
    expect(roomStatus(tracker)?.health).toBe("unavailable");
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(false);
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(true);

    now.value = 1_003;
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 1_003));
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(false);
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(true);
  });

  test("connection loss blocks starts and latch release until a successful read", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options({ reportingMode: "change_only" }), now);
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 1_001));

    tracker.noteConnectionLost();
    expect(roomStatus(tracker)?.health).toBe("disconnected");
    expect(roomStatus(tracker)?.usable).toBe(false);
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(false);
    expect(tracker.isAtOrBelowResume("climate.living_room_ac")).toBe(false);
    // Measurement age stays truthful; the outage does not rewrite it.
    expect(roomStatus(tracker)?.reportedAt).toBe(
      new Date(1_001).toISOString(),
    );

    tracker.noteConnectionRestored();
    expect(roomStatus(tracker)?.health).toBe("unknown");
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(false);

    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "20.0", 1_001));
    expect(roomStatus(tracker)?.health).toBe("ok");
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(true);
  });

  test("cached probe establishes availability only and keeps probe cadence", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options({ reportingMode: "change_only" }), now);
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "21.0", 1_001));

    now.value = 1_001 + TIMEOUT;
    const outcome = tracker.noteProbeResult(SENSOR_LIVING, {
      ok: true,
      rawState: "23.0",
      reportedAt: 1_001,
    });

    expect(outcome.fresh).toBe(false);
    expect(roomStatus(tracker)?.calibratedTemp).toBe(21);
    expect(tracker.isInhibited("climate.living_room_ac")).toBe(false);
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(true);
    expect(tracker.nextProbeAt()).toBe(now.value + TIMEOUT);
  });

  test("a failed probe blocks starts; a cached success restores availability", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options({ reportingMode: "change_only" }), now);
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "21.0", 1_001));

    now.value = 1_001 + TIMEOUT;
    tracker.noteProbeResult(SENSOR_LIVING, { ok: false });
    expect(roomStatus(tracker)?.health).toBe("read_failed");
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(false);

    now.value += 60_000;
    const outcome = tracker.noteProbeResult(SENSOR_LIVING, {
      ok: true,
      rawState: "21.0",
      reportedAt: 1_001,
    });
    expect(outcome.fresh).toBe(false);
    expect(roomStatus(tracker)?.health).toBe("ok");
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(true);
  });

  test("an unavailable reading recovers when a same-timestamp valid read follows", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options({ reportingMode: "change_only" }), now);
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "21.0", 1_001));

    now.value = 1_500;
    tracker.ingest(
      reading("climate.living_room_ac", SENSOR_LIVING, "unavailable", 1_500),
    );
    expect(roomStatus(tracker)?.fault).toBe("invalid");
    expect(roomStatus(tracker)?.health).toBe("unavailable");
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(false);

    now.value = 1_600;
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "21.0", 1_500));

    // Availability recovered from the cached valid read; the measurement
    // itself (timestamp and value) is untouched.
    expect(roomStatus(tracker)?.fault).toBeUndefined();
    expect(roomStatus(tracker)?.health).toBe("ok");
    expect(roomStatus(tracker)?.calibratedTemp).toBe(21);
    expect(roomStatus(tracker)?.reportedAt).toBe(
      new Date(1_001).toISOString(),
    );
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(true);
  });

  test("two failed change_only probes fault as no-reading; a cached valid read recovers", () => {
    const now = { value: 1_000 };
    const notifier = new RecordingNotifier();
    const tracker = new RoomLimits({
      hvacOptions: options({ reportingMode: "change_only" }),
      logger: new LoggerService("test.room-limits"),
      notifier,
      notificationGraceMs: 0,
      now: () => now.value,
    });
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "21.0", 1_001));

    now.value = 1_001 + TIMEOUT;
    tracker.noteProbeResult(SENSOR_LIVING, { ok: false });
    expect(tracker.isFaulted("climate.living_room_ac")).toBe(false);

    now.value += 60_000;
    tracker.noteProbeResult(SENSOR_LIVING, { ok: false });
    expect(tracker.isFaulted("climate.living_room_ac")).toBe(true);
    // A read failure is classified as no-reading for change-only reporting.
    expect(roomStatus(tracker)?.fault).toBe("no-reading");
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(false);

    // Notification wording must not promise that a "fresh reading" is required.
    tracker.processNotifications();
    expect(notifier.messages).toHaveLength(1);
    expect(notifier.messages[0]).toContain("a valid reading is available again");
    expect(notifier.messages[0]).not.toContain("fresh reading");

    now.value += 60_000;
    const outcome = tracker.noteProbeResult(SENSOR_LIVING, {
      ok: true,
      rawState: "21.0",
      reportedAt: 1_001,
    });
    expect(outcome.fresh).toBe(false);
    expect(roomStatus(tracker)?.fault).toBeUndefined();
    expect(roomStatus(tracker)?.health).toBe("ok");
    expect(roomStatus(tracker)?.calibratedTemp).toBe(21);
    expect(roomStatus(tracker)?.reportedAt).toBe(
      new Date(1_001).toISOString(),
    );
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(true);
  });

  test("omitted reportingMode keeps heartbeat age semantics", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options(), now);
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "21.0", 1_001));
    now.value = 1_001 + TIMEOUT + 1;

    expect(roomStatus(tracker)?.reportingMode).toBe("heartbeat");
    expect(roomStatus(tracker)?.fresh).toBe(false);
    expect(roomStatus(tracker)?.usable).toBe(false);
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(false);
  });

  test("heartbeat keeps a single failed probe inconclusive", () => {
    const now = { value: 1_000 };
    const tracker = makeTracker(options(), now);
    tracker.ingest(reading("climate.living_room_ac", SENSOR_LIVING, "21.0", 1_001));

    now.value = 1_001 + TIMEOUT;
    tracker.noteProbeResult(SENSOR_LIVING, { ok: false });

    expect(tracker.isFaulted("climate.living_room_ac")).toBe(false);
    expect(tracker.mayHeat("climate.living_room_ac")).toBe(true);
  });
});

describe("RoomLimits - sensorStalenessMs (idle change_only sensor)", () => {
  const withStale = (minutes: number): HvacOptions => {
    const o = options({ reportingMode: "change_only" });
    (o as { sensorStalenessMs?: number }).sensorStalenessMs = minutes * 60_000;
    return o;
  };
  const BED = "climate.bedroom_ac";

  test("0: an unchanged but available warm reading keeps blocking, an unavailable one never starts heat", () => {
    const now = { value: 1_000_000 };
    const t = makeTracker(withStale(0), now);
    t.ingest(reading(BED, SENSOR_BEDROOM, "22", now.value));
    now.value += 6 * 3600_000;
    expect(t.mayHeat(BED)).toBe(false);
    expect(t.wantsHeat(BED)).toBe(false);
    t.ingest(reading(BED, SENSOR_BEDROOM, "unavailable", now.value));
    now.value += 3600_000;
    expect(t.mayHeat(BED)).toBe(false);
    // A real cooler reading releases the room after the stability window.
    t.ingest(reading(BED, SENSOR_BEDROOM, "20", now.value));
    now.value += 601_000;
    t.refreshRelease(now.value);
    expect(t.wantsHeat(BED)).toBe(true);
  });

  test("expired idle reading no longer blocks start, but only after the timeout and the minimum-off", () => {
    const now = { value: 1_000_000 };
    const t = makeTracker(withStale(60), now);
    t.ingest(reading(BED, SENSOR_BEDROOM, "22", now.value));
    now.value += 59 * 60_000;
    expect(t.mayHeat(BED)).toBe(false);
    now.value += 2 * 60_000;
    expect(t.mayHeat(BED)).toBe(true);
    expect(t.wantsHeat(BED)).toBe(true);
    expect(t.isWarm(BED)).toBe(false);
    expect(t.wantsStop(BED)).toBe(false);
  });

  test("minimum-off cooldown still applies to an expired reading", () => {
    const now = { value: 1_000_000 };
    const t = makeTracker(withStale(5), now);
    t.ingest(reading(BED, SENSOR_BEDROOM, "22", now.value));
    t.noteOffDelivered(BED, now.value + 4 * 60_000);
    now.value += 6 * 60_000; // expired, but cooldown (600 s) runs to +14 min
    expect(t.mayHeat(BED)).toBe(false);
    now.value += 9 * 60_000;
    expect(t.mayHeat(BED)).toBe(true);
  });

  test("a running unit keeps its reading authoritative; a fresh warm report re-latches", () => {
    const now = { value: 1_000_000 };
    const t = makeTracker(withStale(60), now);
    t.ingest(reading(BED, SENSOR_BEDROOM, "22", now.value));
    now.value += 2 * 3600_000;
    expect(t.mayHeat(BED)).toBe(true);
    t.noteHeatDelivered(BED);
    expect(t.mayHeat(BED)).toBe(false); // running: stale warm reading is authoritative again
    t.ingest(reading(BED, SENSOR_BEDROOM, "22", now.value + 1));
    expect(t.isInhibited(BED)).toBe(true);
    expect(t.wantsStop(BED)).toBe(true);
  });

  test("nextWakeAt schedules the expiry for an idle room", () => {
    const now = { value: 1_000_000 };
    const t = makeTracker(withStale(60), now);
    t.ingest(reading(BED, SENSOR_BEDROOM, "22", now.value));
    const wake = t.nextWakeAt(now.value);
    expect(wake).toBeLessThanOrEqual(now.value + 60 * 60_000);
  });
});
