import { describe, expect, it } from 'vitest';
import {
  formatCountdown,
  formatDurationSecs,
  formatIso,
  formatTimestamp,
} from './format';

describe('formatDurationSecs', () => {
  it('returns an em-dash for null values', () => {
    expect(formatDurationSecs(null)).toBe('—');
  });

  it('clamps negative values to 0s and floors decimals', () => {
    expect(formatDurationSecs(-12)).toBe('0s');
    expect(formatDurationSecs(0)).toBe('0s');
    expect(formatDurationSecs(42.9)).toBe('42s');
  });

  it('formats seconds, minutes, hours, and days cleanly', () => {
    expect(formatDurationSecs(59)).toBe('59s');
    expect(formatDurationSecs(60)).toBe('1m');
    expect(formatDurationSecs(252)).toBe('4m 12s');
    expect(formatDurationSecs(3600)).toBe('1h');
    expect(formatDurationSecs(3900)).toBe('1h 5m');
    expect(formatDurationSecs(86400)).toBe('1d');
    expect(formatDurationSecs(90000)).toBe('1d 1h');
  });
});

describe('formatCountdown', () => {
  it('returns "due now" when target timestamp is at or before nowMs', () => {
    const nowMs = Date.parse('2026-12-05T10:00:00.000Z');
    expect(formatCountdown('2026-12-05T10:00:00.000Z', nowMs)).toBe('due now');
    expect(formatCountdown('2026-12-05T09:59:55.000Z', nowMs)).toBe('due now');
  });

  it('rounds partial future seconds up so 1ms..1000ms renders as "in 1s"', () => {
    const nowMs = Date.parse('2026-12-05T10:00:00.000Z');
    expect(formatCountdown('2026-12-05T10:00:00.150Z', nowMs)).toBe('in 1s');
    expect(formatCountdown('2026-12-05T10:00:01.000Z', nowMs)).toBe('in 1s');
    expect(formatCountdown('2026-12-05T10:00:01.001Z', nowMs)).toBe('in 2s');
  });

  it('formats multi-minute, hour, and day countdowns', () => {
    const nowMs = Date.parse('2026-12-05T10:00:00.000Z');
    expect(formatCountdown('2026-12-05T10:00:45.000Z', nowMs)).toBe('in 45s');
    expect(formatCountdown('2026-12-05T10:04:12.000Z', nowMs)).toBe('in 4m 12s');
    expect(formatCountdown('2026-12-05T11:30:00.000Z', nowMs)).toBe('in 1h 30m');
    expect(formatCountdown('2026-12-06T12:00:00.000Z', nowMs)).toBe('in 1d 2h');
  });

  it('falls back safely when given an invalid timestamp string', () => {
    const nowMs = Date.parse('2026-12-05T10:00:00.000Z');
    expect(formatCountdown('not-a-timestamp', nowMs)).toBe('not-a-timestamp');
    expect(formatTimestamp('not-a-timestamp')).toBe('not-a-timestamp');
    expect(formatIso('not-a-timestamp')).toBe('not-a-timestamp');
  });
});
