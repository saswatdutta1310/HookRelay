import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AttackLabPanel } from './AttackLabPanel';
import { resetMockStore } from '../api/mock';

const REQUIRED_PRESET_LABELS = [
  'localhost',
  '127.0.0.1',
  '169.254.169.254',
  'http://2130706433',
  '[::1]',
  '[::ffff:127.0.0.1]',
  '10.0.0.1',
  '100.64.0.1',
  'user:pass@host',
  'port 22',
];

describe('AttackLabPanel SSRF presets', () => {
  it('renders all 10 required attack presets and blocks them via dry-run and registration', async () => {
    resetMockStore();
    render(<AttackLabPanel onEndpointCreated={vi.fn()} />);

    for (const label of REQUIRED_PRESET_LABELS) {
      expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
    }

    fireEvent.click(screen.getByRole('button', { name: '169.254.169.254' }));
    await waitFor(() => {
      expect(screen.getByText('Blocked by SSRF policy')).toBeInTheDocument();
    });
    expect(screen.getByText('169.254.169.254', { selector: 'code' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Try to register anyway' }));
    await waitFor(() => {
      expect(
        screen.getByText(/POST \/v1\/endpoints → HTTP 422 \(validation_error\)/),
      ).toBeInTheDocument();
    });
  });
});
