import type {PluginLog} from "./log";
import {LOW_BATTERY_LEVEL, timings} from "./settings";
import type {SomfySite} from "./site";
import {errorMessage, SomfyClient, SomfyRateLimitError} from "./somfy/client";
import type {DeviceHealth} from "./somfy/types";

export interface DevicesSummary {
  /** Lowest battery level among the devices that have one, or null if none has. */
  lowestBattery: number | null;
  /** Devices whose battery is low. */
  lowBattery: string[];
  /** Devices with a problem, as "label: problem" (not reachable, power cut...). */
  faults: string[];
  /** The box is on mains power (true) or on its backup battery (false); null when not reported. */
  boxOnMains: boolean | null;
  /** Model and firmware version of the box, when Somfy reports them. */
  box: {model: string | null; firmware: string | null} | null;
}

/*
 * Checks the health of the Somfy devices (batteries, devices that stopped answering), so that
 * HomeKit can show a low battery or a fault on the alarm. It never affects the alarm itself.
 */
export class SomfyDevices {

  private summary: DevicesSummary | null = null;
  private timer: NodeJS.Timeout | null = null;
  private soonTimer: NodeJS.Timeout | null = null;
  private checking = false;
  private stopped = false;
  private readonly listeners: Array<(summary: DevicesSummary) => void> = [];

  constructor(
    private readonly client: SomfyClient,
    private readonly site: SomfySite,
    private readonly log: PluginLog,
  ) {}

  get current(): DevicesSummary | null {
    return this.summary;
  }

  onChange(listener: (summary: DevicesSummary) => void): void {
    this.listeners.push(listener);
  }

  start(): void {
    void this.check();
    this.timer = setInterval(() => void this.check(), timings.devicePollInterval);
  }

  /** Checks the devices shortly, e.g. after Somfy reported a device change in realtime. */
  checkSoon(): void {
    if (this.timer === null || this.soonTimer !== null || this.stopped) {
      return; // not started yet, or a check is already planned
    }
    this.soonTimer = setTimeout(() => {
      this.soonTimer = null;
      void this.check();
    }, timings.deviceEventDelay);
  }

  stop(): void {
    this.stopped = true;
    if (this.soonTimer !== null) {
      clearTimeout(this.soonTimer);
      this.soonTimer = null;
    }
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Checks the devices now, e.g. once the site is found. */
  async check(): Promise<void> {
    const siteId = this.site.id;
    if (siteId === null || this.stopped || this.checking) {
      return;
    }
    let devices: DeviceHealth[];
    this.checking = true;
    try {
      devices = await this.client.getDevices(siteId);
    } catch (error) {
      if (!(error instanceof SomfyRateLimitError)) {
        this.log.verbose(`Could not check the Somfy devices: ${errorMessage(error)}`);
      }
      return;
    } finally {
      this.checking = false;
    }
    if (this.stopped) {
      return;
    }
    this.update(summarize(devices));
  }

  private update(summary: DevicesSummary): void {
    const previous = this.summary;
    this.summary = summary;
    for (const label of summary.lowBattery.filter((l) => !previous?.lowBattery.includes(l))) {
      this.log.warn(`Low battery: ${label}`);
    }
    for (const fault of summary.faults.filter((f) => !previous?.faults.includes(f))) {
      this.log.warn(`Fault: ${fault}`);
    }
    for (const fault of (previous?.faults ?? []).filter((f) => !summary.faults.includes(f))) {
      this.log.always(`Fault cleared: ${fault}`);
    }
    if (!previous || !sameSummary(previous, summary)) {
      this.listeners.forEach((listener) => listener(summary));
    }
  }
}

export function summarize(devices: DeviceHealth[]): DevicesSummary {
  const levels = devices.map((d) => d.batteryLevel).filter((level) => level !== null);
  return {
    lowestBattery: levels.length > 0 ? Math.min(...levels) : null,
    lowBattery: devices.filter((d) => d.batteryLevel !== null && d.batteryLevel <= LOW_BATTERY_LEVEL).map((d) => d.label),
    faults: devices.flatMap((d) => d.problems.map((problem) => `${d.label}: ${problem}`)),
    boxOnMains: devices.find((d) => d.onMains !== null)?.onMains ?? null,
    box: boxInfo(devices.find((d) => d.isBox)),
  };
}

function boxInfo(box: DeviceHealth | undefined): DevicesSummary["box"] {
  return box ? {model: box.model, firmware: box.firmware} : null;
}

function sameSummary(a: DevicesSummary, b: DevicesSummary): boolean {
  return a.lowestBattery === b.lowestBattery
    && a.lowBattery.join("\n") === b.lowBattery.join("\n")
    && a.faults.join("\n") === b.faults.join("\n")
    && a.boxOnMains === b.boxOnMains
    && a.box?.model === b.box?.model && a.box?.firmware === b.box?.firmware;
}
