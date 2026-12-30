import assert from "node:assert/strict";
import {afterEach, beforeEach, describe, it} from "node:test";
import {createHarness, Harness, hap, service, sleep, waitFor} from "./helpers/harness";

const {SecuritySystemCurrentState: Current, SecuritySystemTargetState: Target} = hap.Characteristic;

describe("resilience", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.dispose();
  });

  const siteListRequests = () => h.somfy.requestsTo("GET", /^\/v3\/site$/);
  const sitePolls = () => h.somfy.requestsTo("GET", /^\/v3\/site\/site-1$/);

  describe("startup", () => {
    it("keeps trying when Somfy is unreachable, then works normally", async () => {
      h.somfy.siteListFailures = 2;
      h.somfy.site.security_level = "armed";
      const accessory = h.createAccessory();

      await waitFor(() => sitePolls().length >= 1, "polling after retries");
      assert.equal(siteListRequests().length, 3);
      assert.ok(h.logs.some((l) => l.level === "warn" && /try to connect to Somfy again/.test(l.message)));
      const currentState = service(accessory, hap.Service.SecuritySystem).getCharacteristic(Current);
      assert.equal(await currentState.handleGetRequest(), Current.AWAY_ARM);
      assert.equal(currentState.value, Current.AWAY_ARM, "HomeKit is told the state once connected");
    });

    it("does not retry when Somfy rejects the credentials", async () => {
      h.createAccessory({password: "wrong"});
      await sleep(300); // several retry delays

      assert.equal(h.somfy.tokenRequests().length, 1);
      assert.ok(h.logs.some((l) => l.level === "error" && /check the username and password/.test(l.message)));
    });

    it("does not retry when the configured siteId does not exist", async () => {
      h.createAccessory({siteId: "unknown"});
      await sleep(300);

      assert.equal(siteListRequests().length, 1);
    });
  });

  describe("commands", () => {
    it("tells HomeKit when Somfy refuses to change the security level", async () => {
      h.somfy.failSecurity = true;
      const accessory = h.createAccessory();
      await waitFor(() => sitePolls().length >= 1, "initialized and polling");
      const security = service(accessory, hap.Service.SecuritySystem);

      await assert.rejects(security.getCharacteristic(Target).handleSetRequest(Target.AWAY_ARM));

      assert.equal(security.getCharacteristic(Target).value, Target.DISARM, "target goes back to the actual state");
      assert.equal(await security.getCharacteristic(Current).handleGetRequest(), Current.DISARMED);
      assert.ok(h.logs.some((l) => l.level === "error" && /Could not set the security level to armed/.test(l.message)));
    });

    it("logs why Somfy refused the command", async () => {
      h.somfy.refuseSecurity = "A door is open";
      const accessory = h.createAccessory();
      await waitFor(() => sitePolls().length >= 1, "initialized and polling");
      const security = service(accessory, hap.Service.SecuritySystem);

      await assert.rejects(security.getCharacteristic(Target).handleSetRequest(Target.AWAY_ARM));

      assert.ok(h.logs.some((l) => l.level === "error"
        && /Could not set the security level to armed: .*status 400: A door is open$/.test(l.message)));
    });

    it("resumes polling after a failed command", async () => {
      h.somfy.failSecurity = true;
      const accessory = h.createAccessory();
      await waitFor(() => sitePolls().length >= 1, "initialized and polling");
      const security = service(accessory, hap.Service.SecuritySystem);
      await assert.rejects(security.getCharacteristic(Target).handleSetRequest(Target.AWAY_ARM));

      const pollsAfterFailure = sitePolls().length;
      await waitFor(() => sitePolls().length >= pollsAfterFailure + 2, "polling resumed");
    });
  });

  describe("outage after the startup", () => {
    async function startThenFail() {
      h.somfy.site.security_level = "armed";
      const [alarm, armedSwitch] = h.startPlatform({armedSwitch: true, realtimeEvents: false}).registered
        .map((accessory) => (accessory as unknown as hap.Accessory).services);
      await waitFor(() => sitePolls().length >= 1, "polling");
      const security = alarm.find((s) => s.UUID === hap.Service.SecuritySystem.UUID)!;
      const reads = [
        security.getCharacteristic(Current),
        security.getCharacteristic(Target),
        armedSwitch.find((s) => s.UUID === hap.Service.Switch.UUID)!.getCharacteristic(hap.Characteristic.On),
      ];
      h.somfy.failSite = true;
      return {security, reads};
    }
    const unreachableLogs = () => h.logs.filter((l) => l.level === "warn" && /No news from Somfy/.test(l.message));

    it("keeps the last mode after a single failed update", async () => {
      const {reads} = await startThenFail();
      const polls = sitePolls().length;
      await waitFor(() => sitePolls().length > polls, "a failed update");

      assert.equal(await reads[0].handleGetRequest(), Current.AWAY_ARM);
    });

    it("shows \"No Response\" after some failed updates, then the actual mode once Somfy answers", async () => {
      const {reads} = await startThenFail();
      await waitFor(() => unreachableLogs().length > 0, "unreachable");

      for (const read of reads) {
        await assert.rejects(read.handleGetRequest());
      }
      assert.equal(reads[0].value, Current.AWAY_ARM, "no fake change is sent to automations");

      h.somfy.site.security_level = "disarmed";
      h.somfy.failSite = false;
      await waitFor(() => h.logs.some((l) => /Connected to Somfy again/.test(l.message)), "back");
      assert.equal(await reads[0].handleGetRequest(), Current.DISARMED);
      assert.equal(await reads[1].handleGetRequest(), Target.DISARM);
      assert.equal(await reads[2].handleGetRequest(), false);
    });

    it("logs a long outage once instead of every update", async () => {
      await startThenFail();
      await waitFor(() => unreachableLogs().length > 0, "unreachable");
      const logged = h.logs.length;
      const polls = sitePolls().length;
      await waitFor(() => sitePolls().length >= polls + 4, "more failed updates");

      assert.equal(h.logs.length, logged);
    });

    it("still sends commands", async () => {
      const {security} = await startThenFail();
      await waitFor(() => unreachableLogs().length > 0, "unreachable");

      await security.getCharacteristic(Target).handleSetRequest(Target.DISARM);

      assert.equal(h.somfy.site.security_level, "disarmed");
    });

    it("shows \"No Response\" when Somfy accepts the connection but never answers", async () => {
      const {reads} = await startThenFail();
      h.somfy.failSite = false;
      h.somfy.siteResponseDelayMs = 1000;

      await waitFor(() => unreachableLogs().length > 0, "unreachable");

      await assert.rejects(reads[0].handleGetRequest());
    });
  });

  describe("login refused after the startup", () => {
    /** The token expires after about 1 s, then neither a refresh nor a login works. */
    async function startThenRefuseLogin(config: Record<string, unknown> = {}) {
      h.somfy.tokenLifetimeSeconds = 61;
      const accessory = h.createAccessory(config);
      await waitFor(() => sitePolls().length >= 1, "polling");
      h.somfy.rejectRefresh = true;
      h.somfy.rejectLogin = true;
      await waitFor(() => logins().length === 2, "refused login", 3000);
      return service(accessory, hap.Service.SecuritySystem);
    }
    const logins = () => h.somfy.tokenRequests().filter((r) => r.body?.grant_type === "password");

    it("waits longer after each refusal instead of trying at every update", async () => {
      await startThenRefuseLogin();

      await sleep(120); // more than two polls, less than the first wait of 200 ms
      assert.equal(logins().length, 2);
      await waitFor(() => logins().length === 3, "second attempt");
      await sleep(250); // the second wait is 400 ms
      assert.equal(logins().length, 3);
      await waitFor(() => logins().length === 4, "third attempt");
      assert.equal(h.logs.filter((l) => l.level === "error" && /rejected the login/.test(l.message)).length, logins().length - 1);
    });

    it("shows \"No Response\", then recovers on its own, realtime events included", async () => {
      const security = await startThenRefuseLogin();
      h.somfy.dropEventConnections();
      await waitFor(() => h.logs.some((l) => /No news from Somfy/.test(l.message)), "unreachable");
      await assert.rejects(security.getCharacteristic(Current).handleGetRequest());

      h.somfy.tokenLifetimeSeconds = 3600;
      h.somfy.rejectLogin = false;

      await waitFor(() => h.logs.some((l) => /Connected to Somfy again/.test(l.message)), "back");
      assert.equal(await security.getCharacteristic(Current).handleGetRequest(), Current.DISARMED);
      await waitFor(() => h.somfy.openEventConnections === 1, "realtime events back");
    });

    it("logs in right away for a command", async () => {
      const security = await startThenRefuseLogin({realtimeEvents: false});
      h.somfy.tokenLifetimeSeconds = 3600;
      h.somfy.rejectLogin = false;

      await security.getCharacteristic(Target).handleSetRequest(Target.AWAY_ARM);

      assert.equal(h.somfy.site.security_level, "armed");
      assert.equal(logins().length, 3);
    });
  });

  describe("polling", () => {
    it("stops when Homebridge shuts down", async () => {
      h.createAccessory();
      await waitFor(() => sitePolls().length >= 2, "polling");

      h.shutdown();
      await sleep(30); // let a poll already in flight finish
      const pollsAtShutdown = sitePolls().length;
      await sleep(200);

      assert.equal(sitePolls().length, pollsAtShutdown);
    });

    it("stops retrying the startup when Homebridge shuts down", async () => {
      h.somfy.siteListFailures = 1000;
      h.createAccessory();
      await waitFor(() => siteListRequests().length >= 2, "retrying");

      h.shutdown();
      await sleep(30);
      const requestsAtShutdown = siteListRequests().length;
      await sleep(200);

      assert.equal(siteListRequests().length, requestsAtShutdown);
    });

    it("never piles up requests when Somfy answers slower than the polling interval", async () => {
      h.somfy.siteResponseDelayMs = 150; // polling every 50 ms
      h.createAccessory();

      await waitFor(() => sitePolls().length >= 3, "several polls", 3000);
      assert.equal(h.somfy.maxConcurrentSiteRequests, 1);
    });
  });
});
