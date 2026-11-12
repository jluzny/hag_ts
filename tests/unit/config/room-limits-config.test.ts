/**
 * Configuration contract for the opt-in room warm limits.
 *
 * Enabled limits require an explicit verified sensor mapping for every managed
 * unit; naming conventions are never used as a fallback. Disabled/omitted must
 * stay fully backward compatible.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import {
  HvacOptionsSchema,
  type HvacOptions,
} from "../../../src/config/config.ts";

const base = (): HvacOptions =>
  ({
    tempSensor: "sensor.hall_temperature",
    outdoorSensor: "sensor.outdoor_temperature",
    systemMode: "auto",
    hvacEntities: [
      {
        entityId: "climate.living_room_ac",
        enabled: true,
        defrost: false,
        heatingTemperatureSensor: "sensor.living_room_temperature",
      },
      {
        entityId: "climate.disabled_ac",
        enabled: false,
        defrost: false,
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
    evaluationCacheMs: 100,
  }) as HvacOptions;

const withLimits = (
  limits: Record<string, unknown>,
  mutate?: (options: HvacOptions) => void,
): HvacOptions => {
  const options = base();
  (options.heating as Record<string, unknown>).roomLimits = limits;
  mutate?.(options);
  return options;
};

describe("roomLimits configuration", () => {
  test("an enabled room-limit config with explicit sensor mappings parses", () => {
    const parsed = HvacOptionsSchema.parse(
      withLimits({
        enabled: true,
        stopAtOrAbove: 21.3,
        resumeAtOrBelow: 20.7,
        minimumOffSeconds: 600,
      }),
    );
    expect(parsed.heating.roomLimits).toEqual({
      enabled: true,
      stopAtOrAbove: 21.3,
      resumeAtOrBelow: 20.7,
      minimumOffSeconds: 600,
    });
  });

  test("disabled limits need no sensor mapping and stay backward compatible", () => {
    const options = base();
    options.hvacEntities[0].heatingTemperatureSensor = undefined;
    (options.heating as Record<string, unknown>).roomLimits = {
      enabled: false,
      stopAtOrAbove: 21.3,
      resumeAtOrBelow: 20.7,
      minimumOffSeconds: 600,
    };
    expect(() => HvacOptionsSchema.parse(options)).not.toThrow();
  });

  test("omitted limits are accepted", () => {
    expect(() => HvacOptionsSchema.parse(base())).not.toThrow();
  });

  test("an enabled managed unit without an explicit sensor is rejected", () => {
    const options = withLimits({
      enabled: true,
      stopAtOrAbove: 21.3,
      resumeAtOrBelow: 20.7,
      minimumOffSeconds: 600,
    });
    options.hvacEntities[0].heatingTemperatureSensor = undefined;
    const result = HvacOptionsSchema.safeParse(options);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(
        result.error.issues.some((issue) =>
          issue.path.join(".").includes("heatingTemperatureSensor"),
        ),
      ).toBe(true);
    }
  });

  test("resume must be lower than stop", () => {
    const result = HvacOptionsSchema.safeParse(
      withLimits({
        enabled: true,
        stopAtOrAbove: 21.3,
        resumeAtOrBelow: 21.3,
        minimumOffSeconds: 600,
      }),
    );
    expect(result.success).toBe(false);
  });

  test("a non-sensor room sensor id is rejected", () => {
    const options = withLimits({
      enabled: true,
      stopAtOrAbove: 21.3,
      resumeAtOrBelow: 20.7,
      minimumOffSeconds: 600,
    });
    options.hvacEntities[0].heatingTemperatureSensor = "climate.not_a_sensor";
    expect(HvacOptionsSchema.safeParse(options).success).toBe(false);
  });

  test("negative and unbounded minimum-off values are rejected", () => {
    for (const minimumOffSeconds of [-1, 86401]) {
      expect(
        HvacOptionsSchema.safeParse(
          withLimits({
            enabled: true,
            stopAtOrAbove: 21.3,
            resumeAtOrBelow: 20.7,
            minimumOffSeconds,
          }),
        ).success,
      ).toBe(false);
    }
  });

  test("resumeStabilitySeconds is optional and defaults to immediate release", () => {
    const omitted = HvacOptionsSchema.parse(
      withLimits({
        enabled: true,
        stopAtOrAbove: 21.3,
        resumeAtOrBelow: 20.7,
        minimumOffSeconds: 600,
      }),
    );
    expect(omitted.heating.roomLimits?.resumeStabilitySeconds).toBeUndefined();

    const explicit = HvacOptionsSchema.parse(
      withLimits({
        enabled: true,
        stopAtOrAbove: 21.3,
        resumeAtOrBelow: 20.7,
        minimumOffSeconds: 600,
        resumeStabilitySeconds: 600,
      }),
    );
    expect(explicit.heating.roomLimits?.resumeStabilitySeconds).toBe(600);
  });

  test("invalid resumeStabilitySeconds values are rejected", () => {
    for (const resumeStabilitySeconds of [-1, 1.5, 86401]) {
      expect(
        HvacOptionsSchema.safeParse(
          withLimits({
            enabled: true,
            stopAtOrAbove: 21.3,
            resumeAtOrBelow: 20.7,
            minimumOffSeconds: 600,
            resumeStabilitySeconds,
          }),
        ).success,
      ).toBe(false);
    }
  });

  test("offCommandDeduplication is opt-in and defaults to disabled", () => {
    expect(HvacOptionsSchema.parse(base()).offCommandDeduplication).toBeUndefined();
    expect(
      HvacOptionsSchema.parse({ ...base(), offCommandDeduplication: true })
        .offCommandDeduplication,
    ).toBe(true);
    expect(
      HvacOptionsSchema.safeParse({ ...base(), offCommandDeduplication: "yes" })
        .success,
    ).toBe(false);
  });

  test("reportingMode is optional, validated, and defaults to heartbeat semantics", () => {    const withoutMode = HvacOptionsSchema.parse(base());
    expect(withoutMode.hvacEntities[0].reportingMode).toBeUndefined();

    const options = withLimits({
      enabled: true,
      stopAtOrAbove: 21.3,
      resumeAtOrBelow: 20.7,
      minimumOffSeconds: 600,
    });
    options.hvacEntities[0].reportingMode = "change_only";
    expect(HvacOptionsSchema.parse(options).hvacEntities[0].reportingMode).toBe(
      "change_only",
    );

    const invalid = withLimits({
      enabled: true,
      stopAtOrAbove: 21.3,
      resumeAtOrBelow: 20.7,
      minimumOffSeconds: 600,
    });
    (invalid.hvacEntities[0] as Record<string, unknown>).reportingMode = "poll";
    expect(HvacOptionsSchema.safeParse(invalid).success).toBe(false);
  });
});

describe("committed configs keep room limits disabled or absent", () => {
  const configs = [
    "config/hvac_config_dev.yaml",
    "config/hvac_config_test.yaml",
    "config/hvac_config_unit_test.yaml",
    "config/hvac_config_prod.yaml",
  ];

  test("production room limits are absent or explicitly disabled", () => {
    const prod = parse(
      readFileSync(
        `${import.meta.dir}/../../../config/hvac_config_prod.yaml`,
        "utf8",
      ),
    ) as {
      hvacOptions: {
        heating: { roomLimits?: { enabled?: boolean } };
        hvacEntities: Array<{
          entityId: string;
          heatingTemperatureSensor?: string;
          reportingMode?: string;
        }>;
      };
    };
    const limits = prod.hvacOptions.heating.roomLimits;
    expect(limits === undefined || limits.enabled === false).toBe(true);
    expect(prod.hvacOptions.hvacEntities.map((unit) => unit.entityId)).toEqual([
      "climate.living_room_ac",
      "climate.bedroom_ac",
      "climate.matej_ac",
      "climate.anicka_ac",
      "climate.radek_ac",
    ]);
    expect(
      prod.hvacOptions.hvacEntities.every(
        (unit) =>
          unit.heatingTemperatureSensor ===
            `sensor.${unit.entityId.slice("climate.".length)}_temperature` &&
          unit.reportingMode === "change_only",
      ),
    ).toBe(true);
  });

  test("every tracked config loads with room limits disabled or absent", () => {
    for (const relative of configs) {
      const text = readFileSync(
        `${import.meta.dir}/../../../${relative}`,
        "utf8",
      );
      const parsed = parse(text) as {
        hvacOptions: { heating: { roomLimits?: { enabled?: boolean } } };
      };
      const limits = parsed.hvacOptions.heating.roomLimits;
      expect(limits === undefined || limits.enabled === false).toBe(true);
    }
  });
});
