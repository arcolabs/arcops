import { describe, expect, it } from 'bun:test';

import {
  deriveSiteTaskPrefix,
  formatMikaTaskKey,
  formatShortUidTaskKey,
  matchesMikaTaskRefPrefix,
  parseMikaTaskIdFromRef,
  parseMikaTaskRef,
} from './task-key';

describe('task-key helpers', () => {
  it('derives a 3-letter uppercase prefix from site name or domain', () => {
    expect(deriveSiteTaskPrefix('cronpulse', 'cronpulse.example.com')).toBe('CRO');
    expect(deriveSiteTaskPrefix('ClipForge', 'clipforge.io')).toBe('CLI');
    expect(deriveSiteTaskPrefix('ExampleApp', 'partner.example.com')).toBe('EXA');
    expect(deriveSiteTaskPrefix(null, 'exampleco.example.com')).toBe('EXA');
    expect(deriveSiteTaskPrefix(null, null)).toBe('OPS');
  });

  it('formats sequential task keys and strips gwc_/oop_ prefixes from UIDs', () => {
    expect(formatMikaTaskKey(42, 'cronpulse', 'cronpulse.example.com')).toBe('CRO-42');
    expect(formatMikaTaskKey(45, 'ClipForge', 'clipforge.io')).toBe('CLI-45');
    expect(formatMikaTaskKey(7, null, null)).toBe('OPS-7');
    expect(formatShortUidTaskKey('gwc_8f9a1b2c', 'ClipForge', 'clipforge.io')).toBe('CLI-8F9A');
    expect(formatShortUidTaskKey('oop_3c4d5e6f', 'cronpulse', 'cronpulse.example.com')).toBe(
      'CRO-3C4D',
    );
  });

  it('parses numeric task IDs and validates prefixes against the task site', () => {
    const inkRef = parseMikaTaskRef('CRO-42');
    expect(inkRef).toEqual({ prefix: 'CRO', id: 42 });
    expect(matchesMikaTaskRefPrefix(inkRef!, 'cronpulse', 'cronpulse.example.com')).toBe(true);
    expect(matchesMikaTaskRefPrefix(inkRef!, 'ClipForge', 'clipforge.io')).toBe(false);

    const hashRef = parseMikaTaskRef('#108');
    expect(hashRef).toEqual({ prefix: null, id: 108 });
    expect(matchesMikaTaskRefPrefix(hashRef!, 'ClipForge', 'clipforge.io')).toBe(true);

    expect(parseMikaTaskIdFromRef('cli-45')).toBe(45);
    expect(parseMikaTaskIdFromRef('OPS-7')).toBe(7);
    expect(parseMikaTaskIdFromRef('108')).toBe(108);
    expect(parseMikaTaskIdFromRef('mtask_828d33596d1b44eb')).toBeNull();
    expect(parseMikaTaskIdFromRef('')).toBeNull();
  });
});
