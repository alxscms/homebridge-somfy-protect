import assert from "node:assert/strict";
import {afterEach, beforeEach, describe, it} from "node:test";
import {createHarness, Harness, hap, service, waitFor} from "./helpers/harness";

const {SecuritySystemCurrentState: Current} = hap.Characteristic;

/** The UUID Homebridge gave the alarm when the plugin was an accessory plugin named "Somfy Protect". */
const LEGACY_UUID = hap.uuid.generate("SomfyProtect:Somfy Protect");

describe("platform", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.dispose();
  });

  const servicesOf = (accessory: unknown) => (accessory as hap.Accessory).services;
  const serviceKeys = (services: hap.Service[]) => services.map((s) => `${s.UUID}|${s.subtype ?? ""}`).sort();

  it("publishes the alarm as a security system, under the UUID it had as an accessory plugin", () => {
    const {registered, updated, unregistered} = h.startPlatform();

    assert.equal(registered.length, 1);
    assert.equal(updated.length, 0);
    assert.equal(unregistered.length, 0);
    assert.equal(registered[0].UUID, LEGACY_UUID);
    assert.equal(registered[0].displayName, "Somfy Protect");
    assert.equal(registered[0].category, hap.Categories.SECURITY_SYSTEM);
  });

  it("has the same services as the accessory plugin had, so HomeKit keeps them", () => {
    const config = {panicSwitch: true};
    const legacy = h.createLegacyAccessory(config);
    const {registered} = h.startPlatform(config);

    assert.deepEqual(serviceKeys(servicesOf(registered[0])), serviceKeys(legacy.getServices() as unknown as hap.Service[]));
  });

  it("reuses the accessory restored from Homebridge's cache instead of adding a new one", async () => {
    h.somfy.site.security_level = "armed";
    const cached = h.cachedAccessory("Somfy Protect");
    const securitySystem = (cached as unknown as hap.Accessory).addService(hap.Service.SecuritySystem, "Somfy Protect");

    const {registered, updated, unregistered} = h.startPlatform({}, [cached]);

    assert.equal(registered.length, 0);
    assert.equal(unregistered.length, 0);
    assert.deepEqual(updated, [cached]);
    assert.equal(servicesOf(cached).filter((s) => s.UUID === hap.Service.SecuritySystem.UUID).length, 1);
    await waitFor(() => securitySystem.getCharacteristic(Current).value === Current.AWAY_ARM, "cached service updated");
  });

  it("starts a new alarm from a valid state, and keeps the state restored from the cache", () => {
    const {registered} = h.startPlatform();
    const fresh = servicesOf(registered[0]).find((s) => s.UUID === hap.Service.SecuritySystem.UUID)!;
    assert.equal(fresh.getCharacteristic(Current).value, Current.DISARMED);

    const cached = h.cachedAccessory("Somfy Protect");
    const restored = (cached as unknown as hap.Accessory).addService(hap.Service.SecuritySystem, "Somfy Protect");
    restored.getCharacteristic(Current).value = Current.AWAY_ARM;
    h.startPlatform({}, [cached]);

    assert.equal(restored.getCharacteristic(Current).value, Current.AWAY_ARM);
  });

  it("removes the panic switch from the cached accessory when it is turned off in the config", () => {
    const cached = h.cachedAccessory("Somfy Protect");
    h.startPlatform({panicSwitch: true}, [cached]);
    assert.equal(servicesOf(cached).filter((s) => s.UUID === hap.Service.Switch.UUID).length, 1);

    h.startPlatform({panicSwitch: false}, [cached]);

    assert.equal(servicesOf(cached).filter((s) => s.UUID === hap.Service.Switch.UUID).length, 0);
  });

  it("replaces the cached accessory when the alarm is renamed", () => {
    const old = h.cachedAccessory("Somfy Protect");

    const {registered, unregistered} = h.startPlatform({name: "Alarme"}, [old]);

    assert.deepEqual(unregistered, [old]);
    assert.equal(registered.length, 1);
    assert.equal(registered[0].UUID, hap.uuid.generate("SomfyProtect:Alarme"));
  });
});

describe("config from before 2.0, in the accessories section", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.dispose();
  });

  it("keeps working, and asks to move to the platforms section", async () => {
    h.somfy.site.security_level = "armed";
    const accessory = h.createLegacyAccessory();
    const current = service(accessory, hap.Service.SecuritySystem).getCharacteristic(Current);

    await waitFor(() => current.value === Current.AWAY_ARM, "initialized");
    assert.ok(h.logs.some((l) => l.level === "warn" && /move it to the "platforms" section/.test(l.message)));
  });

  it("publishes nothing when the platform is configured too, so the alarm is not published twice", () => {
    const accessory = h.createLegacyAccessory({}, {platforms: [{platform: "SomfyProtect", name: "Somfy Protect"}]});

    assert.equal(accessory.getServices().length, 0);
    assert.equal(h.somfy.requests.length, 0);
    assert.ok(h.logs.some((l) => l.level === "warn" && /remove the old entry/.test(l.message)));
  });
});
