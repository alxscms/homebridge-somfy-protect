import assert from "node:assert/strict";
import {afterEach, beforeEach, describe, it} from "node:test";
import {createHarness, Harness, hap, service, sleep} from "./helpers/harness";

describe("config", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.dispose();
  });

  it("reports every missing required field, publishes nothing and never calls Somfy", async () => {
    const {registered} = h.startPlatform({username: undefined, password: ""});
    await sleep(100);

    const errors = h.logs.filter((l) => l.level === "error").map((l) => l.message);
    assert.equal(errors.length, 2);
    assert.match(errors[0], /"username" is required/);
    assert.match(errors[1], /"password" is required/);
    assert.equal(h.somfy.requests.length, 0);
    assert.equal(registered.length, 0);
  });

  it("keeps an alarm already in HomeKit when the config becomes invalid, reporting a communication failure", async () => {
    const cached = h.cachedAccessory("Somfy Protect");
    const {updated, unregistered} = h.startPlatform({password: ""}, [cached]);
    await sleep(100);

    assert.deepEqual(updated, [cached]);
    assert.equal(unregistered.length, 0);
    assert.equal(h.somfy.requests.length, 0);
    const currentState = service({getServices: () => (cached as unknown as hap.Accessory).services}, hap.Service.SecuritySystem)
      .getCharacteristic(hap.Characteristic.SecuritySystemCurrentState);
    await assert.rejects(currentState.handleGetRequest());
  });

  it("does not log routine HomeKit reads unless logging is set to full", async () => {
    const accessory = h.createAccessory({loggingAmount: 1});
    await sleep(100);
    await service(accessory, hap.Service.SecuritySystem)
      .getCharacteristic(hap.Characteristic.SecuritySystemCurrentState).handleGetRequest();

    assert.equal(h.logs.filter((l) => /was requested/.test(l.message)).length, 0);
  });
});
