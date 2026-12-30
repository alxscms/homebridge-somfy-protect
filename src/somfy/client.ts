import type {PluginLog} from "../log";
import {endpoints, timings} from "../settings";
import type {Token, TokenStore} from "./token-store";
import {DeviceHealth, isSite, isTokenResponse, PanicType, SecurityLevel, Site, toDeviceHealth, TokenResponse} from "./types";

// Public OAuth client of the official Somfy Protect app.
const CLIENT_ID = "84eddf48-2b8e-11e5-b2a5-124cfab25595_475buqrf8v8kgwoo4gow08gkkc0ck80488wo44s8o48sg84k40";
const CLIENT_SECRET = "4dsqfntieu0wckwwo40kw848gw4o0c8k4owc80k4go0cs0k844";

/** Refresh the access token this long before it expires. */
const TOKEN_EXPIRY_MARGIN_MS = 60_000;

export class SomfyApiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "SomfyApiError";
  }
}

/** Somfy refuses requests for a while (HTTP 429), usually after too many logins. */
export class SomfyRateLimitError extends SomfyApiError {
  /** How long to wait before sending anything to Somfy again. */
  constructor(message: string, readonly retryAfterMs: number) {
    super(message, 429);
    this.name = "SomfyRateLimitError";
  }
}

/** The credentials were rejected: retrying is unlikely to help until the config is fixed. */
export class SomfyAuthError extends SomfyApiError {
  /** How long to wait before logging in again. */
  constructor(message: string, readonly retryAfterMs: number, status?: number) {
    super(message, status);
    this.name = "SomfyAuthError";
  }
}

interface Credentials {
  username: string;
  password: string;
}

/*
 * Minimal client for the Somfy (Myfox) API, built on Node's fetch.
 * Every method throws a SomfyApiError when the request fails.
 */
export class SomfyClient {

  private readonly apiUrl = endpoints.api;
  private readonly tokenUrl = endpoints.token;
  private token: Token | null;
  private pendingToken: Promise<Token> | null = null;
  /** Set when Somfy limits requests: nothing is sent to Somfy before this time. */
  private rateLimitedUntil = 0;
  /** The last refused login: only commands log in again before retryAt. */
  private refusedLogin: {error: SomfyAuthError; retryAt: number; count: number} | null = null;

  constructor(
    private readonly credentials: Credentials,
    private readonly log: PluginLog,
    private readonly tokenStore?: TokenStore,
  ) {
    // the token of the previous run, so that a restart does not log in to Somfy again
    this.token = tokenStore?.load() ?? null;
    if (this.token) {
      this.log.verbose("Using the token saved by the previous run");
    }
  }

  async getSites(): Promise<Site[]> {
    const body = await this.request("GET", "/site");
    const items = (body as {items?: unknown} | null)?.items;
    if (!Array.isArray(items)) {
      throw new SomfyApiError("Unexpected response from Somfy: missing site list");
    }
    return items.filter(isSite);
  }

  async getSite(siteId: string): Promise<Site> {
    const site = await this.request("GET", `/site/${encodeURIComponent(siteId)}`);
    if (!isSite(site)) {
      throw new SomfyApiError("Unexpected response from Somfy: invalid site");
    }
    return site;
  }

  async getDevices(siteId: string): Promise<DeviceHealth[]> {
    const body = await this.request("GET", `/site/${encodeURIComponent(siteId)}/device`);
    const items = (body as {items?: unknown} | null)?.items;
    if (!Array.isArray(items)) {
      throw new SomfyApiError("Unexpected response from Somfy: missing device list");
    }
    return items.map(toDeviceHealth).filter((device) => device !== undefined);
  }

  async setSecurityLevel(siteId: string, status: SecurityLevel): Promise<void> {
    await this.command("PUT", `/site/${encodeURIComponent(siteId)}/security`, {status});
  }

  /** Triggers the alarm: "alarm" with the siren, "silent" without it. */
  async triggerPanic(siteId: string, type: PanicType): Promise<void> {
    await this.command("POST", `/site/${encodeURIComponent(siteId)}/panic`, {type});
  }

  /** A valid access token, for the realtime events connection. */
  async getAccessToken(): Promise<string> {
    return (await this.getToken()).accessToken;
  }

  /** Forgets the access token Somfy rejected, so that the next call refreshes it. */
  invalidateAccessToken(): void {
    if (this.token) {
      this.setToken({...this.token, expiresAt: 0});
    }
  }

  /** A request someone is waiting for: always worth a login, even shortly after a refused one. */
  private async command(method: string, path: string, body: unknown): Promise<unknown> {
    if (this.refusedLogin) {
      this.refusedLogin.retryAt = 0;
    }
    return this.request(method, path, body);
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const token = await this.getToken();
    return this.send(`${this.apiUrl}${path}`, method, body, token.accessToken);
  }

  /*
   * Returns a valid token: the current one, a refreshed one, or a new one from the credentials.
   * Concurrent callers share the same token request.
   */
  private getToken(): Promise<Token> {
    if (this.token && Date.now() < this.token.expiresAt - TOKEN_EXPIRY_MARGIN_MS) {
      return Promise.resolve(this.token);
    }
    if (!this.pendingToken) {
      this.pendingToken = this.renewToken().finally(() => {
        this.pendingToken = null;
      });
    }
    return this.pendingToken;
  }

  private async renewToken(): Promise<Token> {
    if (this.token) {
      try {
        this.log.verbose("Refreshing token");
        return await this.requestToken({grant_type: "refresh_token", refresh_token: this.token.refreshToken});
      } catch (error) {
        if (error instanceof SomfyRateLimitError) {
          throw error; // a login would be refused too
        }
        this.log.warn(`Could not refresh token (${errorMessage(error)}), requesting a new one`);
      }
    }
    const waitMs = (this.refusedLogin?.retryAt ?? 0) - Date.now();
    if (this.refusedLogin && waitMs > 0) {
      const {message, status} = this.refusedLogin.error;
      throw new SomfyAuthError(message, waitMs, status);
    }
    try {
      this.log.verbose("Getting a new token");
      const token = await this.requestToken({
        grant_type: "password",
        username: this.credentials.username,
        password: this.credentials.password,
      });
      this.refusedLogin = null;
      return token;
    } catch (error) {
      this.setToken(null);
      if (error instanceof SomfyApiError && isRejectedLogin(error.status)) {
        throw this.refuseLogin(error);
      }
      throw error;
    }
  }

  /** Logging in again and again with refused credentials could get the account blocked: wait longer each time. */
  private refuseLogin(cause: SomfyApiError): SomfyAuthError {
    const count = this.refusedLogin?.count ?? 0;
    const delay = Math.min(timings.loginRetryDelay * 2 ** count, timings.maxLoginRetryDelay);
    const error = new SomfyAuthError(
      `Somfy rejected the login (${cause.message}): check the username and password in the plugin config`, delay, cause.status);
    this.refusedLogin = {error, retryAt: Date.now() + delay, count: count + 1};
    return error;
  }

  private async requestToken(grant: Record<string, string>): Promise<Token> {
    const response = await this.send(this.tokenUrl, "POST", {client_id: CLIENT_ID, client_secret: CLIENT_SECRET, ...grant});
    if (!isTokenResponse(response)) {
      throw new SomfyApiError("Unexpected response from Somfy: invalid token");
    }
    return this.setToken(toToken(response));
  }

  private setToken<T extends Token | null>(token: T): T {
    this.token = token;
    this.tokenStore?.save(token);
    return token;
  }

  private async send(url: string, method: string, body: unknown, accessToken?: string): Promise<unknown> {
    const headers: Record<string, string> = {"Accept": "application/json"};
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (accessToken) {
      headers["Authorization"] = `Bearer ${accessToken}`;
    }

    const waitMs = this.rateLimitedUntil - Date.now();
    if (waitMs > 0) {
      throw new SomfyRateLimitError(`${method} ${url} not sent: Somfy is limiting requests`, waitMs);
    }

    const start = performance.now();
    let response: Response;
    try {
      response = await fetch(url, {method, headers, body: body === undefined ? undefined : JSON.stringify(body)});
    } catch (error) {
      throw new SomfyApiError(`${method} ${url} failed: ${errorMessage(error)}`);
    }
    this.log.verbose(`${method} ${url} : ${Math.round(performance.now() - start)} ms`);

    const text = await response.text();
    if (response.status === 429) {
      const wait = retryAfterMs(response.headers.get("retry-after")) ?? timings.rateLimitDelay;
      this.rateLimitedUntil = Date.now() + wait;
      throw new SomfyRateLimitError(`${method} ${url} failed: Somfy is limiting requests (status 429)`, wait);
    }
    if (!response.ok) {
      const reason = errorReason(text);
      throw new SomfyApiError(`${method} ${url} failed with status ${response.status}${reason ? `: ${reason}` : ""}`,
        response.status);
    }
    try {
      return text ? JSON.parse(text) : undefined;
    } catch {
      throw new SomfyApiError(`${method} ${url} returned invalid JSON`);
    }
  }
}

function toToken(response: TokenResponse): Token {
  return {
    accessToken: response.access_token,
    refreshToken: response.refresh_token,
    expiresAt: Date.now() + response.expires_in * 1000,
  };
}

/** Longest reason quoted from an error response, so that an unexpected page can't flood the logs. */
const MAX_REASON_LENGTH = 200;

/*
 * Why Somfy refused a request, from the body of its error response, e.g. when it refuses to arm.
 * Somfy answers with JSON such as {"message": "..."} or, for logins, {"error": "...", "error_description": "..."}.
 */
function errorReason(text: string): string | undefined {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof body !== "object" || body === null) {
    return undefined;
  }
  const fields = body as Record<string, unknown>;
  const reason = [fields.message, fields.error_description, fields.error]
    .find((value): value is string => typeof value === "string" && value.trim() !== "");
  if (!reason) {
    return undefined;
  }
  return reason.length > MAX_REASON_LENGTH ? `${reason.slice(0, MAX_REASON_LENGTH)}…` : reason;
}

/** A 4xx answer to a login means wrong credentials, except a timeout or a rate limit. */
function isRejectedLogin(status: number | undefined): boolean {
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** The Retry-After header, in seconds or as a date. */
function retryAfterMs(header: string | null): number | undefined {
  if (!header) {
    return undefined;
  }
  const seconds = Number(header);
  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000);
  }
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
