import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import * as hap from "@homebridge/hap-nodejs";
import type {AccessoryPlugin, API, DynamicPlatformPlugin, Logging, PlatformAccessory} from "homebridge";
import {endpoints, timings} from "../../src/settings";
import {FakeSomfy} from "./fake-somfy";
import plugin from "../../src/index";

export {hap};

export interface LogEntry {
  level: "info" | "warn" | "error" | "debug";
  message: string;
}

/** What Homebridge did with the accessories of one platform start. */
export interface PlatformStart {
  registered: PlatformAccessory[];
  updated: PlatformAccessory[];
  unregistered: PlatformAccessory[];
}

export interface Harness {
  somfy: FakeSomfy;
  /** Homebridge's storage directory for this test. */
  storagePath: string;
  logs: LogEntry[];
  /** Starts the platform and returns the alarm accessory it published. */
  createAccessory(config?: Record<string, unknown>): ServicesOwner;
  /** Starts the platform, with these accessories restored from Homebridge's cache. */
  startPlatform(config?: Record<string, unknown>, cached?: PlatformAccessory[]): PlatformStart;
  /** Creates the alarm the way configs from before 2.0 do, from the "accessories" section. */
  createLegacyAccessory(config?: Record<string, unknown>, configJson?: Record<string, unknown>): AccessoryPlugin;
  /** A cached platform accessory, as Homebridge would restore it. */
  cachedAccessory(name: string, uuid?: string): PlatformAccessory;
  /** Simulates Homebridge shutting down. */
  shutdown(): void;
  dispose(): Promise<void>;
}

export interface ServicesOwner {
  getServices(): hap.Service[];
}

type AccessoryConstructor = new (log: Logging, config: Record<string, unknown>, api: API) => AccessoryPlugin;
type PlatformConstructor = new (log: Logging, config: Record<string, unknown>, api: API) => DynamicPlatformPlugin;

/** Homebridge's PlatformAccessory, close enough for the plugin: a HAP accessory with a context. */
class FakePlatformAccessory extends hap.Accessory {
  context: Record<string, unknown> = {};

  constructor(displayName: string, uuid: string, category?: hap.Categories) {
    super(displayName, uuid);
    if (category !== undefined) {
      this.category = category;
    }
  }
}

/*
 * Loads the plugin the way Homebridge does (calling the exported initializer with an API object)
 * and points it at a fresh fake Somfy server with short timings.
 */
export async function createHarness(): Promise<Harness> {
  const somfy = new FakeSomfy();
  await somfy.start();
  endpoints.token = somfy.tokenUrl;
  endpoints.api = somfy.apiUrl;
  endpoints.events = somfy.eventsUrl;
  timings.pollInterval = 50;
  timings.devicePollInterval = 100;
  timings.deviceEventDelay = 20;
  timings.resumePollingDelay = 20;
  timings.unreachableAfter = 250;
  timings.loginRetryDelay = 200;
  timings.maxLoginRetryDelay = 800;
  timings.panicSwitchResetDelay = 50;
  timings.startRetryDelay = 20;
  timings.maxStartRetryDelay = 80;
  timings.rateLimitDelay = 150;
  timings.eventsReconnectDelay = 20;
  timings.maxEventsReconnectDelay = 80;
  timings.eventsIdleTimeout = 60_000;
  timings.maxAlarmDuration = 15 * 60 * 1000;

  const storage = mkdtempSync(join(tmpdir(), "somfy-protect-test-"));
  const configPath = join(storage, "config.json");
  writeFileSync(configPath, JSON.stringify({}));

  let accessoryConstructor: AccessoryConstructor | undefined;
  let platformConstructor: PlatformConstructor | undefined;
  const listeners: Record<string, Array<() => void>> = {};
  let start: PlatformStart = {registered: [], updated: [], unregistered: []};
  const api = {
    hap,
    platformAccessory: FakePlatformAccessory,
    user: {configPath: () => configPath, storagePath: () => storage},
    registerAccessory: (_name: string, constructor: AccessoryConstructor) => {
      accessoryConstructor = constructor;
    },
    registerPlatform: (_name: string, constructor: PlatformConstructor) => {
      platformConstructor = constructor;
    },
    registerPlatformAccessories: (_plugin: string, _platform: string, accessories: PlatformAccessory[]) => {
      start.registered.push(...accessories);
    },
    updatePlatformAccessories: (accessories: PlatformAccessory[]) => {
      start.updated.push(...accessories);
    },
    unregisterPlatformAccessories: (_plugin: string, _platform: string, accessories: PlatformAccessory[]) => {
      start.unregistered.push(...accessories);
    },
    on: (event: string, listener: () => void) => {
      (listeners[event] ??= []).push(listener);
    },
  } as unknown as API;
  plugin(api);

  const logs: LogEntry[] = [];
  const emit = (event: string) => (listeners[event] ?? []).forEach((listener) => listener());
  const shutdown = () => emit("shutdown");
  const log = Object.assign((message: string) => logs.push({level: "info", message}), {
    info: (...args: unknown[]) => logs.push({level: "info", message: args.map(String).join(" ")}),
    warn: (...args: unknown[]) => logs.push({level: "warn", message: args.map(String).join(" ")}),
    error: (...args: unknown[]) => logs.push({level: "error", message: args.map(String).join(" ")}),
    debug: (...args: unknown[]) => logs.push({level: "debug", message: args.map(String).join(" ")}),
    success: (...args: unknown[]) => logs.push({level: "info", message: args.map(String).join(" ")}),
    log: (_level: string, ...args: unknown[]) => logs.push({level: "info", message: args.map(String).join(" ")}),
    prefix: "Somfy Protect",
  }) as unknown as Logging;

  const withDefaults = (config: Record<string, unknown>) => ({
    name: "Somfy Protect",
    username: somfy.username,
    password: somfy.password,
    loggingAmount: 0,
    ...config,
  });

  const startPlatform = (config: Record<string, unknown> = {}, cached: PlatformAccessory[] = []) => {
    start = {registered: [], updated: [], unregistered: []};
    listeners.didFinishLaunching = [];
    const platform = new platformConstructor!(log, {platform: "SomfyProtect", ...withDefaults(config)}, api);
    cached.forEach((accessory) => platform.configureAccessory(accessory));
    emit("didFinishLaunching");
    return start;
  };

  return {
    somfy,
    storagePath: storage,
    logs,
    startPlatform,
    createAccessory(config = {}) {
      const {registered, updated} = startPlatform(config);
      const [accessory] = [...registered, ...updated];
      if (!accessory) {
        throw new Error("The platform published no accessory");
      }
      return {getServices: () => (accessory as unknown as hap.Accessory).services};
    },
    createLegacyAccessory(config = {}, configJson = {}) {
      writeFileSync(configPath, JSON.stringify(configJson));
      return new accessoryConstructor!(log, {accessory: "SomfyProtect", ...withDefaults(config)}, api);
    },
    cachedAccessory(name, uuid = hap.uuid.generate(`SomfyProtect:${name}`)) {
      return new FakePlatformAccessory(name, uuid) as unknown as PlatformAccessory;
    },
    shutdown,
    async dispose() {
      shutdown();
      await somfy.stop();
      rmSync(storage, {recursive: true, force: true});
    },
  };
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

export function service(accessory: ServicesOwner | AccessoryPlugin, type: typeof hap.Service.SecuritySystem | typeof hap.Service.Switch) {
  const found = (accessory.getServices() as Array<{UUID: string}>).find((s) => s.UUID === type.UUID);
  if (!found) {
    throw new Error(`Service ${type.name} not found`);
  }
  return found as unknown as hap.Service;
}
