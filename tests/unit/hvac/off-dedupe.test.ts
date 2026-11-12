/**
 * Opt-in global off-command deduplication.
 *
 * The feature is deliberately evidence-based: only a successful off
 * acknowledgement or a fresh startup/reconnect snapshot may establish an `off`
 * account, while a live heat/cool observation clears it. Failed or ambiguous
 * attempts stay pending and must never be suppressed.
 */

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { type HvacOptions } from "../../../src/config/config.ts";
import { HVACMode } from "../../../src/types/common.ts";
import {
  BASE_DATE,
  BEDROOM,
  DISABLED,
  Harness,
  LIVING_ROOM,
  flush,
  makeOptions,
  waitUntil,
} from "./harness.ts";

let active: Harness | undefined;

const dedupeOptions = (
  overrides: Partial<HvacOptions> = {},
): HvacOptions =>
  makeOptions({
    // 10:00 is outside this window: every evaluation asks for a global off.
    activeHours: { start: 8, startWeekday: 8, end: 9 },
    offCommandDeduplication: true,
    ...overrides,
  });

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

const offCalls = (h: Harness): string[] =>
  h.ha.calls
    .filter((call) => call.service === "climate.turn_off")
    .map((call) => call.entityId);

describe("Off deduplication - repeated global offs", () => {
  test("repeated outside-hours evaluations send one off per enabled unit", async () => {
    const h = harness(dedupeOptions());

    h.sendConditions(21.5, 5.0);
    await flush();
    expect(offCalls(h)).toEqual([LIVING_ROOM, BEDROOM]);

    // Two more identical evaluations command nothing.
    h.sendConditions(21.5, 5.0);
    await flush();
    h.sendConditions(21.5, 5.0);
    await flush();

    expect(offCalls(h)).toEqual([LIVING_ROOM, BEDROOM]);
    expect(offCalls(h)).not.toContain(DISABLED);
  });

  test("the default flag false preserves the legacy repeated-off behaviour", async () => {
    const h = harness(
      makeOptions({
        activeHours: { start: 8, startWeekday: 8, end: 9 },
      }),
    );

    h.sendConditions(21.5, 5.0);
    await flush();
    h.sendConditions(21.5, 5.0);
    await flush();

    expect(offCalls(h)).toEqual([
      LIVING_ROOM,
      BEDROOM,
      LIVING_ROOM,
      BEDROOM,
    ]);
  });

  test("a fresh reconnect snapshot saying off suppresses the first redundant off", async () => {
    const h = harness(dedupeOptions());

    h.sendReconnected([
      { entityId: LIVING_ROOM, state: "off" },
      { entityId: BEDROOM, state: "off" },
    ]);
    await flush();

    expect(offCalls(h)).toEqual([]);
  });

  test("a reconnect snapshot that could not read a unit leaves it unaccounted", async () => {
    const h = harness(dedupeOptions());
    h.sendConditions(21.5, 5.0);
    await flush();
    expect(offCalls(h)).toEqual([LIVING_ROOM, BEDROOM]);

    // Only the living room was read back; the bedroom is unknown and must be
    // commanded off again rather than deduped away.
    h.sendReconnected([{ entityId: LIVING_ROOM, state: "off" }]);
    await flush();

    expect(offCalls(h)).toEqual([LIVING_ROOM, BEDROOM, BEDROOM]);
  });
});

describe("Off deduplication - reliable observations and retries", () => {
  test("any live non-off mode clears the off account; HA clock skew is irrelevant", async () => {
    const h = harness(dedupeOptions());
    h.sendConditions(21.5, 5.0);
    await flush();
    expect(offCalls(h)).toEqual([LIVING_ROOM, BEDROOM]);

    // Manual/device changes to non-off modes: every non-off observation clears
    // the account. The deliberately skewed timestamp must not matter because
    // the ledger uses local receive order, not HA's clock.
    h.sendUnitMode(LIVING_ROOM, "heat", Date.now() - 3_600_000);
    h.sendUnitMode(BEDROOM, "auto", Date.now() - 7_200_000);
    h.sendConditions(21.5, 5.0);
    await flush();

    expect(offCalls(h)).toEqual([
      LIVING_ROOM,
      BEDROOM,
      LIVING_ROOM,
      BEDROOM,
    ]);
  });

  test("a live unknown/unavailable observation owes a retry", async () => {
    const h = harness(dedupeOptions());
    h.sendConditions(21.5, 5.0);
    await flush();
    expect(offCalls(h)).toEqual([LIVING_ROOM, BEDROOM]);

    h.sendUnitMode(LIVING_ROOM, "unavailable");
    h.sendConditions(21.5, 5.0);
    await flush();

    // Uncertainty is not evidence of off: only the uncertain unit is re-sent.
    expect(offCalls(h)).toEqual([LIVING_ROOM, BEDROOM, LIVING_ROOM]);
  });

  test("a live off observation does not establish a new off account", async () => {
    const h = harness(dedupeOptions());
    h.sendConditions(21.5, 5.0);
    await flush();
    expect(offCalls(h)).toEqual([LIVING_ROOM, BEDROOM]);

    // A stray off event is not proof of a unit HAG never successfully
    // commanded; it must not manufacture an account.
    h.sendUnitMode(LIVING_ROOM, "off");
    h.sendUnitMode(BEDROOM, "off");
    h.sendConditions(21.5, 5.0);
    await flush();

    expect(offCalls(h)).toEqual([LIVING_ROOM, BEDROOM]);
  });

  test("an in-flight off batch is not duplicated by another evaluation", async () => {
    const h = harness(dedupeOptions());
    h.ha.deferOffAck = true;

    h.sendConditions(21.5, 5.0);
    await waitUntil(() => h.ha.pendingOffAcks() > 0);
    h.sendConditions(21.5, 5.0);
    await flush();

    // The in-flight batch already covers both units; no duplicate request is
    // enqueued while its acknowledgement is outstanding.
    expect(h.ha.attemptsFor(LIVING_ROOM, "climate.turn_off")).toBe(1);
    expect(h.ha.attemptsFor(BEDROOM, "climate.turn_off")).toBe(0);

    h.ha.releaseOffAck();
    await flush();
    expect(offCalls(h)).toEqual([LIVING_ROOM, BEDROOM]);
  });

  test("a failed off schedules a bounded serialized retry without a sensor event", async () => {
    const h = harness(dedupeOptions());
    h.ha.failFor.add(LIVING_ROOM);

    h.sendConditions(21.5, 5.0);
    await waitUntil(
      () => h.ha.attemptsFor(LIVING_ROOM, "climate.turn_off") >= 3,
    );
    expect(h.ha.attemptsFor(LIVING_ROOM, "climate.turn_off")).toBe(3);

    h.ha.failFor.delete(LIVING_ROOM);
    // No new sensor/condition event: the bounded one-shot retry must drain the
    // still-owed off.
    h.advance(60_000);
    await waitUntil(
      () => h.ha.attemptsFor(LIVING_ROOM, "climate.turn_off") >= 4,
    );

    expect(h.ha.attemptsFor(LIVING_ROOM, "climate.turn_off")).toBe(4);
    expect(h.ha.attemptsFor(BEDROOM, "climate.turn_off")).toBe(1);
  });

  test("global off retry rounds are bounded and do not storm", async () => {
    const h = harness(dedupeOptions());
    h.ha.failFor.add(LIVING_ROOM);

    h.sendConditions(21.5, 5.0);
    await waitUntil(
      () => h.ha.attemptsFor(LIVING_ROOM, "climate.turn_off") >= 3,
    );

    for (const expected of [6, 9, 12]) {
      h.advance(60_000);
      await waitUntil(
        () => h.ha.attemptsFor(LIVING_ROOM, "climate.turn_off") >= expected,
      );
    }
    // One extra interval must not schedule a fifth round.
    h.advance(60_000);
    await flush();

    expect(h.ha.attemptsFor(LIVING_ROOM, "climate.turn_off")).toBe(12);
  });

  test("a failed off stays pending and is retried despite earlier successful offs", async () => {
    const h = harness(dedupeOptions());
    h.ha.failFor.add(LIVING_ROOM);

    h.sendConditions(21.5, 5.0);
    await waitUntil(
      () => h.ha.attemptsFor(LIVING_ROOM, "climate.turn_off") >= 3,
    );
    expect(h.ha.attemptsFor(LIVING_ROOM, "climate.turn_off")).toBe(3);
    expect(h.ha.attemptsFor(BEDROOM, "climate.turn_off")).toBe(1);

    h.ha.failFor.delete(LIVING_ROOM);
    h.sendConditions(21.5, 5.0);
    await waitUntil(
      () => h.ha.attemptsFor(LIVING_ROOM, "climate.turn_off") >= 4,
    );

    // The failed unit is retried; the reliably off unit is not.
    expect(h.ha.attemptsFor(LIVING_ROOM, "climate.turn_off")).toBe(4);
    expect(h.ha.attemptsFor(BEDROOM, "climate.turn_off")).toBe(1);
  });

  test("defrost forced-cool and shutdown commands are not deduped", async () => {
    const h = harness(
      dedupeOptions({
        activeHours: { start: 9, startWeekday: 9, end: 23 },
      }),
    );

    // Establish a reliable off account for both units first.
    h.sendReconnected([
      { entityId: LIVING_ROOM, state: "off" },
      { entityId: BEDROOM, state: "off" },
    ]);
    await flush();

    // Cold outdoor + heating demand enters defrost even though both units are
    // accounted off. The forced cool and the shutdown off must still be sent.
    h.sendConditions(20.5, -3.0);
    await flush();

    expect(h.state).toBe("defrosting");
    expect(
      h.ha.callsFor(LIVING_ROOM).some(
        (call) =>
          call.service === "climate.set_hvac_mode" &&
          call.data?.hvac_mode === "cool",
      ),
    ).toBe(true);
    expect(h.ha.wireFor(BEDROOM)).toContain("climate.turn_off");
  });

  test("manual override is not converted into a deduped shutdown", async () => {
    const h = harness(dedupeOptions());
    h.sendConditions(21.5, 5.0);
    await flush();
    expect(offCalls(h)).toEqual([LIVING_ROOM, BEDROOM]);

    h.actor.send({ type: "MODE_CHANGE", mode: HVACMode.HEAT } as never);
    h.sendConditions(21.5, 5.0);
    await flush();

    // The manual override guard wins over the outside-hours off; no new off is
    // sent for either unit.
    expect(offCalls(h)).toEqual([LIVING_ROOM, BEDROOM]);
  });
});

describe("Off deduplication - ledger-driven drain", () => {
  test("a fully successful batch still drains a unit newly owed outside its targets", async () => {
    const h = harness(dedupeOptions());
    // Defer the acknowledgement so the reconnect-triggered batch is in flight
    // while the living room is already reliably off and the bedroom is owed.
    h.ha.deferOffAck = true;
    h.sendReconnected([{ entityId: LIVING_ROOM, state: "off" }]);
    await waitUntil(() => h.ha.pendingOffAcks() > 0);
    expect(h.ha.attemptsFor(BEDROOM, "climate.turn_off")).toBe(1);
    expect(h.ha.attemptsFor(LIVING_ROOM, "climate.turn_off")).toBe(0);

    // A live heat arrives while the off batch is in flight, for a unit outside
    // the batch's original targets (the living room was skipped as accounted).
    h.sendUnitMode(LIVING_ROOM, "heat");
    // A concurrent evaluation is suppressed: the in-flight batch covers only
    // the bedroom, so its completion must re-read the ledger.
    h.sendConditions(21.5, 5.0);
    await flush();
    expect(h.ha.attemptsFor(LIVING_ROOM, "climate.turn_off")).toBe(0);

    h.ha.releaseOffAck();
    await flush();
    // The original batch fully succeeded (per-batch failure list is empty).
    expect(offCalls(h)).toEqual([BEDROOM]);
    expect(h.ha.attemptsFor(BEDROOM, "climate.turn_off")).toBe(1);

    // The bounded drain commands only the newly owed unit, 60 s later.
    h.advance(60_000);
    await waitUntil(
      () => h.ha.attemptsFor(LIVING_ROOM, "climate.turn_off") >= 1,
    );
    expect(offCalls(h)).toEqual([BEDROOM, LIVING_ROOM]);
    expect(h.ha.attemptsFor(BEDROOM, "climate.turn_off")).toBe(1);

    // Nothing else is owed: no further off storm.
    h.advance(60_000);
    await flush();
    expect(h.ha.attemptsFor(LIVING_ROOM, "climate.turn_off")).toBe(1);
    expect(h.ha.attemptsFor(BEDROOM, "climate.turn_off")).toBe(1);
  });

  test("a ledger-driven drain is bounded and never becomes an off storm", async () => {
    const h = harness(dedupeOptions());
    h.ha.failFor.add(LIVING_ROOM);
    h.ha.deferOffAck = true;
    h.sendReconnected([{ entityId: LIVING_ROOM, state: "off" }]);
    await waitUntil(() => h.ha.pendingOffAcks() > 0);
    h.sendUnitMode(LIVING_ROOM, "heat");
    h.sendConditions(21.5, 5.0);
    await flush();

    h.ha.releaseOffAck();
    await flush();
    expect(offCalls(h)).toEqual([BEDROOM]);

    // The drain starts 60 s after the fully successful original batch.
    h.advance(60_000);
    await waitUntil(
      () => h.ha.attemptsFor(LIVING_ROOM, "climate.turn_off") >= 3,
    );
    for (const expected of [6, 9, 12]) {
      h.advance(60_000);
      await waitUntil(
        () => h.ha.attemptsFor(LIVING_ROOM, "climate.turn_off") >= expected,
      );
    }
    // One extra interval must not schedule a further round.
    h.advance(60_000);
    await flush();
    expect(h.ha.attemptsFor(LIVING_ROOM, "climate.turn_off")).toBe(12);
    expect(h.ha.attemptsFor(BEDROOM, "climate.turn_off")).toBe(1);
  });

  test("the drain does not turn a unit off while room demand is active", async () => {
    const h = harness(
      makeOptions({
        offCommandDeduplication: true,
        activeHours: { start: 9, startWeekday: 9, end: 23 },
      }),
    );
    h.sendReconnected([{ entityId: LIVING_ROOM, state: "off" }]);
    await flush();

    h.ha.deferOffAck = true;
    h.sendConditions(22.0, 5.0); // warm hall: global off for the bedroom only
    await waitUntil(() => h.ha.pendingOffAcks() > 0);
    h.sendUnitMode(LIVING_ROOM, "heat");
    h.sendConditions(21.0, 5.0); // demand resumes before the batch completes
    await flush();

    h.ha.releaseOffAck();
    await flush();
    expect(offCalls(h)).toEqual([BEDROOM]);

    // The armed drain re-evaluates ordinary gates: heating demand means no off.
    h.advance(60_000);
    await flush();
    expect(offCalls(h)).toEqual([BEDROOM]);
  });
});
