/** The package name, and the name of the platform (and of the former accessory) in config.json. */
export const PLUGIN_NAME = "homebridge-somfy-protect";
export const PLUGIN_ALIAS = "SomfyProtect";

/*
 * Endpoints and timings used by the plugin.
 * They are mutable only so that the test suite can point the plugin at a local fake Somfy server
 * and shorten delays: the plugin itself never changes them.
 */
export const endpoints = {
  token: "https://sso.myfox.io/oauth/oauth/v2/token",
  api: "https://api.myfox.io/v3",
  events: "wss://websocket.myfox.io/events/websocket",
};

export const timings = {
  pollInterval: 10000,
  /** Device health (batteries, faults) changes slowly: checked less often than the alarm. */
  devicePollInterval: 5 * 60 * 1000,
  /** Wait after a device event before checking the devices, so that a burst of events makes one check. */
  deviceEventDelay: 2000,
  resumePollingDelay: 1000,
  /** Without news from Somfy for this long (three missed polls), the mode shown in HomeKit can't be trusted anymore. */
  unreachableAfter: 35_000,
  /** Wait before logging in again after Somfy refused the login, doubled on each refusal. */
  loginRetryDelay: 60_000,
  maxLoginRetryDelay: 60 * 60 * 1000,
  panicSwitchResetDelay: 1000,
  /** First retry delay when the site can't be loaded at startup, doubled on each failure. */
  startRetryDelay: 10000,
  maxStartRetryDelay: 5 * 60 * 1000,
  /** How long to wait when Somfy limits requests (HTTP 429) without saying for how long. */
  rateLimitDelay: 5 * 60 * 1000,
  /** First reconnection delay of the realtime events connection, doubled on each failure. */
  eventsReconnectDelay: 5000,
  maxEventsReconnectDelay: 5 * 60 * 1000,
  /** Reconnect when no event arrived for this long, in case the connection silently died. */
  eventsIdleTimeout: 30 * 60 * 1000,
  /** How long an alarm is shown as triggered when Somfy gives no end time and no end event arrives. */
  maxAlarmDuration: 15 * 60 * 1000,
};

/** A device battery at or under this level, in percent, is reported as low. */
export const LOW_BATTERY_LEVEL = 20;
