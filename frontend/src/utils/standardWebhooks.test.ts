import { describe, expect, it } from 'vitest';
import {
  signStandardWebhook,
  verifyStandardWebhookPlayground,
} from './standardWebhooks';

describe('standardWebhooks Web Crypto playground verification', () => {
  const secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
  const webhookId = 'msg_p5jXN8AQM9LWM0D4loKWxJek';
  const timestamp = '1614265330';
  const rawBody = '{"test": 2432232314}';
  const expectedSig = 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=';

  it('matches the official Standard Webhooks test vector', async () => {
    const sig = await signStandardWebhook(secret, webhookId, timestamp, rawBody);
    expect(sig).toBe(expectedSig);

    const res = await verifyStandardWebhookPlayground({
      secret,
      webhookId,
      webhookTimestamp: timestamp,
      webhookSignature: sig,
      rawBody,
      nowUnixSecs: 1614265340,
    });
    expect(res.valid).toBe(true);
    expect(res.reason).toBeNull();
  });

  it('distinguishes all five failure reasons accurately', async () => {
    const sig = await signStandardWebhook(secret, webhookId, timestamp, rawBody);

    const badSecret = await verifyStandardWebhookPlayground({
      secret: 'not_whsec_key',
      webhookId,
      webhookTimestamp: timestamp,
      webhookSignature: sig,
      rawBody,
      nowUnixSecs: 1614265340,
    });
    expect(badSecret.valid).toBe(false);
    expect(badSecret.reason).toBe('bad secret encoding');

    const malformed = await verifyStandardWebhookPlayground({
      secret,
      webhookId,
      webhookTimestamp: timestamp,
      webhookSignature: 'broken_header',
      rawBody,
      nowUnixSecs: 1614265340,
    });
    expect(malformed.valid).toBe(false);
    expect(malformed.reason).toBe('malformed header');

    const expired = await verifyStandardWebhookPlayground({
      secret,
      webhookId,
      webhookTimestamp: timestamp,
      webhookSignature: sig,
      rawBody,
      nowUnixSecs: 1614265330 + 301,
    });
    expect(expired.valid).toBe(false);
    expect(expired.reason).toBe('timestamp outside tolerance');

    const whitespaceAltered = await verifyStandardWebhookPlayground({
      secret,
      webhookId,
      webhookTimestamp: timestamp,
      webhookSignature: sig,
      rawBody: '{"test":2432232314}',
      nowUnixSecs: 1614265340,
    });
    expect(whitespaceAltered.valid).toBe(false);
    expect(whitespaceAltered.reason).toBe('body altered (whitespace/encoding)');

    const wrongSecret = await verifyStandardWebhookPlayground({
      secret: 'whsec_AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
      webhookId,
      webhookTimestamp: timestamp,
      webhookSignature: sig,
      rawBody,
      nowUnixSecs: 1614265340,
    });
    expect(wrongSecret.valid).toBe(false);
    expect(wrongSecret.reason).toBe('wrong secret');
  });
});
