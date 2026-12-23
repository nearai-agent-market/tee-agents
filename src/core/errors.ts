export class PlatformError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'PlatformError';
    this.code = code;
    this.status = status;
  }
}

export function invariant(condition: unknown, code: string, message: string, status = 409): asserts condition {
  if (!condition) throw new PlatformError(code, message, status);
}

export function publicError(error: unknown): { code: string; message: string; status: number } {
  if (error instanceof PlatformError) return { code: error.code, message: error.message, status: error.status };
  return { code: 'INTERNAL', message: 'The operation failed.', status: 500 };
}
