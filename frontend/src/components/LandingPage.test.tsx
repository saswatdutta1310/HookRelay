import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LandingPage } from './LandingPage';

describe('LandingPage', () => {
  it('renders hero, switches In Practice tabs, toggles FAQs, and opens Console', () => {
    const onOpenConsole = vi.fn();
    render(<LandingPage onOpenConsole={onOpenConsole} />);

    expect(screen.getByRole('heading', { name: /Your webhooks,/i })).toBeInTheDocument();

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

    // Click Open Console CTA
    const openButtons = screen.getAllByRole('button', { name: /Open Console/i });
    fireEvent.click(openButtons[0]);
    expect(onOpenConsole).toHaveBeenCalledTimes(1);
  });
});
