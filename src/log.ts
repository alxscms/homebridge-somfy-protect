import type {Logging} from "homebridge";

export enum LoggingAmount {
  OFF = 0,
  PARTIAL = 1,
  FULL = 2,
}

/*
 * Wraps the Homebridge logger with the plugin's "loggingAmount" setting:
 * warnings and errors are always logged, state changes from "partial", everything else only on "full".
 */
export class PluginLog {

  constructor(
    private readonly log: Logging,
    private readonly amount: LoggingAmount,
  ) {}

  /** Always logged, whatever the logging setting. */
  always(message: string): void {
    this.log.info(message);
  }

  /** State changes: logged with "partial" and "full". */
  info(message: string): void {
    if (this.amount >= LoggingAmount.PARTIAL) {
      this.log.info(message);
    }
  }

  /** Details (requests, polling, HomeKit reads): logged with "full" only. */
  verbose(message: string): void {
    if (this.amount >= LoggingAmount.FULL) {
      this.log.info(message);
    }
  }

  warn(message: string): void {
    this.log.warn(message);
  }

  error(message: string): void {
    this.log.error(message);
  }
}
