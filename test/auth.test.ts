import assert from "node:assert/strict";
import {afterEach, beforeEach, describe, it} from "node:test";
import {createHarness, Harness, hap, service, sleep, waitFor} from "./helpers/harness";

describe("authentication", () => {
  let h: Harness;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);

  beforeEach(async () => {
    h = await createHarness();
    unhandled.length = 0;
    process.on("unhandledRejection", onUnhandled);
  });

  afterEach(async () => {
    process.off("unhandledRejection", onUnhandled);
    await h.dispose();
  });

  const grants = () => h.somfy.tokenRequests().map((r) => r.body?.grant_type);
  const sitePolls = () => h.somfy.requestsTo("GET", /^\/v3\/site\/site-1$/);

  it("gets a token with the configured credentials and sends it on API calls", async () => {
    h.createAccessory();
    await waitFor(() => sitePolls().length >= 1, "first poll");

    const [tokenRequest] = h.somfy.tokenRequests();
    assert.equal(tokenRequest.body?.grant_type, "password");
    assert.equal(tokenRequest.body?.username, h.somfy.username);
    assert.equal(tokenRequest.body?.password, h.somfy.password);
    assert.equal(sitePolls()[0].authorization, "Bearer access-1");
  });

  it("reuses the token while it is valid", async () => {
    // valid for 65 s, so it must not be refreshed during the first 5 s
    // (catches expires_in, in seconds, being compared with timestamps in milliseconds)
    h.somfy.tokenLifetimeSeconds = 65;
    h.createAccessory();
    await waitFor(() => sitePolls().length >= 5, "five polls");

    assert.deepEqual(grants(), ["password"]);
  });

  it("refreshes the token shortly before it expires", async () => {
    // valid for 61 s, refreshed one minute before expiry: needs a refresh after ~1 s
    h.somfy.tokenLifetimeSeconds = 61;
    h.createAccessory();

    await waitFor(() => grants().length >= 2, "token refresh", 3000);
    assert.deepEqual(grants().slice(0, 2), ["password", "refresh_token"]);
    await waitFor(() => sitePolls().some((r) => r.authorization === "Bearer access-2"), "refreshed token used");
  });

  it("asks for a new token with the credentials when the refresh token is rejected", async () => {
    h.somfy.tokenLifetimeSeconds = 61;
    h.somfy.rejectRefresh = true;
    h.createAccessory();

    await waitFor(() => grants().length >= 3, "fallback to password grant", 3000);
    assert.deepEqual(grants().slice(0, 3), ["password", "refresh_token", "password"]);
    assert.ok(h.logs.some((l) => l.level === "warn" && /refresh/i.test(l.message)));
  });

  it("logs an error without crashing when the credentials are wrong", async () => {
    const accessory = h.createAccessory({password: "wrong"});
    await waitFor(() => h.logs.some((l) => l.level === "error"), "error logged");
    await sleep(100);

    const currentState = service(accessory, hap.Service.SecuritySystem)
      .getCharacteristic(hap.Characteristic.SecuritySystemCurrentState);
    await assert.rejects(currentState.handleGetRequest());
    assert.equal(h.somfy.requestsTo("GET", /^\/v3\//).length, 0);
    assert.deepEqual(unhandled, []);
  });
});
