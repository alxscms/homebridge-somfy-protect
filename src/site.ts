import type {PluginLog} from "./log";
import {timings} from "./settings";
import {errorMessage, SomfyAuthError, SomfyClient, SomfyRateLimitError} from "./somfy/client";
import type {SomfyEvent} from "./somfy/events";
import type {PanicType, SecurityLevel, Site} from "./somfy/types";

type FindSiteResult =
  | {found: true; site: Site}
  | {found: false; retry: boolean};

/*
 * Keeps track of the security level of one Somfy site: finds the site, polls it,
 * and sends the commands coming from HomeKit.
 */
export class SomfySite {

  private siteId: string | null = null;
  private current: SecurityLevel | null = null;
  private target: SecurityLevel | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private resumeTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private failedStarts = 0;
  /** Set while Somfy limits requests, to wait until then. */
  private rateLimitedUntil = 0;
  /** Set after a refused login, to wait until then. */
  private loginRefusedUntil = 0;
  /** When Somfy last told the state of the site. On a clock that never jumps, unlike Date.now(). */
  private lastNews = -Infinity;
  private lastPollError = "no answer";
  private unreachableLogged = false;
  private polling = false;
  /** Bumped on every realtime event, so that a poll answered before it is not applied after it. */
  private revision = 0;
  private alarmInProgress = false;
  private alarmEndTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private readonly listeners: Array<() => void> = [];

  constructor(
    private readonly client: SomfyClient,
    private readonly log: PluginLog,
    private readonly configuredSiteId: string | undefined,
  ) {}

  /** The ID of the site in use, once found. */
  get id(): string | null {
    return this.siteId;
  }

  get currentLevel(): SecurityLevel | null {
    return this.current;
  }

  get targetLevel(): SecurityLevel | null {
    return this.target;
  }

  isInitialized(): boolean {
    return this.siteId !== null && this.current !== null;
  }

  /** Whether Somfy told the state recently. Otherwise it may have changed since, e.g. during an outage. */
  isUpToDate(): boolean {
    return this.isInitialized() && performance.now() - this.lastNews < timings.unreachableAfter;
  }

  /** An alarm (intrusion or panic) is in progress, as reported by the realtime events. */
  isAlarmInProgress(): boolean {
    return this.alarmInProgress;
  }

  isArmed(): boolean {
    return this.current === "armed" || this.current === "partial";
  }

  /** Called whenever the current or target level changes outside a HomeKit request. */
  onChange(listener: () => void): void {
    this.listeners.push(listener);
  }

  /*
   * Finds the site and starts polling it. When Somfy can't be reached, tries again later
   * (10 s, then doubling up to 5 min) instead of staying broken until Homebridge restarts.
   */
  async start(): Promise<void> {
    if (this.stopped) {
      return;
    }
    const result = await this.findSite();
    if (this.stopped) {
      return;
    }
    if (result.found) {
      if (this.failedStarts > 0) {
        this.log.always("Connected to Somfy");
      }
      this.failedStarts = 0;
      this.siteId = result.site.site_id;
      this.current = result.site.security_level;
      this.target = result.site.security_level;
      this.receivedNews();
      this.notify();
      this.startPolling();
    } else if (result.retry) {
      this.scheduleStartRetry();
    }
  }

  /** Stops for good: polling, a resume scheduled after a command, and startup retries. */
  stop(): void {
    this.stopped = true;
    this.stopPolling();
    this.clearAlarmEndTimer();
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  /*
   * Sends a new security level to Somfy. Throws when Somfy rejects it, after putting the target
   * back to the current level so that HomeKit doesn't stay stuck on "Arming…".
   */
  async setTargetLevel(level: SecurityLevel): Promise<void> {
    if (this.siteId === null) {
      throw new Error("The Somfy site is not initialized yet");
    }
    this.target = level;
    this.stopPolling();
    this.log.verbose(`Setting security level to ${level}`);
    try {
      await this.client.setSecurityLevel(this.siteId, level);
      this.loginRefusedUntil = 0; // the command logged in again: polling can resume
      if (level === "disarmed") {
        this.endAlarm();
      }
    } catch (error) {
      this.log.error(`Could not set the security level to ${level}: ${errorMessage(error)}`);
      this.target = this.current;
      this.notify();
      throw error;
    } finally {
      this.scheduleResumePolling();
    }
  }

  /*
   * Triggers the alarm, but only while it is armed (away or night), so that a misconfigured
   * automation or a voice command can't set the siren off while people are home and disarmed.
   */
  async triggerPanic(type: PanicType): Promise<boolean> {
    if (this.siteId === null) {
      this.log.warn("Panic ignored: the Somfy site is not initialized yet");
      return false;
    }
    if (!this.isArmed()) {
      this.log.warn("Panic ignored: the alarm is not armed (panic only works in away or night mode)");
      return false;
    }
    this.log.warn(`Panic triggered from HomeKit (${type})`);
    try {
      await this.client.triggerPanic(this.siteId, type);
      return true;
    } catch (error) {
      this.log.error(errorMessage(error));
      return false;
    }
  }

  /** Applies a realtime event from Somfy. Events about other sites of the account are ignored. */
  handleEvent(event: SomfyEvent): void {
    if (this.siteId === null || event.siteId !== this.siteId || event.kind === "deviceChange") {
      return;
    }
    this.revision++;
    this.receivedNews();
    switch (event.kind) {
      case "securityLevel":
        if (event.level === "disarmed") {
          this.endAlarm();
        }
        this.updateCurrent(event.level);
        break;
      case "alarmStart":
        this.startAlarm(event.cause, event.endsAt, event.deviceId);
        break;
      case "alarmEnd":
        this.endAlarm();
        break;
    }
  }

  private async findSite(): Promise<FindSiteResult> {
    let sites: Site[];
    try {
      sites = await this.client.getSites();
    } catch (error) {
      if (error instanceof SomfyAuthError) {
        this.log.error(`${error.message}, then restart Homebridge`);
        return {found: false, retry: false};
      }
      if (error instanceof SomfyRateLimitError) {
        this.handleRateLimit(error);
        return {found: false, retry: true};
      }
      this.log.error(`Could not retrieve site: ${errorMessage(error)}`);
      return {found: false, retry: true};
    }

    if (sites.length === 0) {
      this.log.error("Could not retrieve site: no sites are configured on your somfy account");
      return {found: false, retry: false};
    }

    const site = this.configuredSiteId ? sites.find((s) => s.site_id === this.configuredSiteId) : sites[0];
    if (!site) {
      this.log.error(`Could not retrieve site: the siteId "${this.configuredSiteId}" you have configured ` +
        "can not be found on your somfy account");
      this.logSites(sites, (message) => this.log.error(message));
      return {found: false, retry: false};
    }

    if (sites.length > 1) {
      const logLine = this.configuredSiteId ? (m: string) => this.log.always(m) : (m: string) => this.log.warn(m);
      logLine(`Multiple sites detected on your somfy account, using site ID ${site.site_id}. ` +
        "To use an other site, specify site ID in the plugin config under the name \"siteId\".");
      this.logSites(sites, logLine);
    }
    return {found: true, site};
  }

  private logSites(sites: Site[], logLine: (message: string) => void): void {
    logLine("Possible sites detected on your somfy account:");
    sites.forEach((site, index) => logLine(`Site ${index + 1}: ${site.name}, site ID: ${site.site_id}`));
  }

  /*
   * Somfy refuses requests for a while, usually after too many logins (e.g. Homebridge restarted
   * many times). Retrying sooner would only extend the block, so wait as long as Somfy asks.
   */
  private handleRateLimit(error: SomfyRateLimitError): void {
    const delay = error.retryAfterMs;
    const alreadyLimited = Date.now() < this.rateLimitedUntil;
    this.rateLimitedUntil = Math.max(this.rateLimitedUntil, Date.now() + delay);
    if (!alreadyLimited) {
      this.log.warn("Somfy is limiting requests (HTTP 429), usually after too many logins: "
        + `waiting ${Math.round(delay / 1000)} s before trying again. Avoid restarting Homebridge meanwhile.`);
    }
  }

  private scheduleStartRetry(): void {
    const backoff = Math.min(timings.startRetryDelay * 2 ** this.failedStarts, timings.maxStartRetryDelay);
    const delay = Math.max(backoff, this.rateLimitedUntil - Date.now());
    this.failedStarts++;
    this.log.warn(`Will try to connect to Somfy again in ${Math.round(delay / 1000)} s`);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.start();
    }, delay);
  }

  private scheduleResumePolling(): void {
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = null;
      this.startPolling();
    }, timings.resumePollingDelay);
  }

  private startPolling(): void {
    if (!this.stopped && this.pollTimer === null && this.isInitialized()) {
      void this.poll();
      this.pollTimer = setInterval(() => void this.poll(), timings.pollInterval);
    }
  }

  private stopPolling(): void {
    if (this.resumeTimer !== null) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /** Skipped while the previous poll is still waiting for Somfy, so slow responses don't pile up. */
  private async poll(): Promise<void> {
    this.logIfUnreachable();
    if (this.siteId === null || this.polling || Date.now() < Math.max(this.rateLimitedUntil, this.loginRefusedUntil)) {
      return;
    }
    this.polling = true;
    const revision = this.revision;
    try {
      const site = await this.client.getSite(this.siteId);
      this.receivedNews();
      if (revision !== this.revision) {
        return; // a realtime event arrived meanwhile and is more recent than this answer
      }
      this.log.verbose(`Polled security level: ${site.security_level}`);
      this.updateCurrent(site.security_level);
    } catch (error) {
      this.lastPollError = errorMessage(error);
      if (error instanceof SomfyRateLimitError) {
        this.handleRateLimit(error);
      } else if (error instanceof SomfyAuthError) {
        this.loginRefusedUntil = Date.now() + error.retryAfterMs;
        this.log.error(`${error.message}. Trying again in ${Math.ceil(error.retryAfterMs / 60_000)} min`);
      } else if (this.unreachableLogged) {
        this.log.verbose(this.lastPollError); // an outage can last: it is logged once, not every 10 seconds
      } else {
        this.log.error(this.lastPollError);
      }
    } finally {
      this.polling = false;
    }
  }

  private receivedNews(): void {
    this.lastNews = performance.now();
    if (this.unreachableLogged) {
      this.unreachableLogged = false;
      this.log.always("Connected to Somfy again");
    }
  }

  private logIfUnreachable(): void {
    if (!this.unreachableLogged && !this.isUpToDate()) {
      this.unreachableLogged = true;
      this.log.warn("No news from Somfy for a while: the alarm shows \"No Response\" in HomeKit until Somfy answers again "
        + `(last error: ${this.lastPollError})`);
    }
  }

  private updateCurrent(level: SecurityLevel): void {
    if (this.current !== level) {
      this.current = level;
      this.target = level; // the level may have been changed outside HomeKit
      this.log.info(`Current state changed: ${level}`);
      this.notify();
    }
  }

  /*
   * Somfy gives the time the siren stops (end_at): the alarm is considered over then, unless
   * "alarm.end" or a disarm arrives first. Without end_at, it ends after maxAlarmDuration at the latest,
   * so that a missed "alarm.end" (e.g. during a reconnection) can't leave HomeKit stuck on "triggered".
   */
  private startAlarm(cause: "trespass" | "panic", endsAt: number | null, deviceId: string | null): void {
    this.clearAlarmEndTimer();
    if (endsAt !== null && endsAt <= Date.now()) {
      return; // already over, e.g. an old event replayed after a reconnection
    }
    this.alarmInProgress = true;
    void this.logAlarm(cause, deviceId);
    const duration = endsAt !== null ? endsAt - Date.now() : timings.maxAlarmDuration;
    this.alarmEndTimer = setTimeout(() => {
      this.alarmEndTimer = null;
      this.endAlarm();
    }, duration);
    this.notify();
  }

  /** Logs the alarm with the name of the detector that triggered it, e.g. "Alarm triggered (intrusion) by Front door". */
  private async logAlarm(cause: "trespass" | "panic", deviceId: string | null): Promise<void> {
    const message = `Alarm triggered (${cause === "panic" ? "panic" : "intrusion"})`;
    const device = deviceId !== null ? await this.deviceLabel(deviceId) : undefined;
    this.log.warn(device ? `${message} by ${device}` : message);
  }

  /** The name of a device, as in the Somfy app; undefined when Somfy can't tell right now. */
  private async deviceLabel(deviceId: string): Promise<string | undefined> {
    if (this.siteId === null) {
      return undefined;
    }
    try {
      const devices = await this.client.getDevices(this.siteId);
      return devices.find((device) => device.id === deviceId)?.label;
    } catch (error) {
      this.log.verbose(`Could not get the name of the device that triggered the alarm: ${errorMessage(error)}`);
      return undefined;
    }
  }

  private endAlarm(): void {
    this.clearAlarmEndTimer();
    if (this.alarmInProgress) {
      this.alarmInProgress = false;
      this.log.info("Alarm ended");
      this.notify();
    }
  }

  private clearAlarmEndTimer(): void {
    if (this.alarmEndTimer !== null) {
      clearTimeout(this.alarmEndTimer);
      this.alarmEndTimer = null;
    }
  }

  private notify(): void {
    this.listeners.forEach((listener) => listener());
  }
}
