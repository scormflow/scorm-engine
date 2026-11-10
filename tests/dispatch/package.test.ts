import AdmZip from 'adm-zip';
import { describe, expect, it, vi } from 'vitest';

import { buildWrapperPackage } from '../../src/dispatch/package.js';

/**
 * Runs the dispatch package's loader page against a fake LMS: a SCORM API on
 * the parent window, a recording fetch and a stand-in iframe.
 */

function boot(opts: { version: string; lms?: boolean; launch?: { status: number; body: object }; search?: string }) {
  const html = new AdmZip(
    buildWrapperPackage({
      dispatchId: 'd_1',
      key: 'dk_secret',
      apiBase: 'https://engine.test/api/v1/',
      title: 'Fire safety',
      version: opts.version,
    }),
  ).readAsText('index.html');
  const script = html.match(/<script>([\s\S]*)<\/script>/)![1]!;

  const lmsCalls: string[][] = [];
  const learner: Record<string, string> = {
    'cmi.core.student_id': 'u-1',
    'cmi.core.student_name': 'Lovelace, Ada',
    'cmi.learner_id': 'u-1',
    'cmi.learner_name': 'Lovelace, Ada',
  };
  const record = (name: string) => (...args: string[]) => {
    lmsCalls.push([name, ...args]);
    return name.endsWith('GetValue') ? learner[args[0]!] ?? '' : 'true';
  };
  const names = opts.version === 'SCORM_1_2'
    ? ['LMSInitialize', 'LMSGetValue', 'LMSSetValue', 'LMSCommit', 'LMSFinish']
    : ['Initialize', 'GetValue', 'SetValue', 'Commit', 'Terminate'];
  const api = Object.fromEntries(names.map((n) => [n, record(n)]));

  const parent: any = opts.lms === false ? {} : { [opts.version === 'SCORM_1_2' ? 'API' : 'API_1484_11']: api };
  parent.parent = parent;
  const listeners: Record<string, (e: any) => void> = {};
  const window: any = {
    parent,
    location: { search: opts.search ?? '' },
    addEventListener: (type: string, fn: (e: any) => void) => (listeners[type] = fn),
  };
  const status: any = { textContent: 'Loading…', parentNode: { removeChild: vi.fn() } };
  const frame: any = { contentWindow: {} };
  const document = {
    getElementById: () => status,
    createElement: () => frame,
    body: { appendChild: vi.fn() },
  };
  const launch = opts.launch ?? { status: 201, body: { playUrl: 'https://engine.test/api/v1/play/att_1?token=t&mirror=1' } };
  const fetch = vi.fn(async () => ({ ok: launch.status < 300, json: async () => launch.body }));

  new Function('window', 'document', 'fetch', script)(window, document, fetch);
  return { lmsCalls, listeners, status, frame, fetch, document };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('dispatch package loader', () => {
  it('launches the LMS learner and replays mirrored commits into the SCORM 1.2 LMS', async () => {
    const { lmsCalls, listeners, frame, fetch, document } = boot({ version: 'SCORM_1_2' });
    await settle();
    expect(fetch).toHaveBeenCalledWith('https://engine.test/api/v1/dispatches/d_1/launch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'dk_secret', learnerId: 'u-1', learnerName: 'Lovelace, Ada' }),
    });
    expect(frame.src).toBe('https://engine.test/api/v1/play/att_1?token=t&mirror=1');
    expect(document.body.appendChild).toHaveBeenCalledWith(frame);
    lmsCalls.length = 0;

    const values = { 'cmi.core.lesson_status': 'passed', 'cmi.core.score.raw': '90' };
    listeners.message!({ source: {}, data: { source: 'scormflow', type: 'commit', values, terminate: true } });
    expect(lmsCalls).toEqual([]);
    listeners.message!({ source: frame.contentWindow, data: { source: 'scormflow', type: 'commit', values, terminate: false } });
    listeners.message!({ source: frame.contentWindow, data: { source: 'scormflow', type: 'commit', values: {}, terminate: true } });
    listeners.pagehide!({});
    expect(lmsCalls).toEqual([
      ['LMSSetValue', 'cmi.core.lesson_status', 'passed'],
      ['LMSSetValue', 'cmi.core.score.raw', '90'],
      ['LMSCommit', ''],
      ['LMSCommit', ''],
      ['LMSFinish', ''],
    ]);
  });

  it('uses the SCORM 2004 API and finishes the LMS session when the page goes away', async () => {
    const { lmsCalls, listeners } = boot({ version: 'SCORM_2004_4' });
    await settle();
    expect(lmsCalls.slice(0, 3)).toEqual([
      ['Initialize', ''],
      ['GetValue', 'cmi.learner_id'],
      ['GetValue', 'cmi.learner_name'],
    ]);
    listeners.pagehide!({});
    expect(lmsCalls.slice(3)).toEqual([
      ['Commit', ''],
      ['Terminate', ''],
    ]);
  });

  it('launches the lesson a topic dispatch SCO names in its parameters', async () => {
    const { fetch } = boot({ version: 'SCORM_1_2', search: '?lesson=les_2' });
    await settle();
    expect(fetch).toHaveBeenCalledWith('https://engine.test/api/v1/dispatches/d_1/launch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'dk_secret', learnerId: 'u-1', learnerName: 'Lovelace, Ada', lessonId: 'les_2' }),
    });
  });

  it('explains what went wrong without an LMS or when the engine refuses the launch', async () => {
    const orphan = boot({ version: 'SCORM_1_2', lms: false });
    expect(orphan.status.textContent).toBe('This course has to be launched from an LMS.');
    expect(orphan.fetch).not.toHaveBeenCalled();

    const refused = boot({
      version: 'SCORM_1_2',
      launch: { status: 403, body: { code: 'dispatch_inactive', message: 'This dispatch is revoked' } },
    });
    await settle();
    expect(refused.status.textContent).toBe('This dispatch is revoked');
    expect(refused.frame.src).toBeUndefined();
  });
});
