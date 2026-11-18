import AdmZip from 'adm-zip';
import { describe, expect, it, vi } from 'vitest';

import { buildWrapperPackage, type WrapperContent } from '../../src/dispatch/package.js';

/**
 * Runs the dispatch package's loader page against a fake LMS: a SCORM API on
 * the parent window, a recording fetch and stand-in iframe and script elements.
 */

function boot(opts: {
  version: string;
  lms?: boolean;
  launch?: { status: number; body: object };
  search?: string;
  content?: WrapperContent;
}) {
  const html = new AdmZip(
    buildWrapperPackage({
      dispatchId: 'd_1',
      key: 'dk_secret',
      apiBase: 'https://engine.test/api/v1/',
      title: 'Fire safety',
      version: opts.version,
      content: opts.content,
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
  const runtime: any = {};
  const document = {
    getElementById: () => status,
    createElement: (tag: string) => (tag === 'script' ? runtime : frame),
    head: { appendChild: vi.fn() },
    body: { appendChild: vi.fn() },
  };
  const launch = opts.launch ?? { status: 201, body: { playUrl: 'https://engine.test/api/v1/play/att_1?token=t&mirror=1' } };
  const fetch = vi.fn(async () => ({ ok: launch.status < 300, json: async () => launch.body }));

  new Function('window', 'document', 'fetch', script)(window, document, fetch);
  return { lmsCalls, listeners, status, frame, runtime, fetch, document, window };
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

  it('runs embedded content on the runtime bridge and passes what it accepts on to the LMS', async () => {
    const { lmsCalls, listeners, frame, runtime, document, window } = boot({
      version: 'SCORM_2004_4',
      search: '?lesson=les_2',
      content: { files: [], launch: { les_1: 'content/c_1/index.html', les_2: 'content/c_2/start.html' } },
      launch: { status: 201, body: { attemptId: 'att 1', token: 't/1' } },
    });
    await settle();
    expect(runtime.src).toBe('https://engine.test/api/v1/runtime.js?attemptId=att%201&token=t%2F1');
    expect(document.head.appendChild).toHaveBeenCalledWith(runtime);
    expect(frame.src).toBeUndefined();

    const bridgeCalls: string[][] = [];
    const bridge = (name: string) => (...args: string[]) => {
      bridgeCalls.push([name, ...args]);
      return args[0] === 'cmi.bogus' ? 'false' : 'true';
    };
    window.API_1484_11 = { SetValue: bridge('SetValue'), Commit: bridge('Commit'), Terminate: bridge('Terminate') };
    runtime.onload();
    expect(frame.src).toBe('content/c_2/start.html');
    expect(document.body.appendChild).toHaveBeenCalledWith(frame);
    lmsCalls.length = 0;

    const api = window.API_1484_11;
    expect(api.SetValue('cmi.completion_status', 'completed')).toBe('true');
    expect(api.SetValue('cmi.bogus', 'x')).toBe('false');
    expect(api.Commit('')).toBe('true');
    expect(api.Terminate('')).toBe('true');
    listeners.pagehide!({});
    expect(bridgeCalls).toEqual([
      ['SetValue', 'cmi.completion_status', 'completed'],
      ['SetValue', 'cmi.bogus', 'x'],
      ['Commit', ''],
      ['Terminate', ''],
    ]);
    expect(lmsCalls).toEqual([
      ['SetValue', 'cmi.completion_status', 'completed'],
      ['Commit', ''],
      ['Commit', ''],
      ['Terminate', ''],
    ]);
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

    const offline = boot({
      version: 'SCORM_1_2',
      content: { files: [], launch: { les_1: 'content/c_1/index.html' } },
      launch: { status: 201, body: { attemptId: 'att_1', token: 't' } },
    });
    await settle();
    offline.runtime.onerror();
    expect(offline.status.textContent).toBe('The course runtime could not be loaded.');
    expect(offline.frame.src).toBeUndefined();
  });
});
