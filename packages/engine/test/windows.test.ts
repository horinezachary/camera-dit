import { describe, expect, it } from 'vitest';
import { parseWindowsVolumes, safeSegment } from '../src/index.js';

describe('Windows', () => {
  it("reads PowerShell's volume list, one volume or several, leaving out the system drive", () => {
    const one = JSON.stringify({ DriveLetter: 'E', FileSystemLabel: 'SHOGUN', FileSystem: 'exFAT', Size: 1e12, SizeRemaining: 4e11, UniqueId: '\\\\?\\Volume{abc}\\' });
    expect(parseWindowsVolumes(one)).toEqual([{ id: '\\\\?\\Volume{abc}\\', name: 'SHOGUN', mountPoint: 'E:\\', fileSystem: 'exFAT', totalBytes: 1e12, freeBytes: 4e11 }]);
    const many = JSON.stringify([
      { DriveLetter: 'C', FileSystemLabel: 'Windows', FileSystem: 'NTFS', Size: 5e11, SizeRemaining: 1e11, UniqueId: 'sys' },
      { DriveLetter: 'F', FileSystemLabel: '', FileSystem: 'HFS', Size: 2e12, SizeRemaining: 1e12, UniqueId: null }
    ]);
    expect(parseWindowsVolumes(many, 'C:')).toEqual([{ id: 'F:2000000000000', name: 'Drive F', mountPoint: 'F:\\', fileSystem: 'HFS', totalBytes: 2e12, freeBytes: 1e12 }]);
    expect(parseWindowsVolumes('')).toEqual([]);
  });

  it("keeps names Windows refuses out of folders and files", () => {
    expect(safeSegment('CON')).toBe('_CON');
    expect(safeSegment('aux.mov')).toBe('_aux.mov');
    expect(safeSegment('Console')).toBe('Console');
    expect(safeSegment('Day 1: Keynote?')).toBe('Day 1- Keynote-');
    expect(safeSegment('trailing. ')).toBe('trailing');
  });
});
