import * as hap from "@homebridge/hap-nodejs";
import type {AccessoryPlugin, API, Logging} from "homebridge";
import {endpoints, timings} from "../../src/lib/settings";
import {FakeSomfy} from "./fake-somfy";
import plugin = require("../../src/index");

export {hap};

export interface LogEntry {
  level: "info" | "warn" | "error" | "debug";
  message: string;
}

export interface Harness {
  somfy: FakeSomfy;
  logs: LogEntry[];
  createAccessory(config?: Record<string, unknown>): AccessoryPlugin;
  dispose(): Promise<void>;
}

type AccessoryConstructor = new (log: Logging, config: Record<string, unknown>) => AccessoryPlugin;

/*
 * Loads the plugin the way Homebridge does (calling the exported initializer with an API object)
 * and points it at a fresh fake Somfy server with short timings.
 */
export async function createHarness(): Promise<Harness> {
  const somfy = new FakeSomfy();
  await somfy.start();
  endpoints.token = somfy.tokenUrl;
  endpoints.api = somfy.apiUrl;
  timings.pollInterval = 50;
  timings.resumePollingDelay = 20;
  timings.panicSwitchResetDelay = 50;

  let accessoryConstructor: AccessoryConstructor | undefined;
  const shutdownListeners: Array<() => void> = [];
  const api = {
    hap,
    registerAccessory: (_name: string, constructor: AccessoryConstructor) => {
      accessoryConstructor = constructor;
    },
    on: (event: string, listener: () => void) => {
      if (event === "shutdown") {
        shutdownListeners.push(listener);
      }
    },
  } as unknown as API;
  plugin(api);

  const logs: LogEntry[] = [];
  const accessories: AccessoryPlugin[] = [];
  const log = Object.assign((message: string) => logs.push({level: "info", message}), {
    info: (...args: unknown[]) => logs.push({level: "info", message: args.map(String).join(" ")}),
    warn: (...args: unknown[]) => logs.push({level: "warn", message: args.map(String).join(" ")}),
    error: (...args: unknown[]) => logs.push({level: "error", message: args.map(String).join(" ")}),
    debug: (...args: unknown[]) => logs.push({level: "debug", message: args.map(String).join(" ")}),
    success: (...args: unknown[]) => logs.push({level: "info", message: args.map(String).join(" ")}),
    log: (_level: string, ...args: unknown[]) => logs.push({level: "info", message: args.map(String).join(" ")}),
    prefix: "Somfy Protect",
  }) as unknown as Logging;

  return {
    somfy,
    logs,
    createAccessory(config = {}) {
      const accessory = new accessoryConstructor!(log, {
        accessory: "SomfyProtect",
        name: "Somfy Protect",
        username: somfy.username,
        password: somfy.password,
        loggingAmount: 0,
        ...config,
      });
      accessories.push(accessory);
      return accessory;
    },
    async dispose() {
      shutdownListeners.forEach((listener) => listener());
      for (const accessory of accessories) {
        stopPollingFallback(accessory);
      }
      await somfy.stop();
    },
  };
}

/*
 * Until the plugin stops its own polling on Homebridge shutdown, reach into it so that
 * accessories from one test don't keep polling the server of the next one.
 */
function stopPollingFallback(accessory: AccessoryPlugin): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const site = (accessory as any).somfySite;
  if (site && typeof site.stopPolling === "function") {
    site.stopPolling();
  }
}

export async function waitFor(condition: () => boolean, description: string, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out after ${timeoutMs} ms waiting for: ${description}`);
    }
    await sleep(10);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function service(accessory: AccessoryPlugin, type: typeof hap.Service.SecuritySystem | typeof hap.Service.Switch) {
  const found = accessory.getServices().find((s) => s.UUID === type.UUID);
  if (!found) {
    throw new Error(`Service ${type.name} not found`);
  }
  return found as unknown as hap.Service;
}
