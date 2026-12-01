import {readFileSync} from "node:fs";
import type {AccessoryConfig, AccessoryPlugin, API, Logging, Service} from "homebridge";
import {ServiceHost, SomfyProtectAlarm} from "./alarm";
import {parseConfig} from "./config";
import {PLUGIN_ALIAS} from "./settings";

/*
 * The plugin as it was configured before 2.0: an entry in the "accessories" section of config.json.
 * It keeps working, so that updating the plugin does not remove the alarm from HomeKit, but it
 * asks to move the config to the "platforms" section, where the accessory keeps its identity.
 */
export class SomfyProtectLegacyAccessory implements AccessoryPlugin {

  private readonly services: Service[] = [];

  constructor(log: Logging, config: AccessoryConfig, api: API) {
    if (hasPlatformConfig(api)) {
      // both configs: only the platform publishes the alarm, as the same accessory can't be published twice
      log.warn(`The ${PLUGIN_ALIAS} entry in the "accessories" section of config.json is ignored, `
        + "as the plugin is set up in the \"platforms\" section: remove the old entry.");
      return;
    }

    log.warn(`Configuring ${PLUGIN_ALIAS} in the "accessories" section of config.json is deprecated: `
      + `move it to the "platforms" section, as "platform": "${PLUGIN_ALIAS}" with the same settings. `
      + "The alarm keeps its room and automations in the Home app. See the plugin's README.");
    new SomfyProtectAlarm(log, parseConfig(config), api, this.serviceHost());
  }

  getServices(): Service[] {
    return this.services;
  }

  private serviceHost(): ServiceHost {
    return {
      hasService: () => false, // nothing is restored: Homebridge creates accessory plugins at every start
      service: (type, name, subtype) => {
        const service = new type(name, subtype as string);
        this.services.push(service);
        return service;
      },
      removeService: () => undefined,
    };
  }
}

function hasPlatformConfig(api: API): boolean {
  try {
    const config = JSON.parse(readFileSync(api.user.configPath(), "utf8")) as {platforms?: Array<{platform?: unknown}>};
    return (config.platforms ?? []).some(({platform}) =>
      platform === PLUGIN_ALIAS || (typeof platform === "string" && platform.endsWith(`.${PLUGIN_ALIAS}`)));
  } catch {
    return false;
  }
}
