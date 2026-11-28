import {createServer, IncomingMessage, Server, ServerResponse} from "node:http";
import {AddressInfo} from "node:net";

export type SecurityLevel = "disarmed" | "partial" | "armed";

export interface RecordedRequest {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
  authorization: string | undefined;
}

export interface FakeSite {
  site_id: string;
  name: string;
  security_level: SecurityLevel;
}

/*
 * A local HTTP server that mimics the parts of the Somfy (Myfox) API the plugin uses.
 * Tests drive its state (security level, failures, token lifetime) and inspect the requests it received.
 */
export class FakeSomfy {

  readonly username = "user@example.com";
  readonly password = "secret";

  sites: FakeSite[] = [{site_id: "site-1", name: "Home", security_level: "disarmed"}];
  tokenLifetimeSeconds = 3600;
  rejectRefresh = false;
  failSecurity = false;
  failPanic = false;
  /** Number of upcoming site list requests that fail with a 503, to simulate Somfy being down. */
  siteListFailures = 0;
  /** Delay before answering site requests, to simulate a slow Somfy API. */
  siteResponseDelayMs = 0;
  /** Highest number of site requests handled at the same time. */
  maxConcurrentSiteRequests = 0;

  readonly requests: RecordedRequest[] = [];

  private server: Server | null = null;
  private issuedTokens = 0;
  private concurrentSiteRequests = 0;
  private readonly validRefreshTokens = new Set<string>();
  private readonly validAccessTokens = new Set<string>();

  get baseUrl(): string {
    const {port} = this.server!.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  get tokenUrl(): string {
    return `${this.baseUrl}/oauth/oauth/v2/token`;
  }

  get apiUrl(): string {
    return `${this.baseUrl}/v3`;
  }

  get site(): FakeSite {
    return this.sites[0];
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((error) => this.send(res, 500, {message: String(error)}));
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
  }

  async stop(): Promise<void> {
    if (this.server) {
      this.server.closeAllConnections();
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
  }

  requestsTo(method: string, pathPattern: RegExp): RecordedRequest[] {
    return this.requests.filter((r) => r.method === method && pathPattern.test(r.path));
  }

  tokenRequests(): RecordedRequest[] {
    return this.requestsTo("POST", /^\/oauth\/oauth\/v2\/token$/);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const path = (req.url ?? "").split("?")[0];
    const method = req.method ?? "GET";
    this.requests.push({method, path, body, authorization: req.headers.authorization});

    if (method === "POST" && path === "/oauth/oauth/v2/token") {
      return this.handleToken(res, body ?? {});
    }

    const accessToken = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (!this.validAccessTokens.has(accessToken)) {
      return this.send(res, 401, {message: "invalid token"});
    }

    if (method === "GET" && path === "/v3/site") {
      if (this.siteListFailures > 0) {
        this.siteListFailures--;
        return this.send(res, 503, {message: "service unavailable"});
      }
      return this.send(res, 200, {items: this.sites});
    }

    const match = path.match(/^\/v3\/site\/([^/]+)(\/.*)?$/);
    const site = match && this.sites.find((s) => s.site_id === match[1]);
    if (!match || !site) {
      return this.send(res, 404, {message: "not found"});
    }
    const subPath = match[2] ?? "";

    if (method === "GET" && subPath === "") {
      this.concurrentSiteRequests++;
      this.maxConcurrentSiteRequests = Math.max(this.maxConcurrentSiteRequests, this.concurrentSiteRequests);
      const snapshot = {...site};
      await new Promise((resolve) => setTimeout(resolve, this.siteResponseDelayMs));
      this.concurrentSiteRequests--;
      return this.send(res, 200, snapshot);
    }
    if (method === "PUT" && subPath === "/security") {
      if (this.failSecurity) {
        return this.send(res, 500, {message: "security failure"});
      }
      site.security_level = body?.status as SecurityLevel;
      return this.send(res, 200, {});
    }
    if (method === "POST" && subPath === "/panic") {
      if (this.failPanic) {
        return this.send(res, 500, {message: "panic failure"});
      }
      return this.send(res, 200, {});
    }
    return this.send(res, 404, {message: "not found"});
  }

  private handleToken(res: ServerResponse, body: Record<string, unknown>): void {
    if (body.grant_type === "password") {
      if (body.username !== this.username || body.password !== this.password) {
        return this.send(res, 400, {error: "invalid_grant"});
      }
    } else if (body.grant_type === "refresh_token") {
      if (this.rejectRefresh || !this.validRefreshTokens.has(body.refresh_token as string)) {
        return this.send(res, 400, {error: "invalid_grant"});
      }
    } else {
      return this.send(res, 400, {error: "unsupported_grant_type"});
    }
    this.issuedTokens++;
    const accessToken = `access-${this.issuedTokens}`;
    const refreshToken = `refresh-${this.issuedTokens}`;
    this.validAccessTokens.add(accessToken);
    this.validRefreshTokens.add(refreshToken);
    this.send(res, 200, {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_in: this.tokenLifetimeSeconds,
      token_type: "bearer",
    });
  }

  private send(res: ServerResponse, status: number, payload: unknown): void {
    res.writeHead(status, {"Content-Type": "application/json"});
    res.end(JSON.stringify(payload));
  }
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) as Record<string, unknown> : undefined;
}
