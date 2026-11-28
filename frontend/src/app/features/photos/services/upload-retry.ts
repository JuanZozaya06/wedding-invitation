/** Retain upload IDs and let congestion/transient outages clear before retrying. */
export class UploadFailure extends Error {
  constructor(message: string, readonly status = 0, readonly retryAfterMs = 0) {
    super(message);
  }

  get retryable(): boolean {
    return [0, 408, 425, 429, 500, 502, 503, 504].includes(this.status) ||
      (this.status === 507 && this.retryAfterMs > 0);
  }
}

export function retryAfter(value: string | null): number {
  if (!value) return 0;
  const seconds = Number(value);
  return Math.min(60000, Math.max(0,
    Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now())) || 0;
}

export async function retryUpload<T>(operation: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 10 * 60 * 1000;
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (cause) {
      const error = cause instanceof UploadFailure ? cause :
        cause instanceof TypeError || (cause instanceof DOMException && ['TimeoutError', 'AbortError'].includes(cause.name))
          ? new UploadFailure('La conexión se interrumpió. Puedes reintentar las pendientes.') : null;
      if (!error?.retryable || attempt >= 24 || Date.now() >= deadline) throw error ?? cause;
      const delay = Math.max(error.retryAfterMs,
        Math.min(30000, 1000 * 2 ** Math.min(attempt, 5))) + Math.round(Math.random() * 400);
      if (Date.now() + delay > deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}
