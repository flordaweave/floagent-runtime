export class WorkerError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = "WorkerError";
    this.code = code;
    this.retryable = Boolean(options.retryable);
    this.statusCode = options.statusCode || 500;
  }
}
