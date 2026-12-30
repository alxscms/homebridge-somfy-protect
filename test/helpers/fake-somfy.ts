import {createServer, IncomingMessage, Server, ServerResponse} from "node:http";
import {AddressInfo} from "node:net";
import {WebSocket, WebSocketServer} from "ws";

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
  /** Devices of site-1, as GET /v3/site/site-1/device returns them. */
  devices: Array<Record<string, unknown>> = [
    {device_id: "link-1", label: "Link", version: "2.14.0", device_definition: {type: "box", label: "Link"}, status: {
      battery_level: null, power_mode: "current",
      last_online_at: "2026-11-26T18:01:32.000000Z", last_offline_at: "2026-11-26T18:00:02.000000Z",
    }},
    {device_id: "tag-1", label: "Front door", device_definition: {type: "tag"}, status: {battery_level: 100, device_lost: false}},
    {device_id: "siren-1", label: "Siren", device_definition: {type: "siren"}, status: {battery_level: 90, device_lost: false}},
  ];

  /** Device list requests fail with a 500 while set. */
  failDevices = false;
  tokenLifetimeSeconds = 3600;
  rejectRefresh = false;
  failSecurity = false;
  /** When set, security level changes are refused with a 400 and this message, like Somfy explains a refusal. */
  refuseSecurity: string | undefined = undefined;
  failPanic = false;
  /** Number of upcoming token requests refused with a 429, to simulate Somfy limiting logins. */
  tokenRateLimits = 0;
  /** Number of upcoming site requests refused with a 429. */
  siteRateLimits = 0;
  /** Retry-After header sent with the 429 answers, in seconds. */
  retryAfterSeconds: number | undefined = undefined;
  /** Number of upcoming site list requests that fail with a 503, to simulate Somfy being down. */
  siteListFailures = 0;
  /** Site requests fail with a 503 while set, to simulate an outage after the startup. */
  failSite = false;
  /** Logins are refused while set, as after a password change. */
  rejectLogin = false;
  /** Delay before answering site requests, to simulate a slow Somfy API. */
  siteResponseDelayMs = 0;
  /** Highest number of site requests handled at the same time. */
  maxConcurrentSiteRequests = 0;

  readonly requests: RecordedRequest[] = [];

  /** Access tokens used to open the realtime events connections, in order. */
  readonly eventConnectionTokens: string[] = [];
  /** Acknowledgements the plugin sent back for realtime events. */
  readonly acks: Array<Record<string, unknown>> = [];

  private server: Server | null = null;
  private eventServer: WebSocketServer | null = null;
  private readonly eventSockets = new Set<WebSocket>();
  private messageIds = 0;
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

  get eventsUrl(): string {
    return `${this.baseUrl.replace("http", "ws")}/events/websocket`;
  }

  /** Realtime events connections currently open. */
  get openEventConnections(): number {
    return [...this.eventSockets].filter((socket) => socket.readyState === WebSocket.OPEN).length;
  }

  get site(): FakeSite {
    return this.sites[0];
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((error) => this.send(res, 500, {message: String(error)}));
    });
    this.eventServer = new WebSocketServer({noServer: true});
    this.server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "", "http://localhost");
      if (url.pathname !== "/events/websocket") {
        socket.destroy();
        return;
      }
      this.eventServer!.handleUpgrade(req, socket, head, (ws) => this.handleEventConnection(ws, url.searchParams.get("token") ?? ""));
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
  }

  /** Pushes a realtime event to every open connection, the way Somfy does. */
  emit(event: Record<string, unknown>): string {
    const message = {message_id: `message-${++this.messageIds}`, profiles: ["owner"], ...event};
    for (const socket of this.eventSockets) {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(message));
      }
    }
    return message.message_id;
  }

  /** Simulates Somfy rejecting the token of the open connections (e.g. once it expired). */
  rejectEventTokens(): void {
    this.validAccessTokens.clear();
    for (const socket of this.eventSockets) {
      socket.send(JSON.stringify({key: "websocket.error.token"}));
    }
  }

  /** Simulates the connection dropping (network issue, Somfy restart...). */
  dropEventConnections(): void {
    for (const socket of this.eventSockets) {
      socket.terminate();
    }
  }

  private handleEventConnection(socket: WebSocket, token: string): void {
    this.eventConnectionTokens.push(token);
    this.eventSockets.add(socket);
    socket.on("close", () => this.eventSockets.delete(socket));
    socket.on("message", (data: Buffer) => {
      this.acks.push(JSON.parse(data.toString("utf8")) as Record<string, unknown>);
    });
    if (!this.validAccessTokens.has(token)) {
      socket.send(JSON.stringify({key: "websocket.error.token"}));
      return;
    }
    socket.send(JSON.stringify({key: "websocket.connection.ready"}));
  }

  async stop(): Promise<void> {
    this.dropEventConnections();
    this.eventServer?.close();
    this.eventServer = null;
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

    if (this.siteRateLimits > 0 && method === "GET") {
      this.siteRateLimits--;
      return this.sendRateLimit(res);
    }

    const match = path.match(/^\/v3\/site\/([^/]+)(\/.*)?$/);
    const site = match && this.sites.find((s) => s.site_id === match[1]);
    if (!match || !site) {
      return this.send(res, 404, {message: "not found"});
    }
    const subPath = match[2] ?? "";

    if (method === "GET" && subPath === "") {
      if (this.failSite) {
        return this.send(res, 503, {message: "service unavailable"});
      }
      this.concurrentSiteRequests++;
      this.maxConcurrentSiteRequests = Math.max(this.maxConcurrentSiteRequests, this.concurrentSiteRequests);
      const snapshot = {...site};
      await new Promise((resolve) => setTimeout(resolve, this.siteResponseDelayMs));
      this.concurrentSiteRequests--;
      return this.send(res, 200, snapshot);
    }
    if (method === "GET" && subPath === "/device") {
      if (this.failDevices) {
        return this.send(res, 500, {message: "device failure"});
      }
      return this.send(res, 200, {items: this.devices});
    }
    if (method === "PUT" && subPath === "/security") {
      if (this.failSecurity) {
        return this.send(res, 500, {message: "security failure"});
      }
      if (this.refuseSecurity !== undefined) {
        return this.send(res, 400, {message: this.refuseSecurity});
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
    if (this.tokenRateLimits > 0) {
      this.tokenRateLimits--;
      return this.sendRateLimit(res);
    }
    if (body.grant_type === "password") {
      if (this.rejectLogin || body.username !== this.username || body.password !== this.password) {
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

  private sendRateLimit(res: ServerResponse): void {
    const headers: Record<string, string> = {"Content-Type": "application/json"};
    if (this.retryAfterSeconds !== undefined) {
      headers["Retry-After"] = String(this.retryAfterSeconds);
    }
    res.writeHead(429, headers);
    res.end(JSON.stringify({message: "too many requests"}));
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
