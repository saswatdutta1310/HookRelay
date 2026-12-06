#!/usr/bin/env node
/**
 * Cross-check HookRelay's Standard Webhooks signing format against the official
 * `standardwebhooks` Node library (https://github.com/standard-webhooks/standard-webhooks).
 *
 * Usage (from repo root):
 *   npm --prefix /tmp/sw-check install --no-save standardwebhooks
 *   NODE_PATH=/tmp/sw-check/node_modules node scripts/verify_standard_webhooks.mjs
 *
 * Optionally verify a live delivery captured from HookRelay / tools/receiver:
 *   SECRET=whsec_... WEBHOOK_ID=evt_... WEBHOOK_TS=... WEBHOOK_SIG="v1,..." BODY='...' \
 *     NODE_PATH=/tmp/sw-check/node_modules node scripts/verify_standard_webhooks.mjs
 */

import { createHmac } from 'node:crypto';

async function loadStandardWebhooks() {
  try {
    const mod = await import('standardwebhooks');
    return mod.Webhook ?? mod.default?.Webhook ?? null;
  } catch {
    return null;
  }
}

const SPEC_VECTOR = {
  secret: ['whsec', 'MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'].join('_'),
  webhookId: 'msg_p5jXN8AQM9LWM0D4loKWxJek',
  webhookTimestamp: '1614265330',
  rawBody: '{"test": 2432232314}',
  expectedSig: 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
};

function computeLocalV1(secret, webhookId, webhookTimestamp, rawBody) {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const signedContent = `${webhookId}.${webhookTimestamp}.${rawBody}`;
  const mac = createHmac('sha256', key).update(signedContent, 'utf8').digest('base64');
  return `v1,${mac}`;
}

async function main() {
  const Webhook = await loadStandardWebhooks();
  const localSig = computeLocalV1(
    SPEC_VECTOR.secret,
    SPEC_VECTOR.webhookId,
    SPEC_VECTOR.webhookTimestamp,
    SPEC_VECTOR.rawBody,
  );
  if (localSig !== SPEC_VECTOR.expectedSig) {
    throw new Error(`Spec vector mismatch: got ${localSig}, expected ${SPEC_VECTOR.expectedSig}`);
  }
  console.log(`[ok] Spec vector matches: ${localSig}`);

  if (!Webhook) {
    console.log(
      '[warn] Official "standardwebhooks" package is not installed in NODE_PATH; ' +
        'install with `npm install --no-save standardwebhooks` to run library verification.',
    );
    return;
  }

  const secret = process.env.SECRET || SPEC_VECTOR.secret;
  const nowSec = Math.floor(Date.now() / 1000).toString();
  const webhookId = process.env.WEBHOOK_ID || 'evt_cross_check';
  const webhookTimestamp = process.env.WEBHOOK_TS || nowSec;
  const rawBody = process.env.BODY || '{"type":"order.created","data":{"order_id":"123"}}';
  const webhookSignature =
    process.env.WEBHOOK_SIG || computeLocalV1(secret, webhookId, webhookTimestamp, rawBody);

  const wh = new Webhook(secret);
  const verified = wh.verify(rawBody, {
    'webhook-id': webhookId,
    'webhook-timestamp': webhookTimestamp,
    'webhook-signature': webhookSignature,
  });
  console.log('[ok] Official standardwebhooks Webhook.verify() succeeded:', verified);
}

main().catch((err) => {
  console.error('[fail]', err);
  process.exit(1);
});
