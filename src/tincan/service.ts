import { randomUUID } from 'node:crypto';

import type { Prisma } from '@prisma/client';

import type { PrismaClient } from '../db/client.js';
import { parseTincanXml, TincanParseError, type ParsedTincanPackage } from '../parser/tincan.js';
import { extractZipToStorage, readZipEntry, ZipExtractionError } from '../parser/zip.js';
import { tenantKey } from '../storage/scoped.js';
import type { StorageAdapter } from '../storage/types.js';
import { resolveHref } from '../validator/checks.js';

export class TincanError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'TincanError';
  }
}

export interface TincanPackageSource {
  /** A ZIP containing `tincan.xml` at its root. */
  buffer: Buffer;
}

/** Read and parse `tincan.xml` out of an upload without importing it. */
export async function readTincanPackage(source: TincanPackageSource): Promise<ParsedTincanPackage> {
  if (source.buffer.subarray(0, 2).toString('latin1') !== 'PK') {
    throw new TincanError(422, 'invalid_package', 'A Tin Can package must be a ZIP archive');
  }

  let entry: Buffer | null;
  try {
    entry = await readZipEntry(source.buffer, 'tincan.xml');
  } catch (err) {
    if (err instanceof ZipExtractionError) throw new TincanError(422, 'invalid_package', err.message);
    throw err;
  }
  if (!entry) {
    throw new TincanError(422, 'missing_tincan_xml', 'tincan.xml not found at the root of the package');
  }

  try {
    return parseTincanXml(entry.toString('utf8'));
  } catch (err) {
    if (err instanceof TincanParseError) throw new TincanError(422, err.code, err.message);
    throw err;
  }
}

export interface ImportTincanCourseInput extends TincanPackageSource {
  tenantId: string;
  titleOverride?: string | undefined;
}

export async function importTincanCourse(
  input: ImportTincanCourseInput,
  deps: { prisma: PrismaClient; storage: StorageAdapter },
): Promise<string> {
  const pkg = await readTincanPackage(input);
  const launchUrl = pkg.launchActivity.launch!;
  const courseId = randomUUID();
  const storageKey = tenantKey(input.tenantId, 'tincan', courseId);

  try {
    let files: string[];
    try {
      files = (await extractZipToStorage(input.buffer, deps.storage, storageKey)).files.map((f) => f.path);
    } catch (err) {
      if (err instanceof ZipExtractionError) throw new TincanError(422, 'invalid_package', err.message);
      throw err;
    }

    // An absolute launch URL is hosted elsewhere and is not checked.
    const launchFile = resolveHref(launchUrl);
    if (launchFile !== null && !files.includes(launchFile)) {
      throw new TincanError(
        422,
        'missing_launch_file',
        `Launch file '${launchFile}' for activity '${pkg.launchActivity.id}' is not in the package`,
      );
    }

    await deps.prisma.tincanCourse.create({
      data: {
        id: courseId,
        tenantId: input.tenantId,
        title: input.titleOverride?.trim() || pkg.title,
        description: pkg.launchActivity.description,
        storageKey,
        launchActivityId: pkg.launchActivity.id,
        launchUrl,
        activities: pkg.activities as unknown as Prisma.InputJsonValue,
      },
    });
  } catch (err) {
    await deps.storage.delete(storageKey).catch(() => undefined);
    throw err;
  }

  return courseId;
}
