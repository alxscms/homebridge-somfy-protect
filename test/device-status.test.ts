import assert from "node:assert/strict";
import {afterEach, beforeEach, describe, it} from "node:test";
import {timings} from "../src/settings";
import {createHarness, Harness, hap, service, sleep, waitFor} from "./helpers/harness";

const {StatusFault, StatusLowBattery, BatteryLevel, SecuritySystemCurrentState: Current} = hap.Characteristic;

describe("device status", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.dispose();
  });

  const deviceRequests = () => h.somfy.requestsTo("GET", /^\/v3\/site\/site-1\/device$/);
  const device = (label: string) => h.somfy.devices.find((d) => d.label === label)!;
  const setStatus = (label: string, status: Record<string, unknown>) => {
    device(label).status = {...(device(label).status as object), ...status};
  };

  async function createAlarm(config: Record<string, unknown> = {}) {
    const accessory = h.createAccessory(config);
    await waitFor(() => deviceRequests().length >= 1, "devices checked");
    return {
      fault: service(accessory, hap.Service.SecuritySystem).getCharacteristic(StatusFault),
      battery: service(accessory, hap.Service.Battery),
    };
  }

  it("shows no fault and a normal battery when every device is fine, with the lowest battery level", async () => {
    const {fault, battery} = await createAlarm();

    await waitFor(() => battery.getCharacteristic(BatteryLevel).value === 90, "lowest battery level");
    assert.equal(fault.value, StatusFault.NO_FAULT);
    assert.equal(battery.getCharacteristic(StatusLowBattery).value, StatusLowBattery.BATTERY_LEVEL_NORMAL);
  });

  it("shows the model and firmware version of the box in the accessory details", async () => {
    const accessory = h.createAccessory();
    const information = service(accessory, hap.Service.AccessoryInformation);

    await waitFor(() => information.getCharacteristic(hap.Characteristic.FirmwareRevision).value === "2.14.0", "firmware");
    assert.equal(information.getCharacteristic(hap.Characteristic.Model).value, "Link");
    assert.equal(information.getCharacteristic(hap.Characteristic.Manufacturer).value, "Somfy");
  });

  it("ignores a firmware version HomeKit would not accept", async () => {
    device("Link").version = "2.14.0-beta";
    const accessory = h.createAccessory();
    const information = service(accessory, hap.Service.AccessoryInformation);
    await waitFor(() => information.getCharacteristic(hap.Characteristic.Model).value === "Link", "model");

    assert.notEqual(information.getCharacteristic(hap.Characteristic.FirmwareRevision).value, "2.14.0-beta");
  });

  describe("box power, shown as the charging state", () => {
    const {ChargingState} = hap.Characteristic;

    it("is charging while the box is on mains power", async () => {
      const {battery} = await createAlarm();

      await waitFor(() => battery.getCharacteristic(ChargingState).value === ChargingState.CHARGING, "charging");
    });

    it("is not charging while the box runs on its backup battery, and charging again once plugged back", async () => {
      setStatus("Link", {power_mode: "battery"});
      const {battery} = await createAlarm();
      await waitFor(() => battery.getCharacteristic(ChargingState).value === ChargingState.NOT_CHARGING, "not charging");

      setStatus("Link", {power_mode: "current"});

      await waitFor(() => battery.getCharacteristic(ChargingState).value === ChargingState.CHARGING, "charging again");
    });

    it("is not shown when no box reports its power", async () => {
      setStatus("Link", {power_mode: undefined});
      const {battery} = await createAlarm();
      await sleep(50);

      assert.ok(!battery.testCharacteristic(ChargingState));
    });
  });

  it("shows a low battery and names the device in the logs", async () => {
    setStatus("Front door", {battery_level: 15});
    const {battery} = await createAlarm();

    await waitFor(() => battery.getCharacteristic(StatusLowBattery).value === StatusLowBattery.BATTERY_LEVEL_LOW, "low battery");
    assert.equal(battery.getCharacteristic(BatteryLevel).value, 15);
    assert.ok(h.logs.some((l) => l.level === "warn" && l.message === "Low battery: Front door"));
  });

  it("shows a fault while a device does not answer the box, and clears it when it is back", async () => {
    setStatus("Front door", {device_lost: true});
    const {fault} = await createAlarm();
    await waitFor(() => fault.value === StatusFault.GENERAL_FAULT, "fault");
    assert.ok(h.logs.some((l) => l.level === "warn" && l.message === "Fault: Front door: not reachable"));

    setStatus("Front door", {device_lost: false});

    await waitFor(() => fault.value === StatusFault.NO_FAULT, "fault cleared");
  });

  it("shows a fault while the box is offline", async () => {
    setStatus("Link", {last_offline_at: "2026-11-27T10:00:00.000000Z"});
    const {fault} = await createAlarm();

    await waitFor(() => fault.value === StatusFault.GENERAL_FAULT, "fault");
    assert.ok(h.logs.some((l) => l.message === "Fault: Link: not reachable"));
  });

  it("shows a fault for a problem in Somfy's diagnosis, e.g. a power cut on the box, and logs when it is fixed", async () => {
    device("Link").diagnosis = {is_everything_ok: false, problems: ["AC_failure"]};
    const {fault} = await createAlarm();
    await waitFor(() => fault.value === StatusFault.GENERAL_FAULT, "fault");
    assert.ok(h.logs.some((l) => l.level === "warn" && l.message === "Fault: Link: power cut"));

    device("Link").diagnosis = {is_everything_ok: true, problems: []};

    await waitFor(() => fault.value === StatusFault.NO_FAULT, "fault cleared");
    assert.ok(h.logs.some((l) => l.message === "Fault cleared: Link: power cut"));
  });

  it("shows unknown diagnosis codes as they are", async () => {
    device("Siren").diagnosis = {is_everything_ok: false, problems: ["something_new"]};
    await createAlarm();

    await waitFor(() => h.logs.some((l) => l.message === "Fault: Siren: something_new"), "fault logged");
  });

  it("logs a low battery once, not at every check", async () => {
    setStatus("Front door", {battery_level: 15});
    await createAlarm();

    await waitFor(() => deviceRequests().length >= 3, "several checks");
    assert.equal(h.logs.filter((l) => /Low battery/.test(l.message)).length, 1);
  });

  it("does not affect the alarm when the devices can't be read", async () => {
    h.somfy.failDevices = true;
    h.somfy.site.security_level = "armed";
    const accessory = h.createAccessory();
    const current = service(accessory, hap.Service.SecuritySystem).getCharacteristic(Current);

    await waitFor(() => current.value === Current.AWAY_ARM, "alarm state");
    await waitFor(() => deviceRequests().length >= 1, "devices checked");
    assert.equal(service(accessory, hap.Service.SecuritySystem).getCharacteristic(StatusFault).value, StatusFault.NO_FAULT);
    assert.ok(!h.logs.some((l) => l.level === "error"));
  });

  describe("realtime device events", () => {
    const deviceStatus = (deviceLost: boolean) =>
      ({key: "device.status", type: "testing", site_id: "site-1", device_id: "tag-1", device_lost: deviceLost});

    it("checks the devices right away when Somfy reports a device change, without waiting for the next check", async () => {
      timings.devicePollInterval = 60_000;
      const {fault} = await createAlarm();
      await waitFor(() => h.somfy.openEventConnections === 1, "realtime connection");

      setStatus("Front door", {device_lost: true});
      h.somfy.emit(deviceStatus(true));

      await waitFor(() => fault.value === StatusFault.GENERAL_FAULT, "fault shown after the event", 500);
    });

    it("also checks them when a device goes offline", async () => {
      timings.devicePollInterval = 60_000;
      const {fault} = await createAlarm();
      await waitFor(() => h.somfy.openEventConnections === 1, "realtime connection");

      setStatus("Link", {last_offline_at: "2026-11-27T10:00:00.000000Z"});
      h.somfy.emit({key: "device.offline", type: "event", site_id: "site-1", device_id: "box-1"});

      await waitFor(() => fault.value === StatusFault.GENERAL_FAULT, "fault shown after the event", 500);
    });

    it("makes one check for a burst of device events", async () => {
      timings.devicePollInterval = 60_000;
      await createAlarm();
      await waitFor(() => h.somfy.openEventConnections === 1, "realtime connection");
      const before = deviceRequests().length;

      for (let i = 0; i < 5; i++) {
        h.somfy.emit(deviceStatus(false));
      }
      await sleep(150);

      assert.equal(deviceRequests().length, before + 1);
    });

    it("ignores device events about another site of the account", async () => {
      timings.devicePollInterval = 60_000;
      await createAlarm();
      await waitFor(() => h.somfy.openEventConnections === 1, "realtime connection");
      const before = deviceRequests().length;

      h.somfy.emit({...deviceStatus(true), site_id: "site-2"});
      await sleep(100);

      assert.equal(deviceRequests().length, before);
    });
  });

  it("can be turned off with deviceStatus: false", async () => {
    const accessory = h.createAccessory({deviceStatus: false});
    await waitFor(() => h.somfy.requestsTo("GET", /^\/v3\/site\/site-1$/).length >= 1, "polling");
    await sleep(150);

    assert.equal(deviceRequests().length, 0);
    assert.equal(accessory.getServices().filter((s) => s.UUID === hap.Service.Battery.UUID).length, 0);
    assert.ok(!service(accessory, hap.Service.SecuritySystem).testCharacteristic(StatusFault));
  });

  it("removes the battery and the fault from the cached accessory when turned off", () => {
    const cached = h.cachedAccessory("Somfy Protect");
    h.startPlatform({}, [cached]);
    const services = () => (cached as unknown as hap.Accessory).services;
    assert.equal(services().filter((s) => s.UUID === hap.Service.Battery.UUID).length, 1);

    h.startPlatform({deviceStatus: false}, [cached]);

    assert.equal(services().filter((s) => s.UUID === hap.Service.Battery.UUID).length, 0);
    const securitySystem = services().find((s) => s.UUID === hap.Service.SecuritySystem.UUID)!;
    assert.ok(!securitySystem.testCharacteristic(StatusFault));
  });
});
