/**
 * Per-room warm limits (opt-in heating feature) - offline regressions.
 *
 * Policy under test (saved plan + owner clarifications):
 *  - hall remains the heating master; rooms only gain stop/rejoin limits;
 *  - stop at/above 21.3 °C, release only at/below 20.7 °C;
 *  - a delivered room-limit stop starts the minimum-off window; a failed off
 *    does not, and remains pending;
 *  - warm rooms are stopped even outside the outdoor start range;
 *  - restart requires a fresh outdoor reading, an active hall cycle and only a
 *    unit this feature stopped may rejoin the in-band continuation;
 *  - faults hold state and never authorize a restart;
 *  - the feature disabled keeps legacy hall-only behaviour.
 */

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { type HvacOptions } from "../../../src/config/config.ts";
import { HVACMode, SystemMode } from "../../../src/types/common.ts";
import {
  BASE_DATE,
  BEDROOM,
  BEDROOM_SENSOR,
  DISABLED,
  DISABLED_SENSOR,
  Harness,
  LIVING_ROOM,
  LIVING_ROOM_SENSOR,
  flush,
  makeOptions,
  makeSensorHealth,
  waitUntil,
} from "./harness.ts";

let active: Harness | undefined;

const harness = (options: HvacOptions): Harness => {
  setSystemTime(BASE_DATE); // Thursday 2026-01-15 10:00, inside active hours
  active = new Harness(options);
  return active;
};

afterEach(async () => {
  if (active) {
    await active.stop();
    active = undefined;
  }
  setSystemTime();
});

const roomEntities = [
  {
    entityId: LIVING_ROOM,
    enabled: true,
    defrost: false,
    heatingTemperatureSensor: LIVING_ROOM_SENSOR,
  },
  {
    entityId: BEDROOM,
    enabled: true,
    defrost: false,
    heatingTemperatureSensor: BEDROOM_SENSOR,
  },
  {
    entityId: DISABLED,
    enabled: false,
    defrost: false,
    heatingTemperatureSensor: DISABLED_SENSOR,
  },
];

const roomOptions = (
  overrides: {
    roomLimits?: Partial<NonNullable<HvacOptions["heating"]["roomLimits"]>>;
    defrost?: boolean;
    calibration?: Record<string, number>;
  } = {},
): HvacOptions => {
  const base = makeOptions();
  const heating: HvacOptions["heating"] = {
    ...base.heating,
    roomLimits: {
      enabled: true,
      stopAtOrAbove: 21.3,
      resumeAtOrBelow: 20.7,
      minimumOffSeconds: 600,
      ...overrides.roomLimits,
    },
  };
  if (overrides.defrost) {
    heating.defrost = {
      temperatureThreshold: 0.0,
      periodSeconds: 7200,
      durationSeconds: 300,
    };
  } else {
    delete heating.defrost;
  }
  return makeOptions({
    hvacEntities: roomEntities,
    heating,
    temperatureCalibration: overrides.calibration,
  });
};

const advanceStartup = (h: Harness): void => {
  h.advance(600_000);
};

const heatWrites = (h: Harness, entityId: string) =>
  h.ha
    .callsFor(entityId)
    .filter((call) => call.service !== "climate.turn_off");

const turnOffs = (h: Harness, entityId: string) =>
  h.ha
    .callsFor(entityId)
    .filter((call) => call.service === "climate.turn_off").length;

// ---------------------------------------------------------------------------
// Warm stop / cold start
// ---------------------------------------------------------------------------

describe("Room limits - warm stop and cold start", () => {
  test("cold hall: cold living room heats, warm upstairs is explicitly stopped and never heated", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 22.0 });
    h.sendConditions(21.0, 5.0);
    await flush();

    // Warm managed unit: explicit off once, no heat even before the startup
    // minimum-off window elapses.
    expect(h.state).toBe("heating");
    expect(turnOffs(h, BEDROOM)).toBe(1);
    expect(h.ha.servicesFor(BEDROOM)).not.toContain("climate.set_hvac_mode");
    // Cold room waits the conservative startup cooldown.
    expect(heatWrites(h, LIVING_ROOM)).toEqual([]);

    advanceStartup(h);
    await flush();

    expect(h.ha.servicesFor(LIVING_ROOM)).toEqual([
      "climate.set_hvac_mode",
      "climate.set_temperature",
      "climate.set_preset_mode",
    ]);
    expect(h.ha.callsFor(LIVING_ROOM)[1].data).toEqual({ temperature: 21.0 });
    // No duplicate off and no heat for the warm room.
    expect(turnOffs(h, BEDROOM)).toBe(1);
    expect(h.ha.servicesFor(BEDROOM)).not.toContain("climate.set_hvac_mode");
  });

  test("no cross-room coupling: warming one room only changes that room's intent", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();

    const livingCalls = h.ha.callsFor(LIVING_ROOM).length;
    expect(livingCalls).toBe(3);

    h.reportRooms({ [BEDROOM]: 22.0 });
    await flush();

    expect(turnOffs(h, BEDROOM)).toBe(1);
    expect(h.ha.callsFor(LIVING_ROOM).length).toBe(livingCalls);
    expect(h.ha.servicesFor(LIVING_ROOM)).not.toContain("climate.turn_off");
  });

  test("invalid/unknown readings preserve running state, block off-room starts and recover", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();
    expect(h.ha.servicesFor(BEDROOM)).toContain("climate.set_hvac_mode");

    // A running unit keeps its device thermostat and is not commanded.
    const livingBeforeFault = h.ha.callsFor(LIVING_ROOM).length;
    h.reportRoom(LIVING_ROOM, "unavailable");
    await flush();
    expect(h.ha.callsFor(LIVING_ROOM).length).toBe(livingBeforeFault);
    expect(turnOffs(h, LIVING_ROOM)).toBe(0);

    // Room-limit stop, then a fault: the off unit must not restart without a
    // fresh reading, and no cooldown is claimed for the fault.
    h.reportRoom(BEDROOM, 22.0);
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(1);
    const bedroomBeforeFault = h.ha.callsFor(BEDROOM).length;
    h.reportRoom(BEDROOM, "unavailable");
    await flush();
    h.reportRoom(BEDROOM, 20.4);
    await flush();
    expect(h.ha.callsFor(BEDROOM).length).toBe(bedroomBeforeFault);

    // Fresh valid release after the delivered stop cooldown: restart allowed.
    h.reportRoom(BEDROOM, 20.4);
    h.advance(600_000);
    await flush();
    expect(h.ha.callsFor(BEDROOM).length).toBeGreaterThan(bedroomBeforeFault);
  });
});

// ---------------------------------------------------------------------------
// Hysteresis / boundaries / calibration
// ---------------------------------------------------------------------------

describe("Room limits - hysteresis and calibrated boundaries", () => {
  test("stop at exactly 21.3, latch retained at 21.0, release at exactly 20.7", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();
    expect(h.ha.servicesFor(BEDROOM)).toContain("climate.set_hvac_mode");

    h.reportRoom(BEDROOM, 21.3); // at/above stop
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(1);

    h.reportRoom(BEDROOM, 21.0); // inside the band: latch retained
    await flush();
    expect(h.ha.servicesFor(BEDROOM).filter((s) => s === "climate.set_hvac_mode").length).toBe(1);
    expect(turnOffs(h, BEDROOM)).toBe(1);

    h.reportRoom(BEDROOM, 20.7); // exactly at release
    await flush();
    // Cooldown (600 s) has not elapsed: still no restart.
    expect(h.ha.servicesFor(BEDROOM).filter((s) => s === "climate.set_hvac_mode").length).toBe(1);

    h.advance(600_000);
    await flush();
    expect(h.ha.servicesFor(BEDROOM).filter((s) => s === "climate.set_hvac_mode").length).toBe(2);
  });

  test("calibration is applied once to room measurements", async () => {
    const h = harness(roomOptions({ calibration: { [BEDROOM_SENSOR]: 0.6 } }));
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.7 }); // 20.7 + 0.6 = 21.3
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();

    // The calibrated reading is exactly at the stop threshold: the room is
    // inhibited before it can ever be heated (applying the offset twice would
    // also stop it, so assert the absence of any heat and the stalled latch).
    expect(h.ha.servicesFor(BEDROOM)).not.toContain("climate.set_hvac_mode");
    const summary = h.context.roomLimits as Record<
      string,
      { calibratedTemp?: number; inhibited: boolean }
    >;
    expect(summary[BEDROOM].calibratedTemp).toBeCloseTo(21.3, 5);
    expect(summary[BEDROOM].inhibited).toBe(true);
  });

  test("repeated readings send no duplicate start or off commands", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();

    const starts = h.ha.servicesFor(LIVING_ROOM).length;
    h.reportRoom(LIVING_ROOM, 20.0);
    h.reportRoom(LIVING_ROOM, 20.0);
    await flush();
    expect(h.ha.callsFor(LIVING_ROOM).length).toBe(starts);

    h.reportRoom(BEDROOM, 22.0);
    await flush();
    h.reportRoom(BEDROOM, 22.1);
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Cooldown / rejoin provenance
// ---------------------------------------------------------------------------

describe("Room limits - cooldown and rejoin provenance", () => {
  test("an unlatched room above resume cannot start with a cold-hall cycle", async () => {
    const h = harness(
      roomOptions({
        roomLimits: {
          stopAtOrAbove: 21.8,
          resumeAtOrBelow: 21.2,
          minimumOffSeconds: 600,
          resumeStabilitySeconds: 600,
        },
      }),
    );
    // Hall comfort: no cycle yet. Living is below resume; bedroom is between
    // resume and stop and was never latched.
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 21.5 });
    h.sendConditions(21.5, 5.0);
    await flush();
    advanceStartup(h);
    await flush();

    h.sendConditions(21.0, 5.0); // cold hall starts the cycle
    await flush();

    // Living (continuous <= resume) is eligible; bedroom (21.5, never latched)
    // is not an OFF -> HEAT start and must not be heated.
    expect(heatWrites(h, LIVING_ROOM).length).toBe(3);
    expect(heatWrites(h, BEDROOM)).toEqual([]);
  });

  test("an unlatched room's dwell deadline is armed and a timer tick starts it", async () => {
    const h = harness(
      roomOptions({
        roomLimits: {
          stopAtOrAbove: 21.8,
          resumeAtOrBelow: 21.2,
          minimumOffSeconds: 600,
          resumeStabilitySeconds: 600,
        },
      }),
    );
    // The controller owns freshness probes: no internal staleness preemption.
    h.roomLimits.useControllerProbes();
    h.reportRooms({ [LIVING_ROOM]: 21.5, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    expect(heatWrites(h, LIVING_ROOM)).toEqual([]);

    h.advance(300_000); // T300: a real at/below-resume reading starts the dwell
    h.reportRoom(LIVING_ROOM, 21.0);
    await flush();
    expect(heatWrites(h, LIVING_ROOM)).toEqual([]);

    h.advance(300_000); // T600: cooldown elapsed, dwell still running
    await flush();
    expect(heatWrites(h, LIVING_ROOM)).toEqual([]);

    h.advance(300_000); // T900: timer-only wake, no further room reports
    await flush();
    expect(heatWrites(h, LIVING_ROOM).length).toBe(3);
  });

  test("a below-resume stability dwell delays rejoin but never delays the warm stop", async () => {
    const h = harness(
      roomOptions({
        roomLimits: {
          stopAtOrAbove: 21.8,
          resumeAtOrBelow: 21.2,
          minimumOffSeconds: 600,
          resumeStabilitySeconds: 600,
        },
      }),
    );
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();

    const bedroomHeatWrites = () => heatWrites(h, BEDROOM).length;
    expect(bedroomHeatWrites()).toBe(3);

    // Warm stop is immediate even though a stability live is configured.
    h.reportRoom(BEDROOM, 22.0);
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(1);

    // Cooldown elapses; the first sub-resume real reading starts the dwell.
    h.advance(600_000);
    await flush();
    h.reportRoom(BEDROOM, 21.0);
    await flush();
    expect(bedroomHeatWrites()).toBe(3);

    // The dwell is not satisfied yet: no rejoin.
    h.advance(599_000);
    await flush();
    expect(bedroomHeatWrites()).toBe(3);

    // Timer wake-up completes the dwell on the unchanged acceptable reading.
    h.advance(1_000);
    await flush();
    expect(bedroomHeatWrites()).toBe(6);
  });

  test("a room-limit-stopped room rejoins an active hall cycle in the band after 600 s", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();

    h.reportRoom(BEDROOM, 22.0);
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(1);

    h.sendConditions(21.5, 5.0); // hall in its hysteresis band: continuation
    await flush();
    h.reportRoom(BEDROOM, 20.6); // release, cooldown still running
    await flush();
    expect(h.ha.servicesFor(BEDROOM).filter((s) => s === "climate.set_hvac_mode").length).toBe(1);

    h.advance(600_000);
    await flush();
    expect(h.ha.servicesFor(BEDROOM).filter((s) => s === "climate.set_hvac_mode").length).toBe(2);
  });

  test("cooldown expiry while still inhibited permits immediate rejoin on a later release", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();

    h.reportRoom(BEDROOM, 22.0);
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(1);

    h.sendConditions(21.5, 5.0);
    h.advance(600_000); // cooldown expires while latched: tick alone must not heat
    await flush();
    expect(h.ha.servicesFor(BEDROOM).filter((s) => s === "climate.set_hvac_mode").length).toBe(1);

    h.reportRoom(BEDROOM, 20.6); // fresh release after expiry: immediately eligible
    await flush();
    expect(h.ha.servicesFor(BEDROOM).filter((s) => s === "climate.set_hvac_mode").length).toBe(2);
  });

  test("a pending cooldown tick is cancelled and never restarts after a full stop", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();

    h.reportRoom(BEDROOM, 22.0); // delivered room-limit stop starts the cooldown
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(1);

    // The warm-stop snapshot armed its tick before the cooldown existed; a
    // later room event re-arms on the tracker's next deadline, i.e. 600 s.
    h.reportRoom(LIVING_ROOM, 20.0);
    await flush();
    expect(h.clock.pendingDelays()).toContain(600_000);

    const callsBeforeStop = h.ha.calls.length;
    const stateBeforeStop = h.state;
    await h.stop();
    active = undefined;

    // A complete stop cancels the delayed ROOM_LIMITS_TICK ...
    expect(h.clock.pending()).toBe(0);
    // ... so advancing past the cooldown deadline cannot command or restart.
    h.advance(700_000);
    await flush();
    expect(h.ha.calls.length).toBe(callsBeforeStop);
    expect(h.state).toBe(stateBeforeStop);
  });

  test("outdoor-excluded room does not gain in-band rejoin permission", async () => {
    const options = roomOptions();
    options.heating.rules = [
      {
        conditions: { outdoorTemp: { gt: 10 } },
        actions: { includeUnits: [LIVING_ROOM] },
      },
    ];
    const h = harness(options);
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();
    expect(h.ha.servicesFor(BEDROOM)).toContain("climate.set_hvac_mode");

    // Outdoor crossing excludes the bedroom: this is an outdoor exclusion,
    // not a room-limit stop.
    h.sendConditions(21.5, 11.0);
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(1);

    h.reportRoom(BEDROOM, 20.0);
    await flush();
    // Same hall band / outdoor reading: no in-band rejoin for this unit.
    expect(h.ha.servicesFor(BEDROOM).filter((s) => s === "climate.set_hvac_mode").length).toBe(1);
  });

  test("a rejoined room is claimed by the cycle and stopped when the outdoor range later excludes it", async () => {
    const options = roomOptions();
    options.heating.rules = [
      {
        conditions: { outdoorTemp: { gt: 10 } },
        actions: { includeUnits: [LIVING_ROOM] },
      },
    ];
    const h = harness(options);
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();

    h.reportRoom(BEDROOM, 22.0);
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(1);

    h.sendConditions(21.5, 5.0);
    h.reportRoom(BEDROOM, 20.6);
    h.advance(600_000);
    await flush();
    expect(h.ha.servicesFor(BEDROOM).filter((s) => s === "climate.set_hvac_mode").length).toBe(2);

    // Now the effective outdoor reading excludes the rejoined room. Without
    // claiming the rejoin delivery as owned, this stop would be skipped.
    h.sendConditions(21.5, 11.0);
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(2);
  });

  test("a rejoined room is real defrost evidence for the active managed cycle", async () => {
    const base = roomOptions({ defrost: true });
    const options = makeOptions({
      hvacEntities: [
        {
          entityId: BEDROOM,
          enabled: true,
          defrost: false,
          heatingTemperatureSensor: BEDROOM_SENSOR,
        },
      ],
      heating: base.heating,
    });
    const h = harness(options);
    h.reportRoom(BEDROOM, 20.0);
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();
    expect(h.ha.servicesFor(BEDROOM)).toContain("climate.set_hvac_mode");

    h.reportRoom(BEDROOM, 22.0);
    await flush();
    h.sendConditions(21.5, 5.0);
    h.reportRoom(BEDROOM, 20.6);
    h.advance(600_000);
    await flush();
    expect(h.ha.servicesFor(BEDROOM).filter((s) => s === "climate.set_hvac_mode").length).toBe(2);

    // The only managed unit was rejoined; defrost evidence must include it.
    h.sendConditions(21.0, -1.0);
    await flush();
    expect(h.state).toBe("defrosting");
    expect(turnOffs(h, BEDROOM)).toBeGreaterThanOrEqual(1);
  });

  test("a degraded outdoor sensor blocks a room rejoin even with a finite in-range context", async () => {
    const options = roomOptions();
    setSystemTime(BASE_DATE);
    const h = (active = new Harness(options, {
      sensorHealth: (clock) =>
        makeSensorHealth(options, {
          clock,
          notificationGraceMs: 0,
        }),
    }));
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();

    h.reportRoom(BEDROOM, 22.0);
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(1);

    // Outdoor health is degraded, while the context still carries a finite,
    // in-range value (the retained fallback is not restart evidence).
    h.health?.report("outdoor", {
      entityId: options.outdoorSensor,
      rawState: "unavailable",
      reportedAt: new Date(),
    });
    h.sendConditions(21.5, 5.0);
    h.reportRoom(BEDROOM, 20.6);
    h.advance(600_000);
    await flush();

    expect(h.ha.servicesFor(BEDROOM).filter((s) => s === "climate.set_hvac_mode").length).toBe(1);
  });

  test("cooldown starts at the off acknowledgement, not at request time", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();
    expect(h.ha.servicesFor(BEDROOM)).toContain("climate.set_hvac_mode");

    h.ha.deferOffAck = true;
    h.reportRoom(BEDROOM, 22.0);
    await waitUntil(() => h.ha.pendingOffAcks() > 0);

    // Delay the acknowledgement: the cooldown must be measured from when the
    // off actually settled, never from the earlier request.
    setSystemTime(new Date(Date.now() + 5_000));
    const acknowledgedAt = Date.now();
    h.ha.releaseOffAck();
    await flush();

    const room = h.roomLimits
      .status()
      .rooms.find((entry) => entry.entityId === BEDROOM);
    const cooldownAt = new Date(room?.cooldownUntil as string).getTime();
    expect(cooldownAt).toBeGreaterThanOrEqual(acknowledgedAt + 600_000);
  });

  test("a failed global off does not clear a pending room-limit stop", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();

    // The warm stop fails: it remains pending with no cooldown.
    h.ha.failNext.set(`${BEDROOM}::climate.turn_off`, 3);
    h.reportRoom(BEDROOM, 22.0);
    await waitUntil(
      () => h.ha.attemptsFor(BEDROOM, "climate.turn_off") >= 3,
    );
    await flush();
    const pendingRoom = h.roomLimits
      .status()
      .rooms.find((entry) => entry.entityId === BEDROOM);
    expect(pendingRoom?.pendingOff).toBe(true);
    const cooldownBeforeGlobal = pendingRoom?.cooldownUntil;

    // A failing global off must not pretend the unit was turned off or clear
    // the pending stop/retry.
    h.ha.failNext.set(`${BEDROOM}::climate.turn_off`, 3);
    h.sendConditions(22.0, 5.0);
    await waitUntil(
      () => h.ha.attemptsFor(BEDROOM, "climate.turn_off") >= 6,
    );
    await flush();

    const room = h.roomLimits
      .status()
      .rooms.find((entry) => entry.entityId === BEDROOM);
    expect(room?.pendingOff).toBe(true);
    expect(room?.lastDelivered).not.toBe("off");
    // No new room-limit cooldown was started by the failed global off.
    expect(room?.cooldownUntil ?? null).toBe(cooldownBeforeGlobal ?? null);
  });

  test("a room cannot start a global cycle from idle at hall 21.5", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.5, 5.0); // hall satisfied: idle, no cycle
    await flush();
    advanceStartup(h);
    await flush();

    expect(h.state).toBe("idle");
    expect(h.ha.servicesFor(LIVING_ROOM)).not.toContain("climate.set_hvac_mode");
  });

  test("outdoor range exit does not suppress a warm-room stop, but blocks a restart", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();

    h.sendConditions(21.0, -6.0); // outdoor below -5: start range exit
    h.reportRoom(BEDROOM, 22.0);
    await flush();
    // Warm protection applies outside the outdoor start range.
    expect(turnOffs(h, BEDROOM)).toBe(1);

    h.reportRoom(BEDROOM, 20.6);
    h.advance(600_000);
    await flush();
    // Fresh outdoor is out of range: no restart.
    expect(h.ha.servicesFor(BEDROOM).filter((s) => s === "climate.set_hvac_mode").length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Self-off observation (unit sleep timer) and HAG-own off races
// ---------------------------------------------------------------------------

describe("Room limits - self-off observation", () => {
  test("a self-off on the ordinary hall start path restarts after the minimum-off", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();
    expect(heatWrites(h, LIVING_ROOM).length).toBe(3);

    // The unit switches itself off (e.g. windfree_sleep timer).
    h.sendUnitMode(LIVING_ROOM, "off");
    await flush();
    expect(h.roomLimits.wasSelfStopped(LIVING_ROOM)).toBe(true);

    // Inside the minimum-off window: no restart yet.
    h.sendConditions(21.0, 5.0);
    await flush();
    expect(heatWrites(h, LIVING_ROOM).length).toBe(3);

    h.advance(600_000);
    h.sendConditions(21.0, 5.0);
    await flush();
    expect(heatWrites(h, LIVING_ROOM).length).toBe(6);
  });

  test("a self-off in the hall hysteresis band rejoins the active cycle after the minimum-off", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();
    expect(heatWrites(h, BEDROOM).length).toBe(3);

    h.sendConditions(21.5, 5.0); // hall in band: continuation
    await flush();
    h.sendUnitMode(BEDROOM, "off");
    await flush();
    expect(h.roomLimits.wasSelfStopped(BEDROOM)).toBe(true);

    h.sendConditions(21.5, 5.0);
    await flush();
    expect(heatWrites(h, BEDROOM).length).toBe(3);

    h.advance(600_000);
    h.sendConditions(21.5, 5.0);
    await flush();
    expect(heatWrites(h, BEDROOM).length).toBe(6);
  });

  test("a live self-off releases managed heating ownership (no defrost evidence)", async () => {
    const base = roomOptions({ defrost: true });
    const options = makeOptions({
      hvacEntities: [
        {
          entityId: LIVING_ROOM,
          enabled: true,
          defrost: true,
          heatingTemperatureSensor: LIVING_ROOM_SENSOR,
        },
      ],
      heating: base.heating,
    });
    const h = harness(options);
    h.reportRoom(LIVING_ROOM, 20.0);
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();
    expect(h.ha.servicesFor(LIVING_ROOM)).toContain("climate.set_hvac_mode");

    h.sendUnitMode(LIVING_ROOM, "off");
    await flush();
    expect(h.roomLimits.wasSelfStopped(LIVING_ROOM)).toBe(true);

    h.sendConditions(21.0, -1.0); // defrost territory + hall demand
    await flush();
    expect(h.state).not.toBe("defrosting");
  });

  test("HAG's own room-limit off racing the live off event is not a self-off", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();

    h.ha.deferOffAck = true;
    h.reportRoom(BEDROOM, 22.0);
    await waitUntil(() => h.ha.pendingOffAcks() > 0);
    // The device's live `off` state arrives before HAG's acknowledgement.
    h.sendUnitMode(BEDROOM, "off");
    await flush();
    expect(h.roomLimits.wasSelfStopped(BEDROOM)).toBe(false);
    expect(
      h.roomLimits.status().rooms.find((room) => room.entityId === BEDROOM)
        ?.pendingOff,
    ).toBe(true);

    const acknowledgedAt = Date.now();
    h.ha.releaseOffAck();
    await flush();
    const room = h.roomLimits
      .status()
      .rooms.find((entry) => entry.entityId === BEDROOM);
    expect(room?.lastDelivered).toBe("off");
    expect(room?.selfStopped).toBeFalsy();
    expect(h.roomLimits.wasRoomLimitStopped(BEDROOM)).toBe(true);
    expect(
      new Date(room?.cooldownUntil as string).getTime(),
    ).toBeGreaterThanOrEqual(acknowledgedAt + 600_000);
  });

  test("HAG's own global off racing the live off event is not a self-off", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();

    h.ha.deferOffAck = true;
    const cooldownBefore = h.roomLimits.cooldownUntil(LIVING_ROOM);
    h.sendConditions(22.0, 5.0); // hall stop threshold: global off
    await waitUntil(() => h.ha.pendingOffAcks() > 0);
    h.sendUnitMode(LIVING_ROOM, "off");
    await flush();
    expect(h.roomLimits.wasSelfStopped(LIVING_ROOM)).toBe(false);
    // No self-off minimum-off was started by the raced live event.
    expect(h.roomLimits.cooldownUntil(LIVING_ROOM) ?? null).toBe(
      cooldownBefore ?? null,
    );

    h.ha.releaseOffAck();
    await flush();
    const room = h.roomLimits
      .status()
      .rooms.find((entry) => entry.entityId === LIVING_ROOM);
    expect(room?.lastDelivered).toBe("off");
    expect(room?.selfStopped).toBeFalsy();
  });

  test("a global off during the last heat settings call does not turn the live off into a self-off", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();

    h.reportRoom(BEDROOM, 22.0);
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(1);
    h.sendConditions(21.5, 5.0);
    h.reportRoom(BEDROOM, 20.6);
    await flush();

    // Hold the restart at its final settings service call, then send a global
    // off: the in-flight call still completes after the newer off decision.
    h.ha.deferServiceFor.add(`${BEDROOM}::climate.set_preset_mode`);
    h.advance(600_000);
    await waitUntil(() => h.ha.pendingServiceCalls() > 0);

    h.ha.deferOffAck = true;
    h.sendConditions(22.0, 5.0);
    h.ha.releaseService(BEDROOM, "climate.set_preset_mode");
    await waitUntil(() => h.ha.pendingOffAcks() > 0);

    // The live off arrives before the global off acknowledgement.
    h.sendUnitMode(BEDROOM, "off");
    await flush();
    expect(h.roomLimits.wasSelfStopped(BEDROOM)).toBe(false);

    h.ha.releaseOffAck();
    await flush();
    expect(
      h.roomLimits
        .status()
        .rooms.find((entry) => entry.entityId === BEDROOM)?.lastDelivered,
    ).toBe("off");
    expect(turnOffs(h, BEDROOM)).toBe(2);
  });

  test("a brief false off cleared by an observed heat is not left self-stopped", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();
    expect(heatWrites(h, LIVING_ROOM).length).toBe(3);

    h.sendUnitMode(LIVING_ROOM, "off");
    await flush();
    expect(h.roomLimits.wasSelfStopped(LIVING_ROOM)).toBe(true);
    h.sendUnitMode(LIVING_ROOM, "heat");
    await flush();
    expect(h.roomLimits.wasSelfStopped(LIVING_ROOM)).toBe(false);
    expect(h.roomLimits.cooldownUntil(LIVING_ROOM)).toBeUndefined();

    // Not a self-stopped room any more: the band continuation does not rejoin.
    h.sendConditions(21.5, 5.0);
    await flush();
    expect(heatWrites(h, LIVING_ROOM).length).toBe(3);
  });

  for (const heldService of [
    "climate.set_hvac_mode",
    "climate.set_temperature",
  ] as const) {
    test(`a live heat during a self-off restart held at ${heldService} still sends all heat writes`, async () => {
      const h = harness(roomOptions());
      h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
      h.sendConditions(21.0, 5.0);
      await flush();
      advanceStartup(h);
      await flush();
      expect(heatWrites(h, BEDROOM).length).toBe(3);

      h.sendConditions(21.5, 5.0); // hall band continuation
      await flush();
      h.sendUnitMode(BEDROOM, "off");
      await flush();
      expect(h.roomLimits.wasSelfStopped(BEDROOM)).toBe(true);

      h.ha.deferServiceFor.add(`${BEDROOM}::${heldService}`);
      h.advance(600_000); // minimum-off tick restarts the room
      await waitUntil(() => h.ha.pendingServiceCalls() > 0);

      // The unit reports heat while HAG is still sending the restart.
      h.sendUnitMode(BEDROOM, "heat");
      await flush();
      expect(h.roomLimits.wasSelfStopped(BEDROOM)).toBe(false);

      h.ha.releaseService(BEDROOM, heldService);
      await flush();

      expect(heatWrites(h, BEDROOM).map((call) => call.service)).toEqual([
        "climate.set_hvac_mode",
        "climate.set_temperature",
        "climate.set_preset_mode",
        "climate.set_hvac_mode",
        "climate.set_temperature",
        "climate.set_preset_mode",
      ]);
      expect(h.roomLimits.summary()[BEDROOM].lastDelivered).toBe("heat");
    });
  }

  test("a self-off re-arms the room-limits tick so the restart needs no further event", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();
    h.sendConditions(21.5, 5.0); // continuation
    await flush();
    expect(heatWrites(h, BEDROOM).length).toBe(3);

    h.sendUnitMode(BEDROOM, "off");
    await flush();
    expect(h.roomLimits.wasSelfStopped(BEDROOM)).toBe(true);

    // No new room/hall event: the tick armed by the self-off observation wakes
    // at the minimum-off deadline and rejoins the active cycle.
    h.advance(600_000);
    await flush();
    expect(heatWrites(h, BEDROOM).length).toBe(6);

    // No busy loop: further time without changes sends nothing more.
    h.advance(60_000);
    await flush();
    expect(heatWrites(h, BEDROOM).length).toBe(6);
  });

  test("a self-off discovered on a reconnect snapshot starts the minimum-off", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();
    expect(heatWrites(h, LIVING_ROOM).length).toBe(3);

    // The live off event was missed; the reconnect snapshot sees the unit off.
    h.sendReconnected([
      { entityId: LIVING_ROOM, state: "off" },
      { entityId: BEDROOM, state: "heat" },
    ]);
    await flush();
    expect(h.roomLimits.wasSelfStopped(LIVING_ROOM)).toBe(true);
    expect(
      h.roomLimits
        .status()
        .rooms.find((entry) => entry.entityId === LIVING_ROOM)?.lastDelivered,
    ).toBeUndefined();

    // Still inside the minimum-off window: no restart yet.
    h.sendConditions(21.0, 5.0);
    await flush();
    expect(heatWrites(h, LIVING_ROOM).length).toBe(3);

    h.advance(600_000);
    h.sendConditions(21.0, 5.0);
    await flush();
    expect(heatWrites(h, LIVING_ROOM).length).toBe(6);
  });

  test("an off->heat flicker restores ownership and the exclusion still stops the unit", async () => {
    const options = roomOptions();
    options.heating.rules = [
      {
        conditions: { outdoorTemp: { gt: 10 } },
        actions: { includeUnits: [LIVING_ROOM] },
      },
    ];
    const h = harness(options);
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();
    expect(heatWrites(h, BEDROOM).length).toBe(3);

    h.sendUnitMode(BEDROOM, "off");
    await flush();
    expect(h.roomLimits.wasSelfStopped(BEDROOM)).toBe(true);
    h.sendUnitMode(BEDROOM, "heat");
    await flush();
    expect(h.roomLimits.wasSelfStopped(BEDROOM)).toBe(false);
    expect(h.roomLimits.summary()[BEDROOM].lastDelivered).toBe("heat");

    h.sendConditions(21.5, 11.0); // continuation: outdoor exclusion
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(1);
  });

  test("a live off racing an outdoor exclusion stop is not a self-off", async () => {
    const options = roomOptions();
    options.heating.rules = [
      {
        conditions: { outdoorTemp: { gt: 10 } },
        actions: { includeUnits: [LIVING_ROOM] },
      },
    ];
    const h = harness(options);
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();
    const cooldownBefore = h.roomLimits.cooldownUntil(BEDROOM);

    h.ha.deferOffAck = true;
    h.sendConditions(21.5, 11.0); // continuation: stopExcludedHeatingUnits
    await waitUntil(() => h.ha.pendingOffAcks() > 0);
    h.sendUnitMode(BEDROOM, "off"); // live off before acknowledgement
    await flush();
    expect(h.roomLimits.wasSelfStopped(BEDROOM)).toBe(false);
    expect(h.roomLimits.cooldownUntil(BEDROOM) ?? null).toBe(
      cooldownBefore ?? null,
    );

    h.ha.releaseOffAck();
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(1);
    expect(
      h.roomLimits
        .status()
        .rooms.find((entry) => entry.entityId === BEDROOM)?.lastDelivered,
    ).toBe("off");
  });

  test("a live off racing executeHeating's exclusion stop is not a self-off", async () => {
    const options = roomOptions();
    options.heating.rules = [
      {
        conditions: { outdoorTemp: { gt: 10 } },
        actions: { includeUnits: [LIVING_ROOM] },
      },
    ];
    const h = harness(options);
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();
    const cooldownBefore = h.roomLimits.cooldownUntil(BEDROOM);

    h.ha.deferOffAck = true;
    h.sendConditions(21.0, 11.0); // start-eligible: executeHeating exclusion
    await waitUntil(() => h.ha.pendingOffAcks() > 0);
    h.sendUnitMode(BEDROOM, "off");
    await flush();
    expect(h.roomLimits.wasSelfStopped(BEDROOM)).toBe(false);
    expect(h.roomLimits.cooldownUntil(BEDROOM) ?? null).toBe(
      cooldownBefore ?? null,
    );

    h.ha.releaseOffAck();
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(1);
    expect(
      h.roomLimits
        .status()
        .rooms.find((entry) => entry.entityId === BEDROOM)?.lastDelivered,
    ).toBe("off");
  });

  test("an outdoor exclusion stop records the external off on the room record", async () => {
    const options = roomOptions();
    options.heating.rules = [
      {
        conditions: { outdoorTemp: { gt: 10 } },
        actions: { includeUnits: [LIVING_ROOM] },
      },
    ];
    const h = harness(options);
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();
    expect(heatWrites(h, BEDROOM).length).toBe(3);
    const cooldownBefore = h.roomLimits.cooldownUntil(BEDROOM);

    // Hall in band + outdoor > 10: continuation reconcileRoomSelection calls
    // stopExcludedHeatingUnits (not executeHeating's own exclusion batch).
    h.sendConditions(21.5, 11.0);
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(1);
    const room = h.roomLimits
      .status()
      .rooms.find((entry) => entry.entityId === BEDROOM);
    expect(room?.lastDelivered).toBe("off");
    expect(room?.selfStopped).toBeFalsy();
    expect(h.roomLimits.wasRoomLimitStopped(BEDROOM)).toBe(false);
    // An exclusion is not a room-limit stop: no new cooldown is started.
    expect(h.roomLimits.cooldownUntil(BEDROOM) ?? null).toBe(
      cooldownBefore ?? null,
    );

    h.reportRoom(BEDROOM, 20.0);
    await flush();
    expect(heatWrites(h, BEDROOM).length).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Reconcile queue guard (phantom off-dedupe batches)
// ---------------------------------------------------------------------------

describe("Room limits - reconcile queue guard", () => {
  const lastWireService = (
    h: Harness,
    entityId: string,
  ): string | undefined => {
    const wire = h.ha.wireFor(entityId);
    return wire[wire.length - 1];
  };

  const servicesAfterLastOff = (h: Harness, entityId: string): string[] => {
    const wire = h.ha.wireFor(entityId);
    const lastOff = wire.lastIndexOf("climate.turn_off");
    return wire.slice(lastOff + 1);
  };

  const releaseToNextHeatingStep = async (h: Harness): Promise<void> => {
    h.ha.releaseGetState();
    h.ha.deferGetState = true;
    await waitUntil(() => h.ha.pendingGetState() > 0);
  };

  test("a warm room in idle still gets exactly one off", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.5, 5.0); // hall satisfied: idle
    await flush();
    expect(h.state).toBe("idle");

    h.reportRoom(BEDROOM, 22.0);
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(1);
    h.reportRoom(BEDROOM, 22.1);
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(1);
  });

  test("a warm room in continuation still gets exactly one off", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();
    expect(heatWrites(h, BEDROOM).length).toBe(3);

    h.sendConditions(21.5, 5.0);
    await flush();
    h.reportRoom(BEDROOM, 22.0);
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(1);
    h.reportRoom(BEDROOM, 22.1);
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(1);
  });

  for (const hall of [21.0, 21.5]) {
    for (const step of ["mode", "temperature", "preset"] as const) {
      test(`a room turning warm during a restart at ${step} (hall ${hall}) ends with turn_off`, async () => {
        const h = harness(roomOptions());
        h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
        h.sendConditions(21.0, 5.0);
        await flush();
        advanceStartup(h);
        await flush();

        // Room-limit stop (lastDelivered = "off"), then release below resume.
        h.reportRoom(BEDROOM, 22.0);
        await flush();
        expect(turnOffs(h, BEDROOM)).toBe(1);
        h.sendConditions(hall, 5.0);
        await flush();
        h.reportRoom(BEDROOM, 20.6);
        await flush();

        // Hold the restart batch at the requested heating step.
        h.ha.deferGetState = true;
        const heatWireBefore = h.ha
          .wireFor(BEDROOM)
          .filter((service) => service !== "climate.turn_off").length;
        h.advance(600_000); // cooldown elapses; the room-limit tick restarts
        await waitUntil(() => h.ha.pendingGetState() > 0);
        if (step === "temperature" || step === "preset") {
          await releaseToNextHeatingStep(h);
        }
        if (step === "preset") await releaseToNextHeatingStep(h);

        // Check the restart is blocked in that step before the warm reading.
        expect(h.ha.pendingGetState()).toBe(1);
        const expectedDelivered =
          step === "mode" ? 0 : step === "temperature" ? 1 : 2;
        expect(
          h.ha
            .wireFor(BEDROOM)
            .filter((service) => service !== "climate.turn_off").length -
            heatWireBefore,
        ).toBe(expectedDelivered);

        h.reportRoom(BEDROOM, 22.0); // room turns warm during the restart
        await flush();
        h.ha.releaseGetState();
        await flush();

        expect(lastWireService(h, BEDROOM)).toBe("climate.turn_off");
        expect(servicesAfterLastOff(h, BEDROOM)).toEqual([]);
        expect(turnOffs(h, BEDROOM)).toBe(2);
      });
    }
  }

  test("a failed warm stop in continuation retries after 60 s without a new reading", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();
    h.sendConditions(21.5, 5.0);
    await flush();

    h.ha.failNext.set(`${BEDROOM}::climate.turn_off`, 3);
    h.reportRoom(BEDROOM, 22.0);
    await waitUntil(
      () => h.ha.attemptsFor(BEDROOM, "climate.turn_off") >= 3,
    );
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(0);
    expect(h.roomLimits.isPendingOff(BEDROOM)).toBe(true);

    // No new reading: the bounded retry deadline wakes the machine.
    h.advance(60_000);
    await waitUntil(() => turnOffs(h, BEDROOM) >= 1);
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(1);
    expect(h.roomLimits.isPendingOff(BEDROOM)).toBe(false);
  });

  test("a failed warm stop in idle retries after 60 s without a new reading", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.5, 5.0);
    await flush();
    expect(h.state).toBe("idle");

    h.ha.failNext.set(`${BEDROOM}::climate.turn_off`, 3);
    h.reportRoom(BEDROOM, 22.0);
    await waitUntil(
      () => h.ha.attemptsFor(BEDROOM, "climate.turn_off") >= 3,
    );
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(0);
    expect(h.roomLimits.isPendingOff(BEDROOM)).toBe(true);

    h.advance(60_000);
    await waitUntil(() => turnOffs(h, BEDROOM) >= 1);
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(1);
    expect(h.roomLimits.isPendingOff(BEDROOM)).toBe(false);
  });

  test("a normal restart in continuation still works when the queue is empty", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();
    expect(heatWrites(h, BEDROOM).length).toBe(3);

    h.reportRoom(BEDROOM, 22.0);
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(1);
    h.sendConditions(21.5, 5.0);
    h.reportRoom(BEDROOM, 20.6);
    await flush();
    h.advance(600_000);
    await flush();
    expect(heatWrites(h, BEDROOM).length).toBe(6);
  });

  test("a self-stopped restart in continuation still works when the queue is empty", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();
    expect(heatWrites(h, BEDROOM).length).toBe(3);

    h.sendConditions(21.5, 5.0);
    await flush();
    h.sendUnitMode(BEDROOM, "off"); // sleep timer switches the unit off
    await flush();
    expect(h.roomLimits.wasSelfStopped(BEDROOM)).toBe(true);

    h.advance(600_000);
    h.sendConditions(21.5, 5.0);
    await flush();
    expect(heatWrites(h, BEDROOM).length).toBe(6);
  });
});

// ---------------------------------------------------------------------------
// All rooms limited / defrost evidence
// ---------------------------------------------------------------------------

describe("Room limits - all rooms limited and defrost evidence", () => {
  test("all rooms inhibited: no heat and no demand-only defrost", async () => {
    const h = harness(roomOptions({ defrost: true }));
    h.reportRooms({ [LIVING_ROOM]: 22.0, [BEDROOM]: 22.0 });
    h.sendConditions(21.0, -1.0); // defrost threshold territory, hall cold
    await flush();
    advanceStartup(h);
    await flush();

    expect(h.state).toBe("heating"); // hall cycle is active, rooms suspended
    expect(h.ha.wire.filter((call) => call.service === "climate.set_hvac_mode")).toEqual([]);
    expect(h.ha.wire.filter((call) => call.service === "climate.turn_off").length).toBe(2);

    // Later release: ordinary start path heats a validated cold room.
    h.reportRoom(LIVING_ROOM, 20.6);
    await flush();
    expect(h.ha.servicesFor(LIVING_ROOM)).toContain("climate.set_hvac_mode");
  });

  test("defrost suspension: room readings during defrost issue no room heat/off", async () => {
    const h = harness(roomOptions({ defrost: true }));
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();

    // Enter defrost from active heating: outdoor at/below threshold.
    h.sendConditions(21.0, -1.0);
    await flush();
    expect(h.state).toBe("defrosting");
    const callsAfterEntry = h.ha.calls.length;

    h.reportRoom(BEDROOM, 22.0);
    h.reportRoom(LIVING_ROOM, 20.4);
    await flush();
    expect(h.ha.calls.length).toBe(callsAfterEntry);
  });

  test("defrost records delivered cool truthfully, not as an off", async () => {
    const base = roomOptions({ defrost: true });
    const options = makeOptions({
      hvacEntities: roomEntities.map((entity) => ({
        ...entity,
        defrost: entity.entityId === LIVING_ROOM,
      })),
      heating: base.heating,
    });
    const h = harness(options);
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();

    h.sendConditions(21.0, -1.0);
    await flush();
    expect(h.state).toBe("defrosting");

    const rooms = h.roomLimits.status().rooms;
    expect(rooms.find((room) => room.entityId === LIVING_ROOM)?.lastDelivered).toBe("cool");
    expect(rooms.find((room) => room.entityId === BEDROOM)?.lastDelivered).toBe("off");
  });
});

// ---------------------------------------------------------------------------
// Partial delivery / protection ownership
// ---------------------------------------------------------------------------

describe("Room limits - partial heat delivery", () => {
  test("a delivered heat mode stays owned for protection when a later settings step fails", async () => {
    const options = roomOptions();
    options.heating.rules = [
      {
        conditions: { outdoorTemp: { gt: 10 } },
        actions: { includeUnits: [LIVING_ROOM] },
      },
    ];
    const h = harness(options);
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.ha.failNext.set(`${BEDROOM}::climate.set_temperature`, 1);
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();

    // Mode heat reached the unit, temperature failed: not a fully configured
    // start, but the unit must remain owned for protection.
    expect(h.ha.servicesFor(BEDROOM)).toContain("climate.set_hvac_mode");
    expect(h.ha.servicesFor(BEDROOM)).not.toContain("climate.set_temperature");

    h.sendConditions(21.5, 11.0);
    await flush();
    // The outdoor exclusion must stop the partially-configured owned unit.
    expect(turnOffs(h, BEDROOM)).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// Room-only expiry still obeys schedule/mode gates
// ---------------------------------------------------------------------------

describe("Room limits - room-only expiry gates", () => {
  test("an expiry/tick at the hall cutoff cannot start room heat", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(22.0, 5.0); // hall at/above cutoff: no demand
    await flush();
    advanceStartup(h);
    h.actor.send({ type: "ROOM_LIMITS_TICK" } as never);
    await flush();
    expect(h.ha.servicesFor(LIVING_ROOM)).not.toContain("climate.set_hvac_mode");
    expect(h.ha.servicesFor(BEDROOM)).not.toContain("climate.set_hvac_mode");
  });

  test("an expiry/tick outside active hours cannot start room heat", async () => {
    const options = roomOptions();
    setSystemTime(new Date(2026, 0, 15, 23, 30, 0));
    const h = (active = new Harness(options));
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    h.actor.send({ type: "ROOM_LIMITS_TICK" } as never);
    await flush();
    expect(h.ha.servicesFor(LIVING_ROOM)).not.toContain("climate.set_hvac_mode");
    expect(h.ha.servicesFor(BEDROOM)).not.toContain("climate.set_hvac_mode");
  });

  test("an expiry/tick with the system off cannot start room heat", async () => {
    const options = roomOptions();
    options.systemMode = SystemMode.OFF;
    const h = harness(options);
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    h.actor.send({ type: "ROOM_LIMITS_TICK" } as never);
    await flush();
    expect(h.ha.servicesFor(LIVING_ROOM)).not.toContain("climate.set_hvac_mode");
    expect(h.ha.servicesFor(BEDROOM)).not.toContain("climate.set_hvac_mode");
  });

  test("an expiry/tick during cooling never commands room heat", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(24.0, 20.0); // cooling demand
    await flush();
    advanceStartup(h);
    h.actor.send({ type: "ROOM_LIMITS_TICK" } as never);
    await flush();
    expect(h.ha.servicesFor(LIVING_ROOM)).not.toContain("climate.set_hvac_mode");
    expect(h.ha.servicesFor(BEDROOM)).not.toContain("climate.set_hvac_mode");
  });
});

// ---------------------------------------------------------------------------
// Failed stop retry / defrost latch retention
// ---------------------------------------------------------------------------

describe("Room limits - retry and latch retention", () => {
  test("a failed room stop is retried by the bounded tick and then delivered", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();

    h.ha.failNext.set(`${BEDROOM}::climate.turn_off`, 3);
    h.reportRoom(BEDROOM, 22.0);
    await waitUntil(() => h.ha.attemptsFor(BEDROOM, "climate.turn_off") >= 3);
    await flush();
    expect(
      h.roomLimits.status().rooms.find((room) => room.entityId === BEDROOM)
        ?.pendingOff,
    ).toBe(true);
    expect(turnOffs(h, BEDROOM)).toBe(0);

    // The pending stop's bounded retry delivers on a later tick.
    h.advance(60_000);
    await waitUntil(() => turnOffs(h, BEDROOM) >= 1);
    await flush();
    const room = h.roomLimits
      .status()
      .rooms.find((entry) => entry.entityId === BEDROOM);
    expect(room?.pendingOff).toBe(false);
    expect(room?.cooldownUntil).toBeDefined();
  });

  test("defrost completion and abort preserve the warm latch", async () => {
    const h = harness(roomOptions({ defrost: true }));
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 22.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();
    expect(h.roomLimits.isInhibited(BEDROOM)).toBe(true);

    h.sendConditions(21.0, -1.0); // enter defrost
    await flush();
    expect(h.state).toBe("defrosting");
    expect(h.roomLimits.isInhibited(BEDROOM)).toBe(true);

    h.actor.send({ type: "DEFROST_COMPLETE" } as never);
    await flush();
    expect(h.roomLimits.isInhibited(BEDROOM)).toBe(true);

    // A second cycle aborted by an explicit off must also keep the latch.
    h.sendConditions(21.0, -1.0);
    await flush();
    if (h.state === "defrosting") {
      h.actor.send({ type: "OFF" } as never);
      await flush();
    }
    expect(h.roomLimits.isInhibited(BEDROOM)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Manual bypass / reconnect ownership
// ---------------------------------------------------------------------------

describe("Room limits - manual bypass and observed ownership", () => {
  test("manual heat bypasses room limits but still updates the latch", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 22.0, [BEDROOM]: 22.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    advanceStartup(h);
    await flush();

    h.actor.send({ type: "MANUAL_OVERRIDE", mode: HVACMode.HEAT } as never);
    await flush();

    // Explicit manual heat is not vetoed by the hidden room limit.
    expect(h.ha.servicesFor(LIVING_ROOM)).toContain("climate.set_hvac_mode");
    const summary = h.context.roomLimits as Record<
      string,
      { inhibited: boolean }
    >;
    expect(summary[LIVING_ROOM].inhibited).toBe(true);
  });

  test("ordinary room/probe events do not replay stale observed ownership", async () => {
    const h = harness(roomOptions({ defrost: true }));
    const roomReading = (raw: string, offsetMs: number) => [
      {
        entityId: BEDROOM,
        sensorId: BEDROOM_SENSOR,
        rawState: raw,
        reportedAt: new Date(Date.now() + offsetMs).getTime(),
        hasReading: true,
      },
    ];

    // Initialization snapshot claims the observed heat as managed.
    h.actor.send({
      type: "ROOM_READINGS",
      readings: roomReading("20.0", -1),
      evaluate: false,
      observedUnits: { [BEDROOM]: "heat" },
    } as never);
    await flush();

    // A real room-limit stop is delivered and ownership is released.
    h.reportRoom(BEDROOM, 22.0);
    await flush();
    expect(turnOffs(h, BEDROOM)).toBe(1);

    // Ordinary room event and a probe/tick event carry no new observed-unit
    // snapshot: neither may resurrect the old observed heat ownership.
    h.actor.send({
      type: "ROOM_READINGS",
      readings: roomReading("22.0", 100),
      evaluate: false,
    } as never);
    await flush();
    h.actor.send({ type: "ROOM_LIMITS_TICK" } as never);
    await flush();

    // With no managed heating left, this must not become phantom defrost
    // evidence (the hall may still request ordinary heating).
    h.sendConditions(21.0, -1.0);
    await flush();
    expect(h.state).not.toBe("defrosting");
  });

  test("observed running unit on reconnect is managed and stopped when warm", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.5, 5.0); // idle: no hall demand
    await flush();
    advanceStartup(h);
    await flush();
    expect(h.state).toBe("idle");

    h.sendReconnected([
      { entityId: BEDROOM, state: "heat" },
      { entityId: LIVING_ROOM, state: "off" },
    ]);
    h.reportRoom(BEDROOM, 22.0);
    await flush();

    // The run was observed (not started by HAG in this process) and is warm:
    // it is stopped explicitly.
    expect(turnOffs(h, BEDROOM)).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// Backward compatibility
// ---------------------------------------------------------------------------

describe("Room limits - disabled feature keeps legacy behaviour", () => {
  test("a config without roomLimits still heats every selected unit and ignores warm room sensors", async () => {
    const base = makeOptions();
    const heating = { ...base.heating };
    delete heating.defrost;
    delete heating.roomLimits;
    const options = makeOptions({
      hvacEntities: [
        { entityId: LIVING_ROOM, enabled: true, defrost: false },
        { entityId: BEDROOM, enabled: true, defrost: false },
      ],
      heating,
    });
    const h = harness(options);
    h.sendConditions(21.0, 5.0);
    await flush();

    expect(h.ha.servicesFor(LIVING_ROOM)).toContain("climate.set_hvac_mode");
    expect(h.ha.servicesFor(BEDROOM)).toContain("climate.set_hvac_mode");
    expect(h.ha.wire.filter((call) => call.service === "climate.turn_off")).toEqual([]);
  });
});
