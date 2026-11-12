import { describe, expect, test } from "bun:test";
import {
  createRunConfig,
  evaluateCliGate,
  parseCliArgs,
  runHeatingSensorTest,
  type HeatingSensorTestConfig,
  type HeatingSensorTestDeps,
  type HeatingSensorTestEvent,
  type FetchInit,
  type HeatingSensorTestSummary,
} from "../../../scripts/heating-sensor-test.ts";

const TARGET = "climate.living_room_ac";
const SENSOR = "sensor.living_room_ac_temperature";
const OTHER = "climate.bedroom_ac";
const START = Date.UTC(2026, 10, 11, 6, 0, 0);
const SYNTHETIC_TOKEN = ["synthetic", "ha", "token", "0123456789"].join("_");
const REST_URL = "http://ha.invalid.example/api";
const RAW_SECRET = "RAW_ERROR_MUST_NOT_LEAK";

interface FakeEntity {
  state: string;
  attributes: Record<string, unknown>;
  lastChanged: number;
  lastUpdated: number;
  lastReported: number;
}

interface ServiceCall {
  entityId: string;
  mode: string;
}

class FakeClock {
  current: number;
  sleepCalls: number[] = [];
  onSleep?: (ms: number) => void;

  constructor(start = START) {
    this.current = start;
  }

  now = (): number => this.current;

  sleep = async (ms: number, signal?: AbortSignal): Promise<void> => {
    this.sleepCalls.push(ms);
    const hook = this.onSleep;
    this.onSleep = undefined;
    hook?.(ms);
    if (signal?.aborted) throw new Error("aborted");
    this.current += ms;
    if (signal?.aborted) throw new Error("aborted");
  };
}

function climateAttributes(temperature: number): Record<string, unknown> {
  return {
    hvac_modes: ["off", "heat", "cool"],
    temperature,
    fan_mode: "auto",
    preset_mode: null,
    current_temperature: 21,
  };
}

function sensorAttributes(): Record<string, unknown> {
  return {
    unit_of_measurement: "°C",
    device_class: "temperature",
  };
}

function apiState(
  entityId: string,
  entity: FakeEntity,
): Record<string, unknown> {
  return {
    entity_id: entityId,
    state: entity.state,
    attributes: entity.attributes,
    last_changed: new Date(entity.lastChanged).toISOString(),
    last_updated: new Date(entity.lastUpdated).toISOString(),
    last_reported: new Date(entity.lastReported).toISOString(),
  };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

class FakeHa {
  entities = new Map<string, FakeEntity>();
  calls: ServiceCall[] = [];
  targetReads = 0;
  sensorReads = 0;
  startHandler: (ha: FakeHa) => Response | Promise<Response> = (ha) => {
    ha.setMode(TARGET, "heat");
    return new Response(null, { status: 200 });
  };
  offHandler: (ha: FakeHa) => Response | Promise<Response> = (ha) => {
    ha.setMode(TARGET, "off");
    return new Response(null, { status: 200 });
  };
  targetReadHook?: (ha: FakeHa, read: number) => void;
  sensorReadHook?: (ha: FakeHa, read: number) => void;

  constructor(public clock: FakeClock) {
    const old = clock.now() - 3_600_000;
    this.setEntity(TARGET, "off", climateAttributes(21), old);
    this.setEntity(SENSOR, "21.0", sensorAttributes(), old);
    this.setEntity(OTHER, "off", climateAttributes(21), old);
  }

  setEntity(
    entityId: string,
    state: string,
    attributes: Record<string, unknown>,
    timestamp: number,
  ): void {
    this.entities.set(entityId, {
      state,
      attributes,
      lastChanged: timestamp,
      lastUpdated: timestamp,
      lastReported: timestamp,
    });
  }

  setMode(entityId: string, state: string): void {
    const entity = this.entities.get(entityId);
    if (!entity) throw new Error("missing entity");
    entity.state = state;
    entity.lastChanged = this.clock.now();
    entity.lastUpdated = this.clock.now();
    entity.lastReported = this.clock.now();
  }

  fetch = async (input: string, init?: FetchInit): Promise<Response> => {
    const url = new URL(input);
    if ((init?.method ?? "GET") === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        entity_id: string;
        hvac_mode: string;
      };
      this.calls.push({ entityId: body.entity_id, mode: body.hvac_mode });
      if (body.hvac_mode === "heat") return await this.startHandler(this);
      if (body.hvac_mode === "off") return await this.offHandler(this);
      return new Response(null, { status: 400 });
    }

    const match = url.pathname.match(/\/states\/(.+)$/);
    if (!match) return new Response(null, { status: 404 });
    const entityId = decodeURIComponent(match[1]);
    if (entityId === TARGET) {
      this.targetReads += 1;
      this.targetReadHook?.(this, this.targetReads);
    }
    if (entityId === SENSOR) {
      this.sensorReads += 1;
      this.sensorReadHook?.(this, this.sensorReads);
    }
    const entity = this.entities.get(entityId);
    if (!entity) return new Response(null, { status: 404 });
    return jsonResponse(apiState(entityId, entity));
  };
}

function makeConfig(
  overrides: Partial<HeatingSensorTestConfig> = {},
): HeatingSensorTestConfig {
  return {
    ...createRunConfig({
      restUrl: REST_URL,
      token: SYNTHETIC_TOKEN,
      sensorEntityId: SENSOR,
      otherEnabledEntityIds: [OTHER],
      durationMinutes: 1,
    }),
    pollIntervalMs: 15_000,
    startupTimeoutMs: 60_000,
    requestTimeoutMs: 2_000,
    cleanupBudgetMs: 60_000,
    cleanupReadbackMs: 5_000,
    cleanupPollMs: 1_000,
    cleanupAttempts: 3,
    cleanupRetryDelayMs: 500,
    lateSettleMs: 1_000,
    ...overrides,
  };
}

interface RunHarness {
  events: HeatingSensorTestEvent[];
  deps: HeatingSensorTestDeps;
  summary: HeatingSensorTestSummary;
}

async function run(
  ha: FakeHa,
  clock: FakeClock,
  config: HeatingSensorTestConfig,
  signal?: AbortSignal,
): Promise<RunHarness> {
  const events: HeatingSensorTestEvent[] = [];
  const deps: HeatingSensorTestDeps = {
    fetch: ha.fetch,
    now: clock.now,
    sleep: clock.sleep,
    emit: (event) => events.push(event),
  };
  const summary = await runHeatingSensorTest(config, deps, signal);
  return { events, deps, summary };
}

function diagnostics(
  events: HeatingSensorTestEvent[],
): Array<Extract<HeatingSensorTestEvent, { type: "diagnostic" }>> {
  return events.filter(
    (event): event is Extract<HeatingSensorTestEvent, { type: "diagnostic" }> =>
      event.type === "diagnostic",
  );
}

describe("heating sensor test CLI gates", () => {
  test("dry run is the default and performs no execution", () => {
    const args = parseCliArgs([]);
    expect(args.execute).toBe(false);
    expect(args.controllerPaused).toBe(false);
    expect(args.durationMinutes).toBe(30);
    expect(evaluateCliGate(args)).toEqual({ mode: "dry_run" });
  });

  test("execute requires the controller-paused acknowledgement", () => {
    const args = parseCliArgs(["--execute", "--config", "config/custom.yaml"]);
    expect(evaluateCliGate(args)).toEqual({
      mode: "refused",
      reason: "controller_paused_missing",
    });
  });

  test("execute requires an explicit config", () => {
    const args = parseCliArgs(["--execute", "--controller-paused"]);
    expect(evaluateCliGate(args)).toEqual({
      mode: "error",
      reason: "config_missing",
    });
  });

  test("both gates together select execution", () => {
    const args = parseCliArgs([
      "--execute",
      "--controller-paused",
      "--config",
      "config/custom.yaml",
      "--duration",
      "45",
    ]);
    expect(evaluateCliGate(args)).toEqual({ mode: "execute" });
    expect(args.durationMinutes).toBe(45);
  });

  for (const duration of ["0", "61", "abc"]) {
    test(`duration ${duration} is rejected before any call`, () => {
      const args = parseCliArgs([
        "--execute",
        "--controller-paused",
        "--config",
        "config/custom.yaml",
        "--duration",
        duration,
      ]);
      expect(evaluateCliGate(args)).toEqual({
        mode: "error",
        reason: "duration_invalid",
      });
    });
  }
});

describe("heating sensor test request handling", () => {
  for (const [label, body] of [
    ["empty", null],
    ["non-JSON", "not json"],
  ] as const) {
    test(`${label} 2xx service response is success without body parsing`, async () => {
      const clock = new FakeClock();
      const ha = new FakeHa(clock);
      ha.startHandler = (h) => {
        h.setMode(TARGET, "heat");
        return new Response(body, {
          status: 200,
          headers: body ? { "content-type": "text/plain" } : {},
        });
      };
      ha.offHandler = (h) => {
        h.setMode(TARGET, "off");
        return new Response(null, { status: 204 });
      };

      const { events, summary } = await run(ha, clock, makeConfig());

      expect(summary.outcome).toBe("completed");
      expect(summary.reason).toBe("planned_duration_completed");
      expect(summary.exitCode).toBe(0);
      expect(summary.cleanup).toBe("restored");
      expect(ha.calls.filter((call) => call.mode === "heat")).toHaveLength(1);
      const start = diagnostics(events).find(
        (event) => event.diagnostic.stage === "start_heat",
      );
      expect(start?.diagnostic.category).toBe("ok");
      expect(
        diagnostics(events).some(
          (event) =>
            event.diagnostic.stage === "start_heat" &&
            event.diagnostic.category === "invalid_json",
        ),
      ).toBe(false);
    });
  }

  test("ambiguous transport failure with heat applied settles and completes", async () => {
    const clock = new FakeClock();
    const ha = new FakeHa(clock);
    ha.startHandler = (h) => {
      h.setMode(TARGET, "heat");
      return Promise.reject(new Error(RAW_SECRET));
    };

    const { events, summary } = await run(ha, clock, makeConfig());

    expect(summary.outcome).toBe("completed");
    expect(summary.heatConfirmed).toBe(true);
    expect(summary.cleanup).toBe("restored");
    expect(summary.exitCode).toBe(0);
    expect(ha.calls.filter((call) => call.mode === "heat")).toHaveLength(1);
    const start = diagnostics(events).find(
      (event) => event.diagnostic.stage === "start_heat",
    );
    expect(start?.diagnostic.category).toBe("transport");
  });

  test("explicit 4xx aborts without retrying heat and still restores off", async () => {
    const clock = new FakeClock();
    const ha = new FakeHa(clock);
    ha.startHandler = () => new Response(null, { status: 401 });

    const { events, summary } = await run(ha, clock, makeConfig());

    expect(summary.outcome).toBe("failed");
    expect(summary.reason).toBe("http_4xx");
    expect(summary.heatAttempted).toBe(true);
    expect(summary.heatConfirmed).toBe(false);
    expect(summary.cleanup).toBe("restored");
    expect(summary.exitCode).toBe(1);
    expect(ha.calls.filter((call) => call.mode === "heat")).toHaveLength(1);
    expect(ha.calls.filter((call) => call.mode === "off")).toHaveLength(1);
    const start = diagnostics(events).find(
      (event) => event.diagnostic.stage === "start_heat",
    );
    expect(start?.diagnostic.category).toBe("http_4xx");
    expect(start?.diagnostic.status).toBe(401);
  });

  test("delayed state reporting settles heat and summarizes the first sensor report", async () => {
    const clock = new FakeClock();
    const ha = new FakeHa(clock);
    let sensorReported = false;
    ha.startHandler = () => new Response(null, { status: 200 });
    ha.targetReadHook = (h, read) => {
      if (
        h.calls.some((call) => call.mode === "heat") &&
        h.entities.get(TARGET)?.state === "off" &&
        read >= 4
      ) {
        h.setMode(TARGET, "heat");
      }
    };
    ha.sensorReadHook = (h) => {
      if (sensorReported) return;
      if (!h.calls.some((call) => call.mode === "heat")) return;
      const entity = h.entities.get(SENSOR);
      if (!entity) return;
      sensorReported = true;
      entity.state = "21.5";
      entity.lastChanged = START + 20_000;
      entity.lastUpdated = START + 20_000;
      entity.lastReported = START + 20_000;
    };

    const { summary } = await run(ha, clock, makeConfig());

    expect(summary.heatConfirmed).toBe(true);
    expect(summary.outcome).toBe("completed");
    expect(ha.targetReads).toBeGreaterThanOrEqual(4);
    expect(summary.firstSensorReportLatencyMs).toBe(20_000);
    expect(summary.sensor.changedValues).toEqual([21.5]);
    expect(summary.sensor.changes).toBe(1);
  });
});

describe("heating sensor test restoration", () => {
  test("delayed off reporting is retried by readback within one cleanup attempt", async () => {
    const clock = new FakeClock();
    const ha = new FakeHa(clock);
    let offReads = 0;
    ha.offHandler = () => new Response(null, { status: 200 });
    ha.targetReadHook = (h) => {
      if (!h.calls.some((call) => call.mode === "off")) return;
      offReads += 1;
      if (offReads >= 3) h.setMode(TARGET, "off");
    };

    const { summary } = await run(ha, clock, makeConfig());

    expect(summary.outcome).toBe("completed");
    expect(summary.cleanup).toBe("restored");
    expect(summary.cleanupAttempts).toBe(1);
    expect(summary.exitCode).toBe(0);
    expect(offReads).toBeGreaterThanOrEqual(3);
  });

  test("failed restoration is bounded, nonzero, and reported separately", async () => {
    const clock = new FakeClock();
    const ha = new FakeHa(clock);
    ha.offHandler = () => new Response(null, { status: 503 });

    const { summary } = await run(ha, clock, makeConfig());

    expect(summary.outcome).toBe("completed");
    expect(summary.cleanup).toBe("failed");
    expect(summary.cleanupAttempts).toBe(3);
    expect(summary.exitCode).toBe(2);
    expect(ha.calls.filter((call) => call.mode === "off")).toHaveLength(3);
    expect(ha.calls.filter((call) => call.mode === "heat")).toHaveLength(1);
  });

  test("late reappearance after an observed off forces another idempotent off", async () => {
    const clock = new FakeClock();
    const ha = new FakeHa(clock);
    let offCalls = 0;
    let offReads = 0;
    let reappeared = false;
    ha.offHandler = (h) => {
      offCalls += 1;
      h.setMode(TARGET, "off");
      return new Response(null, { status: 200 });
    };
    ha.targetReadHook = (h) => {
      if (offCalls !== 1 || reappeared) return;
      if (h.entities.get(TARGET)?.state !== "off") return;
      offReads += 1;
      if (offReads >= 2) {
        reappeared = true;
        h.setMode(TARGET, "heat");
      }
    };

    const { summary } = await run(ha, clock, makeConfig());

    expect(summary.cleanup).toBe("restored");
    expect(summary.lateHeatObserved).toBe(true);
    expect(summary.exitCode).toBe(0);
    expect(ha.calls.filter((call) => call.mode === "off")).toHaveLength(2);
    expect(ha.calls.filter((call) => call.mode === "heat")).toHaveLength(1);
  });

  test("unreadable read between off observations still detects late heat", async () => {
    const clock = new FakeClock();
    const ha = new FakeHa(clock);
    let cleanupReads = 0;
    ha.offHandler = (h) => {
      h.setMode(TARGET, "off");
      return new Response(null, { status: 200 });
    };
    ha.targetReadHook = (h) => {
      if (!h.calls.some((call) => call.mode === "off")) return;
      cleanupReads += 1;
      if (cleanupReads === 2) throw new Error(RAW_SECRET);
      if (cleanupReads === 3) h.setMode(TARGET, "heat");
      if (cleanupReads === 4) h.setMode(TARGET, "off");
    };

    const { summary, events } = await run(ha, clock, makeConfig());

    expect(summary.cleanup).toBe("restored");
    expect(summary.cleanupAttempts).toBe(2);
    expect(summary.lateHeatObserved).toBe(true);
    expect(summary.exitCode).toBe(0);
    expect(ha.calls.filter((call) => call.mode === "off")).toHaveLength(2);
    expect(ha.calls.filter((call) => call.mode === "heat")).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain(RAW_SECRET);
  });
});

describe("heating sensor test cancellation and serialization", () => {
  test("cancellation during the off cooldown performs no mutation", async () => {
    const clock = new FakeClock();
    const ha = new FakeHa(clock);
    ha.setEntity(TARGET, "off", climateAttributes(21), clock.now() - 60_000);
    const controller = new AbortController();
    clock.onSleep = () => controller.abort();

    const { summary } = await run(ha, clock, makeConfig(), controller.signal);

    expect(summary.outcome).toBe("cancelled");
    expect(summary.reason).toBe("cancelled");
    expect(summary.heatAttempted).toBe(false);
    expect(summary.cleanup).toBe("not_required");
    expect(summary.exitCode).toBe(1);
    expect(ha.calls).toHaveLength(0);
  });

  test("in-flight start writes are serialized before cleanup and late success cannot revive heat", async () => {
    const clock = new FakeClock();
    const ha = new FakeHa(clock);
    const controller = new AbortController();
    const timeline: string[] = [];
    let resolveStart: (response: Response) => void = () => undefined;
    const pendingStart = new Promise<Response>((resolve) => {
      resolveStart = resolve;
    });

    ha.startHandler = () => {
      timeline.push("start-request");
      queueMicrotask(() => controller.abort());
      return pendingStart;
    };
    ha.offHandler = (h) => {
      timeline.push("off-request");
      h.setMode(TARGET, "off");
      return new Response(null, { status: 200 });
    };
    clock.onSleep = (ms) => {
      if (ms === 1_000 && !timeline.includes("settled")) {
        timeline.push("settled");
        resolveStart(new Response(null, { status: 200 }));
      }
    };

    const { summary } = await run(ha, clock, makeConfig(), controller.signal);

    expect(summary.outcome).toBe("cancelled");
    expect(summary.heatAttempted).toBe(true);
    expect(summary.heatConfirmed).toBe(false);
    expect(summary.cleanup).toBe("restored");
    expect(summary.exitCode).toBe(1);
    expect(summary.serverCancellation).toBe(
      "unverified_without_independent_supervision",
    );
    expect(timeline.indexOf("off-request")).toBeGreaterThan(
      timeline.indexOf("settled"),
    );
    expect(timeline.indexOf("settled")).toBeGreaterThan(
      timeline.indexOf("start-request"),
    );
    expect(ha.calls.filter((call) => call.mode === "heat")).toHaveLength(1);
    expect(ha.calls.filter((call) => call.mode === "off")).toHaveLength(1);
  });
});

describe("heating sensor test interference and settings", () => {
  test("another enabled unit changing mode halts the observation", async () => {
    const clock = new FakeClock();
    const ha = new FakeHa(clock);
    ha.targetReadHook = (h, read) => {
      if (
        h.calls.some((call) => call.mode === "heat") &&
        h.entities.get(OTHER)?.state === "off" &&
        read >= 3
      ) {
        h.setMode(OTHER, "heat");
      }
    };

    const { summary } = await run(ha, clock, makeConfig());

    expect(summary.outcome).toBe("early_stop");
    expect(summary.reason).toBe("other_unit_changed");
    expect(summary.cleanup).toBe("restored");
    expect(summary.exitCode).toBe(1);
  });

  test("fan or preset drift fails the test and restores off", async () => {
    const clock = new FakeClock();
    const ha = new FakeHa(clock);
    ha.startHandler = (h) => {
      h.setMode(TARGET, "heat");
      const target = h.entities.get(TARGET);
      if (target) target.attributes.fan_mode = "high";
      return new Response(null, { status: 200 });
    };

    const { summary } = await run(ha, clock, makeConfig());

    expect(summary.outcome).toBe("failed");
    expect(summary.reason).toBe("settings_changed");
    expect(summary.cleanup).toBe("restored");
    expect(summary.exitCode).toBe(1);
  });
});

describe("heating sensor test diagnostics", () => {
  test("emitted diagnostics and summary never contain secrets, URLs, headers, or raw errors", async () => {
    const clock = new FakeClock();
    const ha = new FakeHa(clock);
    ha.startHandler = () => Promise.reject(new Error(RAW_SECRET));

    const { events, summary } = await run(ha, clock, makeConfig());
    const text = JSON.stringify({ events, summary });

    expect(text).not.toContain(SYNTHETIC_TOKEN);
    expect(text).not.toContain(REST_URL);
    expect(text).not.toContain("ha.invalid.example");
    expect(text).not.toContain(RAW_SECRET);
    expect(text).not.toContain("Bearer");
    expect(text).not.toContain("Authorization");

    const allowed = new Set([
      "ok",
      "http_4xx",
      "http_5xx",
      "http_other",
      "timeout",
      "transport",
      "cancelled",
      "invalid_json",
      "invalid_shape",
    ]);
    for (const event of diagnostics(events)) {
      expect(allowed.has(event.diagnostic.category)).toBe(true);
      for (const key of Object.keys(event.diagnostic)) {
        expect(["stage", "entityId", "status", "category"]).toContain(key);
      }
    }
  });
});

describe("adversarial phase budgets and cleanup", () => {
  for (const mode of ["unreadable", "cool", "fan_only", "unknown"]) {
    test(`off followed by ${mode} never latches restoration`, async () => {
      const clock = new FakeClock();
      const ha = new FakeHa(clock);
      let reads = 0;
      ha.targetReadHook = (h) => {
        if (!h.calls.some((call) => call.mode === "off")) return;
        reads += 1;
        if (reads > 1) {
          if (mode === "unreadable") throw new Error(RAW_SECRET);
          h.setMode(TARGET, mode);
        }
      };
      const { summary, events } = await run(ha, clock, makeConfig());
      expect(summary.cleanup).toBe("failed");
      expect(summary.exitCode).toBe(2);
      expect(summary.cleanupAttempts).toBeLessThanOrEqual(3);
      expect(ha.calls.filter((call) => call.mode === "heat")).toHaveLength(1);
      expect(JSON.stringify(events)).not.toContain(RAW_SECRET);
    });
  }

  test("preflight exhausting startup at the boundary never heats or starts another read", async () => {
    const clock = new FakeClock();
    const ha = new FakeHa(clock);
    ha.targetReadHook = () => {
      clock.current += 60_000;
    };
    const { summary } = await run(ha, clock, makeConfig());
    expect(summary.heatAttempted).toBe(false);
    expect(summary.exitCode).not.toBe(0);
    expect(ha.calls).toHaveLength(0);
    expect(ha.sensorReads).toBe(0);
  });

  test("unresolved start beyond grace is bounded without claiming server cancellation", async () => {
    const clock = new FakeClock();
    const ha = new FakeHa(clock);
    const controller = new AbortController();
    ha.startHandler = () => {
      queueMicrotask(() => controller.abort());
      return new Promise<Response>(() => undefined);
    };
    const { summary } = await run(ha, clock, makeConfig(), controller.signal);
    expect(summary.outcome).toBe("cancelled");
    expect(summary.cleanup).toBe("restored");
    expect(summary.serverCancellation).toBe(
      "unverified_without_independent_supervision",
    );
    expect(ha.calls.filter((call) => call.mode === "heat")).toHaveLength(1);
    expect(ha.calls.filter((call) => call.mode === "off")).toHaveLength(1);
    expect(clock.now() - START).toBeLessThanOrEqual(62_000);
  });

  test("cancellation interrupts a hanging observation body and cleanup ignores run abort", async () => {
    const clock = new FakeClock();
    const ha = new FakeHa(clock);
    const controller = new AbortController();
    const fetch = ha.fetch;
    ha.fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (
        input.endsWith(SENSOR) &&
        ha.calls.some((call) => call.mode === "heat")
      ) {
        response.json = () => {
          queueMicrotask(() => controller.abort());
          return new Promise(() => undefined);
        };
      }
      return response;
    };
    const { summary, events } = await run(
      ha,
      clock,
      makeConfig(),
      controller.signal,
    );
    expect(summary.exitCode).not.toBe(0);
    expect(summary.outcome).toBe("cancelled");
    expect(summary.reason).toBe("cancelled");
    expect(summary.cleanup).toBe("restored");
    expect(
      diagnostics(events).some(
        (event) => event.diagnostic.category === "cancelled",
      ),
    ).toBe(true);
  });

  test("cancellation during an observation target read reports cancelled", async () => {
    const clock = new FakeClock();
    const ha = new FakeHa(clock);
    const controller = new AbortController();
    let observing = false;
    const fetch = ha.fetch;
    ha.fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (
        observing &&
        input.endsWith(TARGET) &&
        (init?.method ?? "GET") === "GET"
      ) {
        observing = false;
        response.json = () => {
          queueMicrotask(() => controller.abort());
          return new Promise(() => undefined);
        };
      }
      return response;
    };
    const events: HeatingSensorTestEvent[] = [];
    const deps: HeatingSensorTestDeps = {
      now: clock.now,
      sleep: clock.sleep,
      emit: (event) => {
        events.push(event);
        if (event.type === "phase" && event.phase === "observe") {
          observing = true;
        }
      },
      fetch: ha.fetch,
    };

    const summary = await runHeatingSensorTest(
      makeConfig(),
      deps,
      controller.signal,
    );

    expect(summary.outcome).toBe("cancelled");
    expect(summary.reason).toBe("cancelled");
    expect(summary.cleanup).toBe("restored");
    expect(summary.exitCode).not.toBe(0);
    expect(ha.calls.filter((call) => call.mode === "heat")).toHaveLength(1);
    expect(ha.calls.filter((call) => call.mode === "off")).toHaveLength(1);
    expect(
      diagnostics(events).some(
        (event) => event.diagnostic.category === "cancelled",
      ),
    ).toBe(true);
  });

  for (const phase of ["preflight", "observation", "cleanup"] as const) {
    test(`${phase} delayed headers and hanging body share one remaining budget`, async () => {
      const clock = new FakeClock();
      const ha = new FakeHa(clock);
      const events: HeatingSensorTestEvent[] = [];
      const timers = new Map<() => void, number>();
      let activePhase = "preflight";
      let armed = false;
      let bodyBudget = -1;
      let phaseStart = START;
      const config = makeConfig({
        requestTimeoutMs: 100,
        startupTimeoutMs: 100,
        durationMs: 100,
        cleanupBudgetMs: 100,
        cleanupReadbackMs: 100,
        cleanupPollMs: 10,
        lateSettleMs: 0,
      });
      const deps: HeatingSensorTestDeps = {
        now: clock.now,
        sleep: clock.sleep,
        emit: (event) => {
          events.push(event);
          if (event.type === "phase") {
            activePhase = event.phase;
            phaseStart = clock.now();
          }
        },
        scheduleTimeout: (callback, ms) => {
          timers.set(callback, ms);
          if (armed) {
            bodyBudget = ms;
            queueMicrotask(() => {
              if (!timers.has(callback)) return;
              timers.delete(callback);
              armed = false;
              clock.current += ms;
              callback();
            });
          }
          return () => {
            timers.delete(callback);
          };
        },
        fetch: async (input, init) => {
          const response = await ha.fetch(input, init);
          const selected =
            phase === "preflight"
              ? activePhase === "preflight"
              : phase === "observation"
                ? activePhase === "observe"
                : activePhase === "cleanup";
          if (selected && (init?.method ?? "GET") === "GET") {
            expect(clock.now() - phaseStart).toBeLessThan(100);
            clock.current += 60;
            armed = true;
            response.json = () => new Promise(() => undefined);
          }
          return response;
        },
      };
      const summary = await runHeatingSensorTest(config, deps);
      expect(bodyBudget).toBe(40);
      expect(summary.exitCode).not.toBe(0);
      expect(
        ha.calls.filter((call) => call.mode === "heat").length,
      ).toBeLessThanOrEqual(1);
      expect(
        ha.calls.filter((call) => call.mode === "off").length,
      ).toBeLessThanOrEqual(3);
      if (phase === "preflight") expect(ha.calls).toHaveLength(0);
      if (phase === "cleanup") {
        expect(summary.cleanup).toBe("failed");
        expect(summary.cleanupAttempts).toBe(1);
      }
      expect(timers.size).toBe(0);
      expect(JSON.stringify(events)).not.toContain(SYNTHETIC_TOKEN);
    });
  }
});

test("headers arriving exactly at cleanup expiry cannot trigger body or another request", async () => {
  const clock = new FakeClock();
  const ha = new FakeHa(clock);
  const fetch = ha.fetch;
  let bodyCalls = 0;
  let cleanupRequests = 0;
  ha.fetch = async (input, init) => {
    if (ha.calls.some((call) => call.mode === "off")) {
      cleanupRequests += 1;
      clock.current += 100;
      const response = jsonResponse({});
      response.json = async () => {
        bodyCalls += 1;
        return {};
      };
      return response;
    }
    return fetch(input, init);
  };
  const { summary } = await run(
    ha,
    clock,
    makeConfig({ cleanupBudgetMs: 100, lateSettleMs: 0 }),
  );
  expect(summary.cleanup).toBe("failed");
  expect(summary.exitCode).toBe(2);
  expect(cleanupRequests).toBe(1);
  expect(bodyCalls).toBe(0);
  expect(summary.cleanupAttempts).toBe(1);
});

for (const interruption of ["timeout", "cancel", "watchdog"] as const) {
  test(`${interruption} aborts streaming transport before summary and clears scheduled work`, async () => {
    const clock = new FakeClock();
    const external = new AbortController();
    const timers = new Map<() => void, number>();
    const events: HeatingSensorTestEvent[] = [];
    let active = false;
    let aborted = false;
    let abortCount = 0;
    const config = makeConfig();
    const summary = await runHeatingSensorTest(
      config,
      {
        now: clock.now,
        sleep: clock.sleep,
        emit: (event) => events.push(event),
        scheduleTimeout: (callback, ms) => {
          timers.set(callback, ms);
          return () => {
            timers.delete(callback);
          };
        },
        fetch: async (_input, init) => {
          const stream = new ReadableStream<Uint8Array>(
            {
              start(controller) {
                active = true;
                init?.signal?.addEventListener(
                  "abort",
                  () => {
                    aborted = true;
                    abortCount += 1;
                    active = false;
                    controller.error(new Error("transport aborted"));
                  },
                  { once: true },
                );
              },
              pull() {
                queueMicrotask(() => {
                  if (!active) return;
                  if (interruption === "cancel") {
                    external.abort();
                  } else {
                    const entries = [...timers.entries()];
                    const selected =
                      interruption === "watchdog"
                        ? entries[0]
                        : entries[entries.length - 1];
                    if (!selected)
                      throw new Error("missing scheduled deadline");
                    const [callback, ms] = selected;
                    clock.current += ms;
                    timers.delete(callback);
                    callback();
                  }
                });
              },
              cancel() {
                active = false;
              },
            },
            { highWaterMark: 0 },
          );
          return new Response(stream);
        },
      },
      external.signal,
    );
    expect(summary.exitCode).toBe(1);
    expect(summary.heatAttempted).toBe(false);
    if (interruption === "watchdog") {
      expect(summary.outcome).toBe("failed");
      expect(summary.reason).toBe("deadline_exceeded");
    } else if (interruption === "cancel") {
      expect(summary.outcome).toBe("cancelled");
    } else {
      expect(
        diagnostics(events).some(
          (event) => event.diagnostic.category === "timeout",
        ),
      ).toBe(true);
    }
    expect(aborted).toBe(true);
    expect(active).toBe(false);
    expect(abortCount).toBe(1);
    expect(timers.size).toBe(0);
    external.abort();
    await Promise.resolve();
    expect(active).toBe(false);
    expect(abortCount).toBe(1);
  });
}
