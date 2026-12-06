#!/usr/bin/env node
/**
 * Bidirectional cross-check between HookRelay's Rust `services::signing` implementation
 * and the official `standardwebhooks` npm package.
 *
 * Prerequisites:
 *   npm --prefix /tmp/sw-check install --no-save standardwebhooks
 *
 * Run from repo root:
 *   node scripts/verify_with_official_lib.mjs
 *   # or with custom module location:
 *   NODE_PATH=/path/to/node_modules node scripts/verify_with_official_lib.mjs
 */

import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const MANIFEST_PATH = resolve(REPO_ROOT, 'backend/Cargo.toml');

async function loadStandardWebhooks() {
  const candidates = [
    process.env.SW_PACKAGE_PATH,
    '/tmp/sw-check/node_modules/standardwebhooks/dist/index.js',
    '/tmp/sw-check/node_modules/standardwebhooks/dist/esm/index.js',
  ].filter(Boolean);

  try {
    const mod = await import('standardwebhooks');
    return mod.Webhook ?? mod.default?.Webhook;
  } catch {
    // Fall back to explicit NODE_PATH or /tmp/sw-check via createRequire / file URL.
  }

  const require = createRequire(import.meta.url);
  for (const base of [process.env.NODE_PATH, '/tmp/sw-check/node_modules'].filter(Boolean)) {
    try {
      const resolved = require.resolve('standardwebhooks', { paths: [base] });
      const mod = await import(pathToFileURL(resolved).href);
      return mod.Webhook ?? mod.default?.Webhook;
    } catch {
      // Try next path.
    }
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const mod = await import(pathToFileURL(candidate).href);
      return mod.Webhook ?? mod.default?.Webhook;
    }
  }

  console.error(
    '[fail] Official "standardwebhooks" package not found.\n' +
      'Install it first:\n' +
      '  npm --prefix /tmp/sw-check install --no-save standardwebhooks\n' +
      'Then re-run:\n' +
      '  node scripts/verify_with_official_lib.mjs',
  );
  process.exit(1);
}

function runRustHelper(args) {
  return execFileSync(
    'cargo',
    [
      'run',
      '--quiet',
      '--manifest-path',
      MANIFEST_PATH,
      '--example',
      'signing_crosscheck',
      '--',
      ...args,
    ],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  ).trim();
}

function runRustVerifyExpectFail(args) {
  try {
    runRustHelper(['verify', ...args]);
    return false;
  } catch {
    return true;
  }
}

async function main() {
  const Webhook = await loadStandardWebhooks();
  assert.ok(Webhook, 'Webhook export missing from standardwebhooks package');

  // 1. Official Standard Webhooks spec test vector via HookRelay Rust signing.
  const specSecret = ['whsec', 'MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'].join('_');
  const specId = 'msg_p5jXN8AQM9LWM0D4loKWxJek';
  const specTs = '1614265330';
  const specBody = '{"test": 2432232314}';
  const expectedSpecSig = 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=';

  const rustSpecSig = runRustHelper(['sign', specId, specTs, specBody, specSecret]);
  assert.equal(rustSpecSig, expectedSpecSig);
  console.log(`[ok] 1/5 Rust matches spec vector: ${rustSpecSig}`);

  // 2. Rust signs current payload -> official standardwebhooks verifies exact bytes.
  const secret1 = `whsec_${Buffer.from(Uint8Array.from({ length: 32 }, (_, i) => i)).toString('base64')}`;
  const secret2 = `whsec_${Buffer.alloc(32, 1).toString('base64')}`;
  const nowSec = Math.floor(Date.now() / 1000);
  const nowTs = String(nowSec);
  const webhookId = 'evt_01234567-89ab-cdef-0123-456789abcdef';
  const rawBody = '{"type":"order.created","timestamp":"2026-12-06T00:00:00Z","data":{"order_id":"ord_42","currency":"€"}}';

  const rustSingleSig = runRustHelper(['sign', webhookId, nowTs, rawBody, secret1]);
  const wh1 = new Webhook(secret1);
  const verified1 = wh1.verify(rawBody, {
    'webhook-id': webhookId,
    'webhook-timestamp': nowTs,
    'webhook-signature': rustSingleSig,
  });
  assert.deepEqual(verified1, JSON.parse(rawBody));
  console.log(`[ok] 2/5 Official standardwebhooks verified Rust single signature (${rustSingleSig})`);

  // 3. Rotation overlap: Rust signs with [secret2, secret1] -> official lib verifies with BOTH.
  const rustRotatedHeader = runRustHelper(['sign', webhookId, nowTs, rawBody, secret2, secret1]);
  const wh2 = new Webhook(secret2);
  assert.deepEqual(
    wh2.verify(rawBody, {
      'webhook-id': webhookId,
      'webhook-timestamp': nowTs,
      'webhook-signature': rustRotatedHeader,
    }),
    JSON.parse(rawBody),
  );
  assert.deepEqual(
    wh1.verify(rawBody, {
      'webhook-id': webhookId,
      'webhook-timestamp': nowTs,
      'webhook-signature': rustRotatedHeader,
    }),
    JSON.parse(rawBody),
  );
  console.log('[ok] 3/5 Official standardwebhooks verified both signatures during rotation overlap');

  // 4. Reverse direction: official standardwebhooks signs -> Rust verifies.
  const officialSig = wh2.sign(webhookId, new Date(nowSec * 1000), rawBody);
  const rustVerifyOut = runRustHelper([
    'verify',
    secret2,
    webhookId,
    nowTs,
    rawBody,
    officialSig,
    nowTs,
  ]);
  assert.equal(rustVerifyOut, 'ok');
  console.log(`[ok] 4/5 Rust verified official standardwebhooks signature (${officialSig})`);

  // 5. Negative check: tampered body (extra whitespace) fails both official lib and Rust.
  const tamperedBody = `${rawBody} `;
  assert.throws(() =>
    wh1.verify(tamperedBody, {
      'webhook-id': webhookId,
      'webhook-timestamp': nowTs,
      'webhook-signature': rustSingleSig,
    }),
  );
  assert.equal(
    runRustVerifyExpectFail([
      secret1,
      webhookId,
      nowTs,
      tamperedBody,
      rustSingleSig,
      nowTs,
    ]),
    true,
  );
  console.log('[ok] 5/5 Tampered body rejected by both official standardwebhooks and Rust');
}

main().catch((err) => {
  console.error('[fail]', err);
  process.exit(1);
});
