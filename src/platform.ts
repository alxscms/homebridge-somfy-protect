import type {API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service, WithUUID} from "homebridge";
import {alarmUuid, armedSwitchUuid, ServiceHost, SomfyProtectAlarm} from "./alarm";
import {parseConfig} from "./config";
import {PLUGIN_ALIAS, PLUGIN_NAME} from "./settings";

/*
 * The plugin as a Homebridge dynamic platform: it publishes the alarm, plus the optional armed switch
 * as an accessory of its own, and keeps them across restarts through Homebridge's accessory cache.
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

    const accessory = this.accessory(result.valid ? result.config.name : result.name, uuid,
      this.api.hap.Categories.SECURITY_SYSTEM);
    const published = [accessory];

    // a separate accessory, so that the Home app does not show it in the alarm's tile as a light
    const armedSwitch = result.valid ? result.config.armedSwitch : undefined;
    let armedSwitchHost: ServiceHost | undefined;
    if (result.valid && armedSwitch) {
      const switchAccessory = this.accessory(armedSwitch.name, armedSwitchUuid(this.api.hap, result.config.name),
        this.api.hap.Categories.SWITCH);
      published.push(switchAccessory);
      armedSwitchHost = platformServiceHost(switchAccessory);
    }

    new SomfyProtectAlarm(this.log, result, this.api, platformServiceHost(accessory), armedSwitchHost);

    const restored = published.filter((one) => this.cachedAccessories.includes(one));
    const added = published.filter((one) => !this.cachedAccessories.includes(one));
    if (restored.length > 0) {
      this.api.updatePlatformAccessories(restored);
    }
    if (added.length > 0) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLUGIN_ALIAS, added);
    }

    // an accessory no longer published, e.g. after the alarm was renamed or the armed switch turned off
    // except the armed switch while the config is invalid: it would lose its room and automations
    const keptSwitch = result.valid ? undefined : armedSwitchUuid(this.api.hap, result.name);
    const stale = this.cachedAccessories.filter((other) => !published.includes(other) && other.UUID !== keptSwitch);
    if (stale.length > 0) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLUGIN_ALIAS, stale);
    }
  }

  /** The accessory restored from the cache, or a new one. */
  private accessory(name: string, uuid: string, category: number): PlatformAccessory {
    return this.cachedAccessories.find((accessory) => accessory.UUID === uuid)
      ?? new this.api.platformAccessory(name, uuid, category);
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
