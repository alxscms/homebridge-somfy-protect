import assert from "node:assert/strict";
import {readFileSync, statSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {afterEach, beforeEach, describe, it} from "node:test";
import {createHarness, Harness, sleep, waitFor} from "./helpers/harness";

describe("Somfy limiting requests (HTTP 429)", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.dispose();
  });

  const sitePolls = () => h.somfy.requestsTo("GET", /^\/v3\/site\/site-1$/);

  it("waits and connects again when Somfy refuses the login, instead of reporting wrong credentials", async () => {
    h.somfy.tokenRateLimits = 1;
    h.createAccessory();

    await waitFor(() => sitePolls().length >= 1, "connected after the wait");
    assert.ok(h.logs.some((l) => l.level === "warn" && /limiting requests \(HTTP 429\)/.test(l.message)));
    assert.ok(!h.logs.some((l) => /check the username and password/.test(l.message)));
  });

  it("does not ask Somfy again before the wait is over", async () => {
    h.somfy.tokenRateLimits = 1;
    h.createAccessory();
    await waitFor(() => h.somfy.tokenRequests().length === 1, "refused login");

    await sleep(100); // the wait is 150 ms in tests, while the usual retry would come after 20 ms
    assert.equal(h.somfy.tokenRequests().length, 1);
    await waitFor(() => sitePolls().length >= 1, "connected after the wait");
  });

  it("waits as long as Somfy asks with Retry-After", async () => {
    h.somfy.tokenRateLimits = 1;
    h.somfy.retryAfterSeconds = 0.5;
    h.createAccessory();
    await waitFor(() => h.somfy.tokenRequests().length === 1, "refused login");

    await sleep(300);
    assert.equal(h.somfy.tokenRequests().length, 1);
    await waitFor(() => sitePolls().length >= 1, "connected after Retry-After", 2000);
  });

  it("pauses polling while Somfy limits requests, then resumes", async () => {
    h.createAccessory();
    await waitFor(() => sitePolls().length >= 1, "polling");

    h.somfy.siteRateLimits = 1;
    const refusedAt = sitePolls().length + 1;
    await waitFor(() => sitePolls().length >= refusedAt, "refused poll");
    await sleep(100); // polls every 50 ms in tests, but waits 150 ms after a 429
    assert.equal(sitePolls().length, refusedAt);

    await waitFor(() => sitePolls().length > refusedAt, "polling resumed");
    assert.equal(h.logs.filter((l) => /limiting requests/.test(l.message)).length, 1);
  });
});

describe("token kept across restarts", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.dispose();
  });

  const tokenFile = () => join(h.storagePath, "somfy-protect-token.json");
  const grants = () => h.somfy.tokenRequests().map((r) => r.body?.grant_type);
  const sitePolls = () => h.somfy.requestsTo("GET", /^\/v3\/site\/site-1$/);

  async function restart(config: Record<string, unknown> = {}) {
    h.shutdown();
    const before = sitePolls().length;
    h.createAccessory(config);
    await waitFor(() => sitePolls().length > before, "polling after the restart");
  }

  it("does not log in again after a restart", async () => {
    h.createAccessory();
    await waitFor(() => sitePolls().length >= 1, "polling");

    await restart();

    assert.deepEqual(grants(), ["password"]);
    assert.equal(sitePolls().at(-1)?.authorization, "Bearer access-1");
  });

  it("is readable by its owner only, and never contains the password", async () => {
    h.createAccessory();
    await waitFor(() => sitePolls().length >= 1, "polling");

    assert.equal(statSync(tokenFile()).mode & 0o777, 0o600);
    const content = readFileSync(tokenFile(), "utf8");
    assert.ok(!content.includes(h.somfy.password));
    assert.ok(!content.includes(h.somfy.username));
  });

  it("refreshes the saved token when it expired, without logging in again", async () => {
    h.createAccessory();
    await waitFor(() => sitePolls().length >= 1, "polling");
    const saved = JSON.parse(readFileSync(tokenFile(), "utf8")) as Record<string, unknown>;
    writeFileSync(tokenFile(), JSON.stringify({...saved, expiresAt: 0}));

    await restart();

    assert.deepEqual(grants(), ["password", "refresh_token"]);
  });

  it("is not used for another Somfy account", async () => {
    h.createAccessory();
    await waitFor(() => sitePolls().length >= 1, "polling");

    await restart({username: "someone.else@example.com", password: "other"}).catch(() => undefined);
    await waitFor(() => h.somfy.tokenRequests().length >= 2, "new login");

    assert.equal(h.somfy.tokenRequests()[1].body?.username, "someone.else@example.com");
  });

  it("is deleted when Somfy rejects the credentials", async () => {
    h.createAccessory();
    await waitFor(() => sitePolls().length >= 1, "polling");
    const saved = JSON.parse(readFileSync(tokenFile(), "utf8")) as Record<string, unknown>;
    writeFileSync(tokenFile(), JSON.stringify({...saved, expiresAt: 0}));
    h.somfy.rejectRefresh = true;

    h.shutdown();
    h.createAccessory({password: "wrong"});
    await waitFor(() => h.logs.some((l) => /check the username and password/.test(l.message)), "login rejected");

    assert.throws(() => statSync(tokenFile()));
  });
});
