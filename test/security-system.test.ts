import assert from "node:assert/strict";
import {afterEach, beforeEach, describe, it} from "node:test";
import {createHarness, Harness, hap, service, waitFor} from "./helpers/harness";
import type {SecurityLevel} from "./helpers/fake-somfy";

const {SecuritySystemCurrentState: Current, SecuritySystemTargetState: Target} = hap.Characteristic;

describe("security system", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.dispose();
  });

  async function createInitializedAccessory(config: Record<string, unknown> = {}) {
    const accessory = h.createAccessory(config);
    const security = service(accessory, hap.Service.SecuritySystem);
    await waitFor(() => h.somfy.requestsTo("GET", /^\/v3\/site\/[^/]+$/).length >= 1, "initialized and polling");
    return security;
  }

  const levels: Array<[SecurityLevel, number, string]> = [
    ["disarmed", Current.DISARMED, "disarmed"],
    ["partial", Current.NIGHT_ARM, "night"],
    ["armed", Current.AWAY_ARM, "away"],
  ];
  for (const [level, expected, label] of levels) {
    it(`reports Somfy "${level}" as ${label} for both current and target state`, async () => {
      h.somfy.site.security_level = level;
      const security = await createInitializedAccessory();

      assert.equal(await security.getCharacteristic(Current).handleGetRequest(), expected);
      assert.equal(await security.getCharacteristic(Target).handleGetRequest(), expected);
    });
  }

  const commands: Array<[number, SecurityLevel, string]> = [
    [Target.AWAY_ARM, "armed", "away"],
    [Target.NIGHT_ARM, "partial", "night"],
    [Target.DISARM, "disarmed", "disarm"],
  ];
  for (const [target, status, label] of commands) {
    it(`sends status "${status}" to Somfy when HomeKit sets the target to ${label}`, async () => {
      h.somfy.site.security_level = target === Target.DISARM ? "armed" : "disarmed";
      const security = await createInitializedAccessory();

      await security.getCharacteristic(Target).handleSetRequest(target);

      await waitFor(() => h.somfy.requestsTo("PUT", /\/security$/).length === 1, "security request");
      const [request] = h.somfy.requestsTo("PUT", /\/security$/);
      assert.equal(request.path, "/v3/site/site-1/security");
      assert.deepEqual(request.body, {status});
      await waitFor(() => security.getCharacteristic(Current).value === target, "current state follows the target");
    });
  }

  it("picks up changes made outside HomeKit through polling", async () => {
    const security = await createInitializedAccessory();
    assert.equal(await security.getCharacteristic(Current).handleGetRequest(), Current.DISARMED);

    h.somfy.site.security_level = "armed";

    await waitFor(() => security.getCharacteristic(Current).value === Current.AWAY_ARM, "current state updated");
    assert.equal(security.getCharacteristic(Target).value, Target.AWAY_ARM);
  });

  it("uses the first site by default", async () => {
    h.somfy.sites.push({site_id: "site-2", name: "Holiday home", security_level: "armed"});
    const security = await createInitializedAccessory();

    assert.equal(await security.getCharacteristic(Current).handleGetRequest(), Current.DISARMED);
    assert.equal(h.somfy.requestsTo("GET", /^\/v3\/site\/site-2$/).length, 0);
  });

  it("uses the configured siteId when the account has several sites", async () => {
    h.somfy.sites.push({site_id: "site-2", name: "Holiday home", security_level: "armed"});
    const security = await createInitializedAccessory({siteId: "site-2"});

    assert.equal(await security.getCharacteristic(Current).handleGetRequest(), Current.AWAY_ARM);
    await waitFor(() => h.somfy.requestsTo("GET", /^\/v3\/site\/site-2$/).length >= 1, "polls site-2");
    assert.equal(h.somfy.requestsTo("GET", /^\/v3\/site\/site-1$/).length, 0);
  });

  it("only offers away, night and disarm in HomeKit", async () => {
    const security = await createInitializedAccessory();

    assert.deepEqual(
      [...(security.getCharacteristic(Target).props.validValues ?? [])].sort(),
      [Target.AWAY_ARM, Target.NIGHT_ARM, Target.DISARM].sort(),
    );
  });
});
