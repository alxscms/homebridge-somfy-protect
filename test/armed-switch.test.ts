import assert from "node:assert/strict";
import {afterEach, beforeEach, describe, it} from "node:test";
import {createHarness, Harness, hap, waitFor} from "./helpers/harness";
import type {SecurityLevel} from "./helpers/fake-somfy";

const {On, SecuritySystemCurrentState: Current, SecuritySystemTargetState: Target} = hap.Characteristic;

describe("armed switch", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.dispose();
  });

  const securityRequests = () => h.somfy.requestsTo("PUT", /\/security$/);
  const services = (accessory: unknown) => (accessory as hap.Accessory).services;
  const switches = (accessory: unknown) => services(accessory).filter((s) => s.UUID === hap.Service.Switch.UUID);
  const switchUuid = hap.uuid.generate("SomfyProtect:Somfy Protect:armed-switch");

  async function createArmedSwitch(level: SecurityLevel, config: Record<string, unknown> = {}) {
    h.somfy.site.security_level = level;
    const {registered} = h.startPlatform({armedSwitch: true, ...config});
    await waitFor(() => h.somfy.requestsTo("GET", /^\/v3\/site\/site-1$/).length >= 1, "initialized and polling");
    const [alarm, switchAccessory] = registered;
    const armed = switches(switchAccessory)[0];
    const security = services(alarm).find((s) => s.UUID === hap.Service.SecuritySystem.UUID)!;
    return {alarm, switchAccessory, armed, on: armed.getCharacteristic(On), target: security.getCharacteristic(Target),
      current: security.getCharacteristic(Current)};
  }

  it("is not added unless enabled", () => {
    const {registered} = h.startPlatform();

    assert.equal(registered.length, 1);
    assert.equal(switches(registered[0]).length, 0);
  });

  it("is an accessory of its own, named after the alarm by default, or with armedSwitchName", async () => {
    const {alarm, switchAccessory, armed} = await createArmedSwitch("disarmed");

    assert.equal(switches(alarm).length, 0, "not in the alarm's tile, where the Home app shows it as a light");
    assert.equal(switchAccessory.UUID, switchUuid);
    assert.equal(switchAccessory.category, hap.Categories.SWITCH);
    assert.equal(armed.displayName, "Somfy Protect Armed");

    const {registered} = h.startPlatform({armedSwitch: true, armedSwitchName: "Alarme armée"});
    assert.equal(switches(registered[1])[0].displayName, "Alarme armée");
  });

  it("keeps its identity across restarts", async () => {
    await createArmedSwitch("disarmed");
    const cachedAlarm = h.cachedAccessory("Somfy Protect");
    const cachedSwitch = h.cachedAccessory("Alarme armée", switchUuid);

    const {registered, updated, unregistered} = h.startPlatform({armedSwitch: true}, [cachedAlarm, cachedSwitch]);

    assert.deepEqual([registered.length, unregistered.length], [0, 0]);
    assert.deepEqual(updated, [cachedAlarm, cachedSwitch]);
  });

  it("moves out of the alarm accessory, where the 2.2.0 beta put it", () => {
    const cachedAlarm = h.cachedAccessory("Somfy Protect");
    (cachedAlarm as unknown as hap.Accessory).addService(hap.Service.Switch, "Alarme armée", "armed");

    const {registered} = h.startPlatform({armedSwitch: true}, [cachedAlarm]);

    assert.equal(switches(cachedAlarm).length, 0);
    assert.equal(switches(registered[0]).length, 1);
  });

  it("is on only while armed away", async () => {
    const {on} = await createArmedSwitch("armed");
    assert.equal(await on.handleGetRequest(), true);

    h.somfy.site.security_level = "partial";
    await waitFor(() => on.value === false, "off in partial mode");

    h.somfy.site.security_level = "armed";
    await waitFor(() => on.value === true, "on again when armed outside HomeKit");
  });

  it("arms the alarm away when turned on, and shows it on the security system", async () => {
    const {on, target, current} = await createArmedSwitch("disarmed");

    await on.handleSetRequest(true);

    assert.deepEqual(securityRequests().map((r) => r.body), [{status: "armed"}]);
    assert.equal(target.value, Target.AWAY_ARM);
    await waitFor(() => current.value === Current.AWAY_ARM, "security system armed");
  });

  it("disarms the alarm when turned off, from any mode", async () => {
    const {on, target} = await createArmedSwitch("partial");

    await on.handleSetRequest(false);

    assert.deepEqual(securityRequests().map((r) => r.body), [{status: "disarmed"}]);
    assert.equal(target.value, Target.DISARM);
  });

  it("follows the security system when it is set in the Home app", async () => {
    const {on, target} = await createArmedSwitch("disarmed");

    await target.handleSetRequest(Target.AWAY_ARM);
    assert.equal(on.value, true);

    await target.handleSetRequest(Target.NIGHT_ARM);
    assert.equal(on.value, false);
  });

  it("goes back off when Somfy refuses to arm", async () => {
    const {on, target} = await createArmedSwitch("disarmed");
    h.somfy.refuseSecurity = "refused";

    await assert.rejects(on.handleSetRequest(true));

    assert.equal(on.value, false);
    assert.equal(target.value, Target.DISARM);
    assert.ok(h.logs.some((l) => l.level === "error" && /refused/.test(l.message)));
  });

  it("is removed when turned off in the config", () => {
    const cachedAlarm = h.cachedAccessory("Somfy Protect");
    const cachedSwitch = h.cachedAccessory("Alarme armée", switchUuid);

    const {unregistered} = h.startPlatform({}, [cachedAlarm, cachedSwitch]);

    assert.deepEqual(unregistered, [cachedSwitch]);
  });

  it("is kept while the config is invalid, so that it keeps its automations", () => {
    const cachedAlarm = h.cachedAccessory("Somfy Protect");
    const cachedSwitch = h.cachedAccessory("Alarme armée", switchUuid);

    const {unregistered} = h.startPlatform({password: ""}, [cachedAlarm, cachedSwitch]);

    assert.deepEqual(unregistered, []);
  });

  it("goes in the alarm accessory with the legacy accessory config, which publishes a single accessory", () => {
    const legacy = h.createLegacyAccessory({armedSwitch: true});

    assert.equal(legacy.getServices().filter((s) => s.UUID === hap.Service.Switch.UUID).length, 1);
  });
});
