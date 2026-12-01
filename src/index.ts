import type {API} from "homebridge";
import {SomfyProtectLegacyAccessory} from "./accessory";
import {SomfyProtectPlatform} from "./platform";
import {PLUGIN_ALIAS} from "./settings";

/*
 * Entry point called by Homebridge when the plugin is loaded.
 */
export = (api: API) => {
  api.registerPlatform(PLUGIN_ALIAS, SomfyProtectPlatform);
  // configs from before 2.0 keep working until they are moved to the "platforms" section
  api.registerAccessory(PLUGIN_ALIAS, SomfyProtectLegacyAccessory);
};
