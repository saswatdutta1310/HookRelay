import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { apiClient } from './client';
import {
  createMockEventSource,
  emitMockSseResync,
  getMockAttemptSigningResult,
  getMockEndpointSecretsMeta,
  mockApi,
  mockReceiverApi,
  resetMockStore,
  setMockAllowPrivateTargets,
  setMockEndpointRule,
  setMockTiming,
} from './mock';
import { createReceiverClient, receiverClient } from './receiver';
import {
  AttemptSchema,
  DeliverySchema,
  EndpointSchema,
  SseAttemptCreatedSchema,
  SseDeliveryUpdatedSchema,
  SseEndpointCircuitSchema,
  SseEventCreatedSchema,
  SseResyncSchema,
} from './types';
import { signStandardWebhook } from '../utils/standardWebhooks';

describe('M3 API types, Zod schemas, client, and mock simulation', () => {
  beforeEach(() => {
    resetMockStore();
    setMockAllowPrivateTargets(false);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setMockAllowPrivateTargets(false);
    resetMockStore();
  });

  it('validates SSRF verdicts for all 10 preset URLs and alternate IP encodings', async () => {
    const blockedPresets: Array<{ url: string; category: string }> = [
      { url: 'http://localhost/hook', category: 'loopback' },
      { url: 'http://127.0.0.1/hook', category: 'loopback' },
      { url: 'http://169.254.169.254/latest/meta-data', category: 'cloud_metadata' },
      { url: 'http://2130706433/hook', category: 'loopback' },
      { url: 'http://[::1]/hook', category: 'loopback' },
      { url: 'http://[::ffff:127.0.0.1]/hook', category: 'ipv6_embedded_v4' },
      { url: 'http://10.0.0.1/hook', category: 'private' },
      { url: 'http://100.64.0.1/hook', category: 'cgnat' },
      { url: 'http://user:pass@example.com/hook', category: 'credentials' },
      { url: 'http://example.com:22/hook', category: 'bad_port' },
      { url: 'http://0x7f000001/hook', category: 'loopback' },
      { url: 'http://[fc00::1]/hook', category: 'ipv6_ula' },
      { url: 'http://[fe80::1]/hook', category: 'link_local' },
      { url: 'http://[64:ff9b::127.0.0.1]/hook', category: 'ipv6_embedded_v4' },
    ];

    for (const preset of blockedPresets) {
      const res = await apiClient.checkSsrf(preset.url);
      expect(res.allowed).toBe(false);
      expect(res.category).toBe(preset.category);
      expect(res.reason).toBeTruthy();
    }

    const allowedPublic = await apiClient.checkSsrf('https://hooks.example.com/webhook');
    expect(allowedPublic.allowed).toBe(true);
    expect(allowedPublic.resolved[0]?.category).toBe('public');

    // ALLOW_PRIVATE_TARGETS permits private/loopback but NEVER link-local or cloud metadata
    setMockAllowPrivateTargets(true);
    expect((await apiClient.checkSsrf('http://127.0.0.1:9000/r/demo')).allowed).toBe(true);
    expect((await apiClient.checkSsrf('http://169.254.169.254/latest/meta-data')).allowed).toBe(false);
    expect((await apiClient.checkSsrf('http://[fe80::1]/hook')).allowed).toBe(false);
  });

  it('simulates terminal blocked state with error_detail, non-replayable 409, and zero circuit impact', async () => {
    vi.useFakeTimers();
    setMockTiming({
      dispatchDelayMs: 20,
      attemptDurationMs: 20,
      circuitFailureThreshold: 2,
    });

    const ep = await apiClient.createEndpoint({
      url: 'https://rebind-ssrf.example/hook',
      description: 'Rebind test',
      event_types: ['order.created'],
    });

    const created = await apiClient.createEvent({
      type: 'order.created',
      data: { order_id: 'ord_rebind_1' },
    });
    const delivery = created.response.deliveries.find((d) => d.endpoint_id === ep.id);
    expect(delivery).toBeDefined();

    await vi.advanceTimersByTimeAsync(100);

    const updated = await apiClient.getDelivery(delivery!.id);
    expect(DeliverySchema.parse(updated).state).toBe('blocked');
    expect(updated.last_error_class).toBe('blocked');
    expect(updated.next_attempt_at).toBeNull();
    expect(updated.attempt_count).toBe(1);

    const attempts = await apiClient.listDeliveryAttempts(delivery!.id);
    expect(attempts.data).toHaveLength(1);
    expect(AttemptSchema.parse(attempts.data[0]).error_detail).toContain('169.254.169.254');

    // Blocked deliveries are not replayable (409 invalid_state)
    await expect(apiClient.replayDelivery(delivery!.id)).rejects.toMatchObject({
      status: 409,
      code: 'invalid_state',
    });

    // Blocked attempts must NOT increment circuit consecutive_failures
    const epAfter = await apiClient.getEndpoint(ep.id);
    expect(epAfter.circuit.state).toBe('closed');
    expect(epAfter.circuit.consecutive_failures).toBe(0);
  });

  it('simulates secret rotation overlap and multi-signature Standard Webhooks headers', async () => {
    vi.useFakeTimers();
    setMockTiming({
      dispatchDelayMs: 10,
      attemptDurationMs: 20,
    });

    const ep = await apiClient.createEndpoint({
      url: 'https://signed.example.com/hook',
      event_types: ['invoice.paid'],
    });
    expect(ep.secret.startsWith('whsec_')).toBe(true);

    const rotated = await apiClient.rotateEndpointSecret(ep.id, 3600);
    expect(rotated.secret.startsWith('whsec_')).toBe(true);
    expect(rotated.secret).not.toBe(ep.secret);

    const meta = getMockEndpointSecretsMeta(ep.id);
    expect(meta).toHaveLength(2);
    expect(meta.every((m) => m.active)).toBe(true);
    expect(meta[0].expiresAt).not.toBeNull();
    expect(meta[1].expiresAt).toBeNull();

    const sent = await apiClient.createEvent({
      type: 'invoice.paid',
      data: { invoice_id: 'inv_1' },
    });
    const delivery = sent.response.deliveries.find((d) => d.endpoint_id === ep.id)!;

    await vi.advanceTimersByTimeAsync(100);

    const attempts = await apiClient.listDeliveryAttempts(delivery.id);
    expect(attempts.data).toHaveLength(1);
    const signing = getMockAttemptSigningResult(attempts.data[0].id);
    expect(signing).not.toBeNull();
    expect(signing!.signatureCount).toBe(2);
    expect(signing!.webhookSignature.split(' ')).toHaveLength(2);
    expect(signing!.signatureValid).toBe(true);
  });

  it('simulates circuit transitions with timers: closed -> open -> half_open -> open (doubled) -> closed, plus reset', async () => {
    vi.useFakeTimers();
    setMockTiming({
      dispatchDelayMs: 10,
      attemptDurationMs: 20,
      retryScheduleMs: [50, 50, 50, 50],
      jitter: false,
      circuitFailureThreshold: 2,
      circuitOpenSecs: 1,
      circuitMaxOpenSecs: 10,
    });

    const ep = await apiClient.createEndpoint({
      url: 'https://circuit-demo.example.com/hook',
      event_types: ['circuit.test'],
    });
    setMockEndpointRule(ep.id, { mode: 'fail', errorClass: 'http_5xx', httpStatus: 503 });

    // Send event 1: 2 failures trip the circuit (threshold=2)
    const ev1 = await apiClient.createEvent({
      type: 'circuit.test',
      data: { seq: 1 },
    });
    const del1 = ev1.response.deliveries.find((d) => d.endpoint_id === ep.id)!;

    // Wait for attempt 1 (30ms) + retry (50ms) + attempt 2 (20ms)
    await vi.advanceTimersByTimeAsync(150);

    const openedEp = EndpointSchema.parse(await apiClient.getEndpoint(ep.id));
    expect(openedEp.circuit.state).toBe('open');
    expect(openedEp.status).toBe('paused');
    expect(openedEp.circuit.consecutive_failures).toBe(2);
    expect(openedEp.circuit.open_until).not.toBeNull();

    // Send event 2 while open: delivery must be held in pending with attempt_count=0
    const ev2 = await apiClient.createEvent({
      type: 'circuit.test',
      data: { seq: 2 },
    });
    const del2 = ev2.response.deliveries.find((d) => d.endpoint_id === ep.id)!;
    await vi.advanceTimersByTimeAsync(200);
    expect((await apiClient.getDelivery(del2.id)).state).toBe('pending');
    expect((await apiClient.getDelivery(del2.id)).attempt_count).toBe(0);

    // Advance past 1s open_until -> transitions to half_open and sends single probe (still failing -> re-opens doubled to 2s)
    await vi.advanceTimersByTimeAsync(900);
    const reopenedEp = await apiClient.getEndpoint(ep.id);
    expect(reopenedEp.circuit.state).toBe('open');
    expect(reopenedEp.circuit.consecutive_failures).toBeGreaterThanOrEqual(3);

    // Switch endpoint to succeed, advance past 2s doubled open_until -> half_open probe succeeds -> closed & wakes del2
    setMockEndpointRule(ep.id, { mode: 'succeed' });
    await vi.advanceTimersByTimeAsync(2200);

    const recoveredEp = await apiClient.getEndpoint(ep.id);
    expect(recoveredEp.circuit.state).toBe('closed');
    expect(recoveredEp.status).toBe('active');
    expect(recoveredEp.circuit.consecutive_failures).toBe(0);
    expect((await apiClient.getDelivery(del1.id)).state).toBe('succeeded');
    expect((await apiClient.getDelivery(del2.id)).state).toBe('succeeded');

    // Verify manual circuit reset closes an open circuit immediately and wakes held deliveries
    setMockEndpointRule(ep.id, { mode: 'fail', errorClass: 'http_5xx' });
    await apiClient.createEvent({ type: 'circuit.test', data: { seq: 3 } });
    await vi.advanceTimersByTimeAsync(150);
    expect((await apiClient.getEndpoint(ep.id)).circuit.state).toBe('open');

    setMockEndpointRule(ep.id, { mode: 'succeed' });
    const evHeld = await apiClient.createEvent({ type: 'circuit.test', data: { seq: 4 } });
    const delHeld = evHeld.response.deliveries.find((d) => d.endpoint_id === ep.id)!;

    const resetEp = await apiClient.resetEndpointCircuit(ep.id);
    expect(resetEp.circuit.state).toBe('closed');
    expect(resetEp.status).toBe('active');

    await vi.advanceTimersByTimeAsync(150);
    expect((await apiClient.getDelivery(delHeld.id)).state).toBe('succeeded');
  });

  it('provides an EventSource-like SSE emitter supporting all M3 event types, endpoint filtering, and resync', async () => {
    vi.useFakeTimers();
    setMockTiming({ dispatchDelayMs: 10, attemptDurationMs: 20 });

    const ep = await apiClient.createEndpoint({
      url: 'https://sse-test.example.com/hook',
      event_types: ['sse.ping'],
    });

    const es = createMockEventSource(ep.id);
    const seen: string[] = [];
    const statuses: string[] = [];

    es.onopen = () => statuses.push('open');
    es.addEventListener('event.created', (ev) => {
      SseEventCreatedSchema.parse(JSON.parse(ev.data));
      seen.push('event.created');
    });
    es.addEventListener('delivery.updated', (ev) => {
      SseDeliveryUpdatedSchema.parse(JSON.parse(ev.data));
      seen.push('delivery.updated');
    });
    es.addEventListener('attempt.created', (ev) => {
      SseAttemptCreatedSchema.parse(JSON.parse(ev.data));
      seen.push('attempt.created');
    });
    es.addEventListener('endpoint.circuit', (ev) => {
      SseEndpointCircuitSchema.parse(JSON.parse(ev.data));
      seen.push('endpoint.circuit');
    });
    es.addEventListener('resync', (ev) => {
      SseResyncSchema.parse(JSON.parse(ev.data));
      seen.push('resync');
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(es.readyState).toBe(es.OPEN);
    expect(statuses).toEqual(['open']);

    await apiClient.createEvent({ type: 'sse.ping', data: { ok: true } });
    await vi.advanceTimersByTimeAsync(60);
    await mockApi.resetEndpointCircuit(ep.id);
    emitMockSseResync();

    expect(seen).toContain('event.created');
    expect(seen).toContain('delivery.updated');
    expect(seen).toContain('attempt.created');
    expect(seen).toContain('endpoint.circuit');
    expect(seen).toContain('resync');

    es.close();
    expect(es.readyState).toBe(es.CLOSED);
  });

  it('simulates receiver signing_secret, reject_invalid, and signature_valid in mock and HTTP client', async () => {
    const secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
    const updatedCfg = await receiverClient.updateConfig('demo', {
      failure_rate: 0,
      fail_status: 500,
      latency_ms: 0,
      signing_secret: secret,
      reject_invalid: true,
    });
    expect(updatedCfg.signing_secret).toBe(secret);
    expect(updatedCfg.reject_invalid).toBe(true);

    const nowTs = Math.floor(Date.now() / 1000);
    const body = '{"hello":"world"}';
    const validSig = await signStandardWebhook(secret, 'msg_1', String(nowTs), body);

    const okRes = await mockReceiverApi.receiveSimulated(
      'demo',
      {
        'webhook-id': 'msg_1',
        'webhook-timestamp': String(nowTs),
        'webhook-signature': validSig,
      },
      body,
      nowTs,
    );
    expect(okRes.status).toBe(200);
    expect(okRes.signature_valid).toBe(true);

    const badRes = await mockReceiverApi.receiveSimulated(
      'demo',
      {
        'webhook-id': 'msg_1',
        'webhook-timestamp': String(nowTs),
        'webhook-signature': 'v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      },
      body,
      nowTs,
    );
    expect(badRes.status).toBe(401);
    expect(badRes.signature_valid).toBe(false);

    const listed = await receiverClient.listReceived('demo');
    expect(listed.count).toBe(2);
    expect(listed.data[0].signature_valid).toBe(false);
    expect(listed.data[0].responded_with).toBe(401);
    expect(listed.data[1].signature_valid).toBe(true);
    expect(listed.data[1].responded_with).toBe(200);

    // Verify non-mock HTTP receiver client parses signing_secret and signature_valid
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          count: 1,
          data: [
            {
              received_at: '2026-12-05T10:00:00Z',
              headers: { 'webhook-id': 'msg_1' },
              body: '{}',
              responded_with: 200,
              signature_valid: true,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const httpReceiver = createReceiverClient(false);
    const httpRes = await httpReceiver.listReceived('demo');
    expect(httpRes.data[0].signature_valid).toBe(true);
  });

  it('renders the existing App UI cleanly against the M3 mock layer', async () => {
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('rebind-attack.example/metadata')).toBeInTheDocument();
    });

    expect(screen.getByText('Live')).toBeInTheDocument();
    expect(screen.getAllByText('blocked').length).toBeGreaterThan(0);
  });
});
