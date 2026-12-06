import { describe, it, expect } from 'vitest';
import { shortName } from '../../services/scheduleUsageSync.js';

describe('schedule usage — names sent to fs-cc', () => {
  it('keeps names up to 128 characters as they are', () => {
    expect(shortName('Main IVR')).toBe('Main IVR');
    expect(shortName('x'.repeat(128))).toHaveLength(128);
  });
  it('cuts longer names to 128 characters (fs-cc rejects the whole list otherwise)', () => {
    expect(shortName('y'.repeat(300))).toBe('y'.repeat(128));
  });
  it('turns a missing name into an empty string', () => {
    expect(shortName(null)).toBe('');
    expect(shortName(undefined)).toBe('');
  });
});
