/*
 * Endpoints and timings used by the plugin.
 * They are mutable only so that the test suite can point the plugin at a local fake Somfy server
 * and shorten delays: the plugin itself never changes them.
 */
export const endpoints = {
  token: "https://sso.myfox.io/oauth/oauth/v2/token",
  api: "https://api.myfox.io/v3",
};

export const timings = {
  pollInterval: 10000,
  resumePollingDelay: 1000,
  panicSwitchResetDelay: 1000,
};
