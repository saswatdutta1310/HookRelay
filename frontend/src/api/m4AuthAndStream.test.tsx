import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { clearStoredApiKey } from './authStorage';
import { apiClient, createFetchEventSource } from './client';
import { resetMockStore } from './mock';

describe('M4 auth, session storage, API keys panel, and fetch SSE streaming', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    resetMockStore();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.sessionStorage.clear();
    resetMockStore();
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
          headers: { 'content-type': 'text/event-stream' },
        }),
      );
    });
    vi.stubGlobal('fetch', mockFetch);

    const onOpen = vi.fn();
    const onResync = vi.fn();
    const onError = vi.fn();
    const source = createFetchEventSource('/v1/stream', 'hrk_test1234_secret');
    source.onopen = onOpen;
    source.onerror = onError;
    source.addEventListener('resync', onResync);

    await waitFor(() => {
      expect(onOpen).toHaveBeenCalledTimes(1);
      expect(onResync).toHaveBeenCalledTimes(1);
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    source.close();
  });

  it('triggers onUnauthorized when fetch SSE receives 401', async () => {
    const mockFetch = vi.fn().mockResolvedValue(new Response('', { status: 401 }));
    vi.stubGlobal('fetch', mockFetch);

    const onUnauthorized = vi.fn();
    const source = createFetchEventSource('/v1/stream', 'hrk_revoked_secret', {
      onUnauthorized,
    });

    await waitFor(() => {
      expect(onUnauthorized).toHaveBeenCalledTimes(1);
    });
    source.close();
  });

  it('supports Logout -> Login -> API Keys create & last-key protection in Console', async () => {
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('default (mock)')).toBeInTheDocument();
    });

    // Logout moves back to the login screen cleanly.
    fireEvent.click(screen.getByRole('button', { name: 'Logout' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Sign in with API Key' })).toBeInTheDocument();
    });

    // Use the mock demo button to re-authenticate.
    fireEvent.click(screen.getByRole('button', { name: 'Use Mock Demo Key' }));
    await waitFor(() => {
      expect(screen.getByText('default (mock)')).toBeInTheDocument();
    });

    // Navigate to API Keys panel and create a second key.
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

    // Direct API contract checks in mock mode: list, create, revoke, and 409 last_key.
    const keysAfterCreate = await apiClient.listApiKeys();
    expect(keysAfterCreate.data.length).toBe(2);
    const createdItem = keysAfterCreate.data.find((k) => k.name === 'deploy-key');
    expect(createdItem).toBeTruthy();

    await apiClient.revokeApiKey(createdItem!.id);
    const remaining = (await apiClient.listApiKeys()).data.filter((k) => k.revoked_at === null);
    expect(remaining.length).toBe(1);

    await expect(apiClient.revokeApiKey(remaining[0].id)).rejects.toMatchObject({
      status: 409,
      code: 'last_key',
    });

    clearStoredApiKey(true);
  });
});
