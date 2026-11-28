import type {PluginLog} from "./log";
import {timings} from "./settings";
import {errorMessage, SomfyClient} from "./somfy/client";
import type {PanicType, SecurityLevel, Site} from "./somfy/types";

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
  private stopped = false;
  private readonly listeners: Array<() => void> = [];

  constructor(
    private readonly client: SomfyClient,
    private readonly log: PluginLog,
    private readonly configuredSiteId: string | undefined,
  ) {}

  get currentLevel(): SecurityLevel | null {
    return this.current;
  }

  get targetLevel(): SecurityLevel | null {
    return this.target;
  }

  isInitialized(): boolean {
    return this.siteId !== null && this.current !== null;
  }

  isArmed(): boolean {
    return this.current === "armed" || this.current === "partial";
  }

  /** Called whenever the current level changes (from polling or after a command). */
  onChange(listener: () => void): void {
    this.listeners.push(listener);
  }

  async start(): Promise<void> {
    const site = await this.findSite();
    if (site) {
      this.siteId = site.site_id;
      this.current = site.security_level;
      this.target = site.security_level;
      this.startPolling();
    }
  }

  /** Stops polling for good, including a resume scheduled after a command. */
  stop(): void {
    this.stopped = true;
    this.stopPolling();
  }

  setTargetLevel(level: SecurityLevel): void {
    this.target = level;
    if (this.siteId === null) {
      return;
    }
    this.stopPolling();
    this.log.verbose(`Setting security level to ${level}`);
    this.client.setSecurityLevel(this.siteId, level)
      .catch((error) => this.log.error(errorMessage(error)))
      .finally(() => {
        this.resumeTimer = setTimeout(() => {
          this.resumeTimer = null;
          this.startPolling();
        }, timings.resumePollingDelay);
      });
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

  private async findSite(): Promise<Site | undefined> {
    let sites: Site[];
    try {
      sites = await this.client.getSites();
    } catch (error) {
      this.log.error(`Could not retrieve site: ${errorMessage(error)}`);
      return undefined;
    }

    if (sites.length === 0) {
      this.log.error("Could not retrieve site: no sites are configured on your somfy account");
      return undefined;
    }

    const site = this.configuredSiteId ? sites.find((s) => s.site_id === this.configuredSiteId) : sites[0];
    if (!site) {
      this.log.error(`Could not retrieve site: the siteId "${this.configuredSiteId}" you have configured ` +
        "can not be found on your somfy account");
      this.logSites(sites, (message) => this.log.error(message));
      return undefined;
    }

    if (sites.length > 1) {
      const logLine = this.configuredSiteId ? (m: string) => this.log.always(m) : (m: string) => this.log.warn(m);
      logLine(`Multiple sites detected on your somfy account, using site ID ${site.site_id}. ` +
        "To use an other site, specify site ID in the plugin config under the name \"siteId\".");
      this.logSites(sites, logLine);
    }
    return site;
  }

  private logSites(sites: Site[], logLine: (message: string) => void): void {
    logLine("Possible sites detected on your somfy account:");
    sites.forEach((site, index) => logLine(`Site ${index + 1}: ${site.name}, site ID: ${site.site_id}`));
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

  private async poll(): Promise<void> {
    if (this.siteId === null) {
      return;
    }
    try {
      const site = await this.client.getSite(this.siteId);
      this.log.verbose(`Polled security level: ${site.security_level}`);
      this.updateCurrent(site.security_level);
    } catch (error) {
      this.log.error(errorMessage(error));
    }
  }

  private updateCurrent(level: SecurityLevel): void {
    if (this.current !== level) {
      this.current = level;
      this.target = level; // the level may have been changed outside HomeKit
      this.log.info(`Current state changed: ${level}`);
      this.listeners.forEach((listener) => listener());
    }
  }
}
