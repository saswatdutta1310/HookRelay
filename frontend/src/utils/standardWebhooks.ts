/**
 * Client-side Standard Webhooks signing & verification helpers powered by Web Crypto API.
 */

export const STANDARD_WEBHOOK_TOLERANCE_SECS = 300;

export type VerifyFailureReason =
  | 'bad secret encoding'
  | 'malformed header'
  | 'timestamp outside tolerance'
  | 'body altered (whitespace/encoding)'
  | 'wrong secret';

export interface VerifyPlaygroundInput {
  secret: string;
  webhookId: string;
  webhookTimestamp: string;
  webhookSignature: string;
  rawBody: string;
  nowUnixSecs?: number;
  lastVerifiedBody?: string | null;
}

export interface VerifyPlaygroundResult {
  valid: boolean;
  reason: VerifyFailureReason | null;
  detail: string;
  expectedSignature: string | null;
  matchedIndex: number | null;
  signatureCount: number;
}

function decodeBase64Bytes(b64: string): Uint8Array | null {
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) {
    return null;
  }
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function encodeBase64Bytes(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

export function decodeWhsecSecret(secret: string): Uint8Array | null {
  const trimmed = secret.trim();
  if (!trimmed.startsWith('whsec_')) {
    return null;
  }
  const encoded = trimmed.slice('whsec_'.length);
  const decoded = decodeBase64Bytes(encoded);
  if (!decoded || decoded.length === 0) {
    return null;
  }
  return decoded;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export async function signStandardWebhook(
  secret: string,
  webhookId: string,
  webhookTimestamp: string,
  rawBody: string,
): Promise<string> {
  const keyBytes = decodeWhsecSecret(secret);
  if (!keyBytes) {
    throw new Error('Invalid whsec_ secret encoding');
  }
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    Uint8Array.from(keyBytes),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signedContent = new TextEncoder().encode(
    `${webhookId}.${webhookTimestamp}.${rawBody}`,
  );
  const macBuf = await crypto.subtle.sign('HMAC', cryptoKey, signedContent);
  return `v1,${encodeBase64Bytes(new Uint8Array(macBuf))}`;
}

export async function verifyStandardWebhookPlayground(
  input: VerifyPlaygroundInput,
): Promise<VerifyPlaygroundResult> {
  const keyBytes = decodeWhsecSecret(input.secret);
  if (!keyBytes) {
    return {
      valid: false,
      reason: 'bad secret encoding',
      detail: 'Secret must start with "whsec_" followed by valid standard base64.',
      expectedSignature: null,
      matchedIndex: null,
      signatureCount: 0,
    };
  }

  const webhookId = input.webhookId.trim();
  if (!webhookId) {
    return {
      valid: false,
      reason: 'malformed header',
      detail: 'webhook-id header is empty; a non-empty message ID is required.',
      expectedSignature: null,
      matchedIndex: null,
      signatureCount: 0,
    };
  }

  const tsTrimmed = input.webhookTimestamp.trim();
  if (!/^-?\d+$/.test(tsTrimmed)) {
    return {
      valid: false,
      reason: 'malformed header',
      detail: 'webhook-timestamp must be a unix epoch integer in seconds.',
      expectedSignature: null,
      matchedIndex: null,
      signatureCount: 0,
    };
  }

  const tsNum = Number(tsTrimmed);
  if (!Number.isSafeInteger(tsNum)) {
    return {
      valid: false,
      reason: 'timestamp outside tolerance',
      detail: 'webhook-timestamp integer overflows safe range.',
      expectedSignature: null,
      matchedIndex: null,
      signatureCount: 0,
    };
  }

  const nowSecs = input.nowUnixSecs ?? Math.floor(Date.now() / 1000);
  const delta = nowSecs - tsNum;
  if (Math.abs(delta) > STANDARD_WEBHOOK_TOLERANCE_SECS) {
    return {
      valid: false,
      reason: 'timestamp outside tolerance',
      detail: `Timestamp drift is ${delta}s (exceeds ±${STANDARD_WEBHOOK_TOLERANCE_SECS}s tolerance window).`,
      expectedSignature: null,
      matchedIndex: null,
      signatureCount: 0,
    };
  }

  const sigHeader = input.webhookSignature.trim();
  if (!sigHeader) {
    return {
      valid: false,
      reason: 'malformed header',
      detail: 'webhook-signature header is empty; expected "v1,<base64>".',
      expectedSignature: null,
      matchedIndex: null,
      signatureCount: 0,
    };
  }

  const tokens = sigHeader.split(/\s+/);
  const parsedV1Sigs: Uint8Array[] = [];
  for (const token of tokens) {
    const commaIdx = token.indexOf(',');
    if (commaIdx <= 0 || commaIdx === token.length - 1) {
      return {
        valid: false,
        reason: 'malformed header',
        detail: `Signature token "${token}" must follow "<version>,<base64>" format.`,
        expectedSignature: null,
        matchedIndex: null,
        signatureCount: 0,
      };
    }
    const version = token.slice(0, commaIdx);
    const sigB64 = token.slice(commaIdx + 1);
    if (version === 'v1') {
      const decoded = decodeBase64Bytes(sigB64);
      if (!decoded) {
        return {
          valid: false,
          reason: 'malformed header',
          detail: 'Signature payload after "v1," is not valid base64.',
          expectedSignature: null,
          matchedIndex: null,
          signatureCount: 0,
        };
      }
      parsedV1Sigs.push(decoded);
    }
  }

  if (parsedV1Sigs.length === 0) {
    return {
      valid: false,
      reason: 'malformed header',
      detail: 'No "v1,<base64>" signature found in webhook-signature header.',
      expectedSignature: null,
      matchedIndex: null,
      signatureCount: 0,
    };
  }

  const expectedHeader = await signStandardWebhook(
    input.secret,
    webhookId,
    tsTrimmed,
    input.rawBody,
  );
  const expectedBytes = decodeBase64Bytes(expectedHeader.slice(3))!;

  const matchedIdx = parsedV1Sigs.findIndex((cand) => constantTimeEqual(cand, expectedBytes));
  if (matchedIdx !== -1) {
    const multiNote =
      parsedV1Sigs.length > 1
        ? ` Matched v1 signature #${matchedIdx + 1} of ${parsedV1Sigs.length}.`
        : '';
    return {
      valid: true,
      reason: null,
      detail: `Signature matches exact raw body bytes within the 300s replay window.${multiNote}`,
      expectedSignature: expectedHeader,
      matchedIndex: matchedIdx,
      signatureCount: parsedV1Sigs.length,
    };
  }

  // Check if whitespace/encoding/re-serialization caused the mismatch.
  const candidateBodies = new Set<string>();
  candidateBodies.add(input.rawBody.trim());
  candidateBodies.add(`${input.rawBody.trim()}\n`);
  candidateBodies.add(input.rawBody.replace(/\r\n/g, '\n'));
  candidateBodies.add(input.rawBody.replace(/\n/g, '\r\n'));
  candidateBodies.add(input.rawBody.replace(/^\uFEFF/, ''));
  candidateBodies.add(`\uFEFF${input.rawBody}`);
  try {
    const parsedJson = JSON.parse(input.rawBody);
    const compact = JSON.stringify(parsedJson);
    candidateBodies.add(compact);
    candidateBodies.add(`${compact}\n`);
    candidateBodies.add(JSON.stringify(parsedJson, null, 2));
    // Also check Python/human single-space JSON style (e.g. '{"test": 2432232314}')
    const spaced = JSON.stringify(parsedJson, null, 1)
      .replace(/\n\s*/g, ' ')
      .replace(/^\{\s+/, '{')
      .replace(/\s+\}$/, '}');
    candidateBodies.add(spaced);
  } catch {
    // Ignore non-JSON raw bodies.
  }

  for (const altBody of candidateBodies) {
    if (altBody === input.rawBody) continue;
    const altSig = await signStandardWebhook(input.secret, webhookId, tsTrimmed, altBody);
    const altBytes = decodeBase64Bytes(altSig.slice(3));
    if (altBytes && parsedV1Sigs.some((cand) => constantTimeEqual(cand, altBytes))) {
      return {
        valid: false,
        reason: 'body altered (whitespace/encoding)',
        detail:
          'Secret is valid, but raw body bytes differ (e.g. JSON pretty-printing, BOM, line endings, or whitespace changes).',
        expectedSignature: expectedHeader,
        matchedIndex: null,
        signatureCount: parsedV1Sigs.length,
      };
    }
  }

  if (
    input.lastVerifiedBody !== undefined &&
    input.lastVerifiedBody !== null &&
    input.lastVerifiedBody !== input.rawBody
  ) {
    const prevSig = await signStandardWebhook(
      input.secret,
      webhookId,
      tsTrimmed,
      input.lastVerifiedBody,
    );
    const prevBytes = decodeBase64Bytes(prevSig.slice(3));
    if (prevBytes && parsedV1Sigs.some((cand) => constantTimeEqual(cand, prevBytes))) {
      return {
        valid: false,
        reason: 'body altered (whitespace/encoding)',
        detail:
          'Signature matches the original unedited body, confirming the raw payload bytes were modified.',
        expectedSignature: expectedHeader,
        matchedIndex: null,
        signatureCount: parsedV1Sigs.length,
      };
    }
  }

  return {
    valid: false,
    reason: 'wrong secret',
    detail:
      'Computed HMAC-SHA256 did not match any v1 signature in webhook-signature (wrong secret or modified payload).',
    expectedSignature: expectedHeader,
    matchedIndex: null,
    signatureCount: parsedV1Sigs.length,
  };
}
