const canvas = document.getElementById("game");
const loading = document.getElementById("loading");
const status = document.getElementById("status");
const progress = document.getElementById("progress");
const error = document.getElementById("error");
const startButton = document.getElementById("start");
const chooseFolderButton = document.getElementById("choose-folder");
const chooseMusicButton = document.getElementById("choose-music");
const chooseSoundEffectsButton = document.getElementById("choose-sound-effects");
const folderInput = document.getElementById("folder");
const musicInput = document.getElementById("music");
const soundEffectsInput = document.getElementById("sound-effects");
const folderName = document.getElementById("folder-name");
const musicName = document.getElementById("music-name");
const soundEffectsName = document.getElementById("sound-effects-name");
const exportSaveButton = document.getElementById("export-save");
const importSaveButton = document.getElementById("import-save-button");
const importSaveInput = document.getElementById("import-save");
const saveStatus = document.getElementById("save-status");
const gameSaveFileNames = ["undertale.ini", "file0", "file9"];

let worker;
let audioContext;
let nextAudioTime = 0;
let audioFramesPlayed = 0;
let canvasTransferred = false;
const pendingMessages = new Map();
const objectUrls = [];
let selectedMusicFiles = [];
let selectedSoundEffectFiles = [];
let gameManifest;
let gameFilesLoaded = false;
let saveStatusTimeout;
let lastInstallFile = "";
let gameDirectoryHandle = null;

function setStatus(message, current = 0, total = 1) {
  status.textContent = message;
  progress.max = Math.max(total, 1);
  progress.value = current;
  progress.hidden = false;
}

function waitForMessage(type) {
  return new Promise((resolve, reject) => {
    pendingMessages.set(type, { resolve, reject });
  });
}

function rejectPendingMessages(cause) {
  for (const [type, pending] of pendingMessages) {
    pendingMessages.delete(type);
    pending.reject(cause);
  }
}

function onWorkerMessage(event) {
  const message = event.data || {};
  if (message.type === "error") {
    const cause = new Error(message.message || "The game worker failed.");
    rejectPendingMessages(cause);
    showError(cause);
    return;
  }

  const pending = pendingMessages.get(message.type);
  if (pending) {
    pendingMessages.delete(message.type);
    pending.resolve(message);
  }

  if (message.type === "windowTitle" && message.title) {
    document.title = message.title;
  } else if (message.type === "runnerExit") {
    loading.hidden = false;
    setStatus("The game closed. Refresh the page to restart it.", 1, 1);
  } else if (message.type === "installProgress") {
    lastInstallFile = message.file || lastInstallFile;
    const progressMessage = `Loading your game files... ${message.index}/${message.of}`;
    setStatus(lastInstallFile ? `${progressMessage} (${lastInstallFile})` : progressMessage, message.index, message.of);
  } else if (message.type === "saveWrite") {
    persistSaveFile(message.path, message.data).catch(cause => setSaveStatus(cause.message || String(cause)));
  } else if (message.type === "saveDelete") {
    persistSaveDelete(message.path).catch(cause => setSaveStatus(cause.message || String(cause)));
  } else if (message.type === "savePersistenceError") {
    setSaveStatus(message.message);
  } else if (message.type === "saveRestoreError") {
    const firstError = message.errors[0];
    const detail = firstError ? ` ${firstError.path}: ${firstError.message}` : "";
    setSaveStatus(`Could not restore ${message.errors.length} save file${message.errors.length === 1 ? "" : "s"}.${detail}`);
  } else if (message.type === "pcm") {
    playAudioChunk(message.buffer);
  }
}

function showError(cause) {
  console.error(cause);
  if (worker && !canvasTransferred) {
    worker.terminate();
    worker = null;
    for (const url of objectUrls) URL.revokeObjectURL(url);
    objectUrls.length = 0;
  }
  loading.hidden = false;
  error.hidden = false;
  error.textContent = cause && cause.message ? cause.message : String(cause);
  status.textContent = canvasTransferred
    ? "The game could not start. Reload the page to try again."
    : "The game could not start.";
  progress.hidden = true;
  startButton.hidden = true;
  chooseFolderButton.hidden = canvasTransferred;
}

function showUploadError(cause) {
  if (!gameFilesLoaded || !worker) {
    showError(cause);
    return;
  }
  console.error(cause);
  loading.hidden = false;
  error.hidden = false;
  error.textContent = cause && cause.message ? cause.message : String(cause);
  status.textContent = "The selected files could not be loaded. You can try another folder.";
  progress.hidden = true;
  chooseFolderButton.hidden = true;
  startButton.disabled = false;
  startButton.hidden = false;
}

function fileMap(files) {
  const result = new Map();
  for (const file of files) {
    result.set(file.name.toLowerCase(), file);
  }
  return result;
}

function getMusicEntries(files, manifest) {
  const musicTargets = new Map(
    (manifest.files || [])
      .filter(entry => entry.target.toLowerCase().startsWith("mus_"))
      .map(entry => [entry.target.toLowerCase(), entry.target])
  );
  const entries = [];
  for (const file of files) {
    if (!file.name.toLowerCase().endsWith(".ogg")) {
      throw new Error(`${file.name} is not an OGG music file.`);
    }
    const target = musicTargets.get(file.name.toLowerCase());
    if (target) entries.push({ name: target, file });
  }
  return entries;
}

function musicUploadStatus(count, ignored, folder) {
  const tracks = `${count} matching music track${count === 1 ? "" : "s"}`;
  const skipped = ignored ? `; ignored ${ignored} unused .ogg file${ignored === 1 ? "" : "s"}` : "";
  const source = folder ? ` from ${folder}` : "";
  return `Loaded ${tracks}${skipped}${source}.`;
}

async function loadFolder(files, selectedFolderName = "") {
  error.hidden = true;
  progress.hidden = false;
  const byName = fileMap(files);
  const firstRelativePath = files[0]?.webkitRelativePath || "";
  const folderName = selectedFolderName || firstRelativePath.split("/")[0];
  if (folderName !== "Magma-Tomb") {
    throw new Error('Please select a folder named exactly "Magma-Tomb".');
  }
  const requiredNames = [
    "install-manifest.json",
    "runner-worker.js",
    "butterscotch.mjs",
    "butterscotch.wasm",
  ];
  const missing = requiredNames.filter(name => !byName.has(name));
  if (missing.length) {
    throw new Error(`This folder is missing required files: ${missing.join(", ")}`);
  }

  const manifest = JSON.parse(await byName.get("install-manifest.json").text());
  if (!Array.isArray(manifest.dataParts) || manifest.dataParts.length === 0) {
    throw new Error("install-manifest.json does not list any game data parts.");
  }
  const dataParts = manifest.dataParts.map(part => {
    const name = part.source.split("/").pop().toLowerCase();
    const file = byName.get(name);
    if (!file) throw new Error(`This folder is missing required game data: ${part.source}`);
    if (part.size && file.size !== part.size) {
      throw new Error(`${part.source} has an unexpected size (${file.size} bytes).`);
    }
    return file;
  });

  const audioByTarget = new Map();
  for (const entry of manifest.files || []) {
    const file = byName.get(entry.target.toLowerCase());
    if (file) audioByTarget.set(entry.target, { name: entry.target, file });
  }
  const musicEntries = getMusicEntries(selectedMusicFiles, manifest);
  for (const entry of musicEntries) {
    audioByTarget.set(entry.name, entry);
  }
  const audioFiles = [...audioByTarget.values()];
  const soundEffectFiles = selectedSoundEffectFiles;
  const savedFiles = await readSavedFiles();
  const saves = Object.fromEntries(
    Object.entries(savedFiles).filter(([path]) =>
      gameSaveFileNames.includes(path.split("/").pop().toLowerCase())
    )
  );
  if (gameDirectoryHandle) {
    await gameDirectoryHandle.getDirectoryHandle("Game-Save", { create: true });
    const diskSaves = await readGameSaveFiles();
    Object.assign(saves, diskSaves);
    await mergeSavedFiles(diskSaves);
    await writeGameSaveFiles(saves);
    setSaveStatus("Game saves will be stored in Magma-Tomb/Game-Save.");
  }
  const workerUrl = URL.createObjectURL(byName.get("runner-worker.js"));
  objectUrls.push(workerUrl);
  worker = new Worker(workerUrl);
  worker.addEventListener("message", onWorkerMessage);
  worker.addEventListener("error", event => {
    const location = event.filename ? `${event.filename}:${event.lineno}:${event.colno}` : "";
    const details = [event.message, location].filter(Boolean).join(" at ");
    const lastFile = lastInstallFile ? `Last file being loaded: ${lastInstallFile}` : "";
    const cause = new Error([details || "The game worker crashed.", lastFile].filter(Boolean).join("\n"));
    rejectPendingMessages(cause);
    showError(cause);
  });

  setStatus("Preparing the game runner...", 0, 1);
  const runtimeSource = await byName.get("butterscotch.mjs").text();
  const wasmBinary = await byName.get("butterscotch.wasm").arrayBuffer();
  const ready = waitForMessage("ready");
  worker.postMessage({
    type: "boot",
    workerBase: document.baseURI,
    runtimeSource,
    wasmBinary,
    saves,
  }, [wasmBinary]);
  await ready;

  setStatus("Loading your game files...", 0, dataParts.length + audioFiles.length + soundEffectFiles.length);
  const installed = waitForMessage("installed");
  worker.postMessage({
    type: "installUploaded",
    dataParts,
    audioFiles,
    soundEffectFiles,
  });
  await installed;
  gameManifest = manifest;
  gameFilesLoaded = true;
  folderName.textContent = `${dataParts.length} data files and ${audioFiles.length} audio files loaded.`;
  setStatus("Game ready. Click start to play.", 1, 1);
  chooseFolderButton.hidden = true;
  startButton.disabled = false;
  startButton.hidden = false;
  if (soundEffectFiles.length) {
    soundEffectsName.textContent = `${soundEffectFiles.length} sound effect file${soundEffectFiles.length === 1 ? "" : "s"} loaded.`;
  }
  if (selectedMusicFiles.length) {
    musicName.textContent = musicUploadStatus(
      musicEntries.length,
      selectedMusicFiles.length - musicEntries.length,
      selectedMusicFiles[0].webkitRelativePath.split("/")[0]
    );
  }
}

async function loadMusic(files, folder) {
  if (!files.length) return;
  if (files.some(file => !file.name.toLowerCase().endsWith(".ogg"))) {
    throw new Error("Music uploads must be OGG (.ogg) files.");
  }
  const musicEntries = gameManifest ? getMusicEntries(files, gameManifest) : null;
  if (musicEntries && !musicEntries.length) {
    throw new Error("The selected folder has no OGG music tracks used by this game.");
  }
  selectedMusicFiles = musicEntries ? musicEntries.map(entry => entry.file) : files;
  if (gameFilesLoaded) {
    setStatus("Loading your music...", 0, musicEntries.length);
    const installed = waitForMessage("musicInstalled");
    worker.postMessage({ type: "installMusic", audioFiles: musicEntries });
    await installed;
    setStatus("Music loaded. Click start to play.", 1, 1);
    musicName.textContent = musicUploadStatus(musicEntries.length, files.length - musicEntries.length, folder);
  } else {
    musicName.textContent = `Selected ${files.length} .ogg files from ${folder}; unused tracks will be ignored.`;
  }
}

async function loadSoundEffects(files) {
  if (!files.length) return;
  if (files.some(file => !/\.(wav|ogg)$/i.test(file.name))) {
    throw new Error("Sound effect uploads must be WAV (.wav) or OGG (.ogg) files.");
  }
  selectedSoundEffectFiles = files;
  if (gameFilesLoaded) {
    setStatus("Loading sound effects...", 0, files.length);
    const installed = waitForMessage("soundEffectsInstalled");
    worker.postMessage({ type: "installSoundEffects", files });
    await installed;
    setStatus("Sound effects loaded. Click start to play.", 1, 1);
  }
  soundEffectsName.textContent = `${files.length} sound effect file${files.length === 1 ? "" : "s"} selected.`;
}

async function startGame() {
  startButton.disabled = true;
  setStatus("Starting the game...", 0, 1);
  if (!HTMLCanvasElement.prototype.transferControlToOffscreen) {
    throw new Error("This browser does not support the OffscreenCanvas feature required by the game.");
  }
  const AudioContextConstructor = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextConstructor) throw new Error("This browser does not support Web Audio.");
  audioContext = new AudioContextConstructor();
  await audioContext.resume();
  worker.postMessage({ type: "audioInit", sampleRate: audioContext.sampleRate });
  const started = waitForMessage("started");
  const offscreen = canvas.transferControlToOffscreen();
  canvasTransferred = true;
  worker.postMessage({ type: "start", canvas: offscreen }, [offscreen]);
  await started;
  loading.hidden = true;
  canvas.focus();
}

function playAudioChunk(buffer) {
  if (!audioContext || !buffer) return;
  const samples = new Float32Array(buffer);
  const frames = samples.length / 2;
  const audioBuffer = audioContext.createBuffer(2, frames, audioContext.sampleRate);
  audioBuffer.copyToChannel(samples.filter((_, index) => index % 2 === 0), 0);
  audioBuffer.copyToChannel(samples.filter((_, index) => index % 2 === 1), 1);
  const source = audioContext.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(audioContext.destination);
  const startAt = Math.max(nextAudioTime, audioContext.currentTime + 0.02);
  nextAudioTime = startAt + audioBuffer.duration;
  source.onended = () => {
    audioFramesPlayed += frames;
    worker.postMessage({ type: "audioConsumed", frames: audioFramesPlayed });
  };
  source.start(startAt);
}

function sendKey(event, down) {
  if (!worker || loading.hidden === false) return;
  if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", " "].includes(event.key)) event.preventDefault();
  worker.postMessage({ type: "key", down, key: event.keyCode });
}

const database = new Promise((resolve, reject) => {
  const request = indexedDB.open("magma-tomb-saves", 1);
  request.onupgradeneeded = () => request.result.createObjectStore("files");
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error || new Error("Could not open browser save storage."));
});

async function readSavedFiles() {
  const db = await database;
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("files", "readonly");
    const keysRequest = transaction.objectStore("files").getAllKeys();
    const valuesRequest = transaction.objectStore("files").getAll();
    transaction.oncomplete = () => {
      const saves = {};
      keysRequest.result.forEach((key, index) => { saves[key] = valuesRequest.result[index]; });
      resolve(saves);
    };
    transaction.onerror = () => reject(transaction.error || new Error("Could not read game saves."));
  });
}

async function collectDirectoryFiles(directoryHandle, prefix = "") {
  const files = [];
  for await (const [name, entry] of directoryHandle.entries()) {
    const relativePath = prefix ? `${prefix}/${name}` : name;
    if (entry.kind === "file") {
      files.push({ file: await entry.getFile(), relativePath });
    } else {
      files.push(...await collectDirectoryFiles(entry, relativePath));
    }
  }
  return files;
}

async function readGameSaveFiles() {
  let saveDirectory;
  try {
    saveDirectory = await gameDirectoryHandle.getDirectoryHandle("Game-Save");
  } catch (cause) {
    if (cause.name === "NotFoundError") return {};
    throw cause;
  }
  const saves = {};
  for (const name of gameSaveFileNames) {
    try {
      const handle = await saveDirectory.getFileHandle(name);
      saves[`/saves/${name}`] = await (await handle.getFile()).arrayBuffer();
    } catch (cause) {
      if (cause.name !== "NotFoundError") throw cause;
    }
  }
  return saves;
}

function getGameSavePathParts(path) {
  const parts = path.split("/").filter(Boolean);
  const saveFolderIndex = parts.findIndex(part => part.toLowerCase() === "saves");
  const relativeParts = saveFolderIndex >= 0 ? parts.slice(saveFolderIndex + 1) : parts.slice(-1);
  if (!relativeParts.length || relativeParts.some(part => part === "." || part === "..")) {
    throw new Error(`Invalid game save path: ${path}`);
  }
  return relativeParts;
}

async function writeGameSaveFile(path, data) {
  if (!gameDirectoryHandle) return;
  const parts = getGameSavePathParts(path);
  let directory = await gameDirectoryHandle.getDirectoryHandle("Game-Save", { create: true });
  for (const part of parts.slice(0, -1)) {
    directory = await directory.getDirectoryHandle(part, { create: true });
  }
  const fileHandle = await directory.getFileHandle(parts[parts.length - 1], { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(data);
  await writable.close();
}

async function writeGameSaveFiles(saves) {
  for (const [path, data] of Object.entries(saves)) {
    await writeGameSaveFile(path, data);
  }
}

async function deleteGameSaveFile(path) {
  if (!gameDirectoryHandle) return;
  const parts = getGameSavePathParts(path);
  let directory;
  try {
    directory = await gameDirectoryHandle.getDirectoryHandle("Game-Save");
    for (const part of parts.slice(0, -1)) {
      directory = await directory.getDirectoryHandle(part);
    }
    await directory.removeEntry(parts[parts.length - 1]);
  } catch (cause) {
    if (cause.name !== "NotFoundError") throw cause;
  }
}

async function replaceGameSaveFiles(saves) {
  if (!gameDirectoryHandle) return;
  try {
    await gameDirectoryHandle.removeEntry("Game-Save", { recursive: true });
  } catch (cause) {
    if (cause.name !== "NotFoundError") throw cause;
  }
  await writeGameSaveFiles(saves);
}

async function mergeSavedFiles(saves) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("files", "readwrite");
    const store = transaction.objectStore("files");
    for (const [path, data] of Object.entries(saves)) store.put(data, path);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error("Could not import saves from Game-Save."));
  });
}

async function saveFile(path, data) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("files", "readwrite");
    transaction.objectStore("files").put(data, path);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error("Could not write a game save."));
  });
}

async function persistSaveFile(path, data) {
  await saveFile(path, data);
  await writeGameSaveFile(path, data);
}

async function deleteSaveFile(path) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("files", "readwrite");
    transaction.objectStore("files").delete(path);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error("Could not delete a game save."));
  });
}

async function persistSaveDelete(path) {
  await deleteSaveFile(path);
  await deleteGameSaveFile(path);
}

function bytesToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function base64ToArrayBuffer(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function setSaveStatus(message) {
  saveStatus.textContent = message;
  clearTimeout(saveStatusTimeout);
  saveStatusTimeout = setTimeout(() => { saveStatus.textContent = ""; }, 6000);
}

async function exportSave() {
  const saves = await readSavedFiles();
  const files = Object.entries(saves).map(([path, data]) => ({
    path,
    data: bytesToBase64(data),
  }));
  if (!files.length) {
    setSaveStatus("No saved game data was found to export.");
    return;
  }
  const bundle = { format: "magma-tomb-save", version: 1, files };
  const url = URL.createObjectURL(new Blob([JSON.stringify(bundle)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `magma-tomb-save-${new Date().toISOString().slice(0, 10)}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  setSaveStatus(`Exported ${files.length} save file${files.length === 1 ? "" : "s"}.`);
}

async function replaceSavedFiles(saves) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("files", "readwrite");
    const store = transaction.objectStore("files");
    store.clear();
    for (const [path, data] of Object.entries(saves)) store.put(data, path);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error("Could not import game saves."));
  });
}

async function importSave(file) {
  const bundle = JSON.parse(await file.text());
  if (!bundle || bundle.format !== "magma-tomb-save" || bundle.version !== 1 || !Array.isArray(bundle.files)) {
    throw new Error("This is not a supported Magma-Tomb save file.");
  }
  if (!bundle.files.length) {
    throw new Error("This save file contains no game data; your current saves were left unchanged.");
  }

  const saves = {};
  for (const entry of bundle.files) {
    if (
      !entry || typeof entry.path !== "string" || !entry.path.startsWith("/") ||
      entry.path.endsWith("/") || entry.path.split("/").some(part => part === "." || part === "..") ||
      typeof entry.data !== "string" || Object.prototype.hasOwnProperty.call(saves, entry.path)
    ) {
      throw new Error("The save file contains an invalid or duplicate entry.");
    }
    saves[entry.path] = base64ToArrayBuffer(entry.data);
  }

  const currentSaves = await readSavedFiles();
  if (Object.keys(currentSaves).length && !window.confirm("Importing will replace all current browser saves. Continue?")) {
    return false;
  }
  await replaceGameSaveFiles(saves);
  await replaceSavedFiles(saves);
  if (worker) {
    const restored = waitForMessage("savesRestored");
    worker.postMessage({ type: "replaceSaves", previousPaths: Object.keys(currentSaves), saves });
    const result = await restored;
    if (result.errors?.length) {
      throw new Error(`Imported to browser storage, but ${result.errors.length} save file${result.errors.length === 1 ? "" : "s"} could not be loaded by the game.`);
    }
  }
  setSaveStatus(`Imported ${Object.keys(saves).length} save file${Object.keys(saves).length === 1 ? "" : "s"}.`);
  if (canvasTransferred) {
    const reload = window.confirm("The game is already running. Reload now to load the imported save? You will need to select the game folder again.");
    if (reload) {
      location.reload();
    } else {
      setSaveStatus("Save imported. Reload the page and select the game folder to load it.");
    }
  }
  return true;
}

exportSaveButton.addEventListener("click", () => {
  exportSave().catch(cause => {
    console.error(cause);
    setSaveStatus(cause.message || String(cause));
  });
});
importSaveButton.addEventListener("click", () => importSaveInput.click());
importSaveInput.addEventListener("change", async () => {
  const file = importSaveInput.files[0];
  importSaveInput.value = "";
  if (!file) return;
  try {
    await importSave(file);
  } catch (cause) {
    console.error(cause);
    setSaveStatus(cause.message || String(cause));
  }
});

chooseFolderButton.addEventListener("click", async () => {
  if (typeof window.showDirectoryPicker !== "function") {
    gameDirectoryHandle = null;
    setSaveStatus("Folder writing is unavailable in this browser; saves will stay in browser storage.");
    folderInput.click();
    return;
  }
  try {
    const handle = await window.showDirectoryPicker({ mode: "readwrite" });
    if (handle.name !== "Magma-Tomb") {
      throw new Error('Please select a folder named exactly "Magma-Tomb".');
    }
    gameDirectoryHandle = handle;
    const entries = await collectDirectoryFiles(handle);
    folderName.textContent = `Selected: ${handle.name}`;
    await loadFolder(entries.map(entry => entry.file), handle.name);
  } catch (cause) {
    if (cause.name === "AbortError") return;
    if (cause.name === "SecurityError") {
      gameDirectoryHandle = null;
      setSaveStatus("Folder writing is unavailable in this browser; saves will stay in browser storage.");
      folderInput.click();
      return;
    }
    showError(cause);
  }
});
chooseMusicButton.addEventListener("click", () => musicInput.click());
chooseSoundEffectsButton.addEventListener("click", () => soundEffectsInput.click());
folderInput.addEventListener("change", () => {
  if (!folderInput.files.length) return;
  gameDirectoryHandle = null;
  const files = Array.from(folderInput.files);
  folderInput.value = "";
  const firstPathPart = files[0].webkitRelativePath.split("/")[0];
  folderName.textContent = `Selected: ${firstPathPart}`;
  loadFolder(files).catch(showError);
});
musicInput.addEventListener("change", async () => {
  const selectedFiles = Array.from(musicInput.files);
  musicInput.value = "";
  const folder = selectedFiles[0]?.webkitRelativePath.split("/")[0] || "selected folder";
  const files = selectedFiles.filter(file => file.name.toLowerCase().endsWith(".ogg"));
  if (!files.length) {
    showUploadError(new Error("The selected folder does not contain any .ogg music files."));
    return;
  }
  try {
    await loadMusic(files, folder);
  } catch (cause) {
    showUploadError(cause);
  }
});
soundEffectsInput.addEventListener("change", async () => {
  const selectedFiles = Array.from(soundEffectsInput.files);
  soundEffectsInput.value = "";
  const folder = selectedFiles[0]?.webkitRelativePath.split("/")[0] || "selected folder";
  const files = selectedFiles.filter(file => /\.(wav|ogg)$/i.test(file.name));
  if (!files.length) {
    showUploadError(new Error("The selected folder does not contain any .wav or .ogg sound effect files."));
    return;
  }
  try {
    await loadSoundEffects(files);
    const wavCount = files.filter(file => /\.wav$/i.test(file.name)).length;
    const oggCount = files.length - wavCount;
    soundEffectsName.textContent = `Selected ${files.length} sound effects from ${folder} (${wavCount} WAV, ${oggCount} OGG).`;
  } catch (cause) {
    showUploadError(cause);
  }
});
startButton.addEventListener("click", () => startGame().catch(showError));
window.addEventListener("keydown", event => sendKey(event, true));
window.addEventListener("keyup", event => sendKey(event, false));
window.addEventListener("beforeunload", () => {
  if (worker) worker.terminate();
  for (const url of objectUrls) URL.revokeObjectURL(url);
});
