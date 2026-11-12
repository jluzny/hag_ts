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
