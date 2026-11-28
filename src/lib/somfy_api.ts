import axios from "axios";
import {Logging} from "homebridge";
import {LoggingAmount} from "./logging_amout";

const CLIENT_ID = "84eddf48-2b8e-11e5-b2a5-124cfab25595_475buqrf8v8kgwoo4gow08gkkc0ck80488wo44s8o48sg84k40";
const CLIENT_SECRET = "4dsqfntieu0wckwwo40kw848gw4o0c8k4owc80k4go0cs0k844";

export type PanicType = "alarm" | "silent";

interface SomfyAPIConfig {
  username: string;
  password: string;
  loggingAmount: LoggingAmount;
}

export class SomfyAPI {

  private logger: Logging;
  private config: SomfyAPIConfig;
  private baseUrl = "https://api.myfox.io/v3";
  private token: any;

  constructor(logger: Logging, config: SomfyAPIConfig) {
    this.logger = logger;
    this.config = config;

    axios.interceptors.request.use(config => {
      // @ts-ignore
      config.headers["request-startTime"] = process.hrtime();
      // @ts-ignore
      config.headers["Content-Type"] = "application/json";
      // @ts-ignore
      config.headers["Accept-Encoding"] = "gzip";
      return config;
    });

    axios.interceptors.response.use(response => {
      // @ts-ignore
      const start = response.config.headers["request-startTime"];
      // @ts-ignore
      const end = process.hrtime(start);
      const duration = Math.round((end[0] * 1000) + (end[1] / 1000000));
      // logging
      if (this.config.loggingAmount === LoggingAmount.FULL) {
        this.logger.info(`${response.config.url} : ${duration} ms`);
      }
      // @ts-ignore
      response.headers["request-duration"] = duration;
      return response;
    });
  }

  private async getNewToken() {
    // logging
    if (this.config.loggingAmount === LoggingAmount.FULL) {
      this.logger.info("Getting a new token");
    }
    const token = await axios.post("https://sso.myfox.io/oauth/oauth/v2/token", {
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      username: this.config.username,
      password: this.config.password,
      grant_type: "password"
    });
    this.token = token.data;
    this.token.issuance = new Date().getTime();
    return this.token;
  }

  private async getRefreshToken(refreshToken: string) {
    // logging
    if (this.config.loggingAmount === LoggingAmount.FULL) {
      this.logger.info("Refreshing token");
    }
    const token = await axios.post("https://sso.myfox.io/oauth/oauth/v2/token", {
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: "refresh_token"
    });
    this.token = token.data;
    this.token.issuance = new Date().getTime();
    return this.token;
  }

  private hasExpired() {
    // issuance is in milliseconds, expires_in is in seconds: refresh one minute before expiry
    return this.token.issuance + this.token.expires_in * 1000 - 60000 < new Date().getTime();
  }

  async updateToken() {
    if (this.token && !this.hasExpired()) {
      return this.token;
    }
    if (this.token?.refresh_token) {
      try {
        return await this.getRefreshToken(this.token.refresh_token);
      } catch (error: any) {
        this.logger.warn(`Could not refresh token (${error.message}), requesting a new one`);
      }
    }
    try {
      return await this.getNewToken();
    } catch (error: any) {
      this.token = null;
      this.logger.error(error.message);
      this.logger.error("Need authorization request!");
      throw error;
    }
  }

  async getALLSites() {
    try {
      const token = await this.updateToken();
      const options = {headers: {"Authorization": `Bearer ${token.access_token}`}};
      return await axios.get(`${this.baseUrl}/site`, options);
    } catch (error: any) {
      this.logger.error(error.message);
    }
  }

  async getSite(siteId: string) {
    try {
      const token = await this.updateToken();
      const options = {headers: {"Authorization": `Bearer ${token.access_token}`}};
      return await axios.get(`${this.baseUrl}/site/${siteId}`, options);
    } catch (error: any) {
      this.logger.error(error.message);
    }
  }

  async getDevicesFromSiteId(siteId: string) {
    try {
      const token = await this.updateToken();
      const options = {headers: {"Authorization": `Bearer ${token.access_token}`}};
      return await axios.get(`${this.baseUrl}/site/${siteId}/device`, options);
    } catch (error: any) {
      this.logger.error(error.message);
    }
  }

  async getDevice(siteId: string, deviceId: string) {
    try {
      const token = await this.updateToken();
      const options = {headers: {"Authorization": `Bearer ${token.access_token}`}};
      return await axios.get(`${this.baseUrl}/site/${siteId}/device/${deviceId}`, options);
    } catch (error: any) {
      this.logger.error(error.message);
    }
  }

  /*
   * Triggers the alarm (siren + alarm notifications). "silent" triggers it without the siren.
   * Returns true when the Somfy API accepted the request.
   */
  async triggerPanic(siteId: string, type: PanicType): Promise<boolean> {
    try {
      const token = await this.updateToken();
      const options = {headers: {"Authorization": `Bearer ${token.access_token}`}};
      await axios.post(`${this.baseUrl}/site/${siteId}/panic`, {type}, options);
      return true;
    } catch (error: any) {
      this.logger.error(error.message);
      return false;
    }
  }

  async setSecurityLevel(siteId: string, status: "disarmed" | "armed" | "partial") {
    try {
      const token = await this.updateToken();
      const options = {headers: {"Authorization": `Bearer ${token.access_token}`}};
      return await axios.put(`${this.baseUrl}/site/${siteId}/security`, {status}, options);
    } catch (error: any) {
      this.logger.error(error.message, error);
    }
  }
}
