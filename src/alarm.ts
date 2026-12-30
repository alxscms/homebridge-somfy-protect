import {join} from "node:path";
import type {API, Characteristic, CharacteristicValue, HAP, Logging, Service, WithUUID} from "homebridge";
import {ArmedSwitchConfig, ConfigResult, PanicSwitchConfig, PluginConfig} from "./config";
import {LoggingAmount, PluginLog} from "./log";
import {PLUGIN_ALIAS, timings} from "./settings";
import {SomfySite} from "./site";
import {SomfyClient} from "./somfy/client";
import {DevicesSummary, SomfyDevices} from "./devices";
import {SomfyEvent, SomfyEvents} from "./somfy/events";
import {FileTokenStore} from "./somfy/token-store";
import type {SecurityLevel} from "./somfy/types";

/** Where the alarm's HomeKit services live: a platform accessory, or a legacy accessory plugin. */
export interface ServiceHost {
  /** Whether the service of this type (and subtype) exists, e.g. restored from Homebridge's cache. */
  hasService(type: WithUUID<typeof Service>, subtype?: string): boolean;
  /** The service of this type (and subtype), created if it does not exist yet. */
  service(type: WithUUID<typeof Service>, name: string, subtype?: string): Service;
  /** Removes the service of this type (and subtype), if it exists. */
  removeService(type: WithUUID<typeof Service>, subtype?: string): void;
}

/**
 * The HomeKit identity of the alarm. It is the one Homebridge gave the alarm when the plugin was
 * an accessory plugin, so that moving to a platform keeps the accessory, its room and its automations.
 */
export function alarmUuid(hap: HAP, name: string): string {
  return hap.uuid.generate(`${PLUGIN_ALIAS}:${name}`);
}

/** The HomeKit identity of the armed switch, an accessory of its own. */
export function armedSwitchUuid(hap: HAP, alarmName: string): string {
  return hap.uuid.generate(`${PLUGIN_ALIAS}:${alarmName}:armed-switch`);
}

const PANIC_SUBTYPE = "panic";
const ARMED_SUBTYPE = "armed";
/** In the Homebridge storage directory: delete it to force a new login. */
const TOKEN_FILE = "somfy-protect-token.json";

/** Somfy's partial mode is shown as "Home" or "Night", whichever was chosen last. */
type PartialState = "home" | "night";

/*
 * A new service starts at 0 ("home"), which Somfy has no equivalent for: it starts at "disarmed" instead.
 * A value restored from Homebridge's cache is kept, as a change would be seen by HomeKit automations,
 * except "home" without the home mode, shown as "night" as both are the Somfy partial mode.
 */
function replaceInvalidValue(characteristic: Characteristic, restored: boolean, validValues: number[],
  disarmed: number, night: number): void {
  const value = characteristic.value as number;
  const home = 0;
  if (!restored) {
    characteristic.value = disarmed;
  } else if (!validValues.includes(value)) {
    characteristic.value = value === home ? night : disarmed;
  }
}

/*
 * The HomeKit side of the plugin: a security system, plus optional armed and panic switches.
 */
export class SomfyProtectAlarm {

  private readonly hap: HAP;
  private readonly log: PluginLog;
  private readonly site: SomfySite | null = null;
  private partialState: PartialState = "night";
  private armedSwitch: Service | null = null;

  /**
   * @param armedSwitchHost where the armed switch goes: an accessory of its own. Without it (the legacy
   *   accessory plugin, which can only publish one accessory), the switch goes in the alarm accessory.
   */
  constructor(logging: Logging, result: ConfigResult, api: API, host: ServiceHost, armedSwitchHost?: ServiceHost) {
    this.hap = api.hap;

    if (!result.valid) {
      this.log = new PluginLog(logging, LoggingAmount.OFF);
      result.errors.forEach((error) => this.log.error(`Invalid config: ${error}`));
      this.setUpInformation(host, result.name);
      this.setUpSecuritySystem(host, result.name, false);
      return;
    }

    const {config} = result;
    this.log = new PluginLog(logging, config.loggingAmount);
    const tokenStore = new FileTokenStore(join(api.user.storagePath(), TOKEN_FILE), config.username, this.log);
    const client = new SomfyClient({username: config.username, password: config.password}, this.log, tokenStore);
    this.site = new SomfySite(client, this.log, config.siteId);

    const information = this.setUpInformation(host, config.name);
    const securitySystem = this.setUpSecuritySystem(host, config.name, config.homeMode);
    this.setUpArmedSwitch(host, armedSwitchHost, securitySystem, config.armedSwitch);
    this.setUpPanicSwitch(host, config);

    const devices = this.setUpDeviceStatus(host, securitySystem, information, config, client, this.site);

    this.site.onChange(() => {
      securitySystem.updateCharacteristic(this.hap.Characteristic.SecuritySystemCurrentState, this.currentState());
      securitySystem.updateCharacteristic(this.hap.Characteristic.SecuritySystemTargetState, this.targetState());
      this.showArmedSwitch();
      devices?.startOnce();
    });
    void this.site.start();
    const events = this.startRealtimeEvents(config.realtimeEvents, client, (event) => {
      this.site?.handleEvent(event);
      if (event.kind === "deviceChange" && event.siteId === this.site?.id) {
        devices?.checkSoon();
      }
    });
    api.on("shutdown", () => {
      events?.stop();
      devices?.stop();
      this.site?.stop();
    });

    this.log.info("Security system finished initializing!");
  }

  private setUpInformation(host: ServiceHost, name: string): Service {
    return host.service(this.hap.Service.AccessoryInformation, name)
      .setCharacteristic(this.hap.Characteristic.Manufacturer, "Somfy")
      .setCharacteristic(this.hap.Characteristic.Model, name);
  }

  private setUpSecuritySystem(host: ServiceHost, name: string, homeMode: boolean): Service {
    const {SecuritySystemCurrentState: Current, SecuritySystemTargetState: Target} = this.hap.Characteristic;
    const restored = host.hasService(this.hap.Service.SecuritySystem);
    const service = host.service(this.hap.Service.SecuritySystem, name);

    const currentValues = [Current.AWAY_ARM, Current.NIGHT_ARM, Current.DISARMED, Current.ALARM_TRIGGERED];
    const targetValues = [Target.AWAY_ARM, Target.NIGHT_ARM, Target.DISARM];
    if (homeMode) {
      currentValues.push(Current.STAY_ARM);
      targetValues.push(Target.STAY_ARM);
    }
    replaceInvalidValue(service.getCharacteristic(Current), restored, currentValues, Current.DISARMED, Current.NIGHT_ARM);
    replaceInvalidValue(service.getCharacteristic(Target), restored, targetValues, Target.DISARM, Target.NIGHT_ARM);
    // after a restart, the partial mode keeps showing the way it was last chosen
    if (homeMode && service.getCharacteristic(Target).value === Target.STAY_ARM) {
      this.partialState = "home";
    }

    service.getCharacteristic(Current)
      .setProps({validValues: currentValues})
      .onGet(() => {
        this.requireUpToDate();
        const state = this.currentState();
        this.log.verbose(`Current state of security system was requested, returning: ${state}`);
        return state;
      });

    service.getCharacteristic(Target)
      .setProps({validValues: targetValues})
      .onGet(() => {
        this.requireUpToDate();
        const state = this.targetState();
        this.log.verbose(`Target state of security system was requested, returning: ${state}`);
        return state;
      })
      .onSet(async (value: CharacteristicValue) => {
        const level = this.toSecurityLevel(value);
        this.log.info(`Target state was set to: ${level}`);
        const previousPartialState = this.partialState;
        if (value === Target.STAY_ARM || value === Target.NIGHT_ARM) {
          this.partialState = value === Target.STAY_ARM ? "home" : "night";
        }
        try {
          await this.requireSite().setTargetLevel(level);
          // switching between Home and Night keeps Somfy in partial mode: no change will come from Somfy
          if (this.site?.currentLevel === level) {
            service.updateCharacteristic(Current, this.currentState());
          }
          this.showArmedSwitch();
        } catch {
          this.partialState = previousPartialState;
          if (this.site?.isInitialized()) {
            service.updateCharacteristic(Target, this.targetState());
          }
          // shows "No Response" in the Home app instead of silently going back to the previous state
          throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        }
      });

    return service;
  }

  /*
   * Low battery (a Battery service) and fault (on the security system), from the health of the Somfy
   * devices. They are only shown on the alarm: the devices themselves are not published.
   */
  private setUpDeviceStatus(host: ServiceHost, securitySystem: Service, information: Service, config: PluginConfig,
    client: SomfyClient,
    site: SomfySite): {startOnce(): void; checkSoon(): void; stop(): void} | undefined {
    const {StatusFault, StatusLowBattery, BatteryLevel, ChargingState} = this.hap.Characteristic;
    if (!config.deviceStatus) {
      host.removeService(this.hap.Service.Battery);
      if (securitySystem.testCharacteristic(StatusFault)) {
        securitySystem.removeCharacteristic(securitySystem.getCharacteristic(StatusFault));
      }
      return undefined;
    }

    const battery = host.service(this.hap.Service.Battery, config.name);
    // "Charging" shows whether the box is on mains power: Somfy detectors run on batteries and never
    // charge. Without that information (no box reporting it), the Home app shows no charging state.
    const showBoxPower = (onMains: boolean | null) => {
      if (onMains === null) {
        if (battery.testCharacteristic(ChargingState)) {
          battery.removeCharacteristic(battery.getCharacteristic(ChargingState));
        }
        return;
      }
      battery.getCharacteristic(ChargingState).updateValue(onMains ? ChargingState.CHARGING : ChargingState.NOT_CHARGING);
    };
    const fault = securitySystem.getCharacteristic(StatusFault);

    const devices = new SomfyDevices(client, site, this.log);
    const show = (summary: DevicesSummary) => {
      fault.updateValue(summary.faults.length > 0 ? StatusFault.GENERAL_FAULT : StatusFault.NO_FAULT);
      battery.updateCharacteristic(StatusLowBattery, summary.lowBattery.length > 0
        ? StatusLowBattery.BATTERY_LEVEL_LOW
        : StatusLowBattery.BATTERY_LEVEL_NORMAL);
      if (summary.lowestBattery !== null) {
        battery.updateCharacteristic(BatteryLevel, summary.lowestBattery);
      }
      showBoxPower(summary.boxOnMains);
      this.showBoxInformation(information, summary.box);
    };
    devices.onChange(show);

    let started = false;
    return {
      checkSoon: () => devices.checkSoon(),
      startOnce: () => {
        if (!started) {
          started = true;
          devices.start();
        }
      },
      stop: () => devices.stop(),
    };
  }

  /** The model and firmware version of the box, in the accessory details of the Home app. */
  private showBoxInformation(information: Service, box: DevicesSummary["box"]): void {
    if (box?.model) {
      information.updateCharacteristic(this.hap.Characteristic.Model, box.model);
    }
    // HomeKit only accepts versions made of numbers, like 2.14.0
    if (box?.firmware && /^\d+(\.\d+){0,2}$/.test(box.firmware)) {
      information.updateCharacteristic(this.hap.Characteristic.FirmwareRevision, box.firmware);
    }
  }

  private setUpArmedSwitch(host: ServiceHost, armedSwitchHost: ServiceHost | undefined, securitySystem: Service,
    config: ArmedSwitchConfig | undefined): void {
    if (armedSwitchHost || !config) {
      host.removeService(this.hap.Service.Switch, ARMED_SUBTYPE);
    }
    if (!config) {
      return;
    }
    if (armedSwitchHost) {
      armedSwitchHost.service(this.hap.Service.AccessoryInformation, config.name)
        .setCharacteristic(this.hap.Characteristic.Manufacturer, "Somfy")
        .setCharacteristic(this.hap.Characteristic.Model, "Armed switch");
    }
    this.createArmedSwitch(armedSwitchHost ?? host, securitySystem, config.name);
  }

  /*
   * A switch that arms the alarm (away) when turned on and disarms it when turned off. HomeKit asks for a
   * confirmation before an automation triggered by people arriving or leaving changes a security system,
   * but not a switch: it lets such automations arm and disarm the alarm on their own.
   */
  private createArmedSwitch(host: ServiceHost, securitySystem: Service, name: string): void {
    const {On, SecuritySystemTargetState: Target} = this.hap.Characteristic;
    const service = host.service(this.hap.Service.Switch, name, ARMED_SUBTYPE);
    service.setCharacteristic(this.hap.Characteristic.Name, name);
    this.armedSwitch = service;

    service.getCharacteristic(On)
      .onGet(() => this.requireUpToDate().targetLevel === "armed")
      .onSet(async (value: CharacteristicValue) => {
        const level: SecurityLevel = value === true ? "armed" : "disarmed";
        this.log.info(`${name} was turned ${value === true ? "on" : "off"}: setting the alarm to ${level}`);
        try {
          await this.requireSite().setTargetLevel(level);
          securitySystem.updateCharacteristic(Target, this.targetState());
        } catch {
          this.showArmedSwitch();
          throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        }
      });
  }

  /** On while the alarm is armed away (or being armed), off otherwise. */
  private showArmedSwitch(): void {
    if (this.armedSwitch && this.site?.isInitialized()) {
      this.armedSwitch.updateCharacteristic(this.hap.Characteristic.On, this.site.targetLevel === "armed");
    }
  }

  private setUpPanicSwitch(host: ServiceHost, config: PluginConfig): void {
    if (config.panicSwitch) {
      this.createPanicSwitch(host, config.panicSwitch);
    } else {
      host.removeService(this.hap.Service.Switch, PANIC_SUBTYPE);
    }
  }

  /*
   * A momentary switch: turning it on triggers the alarm (only while armed), then it turns itself off.
   * Turning it off does nothing: stopping an alarm is done by disarming the security system.
   */
  private createPanicSwitch(host: ServiceHost, {name, mode}: PanicSwitchConfig): void {
    const service = host.service(this.hap.Service.Switch, name, PANIC_SUBTYPE);
    service.setCharacteristic(this.hap.Characteristic.Name, name);
    const turnOff = () => service.updateCharacteristic(this.hap.Characteristic.On, false);
    const resetSwitch = () => setTimeout(turnOff, timings.panicSwitchResetDelay);

    service.getCharacteristic(this.hap.Characteristic.On)
      .onGet(() => false)
      .onSet((value: CharacteristicValue) => {
        if (value !== true) {
          return;
        }
        void this.requireSite().triggerPanic(mode)
          .then((triggered) => {
            if (triggered) {
              this.log.warn("Alarm triggered by the panic switch");
            }
          })
          .finally(resetSwitch);
      });
  }

  private startRealtimeEvents(enabled: boolean, client: SomfyClient, onEvent: (event: SomfyEvent) => void)
    : SomfyEvents | undefined {
    if (!enabled) {
      return undefined;
    }
    if (!SomfyEvents.isSupported()) {
      this.log.always("Realtime events (instant updates, triggered alarm) need Node.js 22 or newer: using polling only");
      return undefined;
    }
    const events = new SomfyEvents(client, this.log, onEvent);
    events.start();
    return events;
  }

  private requireSite(): SomfySite {
    if (!this.site || !this.site.isInitialized()) {
      throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return this.site;
  }

  /**
   * For reads: shows "No Response" rather than a mode that may be wrong when Somfy stopped answering.
   * Commands only need requireSite(): they are still sent, as Somfy may answer again.
   */
  private requireUpToDate(): SomfySite {
    const site = this.requireSite();
    if (!site.isUpToDate()) {
      throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return site;
  }

  private currentState(): number {
    const site = this.requireSite();
    const {SecuritySystemCurrentState: Current} = this.hap.Characteristic;
    if (site.isAlarmInProgress()) {
      return Current.ALARM_TRIGGERED;
    }
    const level = site.currentLevel!;
    const partial = this.partialState === "home" ? Current.STAY_ARM : Current.NIGHT_ARM;
    const states: Record<SecurityLevel, number> = {armed: Current.AWAY_ARM, partial, disarmed: Current.DISARMED};
    return states[level];
  }

  private targetState(): number {
    const level = this.requireSite().targetLevel!;
    const {SecuritySystemTargetState: Target} = this.hap.Characteristic;
    const partial = this.partialState === "home" ? Target.STAY_ARM : Target.NIGHT_ARM;
    const states: Record<SecurityLevel, number> = {armed: Target.AWAY_ARM, partial, disarmed: Target.DISARM};
    return states[level];
  }

  private toSecurityLevel(value: CharacteristicValue): SecurityLevel {
    const {SecuritySystemTargetState: Target} = this.hap.Characteristic;
    switch (value) {
      case Target.AWAY_ARM:
        return "armed";
      case Target.STAY_ARM: // only offered with the home mode
      case Target.NIGHT_ARM:
        return "partial";
      case Target.DISARM:
        return "disarmed";
      default:
        throw new this.hap.HapStatusError(this.hap.HAPStatus.INVALID_VALUE_IN_REQUEST);
    }
  }
}
