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
}

export interface WrapperChapter {
  title: string;
  lessons: Array<{ id: string; title: string }>;
}

export function buildWrapperPackage(opts: WrapperOptions): Buffer {
  return storeZip([
    { path: 'imsmanifest.xml', data: Buffer.from(renderManifest(opts), 'utf8') },
    { path: 'index.html', data: Buffer.from(renderLoader(opts), 'utf8') },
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
      <file href="index.html"/>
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
      <file href="index.html"/>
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
    window.addEventListener("message", function (e) {
      var msg = e.data;
      if (e.source !== frame.contentWindow || !msg || msg.source !== "scormflow" || msg.type !== "commit") return;
      for (var el in msg.values) {
        if (Object.prototype.hasOwnProperty.call(msg.values, el)) lms[call.set](el, msg.values[el]);
      }
      if (msg.terminate) finish();
      else lms[call.commit]("");
    });
    frame.src = launch.playUrl;
    status.parentNode.removeChild(status);
    document.body.appendChild(frame);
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

// A two-file package doesn't need compression or a zip dependency: entries are
// stored as-is, with the CRC-32 the format requires.
interface ZipFile {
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
