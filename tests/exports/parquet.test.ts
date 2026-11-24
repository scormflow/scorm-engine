import { describe, expect, it } from 'vitest';

import { toParquet } from '../../src/exports/parquet.js';
import { EXPORT_COLUMNS, type ExportColumn } from '../../src/exports/service.js';

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const i64 = (n: number) => {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(BigInt(n));
  return b;
};

describe('toParquet', () => {
  it('frames the column pages and footer between PAR1 markers', () => {
    const file = toParquet(EXPORT_COLUMNS.attempts, [{ id: 'a1', courseId: 'c1', status: 'COMPLETED' }]);

    expect(file.subarray(0, 4).toString()).toBe('PAR1');
    expect(file.subarray(-4).toString()).toBe('PAR1');
    const footerLength = file.readUInt32LE(file.length - 8);
    const footer = file.subarray(file.length - 8 - footerLength, file.length - 8);
    expect(footer.at(-1)).toBe(0);
    for (const c of EXPORT_COLUMNS.attempts) expect(footer.includes(Buffer.from(c.name))).toBe(true);
  });

  it('stores nulls as definition levels and only the present values', () => {
    const columns: ExportColumn[] = [{ name: 'id', type: 'string' }];
    const file = toParquet(columns, [{ id: 'a1' }, { id: null }, { id: 'é' }]);

    // Three RLE runs of one level each (set, null, set), then length-prefixed UTF-8.
    const levels = Buffer.from([0x02, 0x01, 0x02, 0x00, 0x02, 0x01]);
    const body = Buffer.concat([u32(levels.length), levels, u32(2), Buffer.from('a1'), u32(2), Buffer.from('é')]);
    expect(file.includes(body)).toBe(true);
  });

  it('writes integers and timestamps as int64 (UTC millis) and numbers as doubles', () => {
    const columns: ExportColumn[] = [
      { name: 'seconds', type: 'integer' },
      { name: 'score', type: 'number' },
      { name: 'at', type: 'timestamp' },
    ];
    const file = toParquet(columns, [{ seconds: -90, score: 0.5, at: '2026-11-24T00:00:00.123Z' }]);

    const double = Buffer.alloc(8);
    double.writeDoubleLE(0.5);
    expect(file.includes(i64(-90))).toBe(true);
    expect(file.includes(double)).toBe(true);
    expect(file.includes(i64(Date.parse('2026-11-24T00:00:00.123Z')))).toBe(true);
  });

  it('writes a valid empty file when there are no rows', () => {
    const file = toParquet(EXPORT_COLUMNS.certificates, []);

    expect(file.subarray(0, 4).toString()).toBe('PAR1');
    expect(file.readUInt32LE(file.length - 8)).toBeLessThan(file.length);
  });
});
