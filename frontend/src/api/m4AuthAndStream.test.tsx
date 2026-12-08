import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import {
  clearStoredApiKey,
  getStoredApiKey,
  MOCK_DEFAULT_API_KEY,
  setStoredApiKey,
} from './authStorage';
import {
  apiClient,
  connectStreamWithBackoff,
  createFetchEventSource,
  parseRateLimitHeaders,
  parseRetryAfterHeader,
  setClientAuthHooks,
} from './client';
import { resetMockStore, setMockRateLimitConfig } from './mock';

describe('M4 auth, session storage, API keys panel, and fetch SSE streaming', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    window.sessionStorage.clear();
    setClientAuthHooks({});
    resetMockStore();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    window.sessionStorage.clear();
    setClientAuthHooks({});
    resetMockStore();
  });

  it('enforces hrk_mock_ keys on mock /v1 endpoints and rejects non-mock keys with 401', async () => {
    await expect(apiClient.getMe('hrk_live_not_mock')).rejects.toMatchObject({
      status: 401,
      code: 'unauthorized',
    });
    await expect(apiClient.getMe('bad-token')).rejects.toMatchObject({
      status: 401,
      code: 'unauthorized',
    });

    const onUnauthorized = vi.fn();
    setClientAuthHooks({ onUnauthorized });
    setStoredApiKey('hrk_not_mock_abc');
    await expect(apiClient.listEndpoints()).rejects.toMatchObject({
      status: 401,
      code: 'unauthorized',
    });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);

    // Custom hrk_mock_ key is accepted and updates RateLimit tracking.
    setStoredApiKey('hrk_mock_custom_ci_key');
    const me = await apiClient.getMe();
    expect(me.tenant.name).toBe('default (mock)');
    const endpoints = await apiClient.listEndpoints();
    expect(endpoints.data.length).toBeGreaterThan(0);
    expect(apiClient.getLastRateLimit()).toMatchObject({ limit: 100 });
  });

  it('triggers 429 Retry-After and RateLimit-* updates in mock mode', async () => {
    const onRateLimited = vi.fn();
    const onRateLimitUpdate = vi.fn();
    setClientAuthHooks({ onRateLimited, onRateLimitUpdate });

    setMockRateLimitConfig({
      limit: 50,
      remaining: 2,
      force429Count: 1,
      retryAfterSecs: 7,
    });

    await expect(apiClient.getStats()).rejects.toMatchObject({
      status: 429,
      code: 'rate_limit_exceeded',
      retryAfterSecs: 7,
    });
    expect(onRateLimited).toHaveBeenCalledWith(7);
    expect(onRateLimitUpdate).toHaveBeenCalledWith({ limit: 50, remaining: 0 });

    const okStats = await apiClient.getStats();
    expect(okStats.deliveries).toBeTruthy();
  });

  it('sends Bearer auth and parses RateLimit-*, Retry-After 429, 401, and 409 last_key in live fetch mode', async () => {
    vi.resetModules();
    vi.stubEnv('VITE_USE_MOCK', 'false');
    const liveStorage = await import('./authStorage');
    const liveClientMod = await import('./client');

    liveStorage.setStoredApiKey('hrk_live1234_secretvalue');
    const onUnauthorized = vi.fn();
    const onRateLimited = vi.fn();
    const onRateLimitUpdate = vi.fn();
    liveClientMod.setClientAuthHooks({
      onUnauthorized,
      onRateLimited,
      onRateLimitUpdate,
    });

    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            tenant: { id: '00000000-0000-0000-0000-000000000001', name: 'acme' },
            api_key: { id: '11111111-1111-4111-8111-111111111111', name: 'cli', prefix: 'live1234' },
          }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'ratelimit-limit': '100',
              'ratelimit-remaining': '99',
            },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { code: 'rate_limit_exceeded', message: 'Rate limit exceeded', details: [] },
          }),
          {
            status: 429,
            headers: {
              'content-type': 'application/json',
              'retry-after': '4',
              'ratelimit-limit': '100',
              'ratelimit-remaining': '0',
            },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { code: 'last_key', message: "Cannot revoke the tenant's last active API key", details: [] },
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { code: 'unauthorized', message: 'Invalid or missing API key', details: [] },
          }),
          { status: 401, headers: { 'content-type': 'application/json', 'www-authenticate': 'Bearer' } },
        ),
      );
    vi.stubGlobal('fetch', mockFetch);

    const me = await liveClientMod.apiClient.getMe();
    expect(me.tenant.name).toBe('acme');
    expect(mockFetch.mock.calls[0]?.[1]?.headers).toMatchObject({
      authorization: 'Bearer hrk_live1234_secretvalue',
    });
    expect(liveClientMod.apiClient.getLastRateLimit()).toEqual({ limit: 100, remaining: 99 });

    await expect(liveClientMod.apiClient.listEndpoints()).rejects.toMatchObject({
      status: 429,
      code: 'rate_limit_exceeded',
      retryAfterSecs: 4,
    });
    expect(onRateLimited).toHaveBeenCalledWith(4);
    expect(onRateLimitUpdate).toHaveBeenLastCalledWith({ limit: 100, remaining: 0 });

    await expect(
      liveClientMod.apiClient.revokeApiKey('11111111-1111-4111-8111-111111111111'),
    ).rejects.toMatchObject({
      status: 409,
      code: 'last_key',
    });

    await expect(liveClientMod.apiClient.getStats()).rejects.toMatchObject({
      status: 401,
      code: 'unauthorized',
    });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('parses Retry-After and RateLimit-* headers cleanly', () => {
    const h1 = new Headers({
      'retry-after': '12',
      'ratelimit-limit': '250',
      'ratelimit-remaining': '17',
    });
    expect(parseRetryAfterHeader(h1)).toBe(12);
    expect(parseRateLimitHeaders(h1)).toEqual({ limit: 250, remaining: 17 });

    const futureDate = new Date(Date.now() + 5000).toUTCString();
    const h2 = new Headers({ 'retry-after': futureDate });
    expect(parseRetryAfterHeader(h2)).toBeGreaterThanOrEqual(4);
  });

  it('streams /v1/stream with Authorization header via fetch() instead of EventSource', async () => {
    const encoder = new TextEncoder();
    const ssePayload = [
      ': connected\n\n',
      'event: resync\ndata: {}\n\n',
    ];
    let chunkIndex = 0;

    const mockFetch = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('/v1/stream');
      expect((init?.headers as Record<string, string>)?.authorization).toBe(
        'Bearer hrk_test1234_secret',
      );
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunkIndex < ssePayload.length) {
            controller.enqueue(encoder.encode(ssePayload[chunkIndex]));
            chunkIndex += 1;
          } else {
            controller.close();
          }
        },
      });
      return Promise.resolve(
        new Response(stream, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream',
            'ratelimit-limit': '100',
            'ratelimit-remaining': '98',
          },
        }),
      );
    });
    vi.stubGlobal('fetch', mockFetch);

    const onOpen = vi.fn();
    const onResync = vi.fn();
    const onError = vi.fn();
    const onRateLimitUpdate = vi.fn();
    const source = createFetchEventSource('/v1/stream', 'hrk_test1234_secret', {
      onRateLimitUpdate,
    });
    source.onopen = onOpen;
    source.onerror = onError;
    source.addEventListener('resync', onResync);

    await waitFor(() => {
      expect(onOpen).toHaveBeenCalledTimes(1);
      expect(onResync).toHaveBeenCalledTimes(1);
      expect(onRateLimitUpdate).toHaveBeenCalledWith({ limit: 100, remaining: 98 });
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    source.close();
  });

  it('triggers onUnauthorized when fetch SSE receives 401 and onRateLimited on 429', async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '3' } }));
    vi.stubGlobal('fetch', mockFetch);

    const onUnauthorized = vi.fn();
    const source401 = createFetchEventSource('/v1/stream', 'hrk_revoked_secret', {
      onUnauthorized,
    });

    await waitFor(() => {
      expect(onUnauthorized).toHaveBeenCalledTimes(1);
    });
    source401.close();

    const onRateLimited = vi.fn();
    const onError = vi.fn();
    const source429 = createFetchEventSource('/v1/stream', 'hrk_mock_rate_limited', {
      onRateLimited,
    });
    source429.onerror = onError;

    await waitFor(() => {
      expect(onRateLimited).toHaveBeenCalledWith(3);
      expect(onError).toHaveBeenCalledTimes(1);
    });
    source429.close();
  });

  it('reconnects fetch SSE with exponential backoff and triggers resync after reconnect', async () => {
    vi.useFakeTimers();
    let connectCount = 0;
    const statuses: string[] = [];
    let resyncCount = 0;

    const cleanup = connectStreamWithBackoff(
      () => {
        connectCount += 1;
        const attempt = connectCount;
        const source = {
          onopen: null as ((ev: globalThis.Event) => unknown) | null,
          onerror: null as ((ev: globalThis.Event) => unknown) | null,
          addEventListener: () => {},
          close: () => {},
        };
        queueMicrotask(() => {
          if (attempt === 1) {
            source.onopen?.(new globalThis.Event('open'));
            source.onerror?.(new globalThis.Event('error'));
          } else {
            source.onopen?.(new globalThis.Event('open'));
          }
        });
        return source;
      },
      {
        onStatusChange: (status) => statuses.push(status),
        onResync: () => {
          resyncCount += 1;
        },
      },
      { baseBackoffMs: 1000, maxBackoffMs: 4000 },
    );

    await Promise.resolve();
    expect(statuses).toEqual(['connected', 'reconnecting']);
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.resolve();
    expect(connectCount).toBe(2);
    expect(statuses).toEqual(['connected', 'reconnecting', 'connected']);
    expect(resyncCount).toBe(1);
    cleanup();
  });

  it('supports Logout -> invalid key 401 -> hrk_mock_ Login -> API Keys create & last-key protection in Console', async () => {
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('default (mock)')).toBeInTheDocument();
    });

    // Logout moves back to the login screen cleanly.
    fireEvent.click(screen.getByRole('button', { name: 'Logout' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Sign in with API Key' })).toBeInTheDocument();
    });

    // Rejects keys that do not start with hrk_mock_.
    const keyInput = screen.getByLabelText('Tenant API Key');
    fireEvent.change(keyInput, { target: { value: 'hrk_invalid_key' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with API Key' }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/Invalid or missing API key/i);
    });

    // Use the mock demo button (hrk_mock_...) to re-authenticate.
    expect(MOCK_DEFAULT_API_KEY.startsWith('hrk_mock_')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Use Mock Demo Key' }));
    await waitFor(() => {
      expect(screen.getByText('default (mock)')).toBeInTheDocument();
    });

    // Navigate to API Keys panel and create a second key (which also starts with hrk_mock_).
    fireEvent.click(screen.getByRole('button', { name: /API Keys/i }));
    await waitFor(() => {
      expect(screen.getByText('Tenant API Keys')).toBeInTheDocument();
    });

    const nameInput = screen.getByLabelText('New API key name');
    fireEvent.change(nameInput, { target: { value: 'deploy-key' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create API Key' }));

    await waitFor(() => {
      expect(
        screen.getByText(/Save your new API key now — it will not be shown again/i),
      ).toBeInTheDocument();
    });
    expect(screen.getByText('deploy-key')).toBeInTheDocument();

    // Direct API contract checks in mock mode: list, create (hrk_mock_), revoke, and 409 last_key.
    const keysAfterCreate = await apiClient.listApiKeys();
    expect(keysAfterCreate.data.length).toBe(2);
    const createdItem = keysAfterCreate.data.find((k) => k.name === 'deploy-key');
    expect(createdItem).toBeTruthy();
    expect(createdItem!.prefix.startsWith('mock_')).toBe(true);

    await apiClient.revokeApiKey(createdItem!.id);
    const remaining = (await apiClient.listApiKeys()).data.filter((k) => k.revoked_at === null);
    expect(remaining.length).toBe(1);

    await expect(apiClient.revokeApiKey(remaining[0].id)).rejects.toMatchObject({
      status: 409,
      code: 'last_key',
    });

    clearStoredApiKey(true);
  });

  it('validates login form, stores key only in sessionStorage, renders /docs link, and redirects globally on 401', async () => {
    clearStoredApiKey(true);
    window.localStorage.clear();

    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Sign in with API Key' })).toBeInTheDocument();
    });

    // Link to /docs is available on login screen too.
    expect(screen.getByRole('link', { name: /Docs/i })).toHaveAttribute('href', '/docs/');

    // Empty submit shows inline validation error.
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with API Key' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/Enter your HookRelay API key/i);

    // Show/hide key toggle updates input type and aria-pressed.
    const keyInput = screen.getByLabelText('Tenant API Key') as HTMLInputElement;
    const toggleBtn = screen.getByRole('button', { name: 'Show API key' });
    expect(keyInput.type).toBe('password');
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(toggleBtn);
    expect(keyInput.type).toBe('text');
    expect(screen.getByRole('button', { name: 'Hide API key' })).toHaveAttribute('aria-pressed', 'true');

    // Valid hrk_mock_ key authenticates via /v1/me and stores only in sessionStorage.
    fireEvent.change(keyInput, { target: { value: 'hrk_mock_session_check_key' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with API Key' }));

    await waitFor(() => {
      expect(screen.getByText('default (mock)')).toBeInTheDocument();
    });
    expect(getStoredApiKey(true)).toBe('hrk_mock_session_check_key');
    expect(window.localStorage.length).toBe(0);
    expect(screen.getByRole('link', { name: /Docs/i })).toHaveAttribute('href', '/docs/');

    // Global 401 redirect: invalidate stored key and trigger an API refresh.
    window.sessionStorage.setItem('hookrelay.api_key', 'hrk_revoked_elsewhere');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Sign in with API Key' })).toBeInTheDocument();
    });
    expect(screen.getByRole('alert')).toHaveTextContent(/Session expired or API key was revoked/i);
    expect(window.sessionStorage.getItem('hookrelay.api_key')).toBeNull();
  });

  it('shows a 429 toast with retry time when rate-limited inside the Console', async () => {
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('default (mock)')).toBeInTheDocument();
    });

    setMockRateLimitConfig({ force429Count: 1, retryAfterSecs: 9 });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));

    await waitFor(() => {
      expect(screen.getByText('Rate limit exceeded (HTTP 429)')).toBeInTheDocument();
    });
    expect(screen.getByText(/retry in 9s/i)).toBeInTheDocument();
  });

  it('supports keyboard-accessible API key creation, one-time copy, Escape-cancel & confirm revoke, and plain-language 409 last_key', async () => {
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('default (mock)')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /API Keys/i }));
    await waitFor(() => {
      expect(screen.getByRole('table', { name: 'Tenant API keys' })).toBeInTheDocument();
    });

    // Table headers include Prefix, Created, Last Used, Revoked.
    const table = screen.getByRole('table', { name: 'Tenant API keys' });
    expect(within(table).getByText('Prefix')).toBeInTheDocument();
    expect(within(table).getByText('Created')).toBeInTheDocument();
    expect(within(table).getByText('Last Used')).toBeInTheDocument();
    expect(within(table).getByText('Revoked')).toBeInTheDocument();

    // Blank key name triggers inline alert without submitting.
    fireEvent.click(screen.getByRole('button', { name: 'Create API Key' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/Enter a descriptive API key name/i);

    // Create a second key, verify one-time secret input and Copy button.
    const nameInput = screen.getByLabelText('New API key name');
    fireEvent.change(nameInput, { target: { value: 'ci-runner' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create API Key' }));

    await waitFor(() => {
      expect(screen.getByLabelText('Newly created API key')).toBeInTheDocument();
    });
    const secretField = screen.getByLabelText('Newly created API key') as HTMLInputElement;
    expect(secretField.value.startsWith('hrk_mock_')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledWith(secretField.value);
      expect(screen.getByText('API key copied to clipboard.')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByLabelText('Newly created API key')).not.toBeInTheDocument();

    // Revoke ci-runner: Escape cancels and restores focus to the Revoke trigger button.
    const revokeCiBtn = screen.getByRole('button', { name: 'Revoke ci-runner' });
    revokeCiBtn.focus();
    fireEvent.click(revokeCiBtn);

    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText(/Revoke API key\?/i)).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(revokeCiBtn);

    // Confirm revoke -> key transitions to revoked with timestamp.
    fireEvent.click(revokeCiBtn);
    fireEvent.click(screen.getByRole('button', { name: 'Revoke Key' }));

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Revoke ci-runner' })).not.toBeInTheDocument();
      expect(within(table).getByText('revoked')).toBeInTheDocument();
    });

    // Revoking the remaining last active key surfaces the plain-language 409 last_key explanation.
    const revokeLastBtn = screen.getByRole('button', { name: 'Revoke mock-console' });
    fireEvent.click(revokeLastBtn);
    fireEvent.click(screen.getByRole('button', { name: 'Revoke Key' }));

    await waitFor(() => {
      const mainAlerts = within(screen.getByRole('main')).getAllByRole('alert');
      expect(mainAlerts[0]).toHaveTextContent(
        /Cannot revoke your last active API key\. Create another API key first/i,
      );
      expect(screen.getByText('Cannot revoke last active key')).toBeInTheDocument();
    });

    // Skip link exists for keyboard navigation, and Logout resets active section/filters cleanly.
    expect(screen.getByRole('link', { name: 'Skip to main content' })).toHaveAttribute(
      'href',
      '#main-content',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Logout' }));
    await waitFor(() => {
      expect(screen.getByText('HookRelay Console')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Use Mock Demo Key' }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Deliveries' })).toBeInTheDocument();
    });
  });
});
