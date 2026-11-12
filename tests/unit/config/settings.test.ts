/**
 * Unit tests for configuration schemas in HAG JavaScript variant.
 */

import { expect, test, describe } from "bun:test";
import { ZodError } from "zod";
import {
  HassOptionsSchema,
  type HvacOptions as _HvacOptions,
  HvacOptionsSchema,
  type Settings as _Settings,
  SystemMode,
} from "../../../src/config/config.ts";

describe("HassOptionsSchema", () => {
  test("should validate valid Home Assistant config", () => {
    const validConfig = {
      wsUrl: "ws://localhost:8123/api/websocket",
      restUrl: "http://localhost:8123",
      token: "long_lived_access_token",
      maxRetries: 3,
      retryDelayMs: 1000,
      stateCheckInterval: 1000,
    };

    const result = HassOptionsSchema.parse(validConfig);
    expect(result.wsUrl).toBe(validConfig.wsUrl);
    expect(result.restUrl).toBe(validConfig.restUrl);
    expect(result.token).toBe(validConfig.token);
    expect(result.maxRetries).toBe(validConfig.maxRetries);
    expect(result.retryDelayMs).toBe(validConfig.retryDelayMs);
  });

  test("should validate complete config with all fields", () => {
    const completeConfig = {
      wsUrl: "ws://localhost:8123/api/websocket",
      restUrl: "http://localhost:8123",
      token: "token",
      maxRetries: 5,
      retryDelayMs: 1000,
      stateCheckInterval: 1000,
    };

    const result = HassOptionsSchema.parse(completeConfig);
    expect(result.maxRetries).toBe(5);
    expect(result.retryDelayMs).toBe(1000);
    expect(result.stateCheckInterval).toBe(1000);
  });

  test("should reject invalid URLs", () => {
    const invalidConfig = {
      wsUrl: "not-a-url",
      restUrl: "http://localhost:8123",
      token: "token",
    };

    expect(() => HassOptionsSchema.parse(invalidConfig)).toThrow(ZodError);
  });

  test("should reject invalid retry values", () => {
    const invalidConfig = {
      wsUrl: "ws://localhost:8123/api/websocket",
      restUrl: "http://localhost:8123",
      token: "token",
      maxRetries: -1,
    };

    expect(() => HassOptionsSchema.parse(invalidConfig)).toThrow(ZodError);
  });
});

describe("HvacOptionsSchema", () => {
  test("should validate valid HVAC config", () => {
    const validConfig = {
      tempSensor: "sensor.indoor_temperature",
      outdoorSensor: "sensor.outdoor_temperature",
      systemMode: SystemMode.AUTO,
      hvacEntities: [
        {
          entityId: "climate.living_room",
          enabled: true,
          defrost: false,
        },
      ],
      heating: {
        temperature: 21.0,
        presetMode: "comfort",
        temperatureThresholds: {
          indoorMin: 19.0,
          indoorMax: 22.0,
          outdoorMin: -10.0,
          outdoorMax: 15.0,
        },
      },
      cooling: {
        temperature: 24.0,
        presetMode: "eco",
        temperatureThresholds: {
          indoorMin: 23.0,
          indoorMax: 26.0,
          outdoorMin: 10.0,
          outdoorMax: 45.0,
        },
      },
    };

    const result = HvacOptionsSchema.parse(validConfig);
    expect(result.tempSensor).toBe(validConfig.tempSensor);
    expect(result.systemMode).toBe(SystemMode.AUTO);
    expect(result.hvacEntities.length).toBe(1);
    expect(result.heating.temperature).toBe(21.0);
    expect(result.cooling.temperature).toBe(24.0);
    // Parsed-default contract: an omitted per-unit staleness window still
    // parses to the approved 30-minute default.
    expect(result.sensorStalenessMs).toBe(30 * 60 * 1000);
  });

  test("should reject invalid sensor entity IDs", () => {
    const invalidConfig = {
      tempSensor: "invalid_sensor_id",
      hvacEntities: [],
      heating: {},
      cooling: {},
    };

    expect(() => HvacOptionsSchema.parse(invalidConfig)).toThrow(ZodError);
  });

  test("should validate defrost configuration", () => {
    const configWithDefrost = {
      tempSensor: "sensor.indoor_temperature",
      outdoorSensor: "sensor.outdoor_temperature",
      systemMode: SystemMode.AUTO,
      hvacEntities: [],
      heating: {
        temperature: 21.0,
        presetMode: "comfort",
        temperatureThresholds: {
          indoorMin: 19.0,
          indoorMax: 22.0,
          outdoorMin: -10.0,
          outdoorMax: 15.0,
        },
        defrost: {
          temperatureThreshold: 0.0,
          periodSeconds: 3600,
          durationSeconds: 300,
        },
      },
      cooling: {
        temperature: 24.0,
        presetMode: "eco",
        temperatureThresholds: {
          indoorMin: 23.0,
          indoorMax: 26.0,
          outdoorMin: 10.0,
          outdoorMax: 45.0,
        },
      },
    };

    const result = HvacOptionsSchema.parse(configWithDefrost);
    expect(result.heating.defrost?.temperatureThreshold).toBe(0.0);
    expect(result.heating.defrost?.periodSeconds).toBe(3600);
    expect(result.heating.defrost?.durationSeconds).toBe(300);
  });

  test("should validate active hours configuration", () => {
    const configWithActiveHours = {
      tempSensor: "sensor.indoor_temperature",
      outdoorSensor: "sensor.outdoor_temperature",
      systemMode: SystemMode.AUTO,
      hvacEntities: [],
      heating: {
        temperature: 21.0,
        presetMode: "comfort",
        temperatureThresholds: {
          indoorMin: 19.0,
          indoorMax: 22.0,
          outdoorMin: -10.0,
          outdoorMax: 15.0,
        },
      },
      cooling: {
        temperature: 24.0,
        presetMode: "eco",
        temperatureThresholds: {
          indoorMin: 23.0,
          indoorMax: 26.0,
          outdoorMin: 10.0,
          outdoorMax: 45.0,
        },
      },
      activeHours: {
        start: 8,
        startWeekday: 7,
        end: 22,
      },
    };

    const result = HvacOptionsSchema.parse(configWithActiveHours);
    expect(result.activeHours?.start).toBe(8);
    expect(result.activeHours?.startWeekday).toBe(7);
    expect(result.activeHours?.end).toBe(22);
  });
});

describe("Heating rules validation", () => {
  test("should validate heating rules with outdoor temperature threshold", () => {
    const configWithRules = {
      tempSensor: "sensor.indoor_temperature",
      outdoorSensor: "sensor.outdoor_temperature",
      systemMode: SystemMode.AUTO,
      hvacEntities: [
        {
          entityId: "climate.living_room_ac",
          enabled: true,
          defrost: false,
        },
        {
          entityId: "climate.radek_ac",
          enabled: true,
          defrost: false,
        },
      ],
      heating: {
        temperature: 21.0,
        presetMode: "comfort",
        temperatureThresholds: {
          indoorMin: 19.0,
          indoorMax: 22.0,
          outdoorMin: -10.0,
          outdoorMax: 15.0,
        },
        rules: [
          {
            conditions: {
              outdoorTemp: {
                gt: 10,
              },
            },
            actions: {
              includeUnits: [
                "climate.living_room_ac",
                "climate.radek_ac",
              ],
            },
          },
        ],
      },
      cooling: {
        temperature: 24.0,
        presetMode: "eco",
        temperatureThresholds: {
          indoorMin: 23.0,
          indoorMax: 26.0,
          outdoorMin: 10.0,
          outdoorMax: 45.0,
        },
      },
    };

    const result = HvacOptionsSchema.parse(configWithRules);
    expect(result.heating.rules?.[0].conditions.outdoorTemp?.gt).toBe(10);
    expect(result.heating.rules?.[0].actions.includeUnits).toEqual([
      "climate.living_room_ac",
      "climate.radek_ac",
    ]);
  });

  test("should reject invalid entity IDs inside heating rules", () => {
    const invalidConfig = {
      tempSensor: "sensor.indoor_temperature",
      outdoorSensor: "sensor.outdoor_temperature",
      systemMode: SystemMode.AUTO,
      hvacEntities: [
        {
          entityId: "climate.living_room_ac",
          enabled: true,
          defrost: false,
        },
      ],
      heating: {
        temperature: 21.0,
        presetMode: "comfort",
        temperatureThresholds: {
          indoorMin: 19.0,
          indoorMax: 22.0,
          outdoorMin: -10.0,
          outdoorMax: 15.0,
        },
        rules: [
          {
            conditions: {
              outdoorTemp: {
                gt: 10,
              },
            },
            actions: {
              includeUnits: ["invalid_format"],
            },
          },
        ],
      },
      cooling: {
        temperature: 24.0,
        presetMode: "eco",
        temperatureThresholds: {
          indoorMin: 23.0,
          indoorMax: 26.0,
          outdoorMin: 10.0,
          outdoorMax: 45.0,
        },
      },
    };

    expect(() => HvacOptionsSchema.parse(invalidConfig)).toThrow(ZodError);
  });
});

describe("Temperature thresholds validation", () => {
  test("should enforce temperature ranges", () => {
    const invalidHeating = {
      tempSensor: "sensor.temp",
      hvacEntities: [],
      heating: {
        temperature: 50, // Above max of 35
      },
      cooling: {},
    };

    expect(() => HvacOptionsSchema.parse(invalidHeating)).toThrow(ZodError);
  });

  test("should enforce outdoor temperature ranges", () => {
    const invalidThresholds = {
      tempSensor: "sensor.temp",
      hvacEntities: [],
      heating: {
        temperatureThresholds: {
          indoorMin: 15.0,
          indoorMax: 25.0,
          outdoorMin: -60.0, // Below min of -50
          outdoorMax: 20.0,
        },
      },
      cooling: {},
    };

    expect(() => HvacOptionsSchema.parse(invalidThresholds)).toThrow(ZodError);
  });
});

describe("Entity validation", () => {
  test("should validate HVAC entity IDs", () => {
    const validEntity = {
      tempSensor: "sensor.temp",
      outdoorSensor: "sensor.outdoor_temp",
      systemMode: SystemMode.AUTO,
      hvacEntities: [
        {
          entityId: "climate.living_room_ac",
          enabled: true,
          defrost: true,
        },
      ],
      heating: {
        temperature: 21.0,
        presetMode: "comfort",
        temperatureThresholds: {
          indoorMin: 19.0,
          indoorMax: 22.0,
          outdoorMin: -10.0,
          outdoorMax: 15.0,
        },
      },
      cooling: {
        temperature: 24.0,
        presetMode: "eco",
        temperatureThresholds: {
          indoorMin: 23.0,
          indoorMax: 26.0,
          outdoorMin: 10.0,
          outdoorMax: 45.0,
        },
      },
    };

    const result = HvacOptionsSchema.parse(validEntity);
    expect(result.hvacEntities[0].entityId).toBe("climate.living_room_ac");
    expect(result.hvacEntities[0].enabled).toBe(true);
    expect(result.hvacEntities[0].defrost).toBe(true);
  });

  test("should reject invalid entity ID format", () => {
    const invalidEntity = {
      tempSensor: "sensor.temp",
      hvacEntities: [
        {
          entityId: "invalid_format",
        },
      ],
      heating: {},
      cooling: {},
    };

    expect(() => HvacOptionsSchema.parse(invalidEntity)).toThrow(ZodError);
  });

  test("the sensor-health notification grace is configurable and defaults to one hour", () => {
    const base = {
      tempSensor: "sensor.indoor_temperature",
      outdoorSensor: "sensor.outdoor_temperature",
      systemMode: SystemMode.AUTO,
      hvacEntities: [],
      heating: {
        temperature: 21.0,
        presetMode: "comfort",
        temperatureThresholds: {
          indoorMin: 19.0,
          indoorMax: 22.0,
          outdoorMin: -10.0,
          outdoorMax: 15.0,
        },
      },
      cooling: {
        temperature: 24.0,
        presetMode: "eco",
        temperatureThresholds: {
          indoorMin: 23.0,
          indoorMax: 26.0,
          outdoorMin: 10.0,
          outdoorMax: 45.0,
        },
      },
    };

    // Approved default: the onset fault alert waits one hour.
    const defaults = HvacOptionsSchema.parse({ ...base, sensorHealth: {} });
    expect(defaults.sensorHealth?.notificationGraceMinutes).toBe(60);
    // The other sensor-health timings keep their approved defaults.
    expect(defaults.sensorHealth?.reportTimeoutMs).toBe(30 * 60 * 1000);
    expect(defaults.sensorHealth?.dailyReminderHours).toBe(24);

    const configured = HvacOptionsSchema.parse({
      ...base,
      sensorHealth: { notificationGraceMinutes: 15 },
    });
    expect(configured.sensorHealth?.notificationGraceMinutes).toBe(15);

    // 0 disables the debounce (alert immediately); negative values are invalid.
    const immediate = HvacOptionsSchema.parse({
      ...base,
      sensorHealth: { notificationGraceMinutes: 0 },
    });
    expect(immediate.sensorHealth?.notificationGraceMinutes).toBe(0);
    expect(() =>
      HvacOptionsSchema.parse({
        ...base,
        sensorHealth: { notificationGraceMinutes: -1 },
      }),
    ).toThrow(ZodError);

    // Review round 1 F2: an absurd grace is rejected instead of being silently
    // clamped to a 1 ms timer (which would invert the policy into an immediate
    // alert). The 7-day cap is accepted.
    const maxGrace = HvacOptionsSchema.parse({
      ...base,
      sensorHealth: { notificationGraceMinutes: 10080 },
    });
    expect(maxGrace.sensorHealth?.notificationGraceMinutes).toBe(10080);
    expect(() =>
      HvacOptionsSchema.parse({
        ...base,
        sensorHealth: { notificationGraceMinutes: 10081 },
      }),
    ).toThrow(ZodError);
    expect(() =>
      HvacOptionsSchema.parse({
        ...base,
        sensorHealth: { notificationGraceMinutes: 35792 },
      }),
    ).toThrow(ZodError);
  });
});
