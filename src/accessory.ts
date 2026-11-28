import type {AccessoryConfig, AccessoryPlugin, API, CharacteristicValue, HAP, Logging, Service} from "homebridge";
import {PanicSwitchConfig, parseConfig} from "./config";
import {LoggingAmount, PluginLog} from "./log";
import {timings} from "./settings";
import {SomfySite} from "./site";
import {SomfyClient} from "./somfy/client";
import {SomfyEvents} from "./somfy/events";
import type {SecurityLevel} from "./somfy/types";

/*
 * The HomeKit side of the plugin: a security system, plus an optional panic switch.
 */
export class SomfyProtectAccessory implements AccessoryPlugin {

  private readonly hap: HAP;
  private readonly log: PluginLog;
  private readonly site: SomfySite | null = null;
  private readonly services: Service[];

  constructor(logging: Logging, rawConfig: AccessoryConfig, api: API) {
    this.hap = api.hap;
    const result = parseConfig(rawConfig);

    if (!result.valid) {
      this.log = new PluginLog(logging, LoggingAmount.OFF);
      result.errors.forEach((error) => this.log.error(`Invalid config: ${error}`));
      this.services = [this.createInformationService(result.name), this.createSecuritySystem(result.name)];
      return;
    }

    const {config} = result;
    this.log = new PluginLog(logging, config.loggingAmount);
    const client = new SomfyClient({username: config.username, password: config.password}, this.log);
    this.site = new SomfySite(client, this.log, config.siteId);

    const securitySystem = this.createSecuritySystem(config.name);
    this.services = [this.createInformationService(config.name), securitySystem];
    if (config.panicSwitch) {
      this.services.push(this.createPanicSwitch(config.panicSwitch));
    }

    this.site.onChange(() => {
      securitySystem.updateCharacteristic(this.hap.Characteristic.SecuritySystemCurrentState, this.currentState());
      securitySystem.updateCharacteristic(this.hap.Characteristic.SecuritySystemTargetState, this.targetState());
    });
    void this.site.start();
    const events = this.startRealtimeEvents(config.realtimeEvents, client, this.site);
    api.on("shutdown", () => {
      events?.stop();
      this.site?.stop();
    });

    this.log.info("Security system finished initializing!");
  }

  getServices(): Service[] {
    return this.services;
  }

  private createInformationService(name: string): Service {
    return new this.hap.Service.AccessoryInformation()
      .setCharacteristic(this.hap.Characteristic.Manufacturer, "Somfy")
      .setCharacteristic(this.hap.Characteristic.Model, name);
  }

  private createSecuritySystem(name: string): Service {
    const {SecuritySystemCurrentState: Current, SecuritySystemTargetState: Target} = this.hap.Characteristic;
    const service = new this.hap.Service.SecuritySystem(name);

    service.getCharacteristic(Current)
      .setProps({validValues: [Current.AWAY_ARM, Current.NIGHT_ARM, Current.DISARMED, Current.ALARM_TRIGGERED]})
      .onGet(() => {
        const state = this.currentState();
        this.log.verbose(`Current state of security system was requested, returning: ${state}`);
        return state;
      });

    service.getCharacteristic(Target)
      .setProps({validValues: [Target.AWAY_ARM, Target.NIGHT_ARM, Target.DISARM]})
      .onGet(() => {
        const state = this.targetState();
        this.log.verbose(`Target state of security system was requested, returning: ${state}`);
        return state;
      })
      .onSet(async (value: CharacteristicValue) => {
        const level = this.toSecurityLevel(value);
        this.log.info(`Target state was set to: ${level}`);
        try {
          await this.requireSite().setTargetLevel(level);
        } catch {
          // shows "No Response" in the Home app instead of silently going back to the previous state
          throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        }
      });

    return service;
  }

  /*
   * A momentary switch: turning it on triggers the alarm (only while armed), then it turns itself off.
   * Turning it off does nothing: stopping an alarm is done by disarming the security system.
   */
  private createPanicSwitch({name, mode}: PanicSwitchConfig): Service {
    const service = new this.hap.Service.Switch(name, "panic");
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

    return service;
  }

  private startRealtimeEvents(enabled: boolean, client: SomfyClient, site: SomfySite): SomfyEvents | undefined {
    if (!enabled) {
      return undefined;
    }
    if (!SomfyEvents.isSupported()) {
      this.log.always("Realtime events (instant updates, triggered alarm) need Node.js 22 or newer: using polling only");
      return undefined;
    }
    const events = new SomfyEvents(client, this.log, (event) => site.handleEvent(event));
    events.start();
    return events;
  }

  private requireSite(): SomfySite {
    if (!this.site || !this.site.isInitialized()) {
      throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return this.site;
  }

  private currentState(): number {
    const site = this.requireSite();
    const {SecuritySystemCurrentState: Current} = this.hap.Characteristic;
    if (site.isAlarmInProgress()) {
      return Current.ALARM_TRIGGERED;
    }
    const level = site.currentLevel!;
    const states: Record<SecurityLevel, number> = {armed: Current.AWAY_ARM, partial: Current.NIGHT_ARM, disarmed: Current.DISARMED};
    return states[level];
  }

  private targetState(): number {
    const level = this.requireSite().targetLevel!;
    const {SecuritySystemTargetState: Target} = this.hap.Characteristic;
    const states: Record<SecurityLevel, number> = {armed: Target.AWAY_ARM, partial: Target.NIGHT_ARM, disarmed: Target.DISARM};
    return states[level];
  }

  private toSecurityLevel(value: CharacteristicValue): SecurityLevel {
    const {SecuritySystemTargetState: Target} = this.hap.Characteristic;
    switch (value) {
      case Target.AWAY_ARM:
        return "armed";
      case Target.NIGHT_ARM:
        return "partial";
      case Target.DISARM:
        return "disarmed";
      default:
        throw new this.hap.HapStatusError(this.hap.HAPStatus.INVALID_VALUE_IN_REQUEST);
    }
  }
}
