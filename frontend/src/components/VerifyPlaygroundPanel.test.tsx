import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { VerifyPlaygroundPanel } from './VerifyPlaygroundPanel';

describe('VerifyPlaygroundPanel (Task F3)', () => {
  it('loads a valid Web Crypto signed example, verifies multi-sig headers, and reports all failure reasons', async () => {
    render(<VerifyPlaygroundPanel />);

    await waitFor(() => {
      expect(screen.getByText('Verified')).toBeInTheDocument();
    });

    // Multi-signature rotation header verifies and shows matched count
    fireEvent.click(screen.getByRole('button', { name: 'Test multi-sig (rotation)' }));
    await waitFor(() => {
      expect(screen.getByText('2 signatures · #2 matched')).toBeInTheDocument();
    });

    // Mutate whitespace -> body altered (whitespace/encoding)
    fireEvent.click(screen.getByRole('button', { name: 'Mutate whitespace (format JSON)' }));
    await waitFor(() => {
      expect(screen.getByText('body altered (whitespace/encoding)')).toBeInTheDocument();
    });

    // Load example restores verified state
    fireEvent.click(screen.getByRole('button', { name: 'Load example' }));
    await waitFor(() => {
      expect(screen.getByText('Verified')).toBeInTheDocument();
    });

    // Expire timestamp -> timestamp outside tolerance
    fireEvent.click(screen.getByRole('button', { name: 'Expire timestamp (-10m)' }));
    await waitFor(() => {
      expect(screen.getByText('timestamp outside tolerance')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Load example' }));
    await waitFor(() => {
      expect(screen.getByText('Verified')).toBeInTheDocument();
    });

    // Wrong secret -> wrong secret
    fireEvent.click(screen.getByRole('button', { name: 'Test wrong secret' }));
    await waitFor(() => {
      expect(screen.getByText('wrong secret')).toBeInTheDocument();
    });

    // Bad secret encoding -> bad secret encoding
    fireEvent.click(screen.getByRole('button', { name: 'Test bad secret encoding' }));
    await waitFor(() => {
      expect(screen.getByText('bad secret encoding')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Load example' }));
    await waitFor(() => {
      expect(screen.getByText('Verified')).toBeInTheDocument();
    });

    // Malformed header -> malformed header
    fireEvent.click(screen.getByRole('button', { name: 'Test malformed header' }));
    await waitFor(() => {
      expect(screen.getByText('malformed header')).toBeInTheDocument();
    });
  });
});
