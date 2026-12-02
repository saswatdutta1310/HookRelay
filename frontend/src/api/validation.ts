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
