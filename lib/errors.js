// Stable, user-facing error codes shared by the reading service, HTTP API, and Agent tools.
export class ReadingError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'ReadingError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export const ErrorCode = Object.freeze({
  BAD_REQUEST: 'BAD_REQUEST',
  NOT_FOUND: 'NOT_FOUND',
  SOURCE_NOT_FOUND: 'SOURCE_NOT_FOUND',
  SOURCE_UNSUPPORTED: 'SOURCE_UNSUPPORTED',
  SOURCE_DISABLED: 'SOURCE_DISABLED',
  SOURCE_NAV_ONLY: 'SOURCE_NAV_ONLY',
  SCRIPT_TRUST_REQUIRED: 'SCRIPT_TRUST_REQUIRED',
  SCRIPT_UNSUPPORTED: 'SCRIPT_UNSUPPORTED',
  SCRIPT_ERROR: 'SCRIPT_ERROR',
  SCRIPT_TIMEOUT: 'SCRIPT_TIMEOUT',
  SCRIPT_MEMORY: 'SCRIPT_MEMORY',
  INVALID_SOURCE: 'INVALID_SOURCE',
  IMPORT_TOO_LARGE: 'IMPORT_TOO_LARGE',
  JS_REQUIRED: 'JS_REQUIRED',
  BROWSER_UNAVAILABLE: 'BROWSER_UNAVAILABLE',
  BROWSER_NEEDED: 'BROWSER_NEEDED',
  BROWSER_UNSUPPORTED: 'BROWSER_UNSUPPORTED',
  LOGIN_REQUIRED: 'LOGIN_REQUIRED',
  NOT_ENTITLED: 'NOT_ENTITLED',
  LOCKED_CHAPTER: 'LOCKED_CHAPTER',
  BLOCKED_ADDRESS: 'BLOCKED_ADDRESS',
  INVALID_URL: 'INVALID_URL',
  NETWORK: 'NETWORK',
  HTTP_ERROR: 'HTTP_ERROR',
  TIMEOUT: 'TIMEOUT',
  RESPONSE_TOO_LARGE: 'RESPONSE_TOO_LARGE',
  PARSE_ERROR: 'PARSE_ERROR',
  NO_RESULTS: 'NO_RESULTS',
  NO_TOC: 'NO_TOC',
  EMPTY_CONTENT: 'EMPTY_CONTENT',
  RULE_MISSING: 'RULE_MISSING',
  AI_UNAVAILABLE: 'AI_UNAVAILABLE',
  AI_ERROR: 'AI_ERROR',
  CONFLICT: 'CONFLICT',
  INTERNAL: 'INTERNAL',
});

export function toPublicError(error) {
  if (error instanceof ReadingError) {
    return { code: error.code, message: error.message, ...(error.details !== undefined ? { details: error.details } : {}) };
  }
  const raw = String(error?.message || error || 'Unknown error');
  return { code: ErrorCode.INTERNAL, message: raw };
}

export function errorFromUnknown(error, fallbackCode = ErrorCode.INTERNAL) {
  if (error instanceof ReadingError) return error;
  const code = error?.code && typeof error.code === 'string' && /^[A-Z_]+$/.test(error.code) ? error.code : fallbackCode;
  return new ReadingError(code, String(error?.message || error || 'Unknown error'));
}
