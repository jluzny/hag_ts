/**
 * Deterministic queue-race regressions for room limits.
 *
 * The existing queue abandons batches that are already enqueued when a
 * fail-safe off arrives. The defect these tests pin is the *decision* gap: heat
 * decided/computed before the off, but enqueued only after the off ran, must
 * still never reach the wire. Every execution path captures a decision epoch
 * before its first await and re-checks it at send time.
 */

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { type HvacOptions } from "../../../src/config/config.ts";
import {
  BASE_DATE,
  BEDROOM,
  BEDROOM_SENSOR,
  Harness,
  LIVING_ROOM,
  LIVING_ROOM_SENSOR,
  flush,
  makeOptions,
  waitUntil,
} from "./harness.ts";

let active: Harness | undefined;

const harness = (options: HvacOptions): Harness => {
  setSystemTime(BASE_DATE);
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

const legacyRaceOptions = (): HvacOptions => {
  const base = makeOptions();
  const heating = { ...base.heating };
  delete heating.defrost;
  heating.rules = [
    {
      conditions: { outdoorTemp: { gt: 10 } },
      actions: { includeUnits: [LIVING_ROOM] },
    },
  ];
  return makeOptions({
    hvacEntities: [
      { entityId: LIVING_ROOM, enabled: true, defrost: false },
      { entityId: BEDROOM, enabled: true, defrost: false },
    ],
    heating,
  });
};

const roomOptions = (): HvacOptions => {
  const base = makeOptions();
  const heating = { ...base.heating };
  delete heating.defrost;
  heating.rules = [
    {
      conditions: { outdoorTemp: { gt: 10 } },
      actions: { includeUnits: [LIVING_ROOM] },
    },
  ];
  heating.roomLimits = {
    enabled: true,
    stopAtOrAbove: 21.3,
    resumeAtOrBelow: 20.7,
    minimumOffSeconds: 600,
  };
  return makeOptions({
    hvacEntities: [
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
    ],
    heating,
  });
};

const lastOffIndex = (h: Harness): number => {
  const wire = h.ha.wire;
  for (let i = wire.length - 1; i >= 0; i--) {
    if (wire[i].service === "climate.turn_off") return i;
  }
  return -1;
};

const heatAfter = (h: Harness, index: number) =>
  h.ha.wire
    .slice(index + 1)
    .filter((call) => call.service === "climate.set_hvac_mode");

const turnOffs = (h: Harness, entityId: string) =>
  h.ha
    .callsFor(entityId)
    .filter((call) => call.service === "climate.turn_off").length;

// ---------------------------------------------------------------------------
// Start decision pending -> global off -> stale heat must not land
// ---------------------------------------------------------------------------

describe("Queue race - start decision pending then global off", () => {
  test("heat computed before a superseding off never reaches the wire afterwards", async () => {
    const h = harness(legacyRaceOptions());
    h.sendConditions(21.0, 5.0);
    await flush();
    h.advance(600_000);
    await flush();
    expect(h.ha.servicesFor(LIVING_ROOM)).toContain("climate.set_hvac_mode");
    expect(h.ha.servicesFor(BEDROOM)).toContain("climate.set_hvac_mode");

    // A heat decision is in flight (blocked in the client's state read) while
    // the next decision (exclusion for the bedroom) is enqueued behind it.
    h.ha.deferGetState = true;
    h.sendConditions(21.0, 11.0);
    await waitUntil(() => h.ha.pendingGetState() > 0);

    // Reconnect claims both units running, so the bedroom becomes an excluded
    // owned unit; that stop batch waits behind the blocked heat.
    h.sendReconnected([
      { entityId: LIVING_ROOM, state: "heat" },
      { entityId: BEDROOM, state: "heat" },
    ]);
    await flush();

    // Global off while the older heat decision is still awaiting.
    h.sendConditions(22.0, 11.0);
    await waitUntil(() => lastOffIndex(h) >= 0);

    h.ha.releaseGetState();
    await flush();

    const offIndex = lastOffIndex(h);
    expect(offIndex).toBeGreaterThanOrEqual(0);
    expect(heatAfter(h, offIndex)).toEqual([]);
  });
});

describe("Queue race - per-entity supersession during heat follow-up steps", () => {
  test("a newer warm reading prevents stale temperature/preset calls after mode delivery", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();

    // Block the start batch in the client state read, then make the bedroom
    // warm while the mode command is still pending.
    h.ha.deferGetState = true;
    h.advance(600_000);
    await waitUntil(() => h.ha.pendingGetState() > 0);

    h.reportRoom(BEDROOM, 22.0);
    await flush();
    h.ha.releaseGetState();
    await flush();

    // The already-issued mode may reach the device, but the stale follow-up
    // settings for this entity must not, and the warm stop takes over.
    expect(h.ha.servicesFor(BEDROOM)).not.toContain("climate.set_temperature");
    expect(h.ha.servicesFor(BEDROOM)).not.toContain("climate.set_preset_mode");
    expect(turnOffs(h, BEDROOM)).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// Rejoin decision pending -> global off -> stale heat must not land
// ---------------------------------------------------------------------------

describe("Queue race - continuation rejoin pending then global off", () => {
  test("a released room's rejoin heat does not land after a newer global off", async () => {
    const h = harness(roomOptions());
    h.reportRooms({ [LIVING_ROOM]: 20.0, [BEDROOM]: 20.0 });
    h.sendConditions(21.0, 5.0);
    await flush();
    h.advance(600_000);
    await flush();
    expect(h.ha.servicesFor(BEDROOM)).toContain("climate.set_hvac_mode");

    // Room-limit stop, hall in the hysteresis band (continuation) and release
    // below the resume threshold: a rejoin heat is decided.
    h.reportRoom(BEDROOM, 22.0);
    await flush();
    h.sendConditions(21.5, 5.0);
    h.reportRoom(BEDROOM, 20.6);
    await flush();

    // Block the rejoin's client state read, then supersede with a global off.
    h.ha.deferGetState = true;
    h.advance(600_000);
    await waitUntil(() => h.ha.pendingGetState() > 0);

    h.sendConditions(22.0, 5.0);
    await waitUntil(() => lastOffIndex(h) >= 0);
    h.ha.releaseGetState();
    await flush();

    const offIndex = lastOffIndex(h);
    expect(offIndex).toBeGreaterThanOrEqual(0);
    expect(heatAfter(h, offIndex)).toEqual([]);
  });
});
