import {LoggingAmount} from "./log";
import type {PanicType} from "./somfy/types";

export interface PanicSwitchConfig {
  name: string;
  mode: PanicType;
}

export interface ArmedSwitchConfig {
  name: string;
}

export interface PluginConfig {
  name: string;
  username: string;
  password: string;
  loggingAmount: LoggingAmount;
  siteId: string | undefined;
  realtimeEvents: boolean;
  deviceStatus: boolean;
  /** Offers "Home" in HomeKit, besides "Night": both arm Somfy in partial mode. */
  homeMode: boolean;
  /** A switch arming (away) and disarming the alarm, for automations that HomeKit runs without confirmation. */
  armedSwitch: ArmedSwitchConfig | undefined;
  panicSwitch: PanicSwitchConfig | undefined;
}

export type ConfigResult =
  | {valid: true; config: PluginConfig}
  | {valid: false; name: string; errors: string[]};

const DEFAULT_NAME = "Somfy Protect";

/*
 * Reads the raw plugin config from Homebridge's config.json into a typed config,
 * reporting every problem at once instead of failing later with an obscure error.
 */
export function parseConfig(raw: Record<string, unknown>): ConfigResult {
  const errors: string[] = [];
  const name = optionalString(raw.name) ?? DEFAULT_NAME;

  const username = optionalString(raw.username);
  if (!username) {
    errors.push("\"username\" is required: use the email of your Somfy Protect account");
  }
  const password = optionalString(raw.password);
  if (!password) {
    errors.push("\"password\" is required: use the password of your Somfy Protect account");
  }

  if (errors.length > 0) {
    return {valid: false, name, errors};
  }

  return {
    valid: true,
    config: {
      name,
      username: username!,
      password: password!,
      loggingAmount: parseLoggingAmount(raw.loggingAmount),
      siteId: optionalString(raw.siteId),
      realtimeEvents: raw.realtimeEvents !== false,
      deviceStatus: raw.deviceStatus !== false,
      homeMode: raw.homeMode === true,
      armedSwitch: raw.armedSwitch === true
        ? {name: optionalString(raw.armedSwitchName) ?? `${name} Armed`}
        : undefined,
      panicSwitch: raw.panicSwitch === true
        ? {
          name: optionalString(raw.panicSwitchName) ?? `${name} Panic`,
          mode: raw.panicMode === "silent" ? "silent" : "alarm",
        }
        : undefined,
    },
  };
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function parseLoggingAmount(value: unknown): LoggingAmount {
  return value === LoggingAmount.PARTIAL || value === LoggingAmount.FULL ? value : LoggingAmount.OFF;
}
