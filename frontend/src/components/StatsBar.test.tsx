import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { StatsBar } from './StatsBar';

describe('StatsBar', () => {
  it('renders loading placeholders before initial stats arrive', () => {
    render(<StatsBar stats={null} loading={true} />);
    expect(screen.getByRole('region', { name: 'Queue statistics' })).toBeInTheDocument();
    expect(screen.getAllByText('…')).toHaveLength(7);
  });

  it('renders all six delivery states plus oldest pending age and handles state clicks', () => {
    const onSelectState = vi.fn();
    render(
      <StatsBar
        loading={false}
        onSelectState={onSelectState}
        stats={{
          deliveries: {
            pending: 4,
            delivering: 2,
            retrying: 3,
            succeeded: 1200,
            dead: 5,
            blocked: 1,
          },
          oldest_pending_age_secs: 75,
        }}
      />,
    );

    expect(screen.getByText('Pending')).toBeInTheDocument();
    expect(screen.getByText('1,200')).toBeInTheDocument();
    expect(screen.getByText('Blocked')).toBeInTheDocument();
    expect(screen.getByText('1m 15s')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Blocked/i }));
    expect(onSelectState).toHaveBeenCalledWith('blocked');

    fireEvent.click(screen.getByRole('button', { name: /Dead/i }));
    expect(onSelectState).toHaveBeenCalledWith('dead');
  });
});
