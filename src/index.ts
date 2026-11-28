import {
  AccessoryConfig,
  AccessoryPlugin,
  API,
  CharacteristicEventTypes,
  CharacteristicGetCallback,
  CharacteristicSetCallback,
  CharacteristicValue,
  HAP,
  Logging,
  Service
} from "homebridge";
import {HomekitSomfySite, State} from "./lib/homekit_somfy_site";
import {LoggingAmount} from "./lib/logging_amout";
import {PanicType} from "./lib/somfy_api";
import {timings} from "./lib/settings";

let hap: HAP;

/*
 * Initializer function called when the plugin is loaded.
 */
export = (api: API) => {
  hap = api.hap;
  api.registerAccessory("SomfyProtect", SomfyProtect);
};

class SomfyProtect implements AccessoryPlugin {

  private readonly VALID_CURRENT_STATE_VALUES = [
    hap.Characteristic.SecuritySystemCurrentState.NIGHT_ARM,
    hap.Characteristic.SecuritySystemCurrentState.AWAY_ARM,
    hap.Characteristic.SecuritySystemCurrentState.DISARMED,
    hap.Characteristic.SecuritySystemCurrentState.ALARM_TRIGGERED
  ];

  private readonly VALID_TARGET_STATE_VALUES = [
    hap.Characteristic.SecuritySystemTargetState.NIGHT_ARM,
    hap.Characteristic.SecuritySystemTargetState.AWAY_ARM,
    hap.Characteristic.SecuritySystemTargetState.DISARM
  ];

  private readonly logger: Logging;
  private readonly name: string;
  private readonly loggingAmount: LoggingAmount;

  private readonly somfySite: HomekitSomfySite;

  private readonly informationService: Service;
  private readonly securitySystemService: Service;
  private readonly panicSwitchService: Service | null = null;

  constructor(logger: Logging, config: AccessoryConfig) {
    this.logger = logger;
    this.name = config.name;
    this.loggingAmount = config.loggingAmount as LoggingAmount;

    this.somfySite = new HomekitSomfySite(logger, {
      username: config.username as string,
      password: config.password as string,
      loggingAmount: this.loggingAmount,
      siteId: config.siteId as string
    });

    this.informationService = new hap.Service.AccessoryInformation()
      .setCharacteristic(hap.Characteristic.Manufacturer, "Somfy")
      .setCharacteristic(hap.Characteristic.Model, this.name);

    this.securitySystemService = new hap.Service.SecuritySystem(this.name);
    this.securitySystemService.getCharacteristic(hap.Characteristic.SecuritySystemCurrentState)
      .setProps({validValues: this.VALID_CURRENT_STATE_VALUES})
      .on(CharacteristicEventTypes.GET, (callback: CharacteristicGetCallback) => {
        if (this.somfySite.isInitialized()) {
          const currentState = this.somfySite.getCurrentState();
          // logging
          if (this.loggingAmount > LoggingAmount.OFF) {
            this.logger.info("Current state of security system was requested, returning:", currentState);
          }
          callback(null, currentState);
        } else {
          callback(new Error("An error occurred while getting the current security system state"));
        }
      });

    this.securitySystemService.getCharacteristic(hap.Characteristic.SecuritySystemTargetState)
      .setProps({validValues: this.VALID_TARGET_STATE_VALUES})
      .on(CharacteristicEventTypes.GET, (callback: CharacteristicGetCallback) => {
        if (this.somfySite.isInitialized()) {
          const targetState = this.somfySite.getTargetState();
          // logging
          if (this.loggingAmount > LoggingAmount.OFF) {
            this.logger.info("Target state of security system was requested, returning:", targetState);
          }
          callback(null, targetState);
        } else {
          callback(new Error("An error occurred while getting the target security system state"));
        }

      })
      .on(CharacteristicEventTypes.SET, (value: CharacteristicValue, callback: CharacteristicSetCallback) => {
        // logging
        if (this.loggingAmount > LoggingAmount.OFF) {
          this.logger.info("Target state was set to:", value);
        }
        this.somfySite.setTargetState(value as State);
        callback(null);
      });

    this.somfySite.onCurrentStateChange(() => {
      this.securitySystemService.updateCharacteristic(hap.Characteristic.SecuritySystemCurrentState, this.somfySite.getCurrentState());
      this.securitySystemService.updateCharacteristic(hap.Characteristic.SecuritySystemTargetState, this.somfySite.getTargetState());
    });

    if (config.panicSwitch === true) {
      this.panicSwitchService = this.createPanicSwitch(
        (config.panicSwitchName as string) || `${this.name} Panic`,
        config.panicMode === "silent" ? "silent" : "alarm"
      );
    }

    // logging
    if (this.loggingAmount > LoggingAmount.OFF) {
      this.logger.info("Security system finished initializing!");
    }

  }

  /*
   * This method is called directly after creation of this instance.
   * It should return all services which should be added to the accessory.
   */
  getServices(): Service[] {
    const services = [this.informationService, this.securitySystemService];
    if (this.panicSwitchService) {
      services.push(this.panicSwitchService);
    }
    return services;
  }

  /*
   * A momentary switch: turning it on triggers the alarm (only while armed), then it turns itself off.
   * Turning it off does nothing: stopping an alarm is done by disarming the security system.
   */
  private createPanicSwitch(name: string, mode: PanicType): Service {
    const service = new hap.Service.Switch(name, "panic");
    const resetSwitch = () => setTimeout(() => service.updateCharacteristic(hap.Characteristic.On, false), timings.panicSwitchResetDelay);

    service.getCharacteristic(hap.Characteristic.On)
      .on(CharacteristicEventTypes.GET, (callback: CharacteristicGetCallback) => callback(null, false))
      .on(CharacteristicEventTypes.SET, (value: CharacteristicValue, callback: CharacteristicSetCallback) => {
        callback(null);
        if (value !== true) {
          return;
        }
        this.somfySite.triggerPanic(mode)
          .then((triggered) => {
            if (triggered) {
              this.logger.warn("Alarm triggered by the panic switch");
            }
          })
          .finally(resetSwitch);
      });

    return service;
  }

}