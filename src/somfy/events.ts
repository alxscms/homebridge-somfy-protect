import type {PluginLog} from "../log";
import {endpoints, timings} from "../settings";
import {errorMessage, SomfyAuthError, SomfyClient, SomfyRateLimitError} from "./client";
import {isSecurityLevel, SecurityLevel} from "./types";

export type SomfyEvent =
  | {kind: "securityLevel"; siteId: string; level: SecurityLevel}
  /** deviceId: the detector that triggered an intrusion alarm, when Somfy says. */
  | {kind: "alarmStart"; siteId: string; cause: "trespass" | "panic"; endsAt: number | null; deviceId: string | null}
  | {kind: "alarmEnd"; siteId: string}
  /** The status of a device changed (battery, lost, offline...): it carries no alarm state. */
  | {kind: "deviceChange"; siteId: string};

/** After this many failed connections in a row, tell the user (polling keeps working meanwhile). */
const FAILURES_BEFORE_WARNING = 3;

/*
 * Realtime events from Somfy, the way the official app gets them: a websocket that pushes
 * security level changes and alarms as they happen. Polling stays the source of truth;
 * this only makes changes show up instantly and reports alarms, which polling can't see.
 */
export class SomfyEvents {

  private readonly url = endpoints.events;
  private socket: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private failures = 0;
  private connectedOnce = false;
  private hadToken = false;
  private stopped = false;

  constructor(
    private readonly client: SomfyClient,
    private readonly log: PluginLog,
    private readonly onEvent: (event: SomfyEvent) => void,
  ) {}

  /** Node.js has a built-in WebSocket client from version 22. */
  static isSupported(): boolean {
    return typeof globalThis.WebSocket === "function";
  }

  start(): void {
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimer("reconnectTimer");
    this.clearTimer("idleTimer");
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }

  private async connect(): Promise<void> {
    let token: string;
    try {
      token = await this.client.getAccessToken();
      this.hadToken = true;
    } catch (error) {
      if (error instanceof SomfyAuthError && !this.hadToken) {
        return; // refused from the start: already reported by the site, which does not retry either
      }
      this.log.verbose(`Realtime events: could not get a token (${errorMessage(error)})`);
      const mustWait = error instanceof SomfyRateLimitError || error instanceof SomfyAuthError;
      this.scheduleReconnect(mustWait ? error.retryAfterMs : 0);
      return;
    }
    if (this.stopped) {
      return;
    }

    const socket = new WebSocket(`${this.url}?token=${encodeURIComponent(token)}`);
    this.socket = socket;
    socket.addEventListener("open", () => {
      this.log.verbose("Realtime events: connection opened");
      this.resetIdleTimer();
    });
    socket.addEventListener("message", (message: MessageEvent) => this.handleMessage(socket, message.data));
    socket.addEventListener("close", () => {
      if (this.socket !== socket) {
        return; // stopped, or replaced by a newer connection
      }
      this.socket = null;
      this.clearTimer("idleTimer");
      this.log.verbose("Realtime events: connection closed");
      this.scheduleReconnect();
    });
    // an "error" event is always followed by "close", which handles the reconnection
    socket.addEventListener("error", () => undefined);
  }

  private handleMessage(socket: WebSocket, data: unknown): void {
    if (typeof data !== "string") {
      return;
    }
    this.resetIdleTimer();

    if (data.includes("websocket.connection.ready")) {
      this.failures = 0;
      if (!this.connectedOnce) {
        this.connectedOnce = true;
        this.log.always("Connected to Somfy realtime events");
      }
      return;
    }
    if (data.includes("websocket.error.token")) {
      this.log.verbose("Realtime events: token rejected, reconnecting with a new one");
      this.client.invalidateAccessToken();
      socket.close();
      return;
    }

    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(data);
      if (typeof parsed !== "object" || parsed === null) {
        return;
      }
      message = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    if (message.message_id !== undefined && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ack: true, message_id: message.message_id, client: "Android"}));
    }

    const event = toEvent(message);
    if (event) {
      this.failures = 0;
      this.onEvent(event);
    } else if (typeof message.key === "string") {
      this.log.verbose(`Realtime events: ignored ${message.key}`);
    }
  }

  private scheduleReconnect(minimumDelay = 0): void {
    if (this.stopped || this.reconnectTimer !== null) {
      return;
    }
    const backoff = Math.min(timings.eventsReconnectDelay * 2 ** this.failures, timings.maxEventsReconnectDelay);
    const delay = Math.max(backoff, minimumDelay);
    this.failures++;
    const message = `Realtime events unavailable, reconnecting in ${Math.round(delay / 1000)} s (polling keeps working meanwhile)`;
    if (this.failures === FAILURES_BEFORE_WARNING) {
      this.log.warn(message);
    } else {
      this.log.verbose(message);
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  private resetIdleTimer(): void {
    this.clearTimer("idleTimer");
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.log.verbose("Realtime events: no message for a long time, reconnecting");
      this.failures = 0;
      this.socket?.close();
    }, timings.eventsIdleTimeout);
  }

  private clearTimer(timer: "reconnectTimer" | "idleTimer"): void {
    if (this[timer] !== null) {
      clearTimeout(this[timer]);
      this[timer] = null;
    }
  }
}

function toEvent(message: Record<string, unknown>): SomfyEvent | undefined {
  const siteId = message.site_id;
  if (typeof siteId !== "string") {
    return undefined;
  }
  switch (message.key) {
    case "security.level.change":
      return isSecurityLevel(message.security_level)
        ? {kind: "securityLevel", siteId, level: message.security_level}
        : undefined;
    case "alarm.trespass":
    case "alarm.panic":
      return {
        kind: "alarmStart",
        siteId,
        cause: message.key === "alarm.panic" ? "panic" : "trespass",
        endsAt: parseTime(message.end_at),
        deviceId: typeof message.device_id === "string" ? message.device_id : null,
      };
    case "alarm.end":
      return {kind: "alarmEnd", siteId};
    case "device.status":
    case "device.offline":
      return {kind: "deviceChange", siteId};
    default:
      return undefined;
  }
}

function parseTime(value: unknown): number | null {
  if (typeof value !== "string") {
    return null;
  }
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}
