import assert from "node:assert/strict";
import {afterEach, beforeEach, describe, it} from "node:test";
import {createHarness, Harness, hap, service, waitFor} from "./helpers/harness";

const {SecuritySystemCurrentState: Current, SecuritySystemTargetState: Target} = hap.Characteristic;

describe("home mode", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.dispose();
  });

  const securityRequests = () => h.somfy.requestsTo("PUT", /\/security$/);

  async function createInitializedAccessory(config: Record<string, unknown> = {}) {
    const security = service(h.createAccessory(config), hap.Service.SecuritySystem);
    await waitFor(() => h.somfy.requestsTo("GET", /^\/v3\/site\/[^/]+$/).length >= 1, "initialized and polling");
    return {current: security.getCharacteristic(Current), target: security.getCharacteristic(Target)};
  }

  /** Restarts with the alarm restored from Homebridge's cache, its target state set to this value. */
  function restartWithCachedTarget(value: number, config: Record<string, unknown>) {
    const cached = h.cachedAccessory("Somfy Protect");
    const restored = (cached as unknown as hap.Accessory).addService(hap.Service.SecuritySystem, "Somfy Protect");
    restored.getCharacteristic(Target).value = value;
    restored.getCharacteristic(Current).value = value;
    h.startPlatform(config, [cached]);
    return {current: restored.getCharacteristic(Current), target: restored.getCharacteristic(Target)};
  }

  it("is not offered by default", async () => {
    const {current, target} = await createInitializedAccessory();

    assert.ok(!target.props.validValues?.includes(Target.STAY_ARM));
    assert.ok(!current.props.validValues?.includes(Current.STAY_ARM));
  });

  it("is offered with \"homeMode\", besides night", async () => {
    const {current, target} = await createInitializedAccessory({homeMode: true});

    assert.deepEqual([...target.props.validValues ?? []].sort(),
      [Target.STAY_ARM, Target.AWAY_ARM, Target.NIGHT_ARM, Target.DISARM].sort());
    assert.ok(current.props.validValues?.includes(Current.STAY_ARM));
  });

  it("arms Somfy in partial mode and shows home", async () => {
    const {current, target} = await createInitializedAccessory({homeMode: true});

    await target.handleSetRequest(Target.STAY_ARM);

    assert.deepEqual(securityRequests().map((r) => r.body), [{status: "partial"}]);
    await waitFor(() => current.value === Current.STAY_ARM, "current state shows home");
    assert.equal(await target.handleGetRequest(), Target.STAY_ARM);
  });

  it("switches between home and night without leaving the partial mode", async () => {
    h.somfy.site.security_level = "partial";
    const {current, target} = await createInitializedAccessory({homeMode: true});
    assert.equal(await current.handleGetRequest(), Current.NIGHT_ARM);

    await target.handleSetRequest(Target.STAY_ARM);
    assert.equal(current.value, Current.STAY_ARM);

    await target.handleSetRequest(Target.NIGHT_ARM);
    assert.equal(current.value, Current.NIGHT_ARM);
    assert.equal(h.somfy.site.security_level, "partial");
  });

  it("shows the partial mode set outside HomeKit as night, until home is chosen", async () => {
    const {current} = await createInitializedAccessory({homeMode: true});

    h.somfy.site.security_level = "partial";

    await waitFor(() => current.value === Current.NIGHT_ARM, "partial shown as night");
  });

  it("keeps showing home after a restart", async () => {
    h.somfy.site.security_level = "partial";

    const {current, target} = restartWithCachedTarget(Target.STAY_ARM, {homeMode: true});

    await waitFor(() => h.somfy.requestsTo("GET", /^\/v3\/site\/[^/]+$/).length >= 1, "initialized");
    assert.equal(target.value, Target.STAY_ARM);
    assert.equal(await current.handleGetRequest(), Current.STAY_ARM);
  });

  it("shows home as night once turned off", () => {
    h.somfy.site.security_level = "partial";

    const {current, target} = restartWithCachedTarget(Target.STAY_ARM, {});

    assert.equal(target.value, Target.NIGHT_ARM, "no fake change to disarmed is seen by automations");
    assert.equal(current.value, Current.NIGHT_ARM);
  });

  it("goes back to night when Somfy refuses home", async () => {
    h.somfy.site.security_level = "partial";
    const {current, target} = await createInitializedAccessory({homeMode: true});
    h.somfy.refuseSecurity = "refused";

    await assert.rejects(target.handleSetRequest(Target.STAY_ARM));

    assert.equal(target.value, Target.NIGHT_ARM);
    assert.equal(await current.handleGetRequest(), Current.NIGHT_ARM);
  });
});
