import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetMockStore } from '../api/mock';
import { SendEventForm } from './SendEventForm';

describe('SendEventForm', () => {
  beforeEach(() => {
    resetMockStore();
  });

  it('validates JSON payloads, switches samples, and demonstrates Send twice + 409 conflict', async () => {
    const onEventSent = vi.fn();
    render(
      <SendEventForm
        onEventSent={onEventSent}
        onInspectDelivery={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    // Load user.signed_up sample.
    const suggestions = screen.getByLabelText('Event type suggestions');
    fireEvent.click(within(suggestions).getByRole('button', { name: 'user.signed_up' }));
    expect(screen.getByPlaceholderText('order.created')).toHaveValue('user.signed_up');

    // Invalid JSON array blocks sending with clear error.
    const textarea = screen.getByLabelText(/JSON Payload/i);
    fireEvent.change(textarea, { target: { value: '[1, 2, 3]' } });
    expect(screen.getByText(/must be a JSON object/i)).toBeInTheDocument();

    // Restore valid sample and trigger Send twice.
    fireEvent.change(textarea, { target: { value: '{"order_id":"ord_9104"}' } });
    fireEvent.click(screen.getByRole('button', { name: /Send twice/i }));

    await waitFor(() => {
      expect(screen.getByText(/Duplicate request: original returned/i)).toBeInTheDocument();
    });
    expect(onEventSent).toHaveBeenCalledTimes(2);

    // Modify payload with the same auto-generated Idempotency-Key -> 409 idempotency_conflict.
    fireEvent.change(textarea, { target: { value: '{"order_id":"ord_changed"}' } });
    fireEvent.submit(textarea.closest('form')!);

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/409|conflict/i);
    });
  });
});
