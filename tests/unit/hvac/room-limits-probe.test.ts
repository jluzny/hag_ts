/**
 * Controller-owned room freshness/recovery probe regressions.
 *
 * The probe is a bounded one-shot read (never a control poll): it accepts only
 * an advancing HA report timestamp, can recover a state_reported-only sensor,
 * deduplicates shared sensor ids, and ignores/cancels late superseded reads.
 */

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { HvacOptions } from "../../../src/config/config.ts";
import { LoggerService } from "../../../src/core/logging.ts";
import { HVACController } from "../../../src/hvac/controller.ts";
import { RoomLimits, type RoomReadingSnapshot } from "../../../src/hvac/room-limits.ts";
import { Harness, RecordingNotifier } from "./harness.ts";

const SENSOR = "sensor.room_temperature";
const LIVING = "climate.living_room_ac";
const BEDROOM = "climate.bedroom_ac";
const BASE = new Date(2026, 0, 15, 10, 0, 0);

const options = (): HvacOptions =>
  ({
    tempSensor: "sensor.hall_temperature",
    outdoorSensor: "sensor.outdoor_temperature",
    systemMode: "auto",
    hvacEntities: [
      {
        entityId: LIVING,
        enabled: true,
        defrost: false,
        heatingTemperatureSensor: SENSOR,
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
        enabled: true,
        stopAtOrAbove: 21.3,
        resumeAtOrBelow: 20.7,
        minimumOffSeconds: 600,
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
    evaluationCacheMs: 0,
  }) as HvacOptions;

const makeProbeFixture = (
  getState: (entityId: string, signal?: AbortSignal) => Promise<unknown>,
  definitions = [{ entityId: LIVING, sensorId: SENSOR }],
  deps: { notifier?: RecordingNotifier; notificationGraceMs?: number } = {},
) => {
  const opts = options();
  const tracker = new RoomLimits({
    hvacOptions: opts,
    logger: new LoggerService("test.room-probe"),
    definitions,
    notifier: deps.notifier,
    notificationGraceMs: deps.notificationGraceMs,
  });
  const sent: Array<Record<string, unknown>> = [];
  const stateMachine = {
    getRoomLimits: () => tracker,
    send: (event: Record<string, unknown>) => {
      sent.push(event);
      // Emulate the machine's room-event actions for the assertion under test:
      // publish the tracker status and process notification grace.
      if (event.type === "ROOM_READINGS") {
        tracker.ingest(event.readings as RoomReadingSnapshot[]);
        tracker.processNotifications(Date.now());
      }
    },
  };
  const controller = new HVACController(
    opts,
    {} as never,
    { getState } as never,
    stateMachine as never,
    {} as never,
    {} as never,
  );
  (controller as unknown as { abortController: AbortController }).abortController =
    new AbortController();
  return { controller, tracker, sent };
};

const runProbes = async (controller: HVACController): Promise<void> => {
  await (controller as unknown as { runRoomProbes: () => Promise<void> }).runRoomProbes();
};

const cleanup = (controller: HVACController): void => {
  (
    controller as unknown as { abortController?: AbortController }
  ).abortController?.abort();
  (
    controller as unknown as { clearRoomProbeTimer: () => void }
  ).clearRoomProbeTimer();
};

afterEach(() => {
  setSystemTime();
});

describe("Room freshness probe - freshness and recovery", () => {
  test("an unchanged value with an advanced lastReported is accepted as fresh", async () => {
    setSystemTime(BASE);
    
    const { controller, tracker, sent } = makeProbeFixture(async () => {
      const reported = new Date(Date.now());
      return {
        state: "20.0",
        lastReported: reported,
        lastUpdated: reported,
      };
    });
    // The last accepted report is one timeout old.
    tracker.ingest([
      {
        entityId: LIVING,
        sensorId: SENSOR,
        rawState: "20.0",
        reportedAt: Date.now() - 30 * 60 * 1000,
        hasReading: true,
      },
    ]);
    expect(tracker.isFaulted(LIVING)).toBe(false);
    expect(tracker.dueProbeSensors(Date.now())).toEqual([SENSOR]);

    await runProbes(controller);
    expect(tracker.isFaulted(LIVING)).toBe(false);
    expect(tracker.isFresh(LIVING)).toBe(true);
    expect(sent.some((event) => event.type === "ROOM_READINGS" && event.evaluate === true)).toBe(true);
    cleanup(controller);
  });

  test("a same-timestamp report cannot recover a faulted room", async () => {
    setSystemTime(BASE);
    const { controller, tracker, sent } = makeProbeFixture(async () => {
      const reported = new Date(BASE.getTime() - 60_000);
      return { state: "20.0", lastReported: reported, lastUpdated: reported };
    });
    tracker.ingest([
      {
        entityId: LIVING,
        sensorId: SENSOR,
        rawState: "unavailable",
        reportedAt: BASE.getTime() - 60_000,
        hasReading: true,
      },
    ]);
    expect(tracker.isFaulted(LIVING)).toBe(true);

    await runProbes(controller);
    expect(tracker.isFaulted(LIVING)).toBe(true);
    expect(sent.some((event) => event.type === "ROOM_READINGS" && event.evaluate === true)).toBe(false);
    cleanup(controller);
  });

  test("a state_reported-only recovery triggers exactly one evaluation", async () => {
    setSystemTime(BASE);
    const { controller, tracker, sent } = makeProbeFixture(async () => {
      const reported = new Date(Date.now());
      return { state: "20.0", lastReported: reported, lastUpdated: reported };
    });
    tracker.ingest([
      {
        entityId: LIVING,
        sensorId: SENSOR,
        rawState: "unavailable",
        reportedAt: BASE.getTime() - 60_000,
        hasReading: true,
      },
    ]);
    // First probe result advances the report and recovers the fault.
    await runProbes(controller);
    expect(tracker.isFaulted(LIVING)).toBe(false);
    expect(
      sent.filter(
        (event) => event.type === "ROOM_READINGS" && event.evaluate === true,
      ),
    ).toHaveLength(1);
    cleanup(controller);
  });

  test("shared sensor ids are read once per probe pass", async () => {
    setSystemTime(BASE);
    let reads = 0;
    const { controller, tracker } = makeProbeFixture(
      async () => {
        reads += 1;
        const reported = new Date(Date.now());
        return { state: "20.0", lastReported: reported, lastUpdated: reported };
      },
      [
        { entityId: LIVING, sensorId: SENSOR },
        { entityId: BEDROOM, sensorId: SENSOR },
      ],
    );
    tracker.ingest([
      {
        entityId: LIVING,
        sensorId: SENSOR,
        rawState: "20.0",
        reportedAt: Date.now() - 30 * 60 * 1000,
        hasReading: true,
      },
      {
        entityId: BEDROOM,
        sensorId: SENSOR,
        rawState: "20.0",
        reportedAt: Date.now() - 30 * 60 * 1000,
        hasReading: true,
      },
    ]);

    await runProbes(controller);
    expect(reads).toBe(1);
    cleanup(controller);
  });
});

describe("Room freshness probe - fault/grace publication without a sensor event", () => {
  test("a probe-entered fault publishes status and fires the grace onset alert", async () => {
    setSystemTime(BASE);
    const notifier = new RecordingNotifier();
    const { controller, tracker, sent } = makeProbeFixture(
      async () => {
        const reported = new Date(Date.now());
        return { state: "unavailable", lastReported: reported, lastUpdated: reported };
      },
      [{ entityId: LIVING, sensorId: SENSOR }],
      { notifier, notificationGraceMs: 0 },
    );
    tracker.ingest([
      {
        entityId: LIVING,
        sensorId: SENSOR,
        rawState: "20.0",
        reportedAt: Date.now() - 31 * 60 * 1000,
        hasReading: true,
      },
    ]);

    // The probe itself is the only event: no HA sensor state_changed occurred.
    await runProbes(controller);

    expect(tracker.isFaulted(LIVING)).toBe(true);
    expect(
      sent.some(
        (event) => event.type === "ROOM_READINGS" && event.evaluate === false,
      ),
    ).toBe(true);
    expect(
      sent.some(
        (event) => event.type === "ROOM_READINGS" && event.evaluate === true,
      ),
    ).toBe(false);
    expect(notifier.messages).toHaveLength(1);
    expect(notifier.messages[0]).toContain("fault");
    cleanup(controller);
  });

  test("a stopped-not-yet-running controller aborts a pending probe and never rearms", async () => {
    setSystemTime(BASE);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    const { controller, tracker, sent } = makeProbeFixture(
      (_entityId, signal) =>
        new Promise((resolve, reject) => {
          reads += 1;
          signal?.addEventListener(
            "abort",
            () => reject(new Error("probe aborted")),
            { once: true },
          );
          void gate.then(() => {
            const reported = new Date(Date.now());
            resolve({ state: "20.0", lastReported: reported, lastUpdated: reported });
          });
        }),
    );
    tracker.ingest([
      {
        entityId: LIVING,
        sensorId: SENSOR,
        rawState: "20.0",
        reportedAt: Date.now() - 30 * 60 * 1000,
        hasReading: true,
      },
    ]);
    const before = tracker.status().rooms[0].reportedAt ?? "";

    const running = runProbes(controller);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // `running` was never set (failed/stopped start): stop must still abort.
    await controller.stop();
    release();
    await running;
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(tracker.status().rooms[0].reportedAt ?? "").toBe(before);
    expect(sent).toHaveLength(0);
    expect(reads).toBe(1);
    expect(
      (controller as unknown as { roomProbeTimer?: unknown }).roomProbeTimer,
    ).toBeUndefined();
  });
});

describe("Room freshness probe - nonzero grace on the fake clock", () => {
  test("a probe-created fault alerts exactly after the grace window and only once", async () => {
    setSystemTime(BASE);
    const notifier = new RecordingNotifier();
    const opts = {
      ...options(),
      sensorHealth: {
        reportTimeoutMs: 30 * 60 * 1000,
        dailyReminderHours: 24,
        notificationGraceMinutes: 1,
      },
    } as HvacOptions;
    const h = new Harness(opts, { notifier });
    try {
      h.reportRoom(LIVING, 20.0);
      const seededReportedAt = BASE.getTime() + 1; // harness stamps +1 ms

      // The controller-owned probe applies the read to the shared tracker and
      // dispatches exactly this follow-up: status refresh only, no evaluation
      // and no HA state_changed sensor event.
      const outcome = h.roomLimits.noteProbeResult(
        SENSOR,
        {
          ok: true,
          rawState: "unavailable",
          reportedAt: Date.now() + 1000,
        },
        Date.now(),
      );
      expect(outcome.changed).toBe(true);
      expect(h.roomLimits.isFaulted(LIVING)).toBe(true);

      const snapshot = [
        {
          entityId: LIVING,
          sensorId: SENSOR,
          rawState: "20.0",
          reportedAt: seededReportedAt,
          hasReading: true,
        },
      ];
      h.sendRoomReadings(snapshot, false);

      // Onset is scheduled exactly at faultSince + 60 s, and nothing is sent
      // inside the grace window even though the probe already faulted the room.
      expect(notifier.messages).toHaveLength(0);
      expect(h.clock.pendingDelays()).toContain(60_000);

      h.advance(59_999);
      expect(notifier.messages).toHaveLength(0);

      h.advance(1);
      expect(notifier.messages).toHaveLength(1);
      expect(notifier.messages[0]).toContain("fault");

      // The onset timer is replaced by the next deadline (the startup minimum-off
      // cooldown here), so no second grace timer can fire; a repeated
      // probe-dispatched snapshot cannot announce the same episode again.
      expect(h.clock.pendingDelays()).not.toContain(60_000);
      h.sendRoomReadings(snapshot, false);
      h.advance(600_000);
      expect(notifier.messages).toHaveLength(1);
    } finally {
      await h.stop();
    }
  });
});

describe("Room freshness probe - cancellation and supersession", () => {
  test("a probe in flight is cancelled by controller stop and never applied", async () => {
    setSystemTime(BASE);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { controller, tracker } = makeProbeFixture(
      (_entityId, signal) =>
        new Promise((resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new Error("probe aborted")),
            { once: true },
          );
          void gate.then(() => {
            const reported = new Date(Date.now());
            resolve({ state: "20.0", lastReported: reported, lastUpdated: reported });
          });
        }),
    );
    tracker.ingest([
      {
        entityId: LIVING,
        sensorId: SENSOR,
        rawState: "20.0",
        reportedAt: Date.now() - 30 * 60 * 1000,
        hasReading: true,
      },
    ]);
    const before = tracker.status().rooms[0].reportedAt ?? "";

    const running = runProbes(controller);
    await new Promise((resolve) => setTimeout(resolve, 0));
    (
      controller as unknown as { abortController?: AbortController }
    ).abortController?.abort();
    release();
    await running;

    expect(tracker.status().rooms[0].reportedAt).toBe(before);
    cleanup(controller);
  });

  test("a late probe result is ignored after a newer room event", async () => {
    setSystemTime(BASE);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { controller, tracker, sent } = makeProbeFixture(async () => {
      await gate;
      const reported = new Date(Date.now());
      return { state: "20.0", lastReported: reported, lastUpdated: reported };
    });
    tracker.ingest([
      {
        entityId: LIVING,
        sensorId: SENSOR,
        rawState: "20.0",
        reportedAt: Date.now() - 30 * 60 * 1000,
        hasReading: true,
      },
    ]);
    const before = tracker.status().rooms[0].reportedAt ?? "";

    const running = runProbes(controller);
    // A newer room event supersedes the outstanding probe.
    (
      controller as unknown as { roomProbeGeneration: number }
    ).roomProbeGeneration += 1;
    release();
    await running;

    expect(tracker.status().rooms[0].reportedAt).toBe(before);
    expect(sent.some((event) => event.type === "ROOM_READINGS" && event.evaluate === true)).toBe(false);
    cleanup(controller);
  });
});
