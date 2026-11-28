import assert from "node:assert/strict";
import {afterEach, beforeEach, describe, it} from "node:test";
import {createHarness, Harness, hap, sleep, waitFor} from "./helpers/harness";
import type {SecurityLevel} from "./helpers/fake-somfy";

describe("panic switch", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.dispose();
  });

  const panicRequests = () => h.somfy.requestsTo("POST", /\/panic$/);

  async function createPanicSwitch(level: SecurityLevel, config: Record<string, unknown> = {}) {
    h.somfy.site.security_level = level;
    const accessory = h.createAccessory({panicSwitch: true, ...config});
    await waitFor(() => h.somfy.requestsTo("GET", /^\/v3\/site\/site-1$/).length >= 1, "initialized and polling");
    const panic = accessory.getServices().find((s) => s.UUID === hap.Service.Switch.UUID) as unknown as hap.Service;
    return {accessory, panic, on: panic.getCharacteristic(hap.Characteristic.On)};
  }

  it("is not added unless enabled", () => {
    const accessory = h.createAccessory();

    assert.equal(accessory.getServices().filter((s) => s.UUID === hap.Service.Switch.UUID).length, 0);
  });

  it("is named after the accessory by default, or with panicSwitchName", async () => {
    const {panic} = await createPanicSwitch("armed");
    const named = h.createAccessory({panicSwitch: true, panicSwitchName: "Panique"})
      .getServices().find((s) => s.UUID === hap.Service.Switch.UUID);

    assert.equal(panic.displayName, "Somfy Protect Panic");
    assert.equal(named?.displayName, "Panique");
  });

  it("does not trigger the alarm while it is disarmed", async () => {
    const {on} = await createPanicSwitch("disarmed");

    await on.handleSetRequest(true);

    await waitFor(() => on.value === false, "switch back off");
    assert.equal(panicRequests().length, 0);
    assert.ok(h.logs.some((l) => l.level === "warn" && /not armed/.test(l.message)));
  });

  it("triggers the alarm with the siren while armed away", async () => {
    const {on} = await createPanicSwitch("armed");

    await on.handleSetRequest(true);

    await waitFor(() => panicRequests().length === 1, "panic request");
    assert.equal(panicRequests()[0].path, "/v3/site/site-1/panic");
    assert.deepEqual(panicRequests()[0].body, {type: "alarm"});
  });

  it("triggers a silent alarm while armed night when panicMode is silent", async () => {
    const {on} = await createPanicSwitch("partial", {panicMode: "silent"});

    await on.handleSetRequest(true);

    await waitFor(() => panicRequests().length === 1, "panic request");
    assert.deepEqual(panicRequests()[0].body, {type: "silent"});
  });

  it("turns itself off after triggering", async () => {
    const {on} = await createPanicSwitch("armed");

    await on.handleSetRequest(true);
    assert.equal(on.value, true);

    await waitFor(() => on.value === false, "switch back off");
  });

  it("does nothing when turned off", async () => {
    const {on} = await createPanicSwitch("armed");

    await on.handleSetRequest(false);
    await sleep(100);

    assert.equal(panicRequests().length, 0);
  });

  it("logs an error and turns itself off when Somfy rejects the request", async () => {
    h.somfy.failPanic = true;
    const {on} = await createPanicSwitch("armed");

    await on.handleSetRequest(true);

    await waitFor(() => on.value === false, "switch back off");
    assert.equal(panicRequests().length, 1);
    assert.ok(h.logs.some((l) => l.level === "error"));
  });
});
