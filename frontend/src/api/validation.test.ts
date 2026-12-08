import { describe, expect, it } from 'vitest';
import {
  MAX_DESCRIPTION_LENGTH,
  MAX_EVENT_DATA_BYTES,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  MAX_URL_LENGTH,
  parseEventJsonText,
  validateCreateEndpointInput,
  validateEventDataObject,
  validateEventTypeValue,
  validateIdempotencyKeyValue,
} from './validation';

describe('validation helpers', () => {
  it('validates endpoint creation URL, credentials, description, event types, and timeout', () => {
    expect(
      validateCreateEndpointInput({
        url: 'https://hooks.example.com/events',
        description: 'Orders hook',
        event_types: ['order.created', 'invoice_paid-v2'],
        timeout_ms: 10000,
      }),
    ).toEqual([]);

    expect(
      validateCreateEndpointInput({
        url: 'ftp://hooks.example.com/events',
        timeout_ms: 1000,
      }),
    ).toEqual([
      { field: 'url', message: 'URL must use http:// or https://.' },
    ]);

    expect(
      validateCreateEndpointInput({
        url: 'https://user:secret@hooks.example.com/events',
        timeout_ms: 5000,
      }),
    ).toEqual([
      {
        field: 'url',
        message: 'URL must not contain embedded credentials (user:pass@).',
      },
    ]);

    expect(
      validateCreateEndpointInput({
        url: `https://example.com/${'a'.repeat(MAX_URL_LENGTH)}`,
        description: 'x'.repeat(MAX_DESCRIPTION_LENGTH + 1),
        event_types: ['bad type with spaces'],
        timeout_ms: 999,
      }).map((d) => d.field),
    ).toEqual(['url', 'description', 'event_types', 'timeout_ms']);
  });

  it('validates event types and JSON object payloads up to 256 KB', () => {
    expect(validateEventTypeValue('')).toBe('Event type is required.');
    expect(validateEventTypeValue('order created')).toMatch(/1–100 characters/);
    expect(validateEventTypeValue('order.created_1-a')).toBeNull();

    expect(parseEventJsonText('   ').valid).toBe(false);
    expect(parseEventJsonText('{bad').error).toMatch(/^Invalid JSON:/);
    expect(parseEventJsonText('[1, 2, 3]').error).toMatch(/must be a JSON object/);
    expect(parseEventJsonText('{"ok":true}')).toEqual({
      valid: true,
      data: { ok: true },
      byteSize: 11,
      error: null,
    });

    const oversized = { blob: 'x'.repeat(MAX_EVENT_DATA_BYTES + 10) };
    const oversizedCheck = validateEventDataObject(oversized);
    expect(oversizedCheck.valid).toBe(false);
    expect(oversizedCheck.error).toMatch(/exceeds the 256 KB limit/);
  });

  it('validates optional Idempotency-Key printable ASCII and length bounds', () => {
    expect(validateIdempotencyKeyValue('   ')).toBeNull();
    expect(validateIdempotencyKeyValue('idem_abc-123')).toBeNull();
    expect(validateIdempotencyKeyValue('k'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH + 1))).toMatch(
      /at most 255 characters/,
    );
    expect(validateIdempotencyKeyValue('bad\tkey')).toMatch(/printable ASCII/);
    expect(validateIdempotencyKeyValue('clé_non_ascii')).toMatch(/printable ASCII/);
  });
});
