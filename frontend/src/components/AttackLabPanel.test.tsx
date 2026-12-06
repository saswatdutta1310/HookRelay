import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetMockStore, setMockAllowPrivateTargets } from '../api/mock';
import { AttackLabPanel } from './AttackLabPanel';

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

describe('AttackLabPanel (Task F4)', () => {
  beforeEach(() => {
    resetMockStore();
    setMockAllowPrivateTargets(false);
  });

  afterEach(() => {
    setMockAllowPrivateTargets(false);
    resetMockStore();
  });

  it('renders all 10 required attack presets, shows effective policy, per-IP verdicts, and 422 details', async () => {
    render(<AttackLabPanel onEndpointCreated={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('allow_private_targets: false')).toBeInTheDocument();
    });

    for (const label of REQUIRED_PRESET_LABELS) {
      const btn = screen.getByRole('button', { name: label });
      expect(btn).toBeInTheDocument();
      fireEvent.click(btn);
      await waitFor(() => {
        expect(screen.getByText('Blocked by SSRF policy')).toBeInTheDocument();
      });
      expect(screen.getAllByText('BLOCKED').length).toBeGreaterThanOrEqual(1);
    }

    fireEvent.click(screen.getByRole('button', { name: '169.254.169.254' }));
    await waitFor(() => {
      expect(screen.getByText('169.254.169.254', { selector: 'code' })).toBeInTheDocument();
    });
    expect(screen.getAllByText(/Cloud instance metadata service/).length).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByRole('button', { name: 'Try to register anyway' }));
    await waitFor(() => {
      expect(
        screen.getByText(/POST \/v1\/endpoints → HTTP 422 \(validation_error\)/),
      ).toBeInTheDocument();
    });
    expect(screen.getByText('REJECTED')).toBeInTheDocument();
    expect(screen.getByText(/url:/)).toBeInTheDocument();
  });

  it('shows green ALLOWED verdict for public URLs and reflects allow_private_targets policy', async () => {
    render(<AttackLabPanel onEndpointCreated={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Public HTTPS example' }));
    await waitFor(() => {
      expect(screen.getByText('Allowed by SSRF policy')).toBeInTheDocument();
    });
    expect(screen.getAllByText('ALLOWED').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('public')).toBeInTheDocument();

    setMockAllowPrivateTargets(true);
    fireEvent.click(screen.getByRole('button', { name: '10.0.0.1' }));
    await waitFor(() => {
      expect(screen.getByText('allow_private_targets: true')).toBeInTheDocument();
    });
    expect(screen.getByText('Allowed by SSRF policy')).toBeInTheDocument();

    // Link-local / cloud metadata remains blocked even with allow_private_targets=true
    fireEvent.click(screen.getByRole('button', { name: '169.254.169.254' }));
    await waitFor(() => {
      expect(screen.getByText('Blocked by SSRF policy')).toBeInTheDocument();
    });
  });
});
