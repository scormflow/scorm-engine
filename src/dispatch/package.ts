/**
 * The thin SCORM package a dispatch downloads as.
 *
 * It holds a manifest and a loader page, never the course content: a lesson
 * dispatch is one SCO, a topic or chapter dispatch one SCO per lesson, grouped
 * by chapter.
 * Launched inside a third-party LMS, the loader reads the learner from that
 * LMS's SCORM API, starts an attempt through `POST /dispatches/:id/launch`
 * and frames the engine's `/play` page. The player mirrors every commit back
 * to the loader, which replays it into the LMS so it sees the same status and
 * score the engine recorded.
 *
 * With embedded content the package also carries each lesson's course files.
 * The loader then frames them from the package itself and serves their SCORM
 * API with the engine's `runtime.js` bridge, passing every SetValue, Commit and
 * Terminate on to the LMS as well.
 */

export interface WrapperOptions {
  dispatchId: string;
  key: string;
  /** Engine API base the loader calls, e.g. `https://engine.example.com/api/v1`. */
  apiBase: string;
  title: string;
  /** Runtime spec version of the lesson's course, e.g. `SCORM_1_2`. */
  version: string;
  /** Set for a topic or chapter dispatch, whose SCOs launch the loader with `?lesson=<id>`. */
  chapters?: WrapperChapter[] | undefined;
  content?: WrapperContent | undefined;
}

export interface WrapperChapter {
  title: string;
  lessons: Array<{ id: string; title: string }>;
}

export interface WrapperContent {
  files: ZipFile[];
  /** Package path each lesson launches, by lesson id. */
  launch: Record<string, string>;
}

export function buildWrapperPackage(opts: WrapperOptions): Buffer {
  return storeZip([
    { path: 'imsmanifest.xml', data: Buffer.from(renderManifest(opts), 'utf8') },
    { path: 'index.html', data: Buffer.from(renderLoader(opts), 'utf8') },
    ...(opts.content?.files ?? []),
  ]);
}

function renderManifest(opts: WrapperOptions): string {
  const title = escapeXml(opts.title);
  const id = `scormflow-dispatch-${escapeXml(opts.dispatchId)}`;
  const items = opts.chapters
    ? opts.chapters
        .map(
          (chapter, c) => `      <item identifier="chapter-${c + 1}">
        <title>${escapeXml(chapter.title)}</title>
${chapter.lessons
  .map(
    (lesson, l) => `        <item identifier="lesson-${c + 1}-${l + 1}" identifierref="res" parameters="?lesson=${encodeURIComponent(lesson.id)}">
          <title>${escapeXml(lesson.title)}</title>
        </item>`,
  )
  .join('\n')}
      </item>`,
        )
        .join('\n')
    : `      <item identifier="item" identifierref="res">
        <title>${title}</title>
      </item>`;
  const organizations = `  <organizations default="org">
    <organization identifier="org">
      <title>${title}</title>
${items}
    </organization>
  </organizations>`;
  const files = ['index.html', ...(opts.content?.files.map((f) => f.path) ?? [])]
    .map((path) => `      <file href="${escapeXml(path)}"/>`)
    .join('\n');

  if (opts.version === 'SCORM_1_2') {
    return `<?xml version="1.0" encoding="UTF-8"?>
<manifest identifier="${id}" version="1"
  xmlns="http://www.imsproject.org/xsd/imscp_rootv1p1p2"
  xmlns:adlcp="http://www.adlnet.org/xsd/adlcp_rootv1p2">
  <metadata>
    <schema>ADL SCORM</schema>
    <schemaversion>1.2</schemaversion>
  </metadata>
${organizations}
  <resources>
    <resource identifier="res" type="webcontent" adlcp:scormtype="sco" href="index.html">
${files}
    </resource>
  </resources>
</manifest>
`;
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<manifest identifier="${id}" version="1"
  xmlns="http://www.imsglobal.org/xsd/imscp_v1p1"
  xmlns:adlcp="http://www.adlnet.org/xsd/adlcp_v1p3">
  <metadata>
    <schema>ADL SCORM</schema>
    <schemaversion>2004 4th Edition</schemaversion>
  </metadata>
${organizations}
  <resources>
    <resource identifier="res" type="webcontent" adlcp:scormType="sco" href="index.html">
${files}
    </resource>
  </resources>
</manifest>
`;
}

function renderLoader(opts: WrapperOptions): string {
  const config = JSON.stringify({
    dispatchId: opts.dispatchId,
    key: opts.key,
    apiBase: opts.apiBase.replace(/\/+$/, ''),
    title: opts.title,
    version: opts.version,
    content: opts.content?.launch,
  }).replace(/</g, '\\u003c');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeXml(opts.title)}</title>
<style>
  html, body { margin: 0; height: 100%; }
  iframe { border: 0; width: 100%; height: 100%; display: block; }
  #status { font: 14px system-ui, sans-serif; padding: 1em; }
</style>
</head>
<body>
<p id="status">Loading…</p>
<script>
(function () {
  "use strict";
  var cfg = ${config};
  var is2004 = cfg.version !== "SCORM_1_2";
  var status = document.getElementById("status");
  var call = is2004
    ? { init: "Initialize", get: "GetValue", set: "SetValue", commit: "Commit", finish: "Terminate" }
    : { init: "LMSInitialize", get: "LMSGetValue", set: "LMSSetValue", commit: "LMSCommit", finish: "LMSFinish" };

  function findApi(win) {
    var name = is2004 ? "API_1484_11" : "API";
    for (var i = 0; win && i < 10; i++) {
      try { if (win[name]) return win[name]; } catch (err) {} // cross-origin frame
      if (!win.parent || win.parent === win) break;
      win = win.parent;
    }
    return null;
  }

  var lms = findApi(window) || (window.opener ? findApi(window.opener) : null);
  if (!lms) { status.textContent = "This course has to be launched from an LMS."; return; }
  lms[call.init]("");

  var finished = false;
  function finish() {
    if (finished) return;
    finished = true;
    lms[call.commit]("");
    lms[call.finish]("");
  }
  window.addEventListener("pagehide", finish);

  var learnerId = lms[call.get](is2004 ? "cmi.learner_id" : "cmi.core.student_id");
  var learnerName = lms[call.get](is2004 ? "cmi.learner_name" : "cmi.core.student_name");
  var lessonId = new URLSearchParams(window.location.search).get("lesson");

  function show(frame, src) {
    frame.src = src;
    status.parentNode.removeChild(status);
    document.body.appendChild(frame);
  }

  // Embedded content finds the engine's runtime bridge on this page; whatever
  // the bridge accepts is passed on to the LMS too.
  function runEmbedded(launch, frame) {
    var script = document.createElement("script");
    script.src = cfg.apiBase + "/runtime.js?attemptId=" + encodeURIComponent(launch.attemptId) +
      "&token=" + encodeURIComponent(launch.token);
    script.onload = function () {
      var api = window[is2004 ? "API_1484_11" : "API"];
      var set = api[call.set], commit = api[call.commit], terminate = api[call.finish];
      api[call.set] = function (el, value) {
        var result = set(el, value);
        if (result === "true") lms[call.set](el, value);
        return result;
      };
      api[call.commit] = function (param) {
        var result = commit(param);
        if (result === "true") lms[call.commit]("");
        return result;
      };
      api[call.finish] = function (param) {
        var result = terminate(param);
        if (result === "true") finish();
        return result;
      };
      show(frame, cfg.content[lessonId || Object.keys(cfg.content)[0]]);
    };
    script.onerror = function () { status.textContent = "The course runtime could not be loaded."; };
    document.head.appendChild(script);
  }

  fetch(cfg.apiBase + "/dispatches/" + encodeURIComponent(cfg.dispatchId) + "/launch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      key: cfg.key,
      learnerId: learnerId,
      learnerName: learnerName || undefined,
      lessonId: lessonId || undefined
    })
  }).then(function (res) {
    return res.json().then(function (body) {
      if (!res.ok) throw new Error(body.message || "Launch failed");
      return body;
    });
  }).then(function (launch) {
    var frame = document.createElement("iframe");
    frame.title = cfg.title;
    frame.allow = "autoplay; fullscreen; microphone; camera";
    if (cfg.content) return runEmbedded(launch, frame);
    window.addEventListener("message", function (e) {
      var msg = e.data;
      if (e.source !== frame.contentWindow || !msg || msg.source !== "scormflow" || msg.type !== "commit") return;
      for (var el in msg.values) {
        if (Object.prototype.hasOwnProperty.call(msg.values, el)) lms[call.set](el, msg.values[el]);
      }
      if (msg.terminate) finish();
      else lms[call.commit]("");
    });
    show(frame, launch.playUrl);
  }).catch(function (err) {
    status.textContent = err.message;
  });
})();
</script>
</body>
</html>
`;
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// The package doesn't need compression or a zip dependency: entries are stored
// as-is, with the CRC-32 the format requires.
export interface ZipFile {
  path: string;
  data: Buffer;
}

function storeZip(files: ZipFile[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.path, 'utf8');
    const crc = crc32(file.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(file.data.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, file.data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(file.data.length, 20);
    central.writeUInt32LE(file.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + file.data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
