import type {API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service, WithUUID} from "homebridge";
import {alarmUuid, ServiceHost, SomfyProtectAlarm} from "./alarm";
import {parseConfig} from "./config";
import {PLUGIN_ALIAS, PLUGIN_NAME} from "./settings";

/*
 * The plugin as a Homebridge dynamic platform: it publishes one accessory, the alarm,
 * and keeps it across restarts through Homebridge's accessory cache.
 */
export class SomfyProtectPlatform implements DynamicPlatformPlugin {

  private readonly cachedAccessories: PlatformAccessory[] = [];

  constructor(
    private readonly log: Logging,
    private readonly config: PlatformConfig,
    private readonly api: API,
  ) {
    api.on("didFinishLaunching", () => this.publishAlarm());
  }

  /** Called by Homebridge at startup for each accessory restored from its cache. */
  configureAccessory(accessory: PlatformAccessory): void {
    this.cachedAccessories.push(accessory);
  }

  private publishAlarm(): void {
    const result = parseConfig(this.config);
    const uuid = alarmUuid(this.api.hap, result.valid ? result.config.name : result.name);
    const cached = this.cachedAccessories.find((accessory) => accessory.UUID === uuid);

    if (!result.valid && !cached) {
      // not configured yet: report what is missing, and publish nothing until it is fixed
      result.errors.forEach((error) => this.log.error(`Invalid config: ${error}`));
      return;
    }

    const accessory = cached ?? new this.api.platformAccessory(
      result.valid ? result.config.name : result.name,
      uuid,
      this.api.hap.Categories.SECURITY_SYSTEM,
    );
    new SomfyProtectAlarm(this.log, result, this.api, platformServiceHost(accessory));

    if (cached) {
      this.api.updatePlatformAccessories([accessory]);
    } else {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLUGIN_ALIAS, [accessory]);
    }

    // an accessory under another name, e.g. after the alarm was renamed in the config
    const stale = this.cachedAccessories.filter((other) => other.UUID !== uuid);
    if (stale.length > 0) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLUGIN_ALIAS, stale);
    }
  }
}

function platformServiceHost(accessory: PlatformAccessory): ServiceHost {
  const find = (type: WithUUID<typeof Service>, subtype?: string) =>
    subtype === undefined ? accessory.getService(type) : accessory.getServiceById(type, subtype);
  return {
    hasService(type: WithUUID<typeof Service>, subtype?: string): boolean {
      return find(type, subtype) !== undefined;
    },
    service(type: WithUUID<typeof Service>, name: string, subtype?: string): Service {
      return find(type, subtype) ?? accessory.addService(type, name, subtype as string);
    },
    removeService(type: WithUUID<typeof Service>, subtype?: string): void {
      const existing = find(type, subtype);
      if (existing) {
        accessory.removeService(existing);
      }
    },
  };
}
