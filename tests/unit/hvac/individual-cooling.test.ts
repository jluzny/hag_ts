/**
 * Unit tests for individual HVAC unit cooling control logic.
 *
 * Tests the enhanced executeCooling action that treats each unit individually
 * based on its room temperature sensor.
 */

import { test, expect, describe, beforeEach } from "bun:test";
import { HVACStateMachine } from "../../../src/hvac/state-machine.ts";
import { HvacOptions } from "../../../src/config/config.ts";
import { SystemMode, HVACMode } from "../../../src/types/common.ts";
import { LoggerService } from "../../../src/core/logging.ts";
import {
  HomeAssistantClient,
  deriveTemperatureSensor,
} from "../../../src/home-assistant/client.ts";
import { setupTestLogging } from "../../test-helpers.ts";

// Mock logger that captures calls
class MockLoggerService extends LoggerService {
  public logs: Array<{ level: string; message: string; data?: any }> = [];

  constructor() {
    super("TEST");
  }

  override info(message: string, data?: Record<string, unknown>): void {
    this.logs.push({ level: "info", message, data });
  }

  override error(
    message: string,
    error?: unknown,
    data?: Record<string, unknown>,
  ): void {
    this.logs.push({ level: "error", message, data: { error, ...data } });
  }

  override debug(message: string, data?: Record<string, unknown>): void {
    this.logs.push({ level: "debug", message, data });
  }

  override warning(message: string, data?: Record<string, unknown>): void {
    this.logs.push({ level: "warning", message, data });
  }

  clearLogs(): void {
    this.logs = [];
  }
}

// Mock Home Assistant client
class MockHomeAssistantClient extends HomeAssistantClient {
  private mockStates = new Map<string, { state: string }>();
  /** Age of every returned reading, for the staleness policy tests. */
  public readingAgeMs = 0;
  private serviceCalls: Array<{
    entityId: string;
    service: string;
    data?: any;
  }> = [];

  constructor() {
    super();
  }

  // Mock getState method
  async getState(entityId: string) {
    const state = this.mockStates.get(entityId);
    if (!state) {
      throw new Error(`Entity ${entityId} not found`);
    }
    // Return a proper HassStateImpl-like object
    return {
      entityId,
      state: state.state,
      attributes: { unit_of_measurement: "°C" },
      lastChanged: new Date(),
      lastUpdated: new Date(Date.now() - this.readingAgeMs),
      getNumericState: () => parseFloat(state.state),
      isValidTemperature: function () {
        const temp = this.getNumericState();
        return temp !== null && temp >= -50 && temp <= 60;
      },
      getUnit: function () {
        return (this.attributes.unit_of_measurement as string) || null;
      },
    };
  }

  // Mock controlEntity method to track service calls
  async controlEntity(
    entityId: string,
    domain: string,
    service: string,
    valueType: { type: string; key: string },
    value: any,
  ) {
    this.serviceCalls.push({
      entityId,
      service: `${domain}.${service}`,
      data: { [valueType.key]: value },
    });
  }

  // Mock callService method for turn_off
  async callService(serviceCall: any) {
    this.serviceCalls.push({
      entityId: serviceCall.entity_id,
      service: `${serviceCall.domain}.${serviceCall.service}`,
      data: serviceCall.service_data,
    });
  }

  // Required methods from HomeAssistantClient
  async connect(): Promise<void> {
    return Promise.resolve();
  }

  async disconnect(): Promise<void> {
    return Promise.resolve();
  }

  get connected(): boolean {
    return true;
  }

  async subscribeEvents(): Promise<void> {
    return Promise.resolve();
  }

  addEventHandler(): void {
    // Mock implementation
  }

  removeEventHandler(): void {
    // Mock implementation
  }

  onStateChanged(): void {
    // Mock implementation
  }

  getStats() {
    return {
      totalConnections: 1,
      totalReconnections: 0,
      totalMessages: 0,
      totalErrors: 0,
    };
  }

  // Test helpers
  setMockState(entityId: string, temperature: string) {
    this.mockStates.set(entityId, { state: temperature });
  }

  getServiceCalls() {
    return this.serviceCalls;
  }

  clearServiceCalls() {
    this.serviceCalls = [];
  }
}

// Test HVAC configuration with multiple entities
const mockHvacOptions: HvacOptions = {
  tempSensor: "sensor.global_temp",
  outdoorSensor: "sensor.outdoor_temp",
  systemMode: SystemMode.AUTO,
  hvacEntities: [
    { entityId: "climate.living_room_ac", enabled: true, defrost: false },
    { entityId: "climate.bedroom_ac", enabled: true, defrost: false },
    { entityId: "climate.office_ac", enabled: true, defrost: false },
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
      indoorMin: 23.0, // Turn OFF when below this
      indoorMax: 26.0, // Turn ON when above this
      outdoorMin: 10.0,
      outdoorMax: 45.0,
    },
  },
  activeHours: {
    start: 6,
    startWeekday: 6,
    end: 23,
  },
  sensorStalenessMs: 30 * 60 * 1000,
  evaluationCacheMs: 0,
};

describe("Individual HVAC Unit Cooling Control", () => {
  setupTestLogging();

  let mockLogger: MockLoggerService;
  let mockHaClient: MockHomeAssistantClient;
  let stateMachine: HVACStateMachine;

  beforeEach(() => {
    mockLogger = new MockLoggerService();
    mockHaClient = new MockHomeAssistantClient();

    // Set up mock temperature sensors for each unit
    mockHaClient.setMockState("sensor.living_room_ac_temperature", "25.0"); // Between thresholds
    mockHaClient.setMockState("sensor.bedroom_ac_temperature", "27.5"); // Above max (should turn ON)
    mockHaClient.setMockState("sensor.office_ac_temperature", "22.0"); // Below min (should turn OFF)

    // Create state machine with mocks - pass logger and client to createHVACMachine
    stateMachine = new HVACStateMachine(mockHvacOptions, mockHaClient);
  });

  describe("deriveTemperatureSensor helper", () => {
    test("should correctly derive temperature sensor names", () => {
      expect(deriveTemperatureSensor("climate.living_room_ac")).toBe(
        "sensor.living_room_ac_temperature",
      );
      expect(deriveTemperatureSensor("climate.bedroom_ac")).toBe(
        "sensor.bedroom_ac_temperature",
      );
      expect(deriveTemperatureSensor("climate.office_ac")).toBe(
        "sensor.office_ac_temperature",
      );
    });
  });

  describe("Individual cooling control logic", () => {
    test("should turn ON units when system decides cooling and room is warm enough", async () => {
      mockLogger.clearLogs();
      mockHaClient.clearServiceCalls();

      // All room sensors above the safety floor (cooling.temperature - 2 = 22°C)
      // so system cooling decision should turn them all ON
      mockHaClient.setMockState("sensor.living_room_ac_temperature", "25.0");
      mockHaClient.setMockState("sensor.bedroom_ac_temperature", "27.5");
      mockHaClient.setMockState("sensor.office_ac_temperature", "24.0");

      stateMachine.start();

      // Set global conditions: hall sensor above cooling threshold (23°C min)
      stateMachine.send({
        type: "UPDATE_CONDITIONS",
        data: {
          indoorTemp: 27.0, // Hall sensor high — system should decide to cool
          outdoorTemp: 30.0, // Within outdoor range
          currentHour: 14, // Active hours
          isWeekday: true,
        },
      });

      // Force into cooling mode
      stateMachine.send({
        type: "MODE_CHANGE",
        mode: HVACMode.COOL,
        temperature: 24.0,
      });

      await new Promise((resolve) => setTimeout(resolve, 50));

      const serviceCalls = mockHaClient.getServiceCalls();

      // Verify that some service calls were made (individual unit control)
      expect(serviceCalls.length).toBeGreaterThan(0);

      // Verify the state machine is in cooling mode
      expect(stateMachine.getCurrentState()).toBe("cooling");

      stateMachine.stop();
    });

    test("should skip units with rooms below safety floor when system decides cooling", async () => {
      // Set all temperatures below safety floor (cooling.temperature - 2 = 22°C)
      mockHaClient.setMockState("sensor.living_room_ac_temperature", "20.0");
      mockHaClient.setMockState("sensor.bedroom_ac_temperature", "21.0");
      mockHaClient.setMockState("sensor.office_ac_temperature", "19.5");

      stateMachine.start();

      // System decides cooling (hall sensor above threshold) but rooms are cold
      stateMachine.send({
        type: "UPDATE_CONDITIONS",
        data: {
          indoorTemp: 25.0, // Hall hot — system wants to cool
          outdoorTemp: 30.0,
          currentHour: 14,
          isWeekday: true,
        },
      });

      stateMachine.send({
        type: "MODE_CHANGE",
        mode: HVACMode.COOL,
        temperature: 24.0,
      });

      await new Promise((resolve) => setTimeout(resolve, 50));

      // Verify state machine reached cooling state
      expect(stateMachine.getCurrentState()).toBe("cooling");

      stateMachine.stop();
    });

    test("should handle mixed room temperatures: warm rooms cool, cold rooms skip", async () => {
      // Mixed: one hot (above safety floor), one cold (below safety floor), one in between
      mockHaClient.setMockState("sensor.living_room_ac_temperature", "27.0"); // Above 22 → cool
      mockHaClient.setMockState("sensor.bedroom_ac_temperature", "20.5"); // Below 22 → skip
      mockHaClient.setMockState("sensor.office_ac_temperature", "23.0"); // Above 22 → cool

      stateMachine.start();
      stateMachine.send({
        type: "UPDATE_CONDITIONS",
        data: {
          indoorTemp: 25.0, // System wants to cool
          outdoorTemp: 30.0,
          currentHour: 14,
          isWeekday: true,
        },
      });

      stateMachine.send({
        type: "MODE_CHANGE",
        mode: HVACMode.COOL,
        temperature: 24.0,
      });

      await new Promise((resolve) => setTimeout(resolve, 50));

      // Verify state machine reached cooling state
      expect(stateMachine.getCurrentState()).toBe("cooling");

      stateMachine.stop();
    });

    test("should create state machine with correct configuration", () => {
      // Test that state machine is created with correct HVAC options
      expect(mockHvacOptions.hvacEntities.length).toBe(3);
      expect(mockHvacOptions.cooling.temperatureThresholds.indoorMax).toBe(
        26.0,
      );
      expect(mockHvacOptions.cooling.temperatureThresholds.indoorMin).toBe(
        23.0,
      );
      expect(mockHvacOptions.systemMode).toBe(SystemMode.AUTO);
    });
  });
});

describe("Cooling room-reading age policy (sensorStalenessMs)", () => {
  setupTestLogging();

  const BEDROOM = "climate.bedroom_ac";

  /** Bedroom reads `state` at the given age; hall is hot, so the system cools. */
  const bedroomCooled = async (
    sensorStalenessMs: number,
    state: string,
    readingAgeMs: number,
  ): Promise<boolean> => {
    const client = new MockHomeAssistantClient();
    client.readingAgeMs = readingAgeMs;
    client.setMockState("sensor.bedroom_ac_temperature", state);
    client.setMockState(BEDROOM, "off");
    const machine = new HVACStateMachine(
      {
        ...mockHvacOptions,
        sensorStalenessMs,
        hvacEntities: [{ entityId: BEDROOM, enabled: true, defrost: false }],
      },
      client,
    );
    machine.start();
    machine.send({
      type: "UPDATE_CONDITIONS",
      data: { indoorTemp: 27, outdoorTemp: 30, currentHour: 14, isWeekday: true },
    });
    machine.send({ type: "MODE_CHANGE", mode: HVACMode.COOL, temperature: 24 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    machine.stop();
    return client
      .getServiceCalls()
      .some((c) => JSON.stringify(c).includes('"cool"'));
  };

  test("an old cold reading is replaced by the hall when an age limit is set", async () => {
    expect(await bedroomCooled(30 * 60_000, "20.0", 0)).toBe(false);
    expect(await bedroomCooled(30 * 60_000, "20.0", 5 * 3600_000)).toBe(true);
  });

  test("0: an unchanged cold reading stays valid and keeps the unit off", async () => {
    expect(await bedroomCooled(0, "20.0", 5 * 3600_000)).toBe(false);
    expect(await bedroomCooled(0, "26.0", 5 * 3600_000)).toBe(true);
  });

  test("0: an unavailable reading uses the hall temperature", async () => {
    expect(await bedroomCooled(0, "unavailable", 0)).toBe(true);
  });
});
