/**
 * Minimal Parquet writer for export parts: one row group, one uncompressed
 * PLAIN data page per column, every column OPTIONAL. Strings are UTF8 byte
 * arrays, integers INT64, numbers DOUBLE and timestamps INT64 UTC millis —
 * enough for BigQuery, Snowflake, Redshift Spectrum and DuckDB to load the
 * file with its schema, without pulling an Arrow implementation into the
 * engine. Field ids and enum values follow parquet.thrift.
 */
import type { ExportColumn, ExportColumnType, ExportRow } from './service.js';

const MAGIC = Buffer.from('PAR1');

const PHYSICAL_TYPE: Record<ExportColumnType, number> = { string: 6, integer: 2, number: 5, timestamp: 2 };
const OPTIONAL = 1;
const ENCODING_PLAIN = 0;
const ENCODING_RLE = 3;
const CONVERTED_UTF8 = 0;
const CONVERTED_TIMESTAMP_MILLIS = 9;

// Thrift compact protocol type ids.
const T_BOOL_TRUE = 1;
const T_BOOL_FALSE = 2;
const T_I32 = 5;
const T_I64 = 6;
const T_BINARY = 8;
const T_LIST = 9;
const T_STRUCT = 12;

class CompactWriter {
  readonly bytes: number[] = [];
  private readonly lastField: number[] = [0];

  i32(id: number, value: number): void {
    this.field(id, T_I32);
    varint(this.bytes,zigzag(value));
  }

  i64(id: number, value: number): void {
    this.field(id, T_I64);
    varint(this.bytes,zigzag(value));
  }

  string(id: number, value: string): void {
    this.field(id, T_BINARY);
    this.binary(value);
  }

  struct(id: number, write: () => void): void {
    this.field(id, T_STRUCT);
    this.nested(write);
  }

  structList<T>(id: number, items: T[], write: (item: T) => void): void {
    this.listHeader(id, items.length, T_STRUCT);
    for (const item of items) this.nested(() => write(item));
  }

  i32List(id: number, values: number[]): void {
    this.listHeader(id, values.length, T_I32);
    for (const value of values) varint(this.bytes,zigzag(value));
  }

  stringList(id: number, values: string[]): void {
    this.listHeader(id, values.length, T_BINARY);
    for (const value of values) this.binary(value);
  }

  /** An empty struct, as used by the LogicalType union members. */
  empty(id: number): void {
    this.struct(id, () => {});
  }

  bool(id: number, value: boolean): void {
    this.field(id, value ? T_BOOL_TRUE : T_BOOL_FALSE);
  }

  end(): Buffer {
    this.bytes.push(0);
    return Buffer.from(this.bytes);
  }

  private nested(write: () => void): void {
    this.lastField.push(0);
    write();
    this.bytes.push(0);
    this.lastField.pop();
  }

  private field(id: number, type: number): void {
    const delta = id - this.lastField[this.lastField.length - 1]!;
    if (delta > 0 && delta <= 15) {
      this.bytes.push((delta << 4) | type);
    } else {
      this.bytes.push(type);
      varint(this.bytes,zigzag(id));
    }
    this.lastField[this.lastField.length - 1] = id;
  }

  private listHeader(id: number, size: number, elementType: number): void {
    this.field(id, T_LIST);
    if (size < 15) {
      this.bytes.push((size << 4) | elementType);
    } else {
      this.bytes.push(0xf0 | elementType);
      varint(this.bytes,size);
    }
  }

  private binary(value: string): void {
    const buf = Buffer.from(value);
    varint(this.bytes,buf.length);
    for (const b of buf) this.bytes.push(b);
  }

}

function varint(bytes: number[], value: number): void {
  let n = value;
  while (n >= 0x80) {
    bytes.push((n % 0x80) | 0x80);
    n = Math.floor(n / 0x80);
  }
  bytes.push(n);
}

// Sizes and offsets only — always well inside Number.MAX_SAFE_INTEGER.
function zigzag(n: number): number {
  return n >= 0 ? n * 2 : -n * 2 - 1;
}

/** Definition levels (0 = null, 1 = set) as RLE runs of the bit-width-1 hybrid encoding. */
function definitionLevels(levels: number[]): Buffer {
  const bytes: number[] = [];
  let i = 0;
  while (i < levels.length) {
    let run = 1;
    while (i + run < levels.length && levels[i + run] === levels[i]) run++;
    varint(bytes, run * 2);
    bytes.push(levels[i]!);
    i += run;
  }
  const body = Buffer.from(bytes);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(body.length);
  return Buffer.concat([length, body]);
}

function plainValues(type: ExportColumnType, values: (string | number)[]): Buffer {
  if (type === 'string') {
    return Buffer.concat(
      values.map((v) => {
        const s = Buffer.from(String(v));
        const len = Buffer.alloc(4);
        len.writeUInt32LE(s.length);
        return Buffer.concat([len, s]);
      }),
    );
  }
  const buf = Buffer.alloc(values.length * 8);
  values.forEach((v, i) => {
    if (type === 'number') buf.writeDoubleLE(Number(v), i * 8);
    else if (type === 'integer') buf.writeBigInt64LE(BigInt(v), i * 8);
    else buf.writeBigInt64LE(BigInt(Date.parse(String(v))), i * 8);
  });
  return buf;
}

function dataPage(column: ExportColumn, rows: ExportRow[]): Buffer {
  const present = rows.map((r) => r[column.name]).filter((v): v is string | number => v != null);
  const body = Buffer.concat([
    definitionLevels(rows.map((r) => (r[column.name] == null ? 0 : 1))),
    plainValues(column.type, present),
  ]);

  const header = new CompactWriter();
  header.i32(1, 0); // DATA_PAGE
  header.i32(2, body.length);
  header.i32(3, body.length);
  header.struct(5, () => {
    header.i32(1, rows.length);
    header.i32(2, ENCODING_PLAIN);
    header.i32(3, ENCODING_RLE);
    header.i32(4, ENCODING_RLE);
  });
  return Buffer.concat([header.end(), body]);
}

/** A complete Parquet file holding `rows` with the dataset's column schema. */
export function toParquet(columns: ExportColumn[], rows: ExportRow[]): Buffer {
  const pages = columns.map((c) => dataPage(c, rows));
  const offsets: number[] = [];
  let offset = MAGIC.length;
  for (const page of pages) {
    offsets.push(offset);
    offset += page.length;
  }

  const meta = new CompactWriter();
  meta.i32(1, 1);
  meta.structList(2, [null, ...columns], (c) => {
    if (c === null) {
      meta.string(4, 'schema');
      meta.i32(5, columns.length);
      return;
    }
    meta.i32(1, PHYSICAL_TYPE[c.type]);
    meta.i32(3, OPTIONAL);
    meta.string(4, c.name);
    if (c.type === 'string') {
      meta.i32(6, CONVERTED_UTF8);
      meta.struct(10, () => meta.empty(1));
    } else if (c.type === 'timestamp') {
      meta.i32(6, CONVERTED_TIMESTAMP_MILLIS);
      meta.struct(10, () =>
        meta.struct(8, () => {
          meta.bool(1, true);
          meta.struct(2, () => meta.empty(1));
        }),
      );
    }
  });
  meta.i64(3, rows.length);
  meta.structList(4, [null], () => {
    meta.structList(1, columns, (c) => {
      const i = columns.indexOf(c);
      meta.i64(2, offsets[i]!);
      meta.struct(3, () => {
        meta.i32(1, PHYSICAL_TYPE[c.type]);
        meta.i32List(2, [ENCODING_PLAIN, ENCODING_RLE]);
        meta.stringList(3, [c.name]);
        meta.i32(4, 0); // UNCOMPRESSED
        meta.i64(5, rows.length);
        meta.i64(6, pages[i]!.length);
        meta.i64(7, pages[i]!.length);
        meta.i64(9, offsets[i]!);
      });
    });
    meta.i64(2, offset - MAGIC.length);
    meta.i64(3, rows.length);
  });
  const footer = meta.end();

  const footerLength = Buffer.alloc(4);
  footerLength.writeUInt32LE(footer.length);
  return Buffer.concat([MAGIC, ...pages, footer, footerLength, MAGIC]);
}
