/** Error type that API routes turn into a JSON error response. */
export class SchedulerError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "SchedulerError";
    this.code = code;
    this.status = status;
  }
}
