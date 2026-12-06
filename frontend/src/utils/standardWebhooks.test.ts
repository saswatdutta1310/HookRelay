import { describe, expect, it } from 'vitest';
import {
  decodeWhsecSecret,
  signStandardWebhook,
  STANDARD_WEBHOOK_TOLERANCE_SECS,
  verifyStandardWebhookPlayground,
} from './standardWebhooks';

describe('standardWebhooks Web Crypto playground verification', () => {
  // Official Standard Webhooks specification test vector.
  const specSecret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
  const specWebhookId = 'msg_p5jXN8AQM9LWM0D4loKWxJek';
  const specTimestamp = '1614265330';
  const specRawBody = '{"test": 2432232314}';
  const specExpectedSig = 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=';

  it('matches the official Standard Webhooks spec test vector and UTF-8 32-byte key vector', async () => {
    const sig = await signStandardWebhook(
      specSecret,
      specWebhookId,
      specTimestamp,
      specRawBody,
    );
    expect(sig).toBe(specExpectedSig);

    const res = await verifyStandardWebhookPlayground({
      secret: specSecret,
      webhookId: specWebhookId,
      webhookTimestamp: specTimestamp,
      webhookSignature: sig,
      rawBody: specRawBody,
      nowUnixSecs: 1614265340,
    });
    expect(res.valid).toBe(true);
    expect(res.reason).toBeNull();
    expect(res.matchedIndex).toBe(0);
    expect(res.signatureCount).toBe(1);

    // 32-byte key (0x00..0x1f) + multi-byte UTF-8 JSON body.
    const secret32b = 'whsec_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=';
    expect(decodeWhsecSecret(secret32b)).toHaveLength(32);
    const utf8Body = '{"type":"order.created","data":{"currency":"€","note":"ok✓"}}';
    const utf8Sig = await signStandardWebhook(
      secret32b,
      'evt_utf8_001',
      '1700000000',
      utf8Body,
    );
    const utf8Res = await verifyStandardWebhookPlayground({
      secret: secret32b,
      webhookId: 'evt_utf8_001',
      webhookTimestamp: '1700000000',
      webhookSignature: utf8Sig,
      rawBody: utf8Body,
      nowUnixSecs: 1700000000,
    });
    expect(utf8Res.valid).toBe(true);
  });

  it('supports multi-signature rotation headers and ignores unknown future versions', async () => {
    const rotatedSecret = 'whsec_AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=';
    const oldSig = await signStandardWebhook(
      rotatedSecret,
      specWebhookId,
      specTimestamp,
      specRawBody,
    );
    const activeSig = await signStandardWebhook(
      specSecret,
      specWebhookId,
      specTimestamp,
      specRawBody,
    );

    // Second v1 signature matches specSecret, with unknown future version v2a present.
    const multiHeader = `v2a,dW5rbm93bg== ${oldSig} ${activeSig}`;
    const res = await verifyStandardWebhookPlayground({
      secret: specSecret,
      webhookId: specWebhookId,
      webhookTimestamp: specTimestamp,
      webhookSignature: multiHeader,
      rawBody: specRawBody,
      nowUnixSecs: Number(specTimestamp),
    });
    expect(res.valid).toBe(true);
    expect(res.signatureCount).toBe(2);
    expect(res.matchedIndex).toBe(1);
    expect(res.detail).toContain('#2 of 2');
  });

  it('enforces exact 300s inclusive timestamp tolerance boundaries', async () => {
    const sig = await signStandardWebhook(
      specSecret,
      specWebhookId,
      specTimestamp,
      specRawBody,
    );
    const ts = Number(specTimestamp);

    const plusBoundary = await verifyStandardWebhookPlayground({
      secret: specSecret,
      webhookId: specWebhookId,
      webhookTimestamp: specTimestamp,
      webhookSignature: sig,
      rawBody: specRawBody,
      nowUnixSecs: ts + STANDARD_WEBHOOK_TOLERANCE_SECS,
    });
    expect(plusBoundary.valid).toBe(true);

    const minusBoundary = await verifyStandardWebhookPlayground({
      secret: specSecret,
      webhookId: specWebhookId,
      webhookTimestamp: specTimestamp,
      webhookSignature: sig,
      rawBody: specRawBody,
      nowUnixSecs: ts - STANDARD_WEBHOOK_TOLERANCE_SECS,
    });
    expect(minusBoundary.valid).toBe(true);

    const pastExpired = await verifyStandardWebhookPlayground({
      secret: specSecret,
      webhookId: specWebhookId,
      webhookTimestamp: specTimestamp,
      webhookSignature: sig,
      rawBody: specRawBody,
      nowUnixSecs: ts + STANDARD_WEBHOOK_TOLERANCE_SECS + 1,
    });
    expect(pastExpired.valid).toBe(false);
    expect(pastExpired.reason).toBe('timestamp outside tolerance');

    const futureSkewed = await verifyStandardWebhookPlayground({
      secret: specSecret,
      webhookId: specWebhookId,
      webhookTimestamp: specTimestamp,
      webhookSignature: sig,
      rawBody: specRawBody,
      nowUnixSecs: ts - STANDARD_WEBHOOK_TOLERANCE_SECS - 1,
    });
    expect(futureSkewed.valid).toBe(false);
    expect(futureSkewed.reason).toBe('timestamp outside tolerance');
  });

  it('distinguishes all five failure reasons accurately', async () => {
    const sig = await signStandardWebhook(
      specSecret,
      specWebhookId,
      specTimestamp,
      specRawBody,
    );

    const badSecret = await verifyStandardWebhookPlayground({
      secret: 'not_whsec_key',
      webhookId: specWebhookId,
      webhookTimestamp: specTimestamp,
      webhookSignature: sig,
      rawBody: specRawBody,
      nowUnixSecs: 1614265340,
    });
    expect(badSecret.valid).toBe(false);
    expect(badSecret.reason).toBe('bad secret encoding');

    const badHeaderCases: Array<{
      webhookId?: string;
      webhookTimestamp?: string;
      webhookSignature?: string;
    }> = [
      { webhookSignature: 'broken_header' },
      { webhookSignature: `${sig} missing_comma` },
      { webhookSignature: 'v1,not!base64' },
      { webhookSignature: 'v2a,dW5rbm93bg==' },
      { webhookId: '   ' },
      { webhookTimestamp: 'not-a-timestamp' },
    ];
    for (const badHeaderInput of badHeaderCases) {
      const malformed = await verifyStandardWebhookPlayground({
        secret: specSecret,
        webhookId: badHeaderInput.webhookId ?? specWebhookId,
        webhookTimestamp: badHeaderInput.webhookTimestamp ?? specTimestamp,
        webhookSignature: badHeaderInput.webhookSignature ?? sig,
        rawBody: specRawBody,
        nowUnixSecs: 1614265340,
      });
      expect(malformed.valid).toBe(false);
      expect(malformed.reason).toBe('malformed header');
    }

    const whitespaceAltered = await verifyStandardWebhookPlayground({
      secret: specSecret,
      webhookId: specWebhookId,
      webhookTimestamp: specTimestamp,
      webhookSignature: sig,
      rawBody: '{"test":2432232314}',
      nowUnixSecs: 1614265340,
    });
    expect(whitespaceAltered.valid).toBe(false);
    expect(whitespaceAltered.reason).toBe('body altered (whitespace/encoding)');

    const bomAltered = await verifyStandardWebhookPlayground({
      secret: specSecret,
      webhookId: specWebhookId,
      webhookTimestamp: specTimestamp,
      webhookSignature: sig,
      rawBody: `\uFEFF${specRawBody}`,
      nowUnixSecs: 1614265340,
    });
    expect(bomAltered.valid).toBe(false);
    expect(bomAltered.reason).toBe('body altered (whitespace/encoding)');

    const contentAltered = await verifyStandardWebhookPlayground({
      secret: specSecret,
      webhookId: specWebhookId,
      webhookTimestamp: specTimestamp,
      webhookSignature: sig,
      rawBody: '{"test": 999}',
      lastVerifiedBody: specRawBody,
      nowUnixSecs: 1614265340,
    });
    expect(contentAltered.valid).toBe(false);
    expect(contentAltered.reason).toBe('body altered (whitespace/encoding)');

    const wrongSecret = await verifyStandardWebhookPlayground({
      secret: 'whsec_AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
      webhookId: specWebhookId,
      webhookTimestamp: specTimestamp,
      webhookSignature: sig,
      rawBody: specRawBody,
      nowUnixSecs: 1614265340,
    });
    expect(wrongSecret.valid).toBe(false);
    expect(wrongSecret.reason).toBe('wrong secret');
  });
});
