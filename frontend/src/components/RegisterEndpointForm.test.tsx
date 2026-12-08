import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import { resetMockStore } from '../api/mock';
import { RegisterEndpointForm } from './RegisterEndpointForm';

describe('RegisterEndpointForm', () => {
  beforeEach(() => {
    resetMockStore();
  });

  it('validates invalid URLs and event types inline and submits valid endpoints', async () => {
    const onCreated = vi.fn();
    const onCancel = vi.fn();
    const createSpy = vi.spyOn(apiClient, 'createEndpoint');

    render(<RegisterEndpointForm onCreated={onCreated} onCancel={onCancel} />);

    const urlInput = screen.getByLabelText(/Destination URL/i);
    expect(document.activeElement).toBe(urlInput);

    // Invalid URL with embedded credentials triggers inline alert without hitting API.
    fireEvent.change(urlInput, { target: { value: 'https://user:pass@example.com/hook' } });
    fireEvent.submit(urlInput.closest('form')!);
    expect(await screen.findAllByRole('alert')).not.toHaveLength(0);
    expect(
      screen.getByText('URL must not contain embedded credentials (user:pass@).'),
    ).toBeInTheDocument();
    expect(createSpy).not.toHaveBeenCalled();

    // Fix URL, add event type via Enter, and submit cleanly.
    fireEvent.change(urlInput, { target: { value: 'https://hooks.example.com/orders' } });
    const eventTypeInput = screen.getByLabelText(/Event Types/i);
    fireEvent.change(eventTypeInput, { target: { value: 'order.created' } });
    fireEvent.keyDown(eventTypeInput, { key: 'Enter' });
    expect(screen.getByText('order.created')).toBeInTheDocument();

    fireEvent.submit(urlInput.closest('form')!);
    await waitFor(() => {
      expect(onCreated).toHaveBeenCalledTimes(1);
    });
    expect(onCreated.mock.calls[0][0].secret).toMatch(/^whsec_/);

    // Escape cancels the form.
    fireEvent.keyDown(urlInput.closest('form')!, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
    createSpy.mockRestore();
  });
});
