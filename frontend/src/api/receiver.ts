import { z } from 'zod';

export const RECEIVER_BASE_URL = (
  import.meta.env.VITE_RECEIVER_URL || 'http://localhost:9000'
).replace(/\/+$/, '');

export const RECEIVER_NAME_REGEX = /^[a-zA-Z0-9._-]{1,64}$/;

export const ReceiverConfigSchema = z.object({
  failure_rate: z.number().min(0).max(1),
  fail_status: z.number().int().min(100).max(599),
  latency_ms: z.number().int().min(0).max(30000),
  signing_secret: z.string().nullable().default(null),
  reject_invalid: z.boolean().default(false),
});
export type ReceiverConfig = z.infer<typeof ReceiverConfigSchema>;

export const NamedRecordedRequestSchema = z.object({
  received_at: z.string(),
  headers: z.record(z.string(), z.string()),
  body: z.string(),
  responded_with: z.number().int(),
  signature_valid: z.boolean().nullable().default(null),
});
export type NamedRecordedRequest = z.infer<typeof NamedRecordedRequestSchema>;

export const NamedReceivedResponseSchema = z.object({
  count: z.number().int().nonnegative(),
  data: z.array(NamedRecordedRequestSchema),
});
export type NamedReceivedResponse = z.infer<typeof NamedReceivedResponseSchema>;

export const ClearReceivedResponseSchema = z.object({
  cleared: z.boolean(),
});

export function validateReceiverName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) {
    return 'Receiver name is required.';
  }
  if (!RECEIVER_NAME_REGEX.test(trimmed)) {
    return 'Receiver name must be 1–64 characters matching [a-zA-Z0-9._-].';
  }
  return null;
}

export function buildReceiverUrl(name: string): string {
  return `${RECEIVER_BASE_URL}/r/${encodeURIComponent(name.trim())}`;
}

async function requestReceiverJson<T>(
  path: string,
  schema: z.ZodType<T>,
  init?: RequestInit,
): Promise<T> {
  const url = `${RECEIVER_BASE_URL}${path}`;
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers: {
        ...(init?.body ? { 'content-type': 'application/json' } : {}),
        ...init?.headers,
      },
    });
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : 'Network error';
    throw new Error(
      `Test receiver unreachable at ${RECEIVER_BASE_URL} (${detail}). Start it with: cd tools/receiver && cargo run`,
      { cause: err },
    );
  }

  const text = await response.text();
  let json: unknown = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch (parseErr: unknown) {
      throw new Error(
        `Unexpected non-JSON response from ${url} (HTTP ${response.status}).`,
        { cause: parseErr },
      );
    }
  }

  if (!response.ok) {
    const errMsg =
      json &&
      typeof json === 'object' &&
      'error' in json &&
      typeof (json as { error?: unknown }).error === 'string'
        ? (json as { error: string }).error
        : `Receiver request failed with HTTP ${response.status}.`;
    throw new Error(errMsg);
  }

  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw new Error(
      `Invalid response from receiver ${path}: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
    );
  }
  return parsed.data;
}

export const receiverClient = {
  async getConfig(name: string): Promise<ReceiverConfig> {
    return requestReceiverJson(
      `/r/${encodeURIComponent(name.trim())}/config`,
      ReceiverConfigSchema,
    );
  },

  async updateConfig(name: string, config: ReceiverConfig): Promise<ReceiverConfig> {
    return requestReceiverJson(
      `/r/${encodeURIComponent(name.trim())}/config`,
      ReceiverConfigSchema,
      {
        method: 'PUT',
        body: JSON.stringify(config),
      },
    );
  },

  async listReceived(name: string): Promise<NamedReceivedResponse> {
    return requestReceiverJson(
      `/r/${encodeURIComponent(name.trim())}/received`,
      NamedReceivedResponseSchema,
    );
  },

  async clearReceived(name: string): Promise<void> {
    await requestReceiverJson(
      `/r/${encodeURIComponent(name.trim())}/received`,
      ClearReceivedResponseSchema,
      { method: 'DELETE' },
    );
  },
};
