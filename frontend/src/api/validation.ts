import {
  EVENT_TYPE_REGEX,
  type ApiErrorDetail,
  type CreateEndpointRequest,
} from './types';

export const MAX_URL_LENGTH = 2048;
export const MAX_DESCRIPTION_LENGTH = 500;
export const MIN_TIMEOUT_MS = 1000;
export const MAX_TIMEOUT_MS = 30000;
export const DEFAULT_TIMEOUT_MS = 10000;
export const MAX_EVENT_DATA_BYTES = 256 * 1024;
export const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

export interface ParsedEventJsonResult {
  valid: boolean;
  data: Record<string, unknown> | null;
  byteSize: number;
  error: string | null;
}

export function validateIdempotencyKeyValue(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    return `Idempotency-Key must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters.`;
  }
  if (!/^[\x20-\x7e]+$/.test(trimmed)) {
    return 'Idempotency-Key must contain only printable ASCII characters.';
  }
  return null;
}

export function validateEventTypeValue(type: string): string | null {
  const trimmed = type.trim();
  if (!trimmed) {
    return 'Event type is required.';
  }
  if (!EVENT_TYPE_REGEX.test(trimmed)) {
    return 'Event type must be 1–100 characters matching [a-zA-Z0-9._-].';
  }
  return null;
}

export function validateEventDataObject(data: unknown): {
  valid: boolean;
  byteSize: number;
  error: string | null;
} {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return {
      valid: false,
      byteSize: 0,
      error: 'Payload must be a JSON object (e.g. {"order_id": "123"}).',
    };
  }
  const byteSize = new TextEncoder().encode(JSON.stringify(data)).length;
  if (byteSize > MAX_EVENT_DATA_BYTES) {
    return {
      valid: false,
      byteSize,
      error: `Payload exceeds the 256 KB limit (${byteSize.toLocaleString()} bytes).`,
    };
  }
  return { valid: true, byteSize, error: null };
}

export function parseEventJsonText(rawJson: string): ParsedEventJsonResult {
  const trimmed = rawJson.trim();
  if (!trimmed) {
    return {
      valid: false,
      data: null,
      byteSize: 0,
      error: 'JSON payload is required and must be a JSON object.',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err: unknown) {
    const reason = err instanceof SyntaxError ? err.message : 'Syntax error';
    return {
      valid: false,
      data: null,
      byteSize: new TextEncoder().encode(rawJson).length,
      error: `Invalid JSON: ${reason}`,
    };
  }

  const check = validateEventDataObject(parsed);
  if (!check.valid) {
    return {
      valid: false,
      data: null,
      byteSize: check.byteSize,
      error: check.error,
    };
  }

  return {
    valid: true,
    data: parsed as Record<string, unknown>,
    byteSize: check.byteSize,
    error: null,
  };
}

export function validateCreateEndpointInput(
  input: CreateEndpointRequest,
): ApiErrorDetail[] {
  const details: ApiErrorDetail[] = [];
  const trimmedUrl = input.url.trim();

  if (!trimmedUrl) {
    details.push({ field: 'url', message: 'Endpoint URL is required.' });
  } else if (trimmedUrl.length > MAX_URL_LENGTH) {
    details.push({
      field: 'url',
      message: `URL must be at most ${MAX_URL_LENGTH} characters.`,
    });
  } else {
    try {
      const parsed = new URL(trimmedUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        details.push({
          field: 'url',
          message: 'URL must use http:// or https://.',
        });
      }
      if (parsed.username !== '' || parsed.password !== '') {
        details.push({
          field: 'url',
          message: 'URL must not contain embedded credentials (user:pass@).',
        });
      }
    } catch {
      details.push({
        field: 'url',
        message: 'URL must be a valid http:// or https:// address.',
      });
    }
  }

  if (
    input.description !== undefined &&
    input.description.length > MAX_DESCRIPTION_LENGTH
  ) {
    details.push({
      field: 'description',
      message: `Description must be at most ${MAX_DESCRIPTION_LENGTH} characters.`,
    });
  }

  if (input.event_types !== undefined) {
    for (const item of input.event_types) {
      if (!EVENT_TYPE_REGEX.test(item)) {
        details.push({
          field: 'event_types',
          message: `Invalid event type "${item}". Use 1–100 chars matching [a-zA-Z0-9._-].`,
        });
        break;
      }
    }
  }

  if (
    input.timeout_ms !== undefined &&
    (!Number.isInteger(input.timeout_ms) ||
      input.timeout_ms < MIN_TIMEOUT_MS ||
      input.timeout_ms > MAX_TIMEOUT_MS)
  ) {
    details.push({
      field: 'timeout_ms',
      message: `Timeout must be a whole number between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS} ms.`,
    });
  }

  return details;
}
