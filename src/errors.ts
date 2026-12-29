// Throw this from a route. The error handler in app.ts turns it into
// a response like: 409 { "error": "BID_TOO_LOW", "message": "..." }
export class AppError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}
