/*
 * The subset of the Somfy (Myfox) API v3 the plugin relies on.
 * Responses are checked at runtime (see client.ts) before being treated as these types.
 */

export const SECURITY_LEVELS = ["disarmed", "partial", "armed"] as const;
export type SecurityLevel = typeof SECURITY_LEVELS[number];

export type PanicType = "alarm" | "silent";

export interface Site {
  site_id: string;
  name: string;
  security_level: SecurityLevel;
}

export interface TokenResponse {
  access_token: string;
  refresh_token: string;
  /** Lifetime of the access token, in seconds. */
  expires_in: number;
}

export function isSecurityLevel(value: unknown): value is SecurityLevel {
  return typeof value === "string" && (SECURITY_LEVELS as readonly string[]).includes(value);
}

export function isSite(value: unknown): value is Site {
  const site = value as Partial<Site> | null;
  return typeof site === "object" && site !== null
    && typeof site.site_id === "string"
    && typeof site.name === "string"
    && isSecurityLevel(site.security_level);
}

export function isTokenResponse(value: unknown): value is TokenResponse {
  const token = value as Partial<TokenResponse> | null;
  return typeof token === "object" && token !== null
    && typeof token.access_token === "string"
    && typeof token.refresh_token === "string"
    && typeof token.expires_in === "number";
}

/** One Somfy device (detector, siren, keypad, box...), reduced to what tells its health. */
export interface DeviceHealth {
  /** Somfy's ID of the device, as in realtime events. */
  id: string | null;
  label: string;
  /** Battery level in percent, or null for devices on mains power (box, camera). */
  batteryLevel: number | null;
  /** What is wrong with the device, e.g. "not reachable" or "power cut"; empty when it is fine. */
  problems: string[];
  /** For the box: true on mains power, false on its backup battery; null when not reported. */
  onMains: boolean | null;
  /** The box itself (the device the others talk to). */
  isBox: boolean;
  /** Model name from Somfy, e.g. "Link" or "IntelliTag". */
  model: string | null;
  /** Firmware version, e.g. "2.14.0". */
  firmware: string | null;
}

/** Somfy's diagnosis codes, in words. Unknown codes are shown as they are. */
const PROBLEMS: Record<string, string> = {
  AC_failure: "power cut",
};

/*
 * Reads a device from GET /site/{id}/device. "device_lost" is set when a device stops answering the
 * box; the box itself reports when it last went online and offline; "diagnosis" lists the problems
 * Somfy detected, e.g. a power cut on the box.
 */
export function toDeviceHealth(value: unknown): DeviceHealth | undefined {
  const device = value as {
    device_id?: unknown;
    label?: unknown;
    device_definition?: {type?: unknown; label?: unknown};
    version?: unknown;
    status?: Record<string, unknown>;
    diagnosis?: {problems?: unknown};
  } | null;
  if (typeof device !== "object" || device === null || typeof device.status !== "object" || device.status === null) {
    return undefined;
  }
  const {status} = device;
  const type = typeof device.device_definition?.type === "string" ? device.device_definition.type : "device";
  const label = typeof device.label === "string" && device.label.trim() !== "" ? device.label : type;
  const batteryLevel = typeof status.battery_level === "number" ? status.battery_level : null;
  const problems: string[] = [];
  if (status.device_lost === true || isOffline(status)) {
    problems.push("not reachable");
  }
  // Somfy's own diagnosis, e.g. "AC_failure" when the box runs on its backup battery
  const diagnosed = Array.isArray(device.diagnosis?.problems) ? device.diagnosis.problems : [];
  for (const problem of diagnosed) {
    if (typeof problem === "string") {
      problems.push(PROBLEMS[problem] ?? problem);
    }
  }
  const onMains = status.power_mode === "current" ? true : status.power_mode === "battery" ? false : null;
  const model = typeof device.device_definition?.label === "string" ? device.device_definition.label : null;
  const firmware = typeof device.version === "string" ? device.version : null;
  const id = typeof device.device_id === "string" ? device.device_id : null;
  return {id, label, batteryLevel, problems, onMains, isBox: type === "box", model, firmware};
}

function isOffline(status: Record<string, unknown>): boolean {
  const online = typeof status.last_online_at === "string" ? Date.parse(status.last_online_at) : NaN;
  const offline = typeof status.last_offline_at === "string" ? Date.parse(status.last_offline_at) : NaN;
  return !Number.isNaN(offline) && (Number.isNaN(online) || offline > online);
}
