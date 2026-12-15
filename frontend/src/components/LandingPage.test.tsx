import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LandingPage } from './LandingPage';

describe('LandingPage', () => {
  it('renders hero, simulates events, switches routes/tabs/rows, toggles FAQs, and opens Console', () => {
    const onOpenConsole = vi.fn();
    render(<LandingPage onOpenConsole={onOpenConsole} />);

    expect(screen.getByRole('heading', { name: /Your webhooks,/i })).toBeInTheDocument();

    // Simulate live event in Hero Gateway card
    const simButton = screen.getByRole('button', { name: /Simulate event/i });
    fireEvent.click(simButton);
    expect(screen.getByText(/sim\.event\.1/)).toBeInTheDocument();

    // Switch architecture route in [ 02 ] HOW IT WORKS
    const orderBtn = screen.getByRole('button', { name: /Order Service/i });
    fireEvent.click(orderBtn);
    expect(screen.getByText(/Idempotent-Replayed: true/)).toBeInTheDocument();

    // Switch tab in [ 03 ] IN PRACTICE
    const ssrfTab = screen.getByRole('tab', { name: 'SSRF Attack Lab' });
    fireEvent.click(ssrfTab);
    expect(ssrfTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText(/cloud_metadata/)).toBeInTheDocument();

    // Toggle FAQ item
    const faqButton = screen.getByRole('button', {
      name: /How does HookRelay prevent SSRF/i,
    });
    expect(faqButton).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(faqButton);
    expect(faqButton).toHaveAttribute('aria-expanded', 'true');

    // Open Docs drawer and switch tab
    const docsButton = screen.getByRole('button', { name: /^Docs$/i });
    fireEvent.click(docsButton);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /REST API \(curl\)/i }));
    expect(screen.getByText(/Idempotency-Key: order-101/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Close documentation/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Click Open Console CTA
    const openButtons = screen.getAllByRole('button', { name: /Open Console/i });
    fireEvent.click(openButtons[0]);
    expect(onOpenConsole).toHaveBeenCalledTimes(1);
  });
});
