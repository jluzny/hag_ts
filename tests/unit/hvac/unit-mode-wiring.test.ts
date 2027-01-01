/**
 * Live climate-unit mode observation wiring.
 *
 * Room-limit self-off detection needs UNIT_MODE_OBSERVED even when the opt-in
 * off deduplication is disabled, because a unit switching itself off (e.g. its
 * sleep timer) is only reported as a live state change. Observation stays off
 * only when both features are disabled.
 */

import { describe, expect, test } from "bun:test";
import { HVACController } from "../../../src/hvac/controller.ts";
import { type HvacOptions } from "../../../src/config/config.ts";
import { LIVING_ROOM, makeOptions } from "./harness.ts";

type StateChangedHandler = (
  entityId: string,
  oldState: string,
  newState: string,
  data?: unknown,
) => void;

const capture = (options: HvacOptions) => {
  let handler: StateChangedHandler | undefined;
  const sent: Array<Record<string, unknown>> = [];
  const haClient = {
    onStateChanged: (callback: StateChangedHandler) => {
      handler = callback;
    },
  };
  const stateMachine = {
    send: (event: Record<string, unknown>) => {
      sent.push(event);
    },
  };
  const controller = new HVACController(
    options,
    {} as never,
    haClient as never,
    stateMachine as never,
    {} as never,
    {} as never,
  );
  (
    controller as unknown as { setupUnitModeEventHandling: () => void }
  ).setupUnitModeEventHandling();
  return { handler, sent };
};

describe("Live unit-mode observation wiring", () => {
  test("room limits alone enable UNIT_MODE_OBSERVED even without off deduplication", () => {
    const options = makeOptions();
    options.offCommandDeduplication = undefined;
    options.heating.roomLimits = {
      enabled: true,
      stopAtOrAbove: 21.3,
      resumeAtOrBelow: 20.7,
      minimumOffSeconds: 600,
    };

    const { handler, sent } = capture(options);

    expect(handler).toBeDefined();
    handler?.(LIVING_ROOM, "heat", "off", {});
    expect(sent).toEqual([
      { type: "UNIT_MODE_OBSERVED", entityId: LIVING_ROOM, mode: "off" },
    ]);
  });

  test("off deduplication alone still enables it", () => {
    const options = makeOptions({ offCommandDeduplication: true });

    const { handler } = capture(options);

    expect(handler).toBeDefined();
  });

  test("neither feature leaves live unit-mode observation off", () => {
    const options = makeOptions();
    options.offCommandDeduplication = undefined;
    delete (options.heating as { roomLimits?: unknown }).roomLimits;

    const { handler } = capture(options);

    expect(handler).toBeUndefined();
  });
});
