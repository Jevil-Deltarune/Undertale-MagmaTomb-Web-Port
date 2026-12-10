// [toby] Retry transient download failures. The single-file launcher loads games through a
// CDN that answers 403 for a file it has not cached yet; the next request succeeds.
{
  const nativeFetch = self.fetch.bind(self);
  self.fetch = async (input, init) => {
    let response;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        response = await nativeFetch(input, init);
        if (response.ok || (response.status !== 403 && response.status !== 429 && response.status < 500)) return response;
      } catch (error) {
        if (attempt === 3) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 900 * (attempt + 1)));
    }
    return response;
  };
}
// Butterscotch single-threaded runner worker.
// No OPFS, no SharedArrayBuffer, no pthreads — safe on file:// and plain http.
// Assets are fetched in-worker (per install-manifest.json) into MEMFS.

let module;
let workerBase = "";
let runtimeSource = "";
let wasmBinaryBuffer = null;
let keyDownPtr = 0, keyUpPtr = 0, keyCount = 0;

self.addEventListener("error", event => {
  self.postMessage({ type: "error", message: "uncaught: " + (event.message || "?") + " @" + (event.filename || "").slice(-60) + ":" + event.lineno });
});
self.addEventListener("unhandledrejection", event => {
  self.postMessage({ type: "error", message: "unhandledrejection: " + (event.reason && (event.reason.stack || event.reason.message) || event.reason) });
});

// Save persistence bridge: the wasm calls these (via EM_JS) whenever a save
// file is finished writing. Forward to the main thread for IDB/localStorage.
self.butterscotchSaveWrite = function (path, bytes) {
  try {
    const copy = bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes).slice();
    self.postMessage({ type: "saveWrite", path, data: copy.buffer }, [copy.buffer]);
  } catch (error) {
    self.postMessage({ type: "savePersistenceError", message: `Could not forward save data: ${error.message}` });
  }
};
self.butterscotchSaveDelete = function (path) {
  try {
    self.postMessage({ type: "saveDelete", path });
  } catch (error) {
    self.postMessage({ type: "savePersistenceError", message: `Could not forward save deletion: ${error.message}` });
  }
};

let pendingSaves = null;
let startupSaveRestoreErrors = [];

function restoreSaves(FS = module && module.FS) {
  if (!pendingSaves || !FS) return [];
  const errors = [];
  for (const fullPath of Object.keys(pendingSaves)) {
    try {
      const parts = fullPath.split("/").filter(Boolean);
      let cur = "";
      for (let i = 0; i < parts.length - 1; i++) {
        const parent = cur || "/";
        cur = cur + "/" + parts[i];
        FS.createPath(parent, parts[i]);
      }
      writeMem(FS, fullPath, new Uint8Array(pendingSaves[fullPath]));
    } catch (e) {
      errors.push({ path: fullPath, message: e && e.message || String(e) });
    }
  }
  pendingSaves = null;
  return errors;
}

function sendError(error) {
  self.postMessage({
    type: "error",
    message: error?.stack || error?.message || String(error),
  });
}

function writeMem(FS, path, data) {
  const dir = path.slice(0, path.lastIndexOf("/")) || "/";
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (typeof FS.createDataFile === "function") {
    try { FS.createDataFile(dir, name, data, true, true); return; }
    catch (e) {
      try { if (typeof FS.unlink === "function") FS.unlink(path); } catch (e2) {}
      FS.createDataFile(dir, name, data, true, true);
      return;
    }
  }
  throw new Error("WASMFS glue missing createDataFile");
}

// postMessage-fed audio pump: pull mixed PCM from the wasm, transfer to the
// main thread, and let consumed-frame reports throttle production.
const AUDIO_CHUNK_FRAMES = 512;
const AUDIO_TARGET_BUFFERED = 6144;
let audioScratch = 0;
let audioSent = 0;
let audioConsumed = 0;
let audioTimer = 0;

function pumpAudio() {
  if (!audioScratch || !module) return;
  let guard = 0;
  while (audioSent - audioConsumed < AUDIO_TARGET_BUFFERED && guard < 32) {
    module._pullAudioFrames(audioScratch, AUDIO_CHUNK_FRAMES);
    const copy = module.HEAPF32.slice(audioScratch >> 2, (audioScratch >> 2) + AUDIO_CHUNK_FRAMES * 2);
    audioSent += AUDIO_CHUNK_FRAMES;
    self.postMessage({ type: "pcm", buffer: copy.buffer }, [copy.buffer]);
    guard += 1;
  }
  audioTimer = setTimeout(pumpAudio, 5);
}

async function initialize() {
  if (!runtimeSource || !wasmBinaryBuffer) {
    throw new Error("The uploaded game runtime is missing its JavaScript or WebAssembly file.");
  }
  const moduleUrl = `data:text/javascript;charset=utf-8,${encodeURIComponent(runtimeSource)}`;
  const createButterscotch = (await import(moduleUrl)).default;
  module = await createButterscotch({
    preRun: [moduleConfig => {
      startupSaveRestoreErrors = restoreSaves(moduleConfig.FS);
    }],
    locateFile: file => new URL(`./${file}`, workerBase).href,
    instantiateWasm: (imports, receiveInstance) => {
      WebAssembly.instantiate(wasmBinaryBuffer, imports)
        .then(result => receiveInstance(result.instance))
        .catch(sendError);
      return {};
    },
    print: (...args) => self.postMessage({ type: "log", args }),
    printErr: (...args) => self.postMessage({ type: "errorLog", args }),
  });
  self.postMessage({ type: "ready" });
}

async function installAssets(manifestUrl) {
  const FS = module.FS;
  const response = await fetch(manifestUrl);
  if (!response.ok) throw new Error(`install-manifest.json: HTTP ${response.status}`);
  const manifest = await response.json();
  const base = new URL("./", manifestUrl);

  // data.win: concatenated parts, flat at /data.win
  const bufs = [];
  let total = 0;
  const parts = manifest.dataParts || [];
  for (let i = 0; i < parts.length; i++) {
    const url = new URL(parts[i].source, base).href;
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${parts[i].source}: HTTP ${r.status}`);
    const b = await r.arrayBuffer();
    bufs.push(new Uint8Array(b));
    total += b.byteLength;
    self.postMessage({ type: "installProgress", index: i + 1, of: parts.length + (manifest.files || []).length });
  }
  const data = new Uint8Array(total);
  let off = 0;
  for (const buf of bufs) { data.set(buf, off); off += buf.length; }
  writeMem(FS, "/data.win", data);

  // audio/other files: flat at /<basename>
  const files = manifest.files || [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    try {
      const url = new URL(f.source, base).href;
      const r = await fetch(url);
      if (!r.ok) continue;
      const ab = await r.arrayBuffer();
      const name = (f.target || f.source).split("/").pop();
      writeMem(FS, "/" + name, new Uint8Array(ab));
    } catch (_) {}
    self.postMessage({ type: "installProgress", index: parts.length + i + 1, of: parts.length + files.length });
  }
  return manifest;
}

async function installUploadedFiles(dataParts, audioFiles, soundEffectFiles = []) {
  const FS = module.FS;
  let total = 0;
  for (const file of dataParts) total += file.size;
  const data = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < dataParts.length; i++) {
    const bytes = new Uint8Array(await dataParts[i].arrayBuffer());
    data.set(bytes, offset);
    offset += bytes.length;
    self.postMessage({
      type: "installProgress",
      index: i + 1,
      of: dataParts.length + audioFiles.length + soundEffectFiles.length,
      file: dataParts[i].name,
    });
  }
  writeMem(FS, "/data.win", data);

  const audioCount = dataParts.length + audioFiles.length;
  await installMusicFiles(audioFiles, dataParts.length, audioCount + soundEffectFiles.length);
  await installSoundEffectFiles(soundEffectFiles, audioCount, audioCount + soundEffectFiles.length);
}

async function installMusicFiles(audioFiles, progressOffset = 0, progressTotal = audioFiles.length) {
  const FS = module.FS;
  for (let i = 0; i < audioFiles.length; i++) {
    const entry = audioFiles[i];
    const file = entry.file || entry;
    const bytes = new Uint8Array(await file.arrayBuffer());
    writeMem(FS, "/" + (entry.name || file.name), bytes);
    self.postMessage({ type: "installProgress", index: progressOffset + i + 1, of: progressTotal, file: entry.name || file.name });
  }
}

async function installSoundEffectFiles(files, progressOffset = 0, progressTotal = files.length) {
  const FS = module.FS;
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const bytes = new Uint8Array(await file.arrayBuffer());
    writeMem(FS, "/" + file.name, bytes);
    self.postMessage({ type: "installProgress", index: progressOffset + i + 1, of: progressTotal, file: file.name });
  }
}

let initialized = null;

self.addEventListener("message", async event => {
  const message = event.data;
  if (message.type === "boot") {
    workerBase = message.workerBase || workerBase;
    runtimeSource = message.runtimeSource || runtimeSource;
    wasmBinaryBuffer = message.wasmBinary || wasmBinaryBuffer;
    if (message.saves) pendingSaves = message.saves;
    if (!initialized) initialized = initialize().catch(sendError);
    return;
  }
  if (!initialized) initialized = initialize().catch(sendError);
  await initialized;
  if (!module) return;

  if (message.type === "audioInit") {
    if (!audioScratch && module._setAudioSampleRate) {
      module._setAudioSampleRate(message.sampleRate);
      audioScratch = module._malloc(AUDIO_CHUNK_FRAMES * 2 * Float32Array.BYTES_PER_ELEMENT);
      if (!audioTimer) pumpAudio();
    }
    return;
  }

  if (message.type === "audioConsumed") {
    audioConsumed = message.frames;
    return;
  }

  if (message.type === "audio") {
    // legacy shared-ring message from older hosts — unsupported, ignored
    return;
  }

  if (message.type === "install") {
    try {
      await installAssets(new URL(message.manifestUrl || "./install-manifest.json", workerBase).href);
      self.postMessage({ type: "installed" });
    } catch (error) {
      sendError(error);
    }
    return;
  }

  if (message.type === "installUploaded") {
    try {
      if (!Array.isArray(message.dataParts) || message.dataParts.length === 0) {
        throw new Error("No game data files were selected.");
      }
      await installUploadedFiles(message.dataParts, message.audioFiles || [], message.soundEffectFiles || []);
      self.postMessage({ type: "installed" });
    } catch (error) {
      sendError(error);
    }
    return;
  }

  if (message.type === "installSoundEffects") {
    try {
      await installSoundEffectFiles(message.files || []);
      self.postMessage({ type: "soundEffectsInstalled" });
    } catch (error) {
      sendError(error);
    }
    return;
  }

  if (message.type === "replaceSaves") {
    try {
      for (const path of message.previousPaths || []) {
        try {
          if (module.FS.analyzePath(path).exists) module.FS.unlink(path);
        } catch (error) {
          self.postMessage({ type: "errorLog", args: ["save removal failed for " + path + ": " + (error && error.message)] });
        }
      }
      pendingSaves = message.saves || {};
      const errors = restoreSaves();
      self.postMessage({ type: "savesRestored", errors });
    } catch (error) {
      sendError(error);
    }
    return;
  }

  if (message.type === "installMusic") {
    try {
      await installMusicFiles(message.audioFiles || []);
      self.postMessage({ type: "musicInstalled" });
    } catch (error) {
      sendError(error);
    }
    return;
  }

  if (message.type === "start") {
    try {
      if (!message.canvas) throw new Error("start message missing canvas");
      const canvas = message.canvas;
      module.specialHTMLTargets["#canvas"] = canvas;
      module.canvas = canvas;
      const heldCanvas = canvas;
      if (typeof document === "undefined") {
        self.document = {
          querySelector: sel => (sel === "#canvas" || sel === "canvas") ? heldCanvas : null,
          querySelectorAll: () => [],
          getElementById: () => null,
          addEventListener: () => {},
          removeEventListener: () => {},
          hidden: false,
          body: null
        };
      }
      keyDownPtr = module._getKeyDownPtr();
      keyUpPtr = module._getKeyUpPtr();
      keyCount = module._getKeyCount();
      if (module._setCanvasSize && canvas.width > 0 && canvas.height > 0) {
        module._setCanvasSize(canvas.width, canvas.height);
      }
      self.postMessage({ type: "started" });
      // flat layout: game at /data.win, saves dir created by the wasm itself
      const saveErrors = [...startupSaveRestoreErrors, ...restoreSaves()];
      startupSaveRestoreErrors = [];
      if (saveErrors.length) self.postMessage({ type: "saveRestoreError", errors: saveErrors });
      module.ccall(
        "startRunner",
        null,
        ["string", "string"],
        ["/data.win", "/saves/"],
        { async: true }
      ).catch(err => {
        if (err && err.name !== "ExitStatus") sendError(err);
      });
    } catch (error) {
      sendError(error);
    }
    return;
  }

  if (message.type === "key") {
    const pointer = message.down ? keyDownPtr : keyUpPtr;
    const key = typeof message.key === "number" ? message.key : message.code;
    if (pointer && key >= 0 && key < keyCount) {
      module.HEAPU8[pointer + key] = 1;
    }
    return;
  }

  if (message.type === "mouse" && module._setMousePos) {
    module._setMousePos(message.x, message.y);
    return;
  }

  if (message.type === "mouseButton" && module._setMouseButton) {
    module._setMouseButton(message.button, message.down ? 1 : 0);
    return;
  }

  if (message.type === "canvasSize" && module._setCanvasSize) {
    module._setCanvasSize(message.w, message.h);
    return;
  }

  if (message.type === "dumpState") {
    if (module._requestDump) {
      module._requestDump();
    } else if (module._dumpStateJson) {
      const ptr = module._dumpStateJson();
      const json = ptr ? module.UTF8ToString(ptr) : null;
      if (ptr) module._free(ptr);
      self.postMessage({ type: "dumpState", json });
    }
    return;
  }

  if (message.type === "gotoRoom" && module._debugGotoRoom) {
    module._debugGotoRoom(message.room);
    return;
  }

  if (message.type === "stepFrames" && module._debugStepFrames) {
    module._debugStepFrames(message.frames);
    return;
  }

  if (message.type === "stop" && module._stopRunner) {
    clearTimeout(audioTimer);
    audioTimer = 0;
    module._stopRunner();
  }
});
