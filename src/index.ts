import type {API} from "homebridge";
import {SomfyProtectAccessory} from "./accessory";

/*
 * Entry point called by Homebridge when the plugin is loaded.
 */
export = (api: API) => {
  api.registerAccessory("SomfyProtect", SomfyProtectAccessory);
};
