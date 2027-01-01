import { describe, it, expect, vi } from 'vitest';

// W0 PR-A: the service PIN rule shared by the ENS and ERS forms (the backend applies the same rule).
vi.mock('../components/ui/Toast.jsx', () => ({ notify: vi.fn() }));
vi.mock('../store/authStore.js', () => ({ useAuthStore: () => false }));
const { pinError } = await import('../components/ui/PinField.jsx');

describe('pinError', () => {
  it('blank means keep the current PIN (or no PIN)', () => {
    expect(pinError('')).toBe('');
    expect(pinError(undefined)).toBe('');
  });
  it('accepts 4 to 12 digits', () => {
    for (const ok of ['1234', '000000', '123456789012']) expect(pinError(ok)).toBe('');
  });
  it('refuses letters, spaces, too short and too long', () => {
    for (const bad of ['ab12', '12 34', '123', '1234567890123', '12#4']) expect(pinError(bad)).toMatch(/4 to 12 digits/);
  });
});
