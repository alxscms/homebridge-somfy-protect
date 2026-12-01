import assert from "node:assert/strict";
import {afterEach, beforeEach, describe, it} from "node:test";
import {timings} from "../src/settings";
import {createHarness, Harness, hap, service, sleep, waitFor} from "./helpers/harness";
import type {SecurityLevel} from "./helpers/fake-somfy";

const {SecuritySystemCurrentState: Current, SecuritySystemTargetState: Target} = hap.Characteristic;

describe("realtime events", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.dispose();
  });

  const in1Minute = () => new Date(Date.now() + 60_000).toISOString();
  const levelChange = (level: SecurityLevel, siteId = "site-1") =>
    ({key: "security.level.change", type: "config", site_id: siteId, security_level: level});
  const alarm = (key: "alarm.trespass" | "alarm.panic", endAt: string | null = in1Minute()) =>
    ({key, type: "alarm", site_id: "site-1", device_id: "pir-1", device_type: "pir", end_at: endAt});

  async function createConnectedAccessory(level: SecurityLevel, config: Record<string, unknown> = {}) {
    h.somfy.site.security_level = level;
    const accessory = h.createAccessory(config);
    const security = service(accessory, hap.Service.SecuritySystem);
    await waitFor(() => h.somfy.openEventConnections === 1, "realtime connection");
    await waitFor(() => h.somfy.requestsTo("GET", /^\/v3\/site\/site-1$/).length >= 1, "initialized");
    return {
      current: security.getCharacteristic(Current),
      target: security.getCharacteristic(Target),
    };
  }

  describe("connection", () => {
    it("connects with the current access token and acknowledges every message", async () => {
      await createConnectedAccessory("disarmed");

      assert.deepEqual(h.somfy.eventConnectionTokens, ["access-1"]);
      const messageId = h.somfy.emit(levelChange("armed"));
      await waitFor(() => h.somfy.acks.length === 1, "acknowledgement");
      assert.deepEqual(h.somfy.acks[0], {ack: true, message_id: messageId, client: "Android"});
      assert.ok(h.logs.some((l) => l.message === "Connected to Somfy realtime events"));
    });

    it("reconnects when the connection drops", async () => {
      await createConnectedAccessory("disarmed");

      h.somfy.dropEventConnections();

      await waitFor(() => h.somfy.eventConnectionTokens.length === 2 && h.somfy.openEventConnections === 1, "reconnected");
    });

    it("reconnects with a new token when Somfy rejects the current one", async () => {
      await createConnectedAccessory("disarmed");

      h.somfy.rejectEventTokens();

      await waitFor(() => h.somfy.openEventConnections === 1 && h.somfy.eventConnectionTokens.length >= 2, "reconnected");
      assert.equal(h.somfy.eventConnectionTokens.at(-1), "access-2");
      assert.equal(h.somfy.tokenRequests().at(-1)?.body?.grant_type, "refresh_token");
    });

    it("can be turned off with realtimeEvents: false", async () => {
      h.createAccessory({realtimeEvents: false});
      await waitFor(() => h.somfy.requestsTo("GET", /^\/v3\/site\/site-1$/).length >= 1, "polling");
      await sleep(100);

      assert.equal(h.somfy.eventConnectionTokens.length, 0);
    });

    it("falls back to polling only when Node.js has no WebSocket client", async () => {
      const original = globalThis.WebSocket;
      // @ts-expect-error simulating Node.js < 22
      delete globalThis.WebSocket;
      try {
        h.createAccessory();
      } finally {
        globalThis.WebSocket = original;
      }
      await waitFor(() => h.somfy.requestsTo("GET", /^\/v3\/site\/site-1$/).length >= 1, "polling");
      await sleep(100);

      assert.equal(h.somfy.eventConnectionTokens.length, 0);
      assert.ok(h.logs.some((l) => /need Node\.js 22/.test(l.message)));
    });

    it("closes the connection and stops reconnecting when Homebridge shuts down", async () => {
      await createConnectedAccessory("disarmed");

      h.shutdown();

      await waitFor(() => h.somfy.openEventConnections === 0, "connection closed");
      await sleep(200);
      assert.equal(h.somfy.eventConnectionTokens.length, 1);
    });
  });

  describe("security level", () => {
    it("shows changes instantly, without waiting for polling", async () => {
      timings.pollInterval = 60_000;
      const {current, target} = await createConnectedAccessory("disarmed");

      h.somfy.emit(levelChange("armed"));

      await waitFor(() => current.value === Current.AWAY_ARM, "current state updated", 500);
      assert.equal(target.value, Target.AWAY_ARM);
      assert.equal(h.somfy.requestsTo("GET", /^\/v3\/site\/site-1$/).length, 1, "no extra poll needed");
    });

    it("ignores events about another site of the account", async () => {
      timings.pollInterval = 60_000; // so that polling can't hide a wrongly applied event
      const {current} = await createConnectedAccessory("disarmed");

      h.somfy.emit(levelChange("armed", "site-2"));
      await sleep(100);

      assert.equal(current.value, Current.DISARMED);
    });

    it("does not let a poll answered before an event undo it", async () => {
      const {current} = await createConnectedAccessory("disarmed");
      h.somfy.siteResponseDelayMs = 150;
      const polls = h.somfy.requestsTo("GET", /^\/v3\/site\/site-1$/).length;
      await waitFor(() => h.somfy.requestsTo("GET", /^\/v3\/site\/site-1$/).length > polls, "poll in flight");

      // Somfy answers this poll with "disarmed", but the alarm gets armed meanwhile
      h.somfy.emit(levelChange("armed"));
      h.somfy.site.security_level = "armed";
      await waitFor(() => current.value === Current.AWAY_ARM, "armed by the event");
      await sleep(200); // the in-flight poll answers "disarmed" in the meantime

      assert.equal(current.value, Current.AWAY_ARM);
    });
  });

  describe("triggered alarm", () => {
    for (const key of ["alarm.trespass", "alarm.panic"] as const) {
      it(`shows the alarm as triggered on ${key}, keeping the armed target`, async () => {
        const {current, target} = await createConnectedAccessory("armed");

        h.somfy.emit(alarm(key));

        await waitFor(() => current.value === Current.ALARM_TRIGGERED, "triggered");
        assert.equal(await current.handleGetRequest(), Current.ALARM_TRIGGERED);
        assert.equal(target.value, Target.AWAY_ARM);
        assert.ok(h.logs.some((l) => l.level === "warn" && /Alarm triggered/.test(l.message)));
      });
    }

    it("names the detector that triggered the alarm", async () => {
      const {current} = await createConnectedAccessory("armed");

      h.somfy.emit({...alarm("alarm.trespass"), device_id: "tag-1", device_type: "tag"});

      await waitFor(() => current.value === Current.ALARM_TRIGGERED, "triggered");
      await waitFor(() => h.logs.some((l) => l.level === "warn" && l.message === "Alarm triggered (intrusion) by Front door"),
        "alarm logged with the detector");
    });

    it("still logs the alarm when the detector can't be found", async () => {
      h.somfy.failDevices = true;
      const {current} = await createConnectedAccessory("armed");

      h.somfy.emit(alarm("alarm.trespass"));

      await waitFor(() => current.value === Current.ALARM_TRIGGERED, "triggered");
      await waitFor(() => h.logs.some((l) => l.level === "warn" && l.message === "Alarm triggered (intrusion)"),
        "alarm logged without the detector");
    });

    it("stays triggered while polling keeps reporting the armed level", async () => {
      const {current} = await createConnectedAccessory("armed");
      h.somfy.emit(alarm("alarm.trespass"));
      await waitFor(() => current.value === Current.ALARM_TRIGGERED, "triggered");
      const polls = h.somfy.requestsTo("GET", /^\/v3\/site\/site-1$/).length;

      await waitFor(() => h.somfy.requestsTo("GET", /^\/v3\/site\/site-1$/).length >= polls + 3, "several polls");

      assert.equal(await current.handleGetRequest(), Current.ALARM_TRIGGERED);
    });

    it("goes back to the armed state on alarm.end", async () => {
      const {current} = await createConnectedAccessory("armed");
      h.somfy.emit(alarm("alarm.trespass"));
      await waitFor(() => current.value === Current.ALARM_TRIGGERED, "triggered");

      h.somfy.emit({key: "alarm.end", type: "alarm", site_id: "site-1", end_at: new Date().toISOString()});

      await waitFor(() => current.value === Current.AWAY_ARM, "back to armed");
    });

    it("ends when the alarm is disarmed from the Somfy app", async () => {
      const {current} = await createConnectedAccessory("armed");
      h.somfy.emit(alarm("alarm.trespass"));
      await waitFor(() => current.value === Current.ALARM_TRIGGERED, "triggered");

      h.somfy.site.security_level = "disarmed";
      h.somfy.emit(levelChange("disarmed"));

      await waitFor(() => current.value === Current.DISARMED, "disarmed");
    });

    it("ends when the alarm is disarmed from HomeKit", async () => {
      const {current, target} = await createConnectedAccessory("armed");
      h.somfy.emit(alarm("alarm.trespass"));
      await waitFor(() => current.value === Current.ALARM_TRIGGERED, "triggered");

      await target.handleSetRequest(Target.DISARM);

      assert.notEqual(await current.handleGetRequest(), Current.ALARM_TRIGGERED);
      await waitFor(() => current.value === Current.DISARMED, "disarmed once Somfy confirms");
    });

    it("ends at the end time given by Somfy", async () => {
      const {current} = await createConnectedAccessory("armed");

      h.somfy.emit(alarm("alarm.trespass", new Date(Date.now() + 300).toISOString()));
      await waitFor(() => current.value === Current.ALARM_TRIGGERED, "triggered");

      await waitFor(() => current.value === Current.AWAY_ARM, "ended at end_at", 2000);
    });

    it("ends after maxAlarmDuration when Somfy gives no end time and no end event arrives", async () => {
      timings.maxAlarmDuration = 300;
      const {current} = await createConnectedAccessory("armed");

      h.somfy.emit(alarm("alarm.trespass", null));
      await waitFor(() => current.value === Current.ALARM_TRIGGERED, "triggered");

      await waitFor(() => current.value === Current.AWAY_ARM, "ended after the maximum duration", 2000);
    });

    it("ignores an alarm that already ended, e.g. replayed after a reconnection", async () => {
      const {current} = await createConnectedAccessory("armed");

      h.somfy.emit(alarm("alarm.trespass", new Date(Date.now() - 60_000).toISOString()));
      await sleep(100);

      assert.equal(current.value, Current.AWAY_ARM);
    });
  });
});
