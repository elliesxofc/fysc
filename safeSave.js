// safeSave.js
// Guards the bot's on-disk JSON state against the failure mode that wiped
// data.json / userids.json / data_promotions.json / data_tiktok.json /
// roblox-items-data.json / command_usage.json down to "{}" / "[]" --
// a plain fs.writeFile(path, content) overwrites the real file in place,
// so if the in-memory object being saved is ever empty (an upstream bug,
// a bad load, a race at startup) or the process dies mid-write, the file
// on disk is left empty or truncated with nothing to recover from.
//
// Also covers a power outage, which no process.on() handler can catch:
// without an fsync, Windows can commit the rename below to disk while the
// file's actual contents are still sitting in the OS write cache, so after
// the power comes back the "saved" file is empty or full of zero bytes --
// and the .bak along with it. Every write here is fsync'd before it counts,
// and rolling timestamped snapshots in ./backups give a further fallback if
// both the primary and its .bak are ever unreadable.
'use strict';

const fs = require('fs');
const path = require('path');

// Below this size a save is almost certainly "the in-memory object went
// empty", not a legitimate shrink -- real payloads for these files are
// never this small once they've been populated once.
const MIN_SAFE_BYTES = 10;

// One snapshot per file at most every 10 min, keeping the last 48 -- about
// 8 hours of history. fakecounts_data.json (the biggest one) is ~300KB, so
// that's ~15MB of disk for it.
const SNAPSHOT_DIR_NAME = 'backups';
const SNAPSHOT_INTERVAL_MS = 10 * 60 * 1000;
const SNAPSHOTS_TO_KEEP = 48;
const lastSnapshotAt = {};

// fs.writeFile, but doesn't call back until the bytes are physically on
// disk (fsync), not just handed to the OS cache.
function writeFileDurable(filePath, content, onDone) {
  fs.open(filePath, 'w', (openErr, fd) => {
    if (openErr) return onDone(openErr);
    fs.writeFile(fd, content, 'utf8', (writeErr) => {
      if (writeErr) return fs.close(fd, () => onDone(writeErr));
      fs.fsync(fd, (syncErr) => {
        fs.close(fd, (closeErr) => onDone(syncErr || closeErr || null));
      });
    });
  });
}

function writeFileDurableSync(filePath, content) {
  const fd = fs.openSync(filePath, 'w');
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function snapshotDirFor(fullPath) {
  return path.join(path.dirname(fullPath), SNAPSHOT_DIR_NAME);
}

// Snapshot filenames are <name>.<ISO timestamp with : and . swapped for ->.json,
// e.g. fakecounts_data.2026-10-27T14-30-00-000Z.json -- so a plain string
// sort is also a chronological sort. Newest first.
function listSnapshots(fullPath) {
  const dir = snapshotDirFor(fullPath);
  const base = path.basename(fullPath, '.json');
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp('^' + escaped + '\\.\\d{4}-\\d{2}-\\d{2}T[\\d-]+Z\\.json$');
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    return []; // no backups folder yet
  }
  return names.filter((n) => pattern.test(n)).sort().reverse().map((n) => path.join(dir, n));
}

function maybeSnapshot(fullPath, jsonContent) {
  if (jsonContent.length < MIN_SAFE_BYTES) return; // nothing worth keeping, and it'd push out real snapshots
  const now = Date.now();
  if (now - (lastSnapshotAt[fullPath] || 0) < SNAPSHOT_INTERVAL_MS) return;
  lastSnapshotAt[fullPath] = now;

  const dir = snapshotDirFor(fullPath);
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  const snapPath = path.join(dir, path.basename(fullPath, '.json') + '.' + stamp + '.json');
  fs.mkdir(dir, { recursive: true }, (mkdirErr) => {
    if (mkdirErr) return console.error(`[safeSave] Couldn't create ${dir}:`, mkdirErr);
    writeFileDurable(snapPath, jsonContent, (writeErr) => {
      if (writeErr) return console.error(`[safeSave] Failed writing snapshot ${snapPath}:`, writeErr);
      listSnapshots(fullPath).slice(SNAPSHOTS_TO_KEEP).forEach((old) => fs.unlink(old, () => {}));
    });
  });
}

// Optional callback told about every save's outcome, (fullPath, err) with err
// null on success -- server.js uses it to alert when saves keep failing (e.g.
// the drive dropped out). An error with refusedEmpty set is the near-empty
// guard below, not a disk problem.
let saveObserver = null;
function setSaveObserver(fn) {
  saveObserver = fn;
}

// Writes jsonObj to fullPath without ever leaving fullPath empty or
// half-written: it writes to a temp file first, snapshots the previous
// contents to fullPath + '.bak', then atomically renames the temp file
// into place. Also refuses the write outright if it would replace a
// substantial existing file with near-empty content.
function saveNow(fullPath, jsonObj, callerOnDone) {
  const jsonContent = JSON.stringify(jsonObj);
  const tmpPath = fullPath + '.tmp';
  const bakPath = fullPath + '.bak';
  const onDone = (err) => {
    if (saveObserver) {
      try { saveObserver(fullPath, err); } catch (observerErr) { console.error('[safeSave] save observer threw:', observerErr); }
    }
    if (callerOnDone) callerOnDone(err);
  };

  fs.stat(fullPath, (statErr, stats) => {
    if (!statErr && stats.size > 200 && jsonContent.length < MIN_SAFE_BYTES) {
      const msg = `Refused to overwrite ${fullPath} (${stats.size} bytes on disk) with ` +
        `near-empty content (${jsonContent.length} bytes) -- looks like the in-memory ` +
        `object was empty rather than an intentional wipe. Save skipped.`;
      console.error('[safeSave] ' + msg);
      const refusal = new Error(msg);
      refusal.refusedEmpty = true;
      onDone(refusal);
      return;
    }

    writeFileDurable(tmpPath, jsonContent, (writeErr) => {
      if (writeErr) {
        console.error(`[safeSave] Failed writing temp file for ${fullPath}:`, writeErr);
        if (onDone) onDone(writeErr);
        return;
      }
      // Snapshot the last known-good version before it's replaced, so a
      // bad save that slips past the guard above can still be recovered.
      // Only if the current file actually parses -- copying a corrupt
      // primary over the .bak would throw away the one good copy. A missing
      // file (first-ever save) just skips this.
      fs.readFile(fullPath, 'utf8', (readErr, previous) => {
        let previousIsGood = false;
        if (!readErr && previous.trim().length > 0) {
          try { JSON.parse(previous); previousIsGood = true; } catch (parseErr) { /* leave .bak alone */ }
        }
        const afterBackup = () => {
          // rename() is atomic on the same filesystem -- there is no window
          // where fullPath is half-written or empty, unlike the direct
          // writeFile(fullPath, ...) this replaces.
          fs.rename(tmpPath, fullPath, (renameErr) => {
            if (renameErr) {
              console.error(`[safeSave] Failed to finalize ${fullPath}:`, renameErr);
              if (onDone) onDone(renameErr);
              return;
            }
            maybeSnapshot(fullPath, jsonContent);
            if (onDone) onDone(null);
          });
        };
        if (!previousIsGood) return afterBackup();
        writeFileDurable(bakPath, previous, (bakErr) => {
          if (bakErr) console.error(`[safeSave] Failed updating ${bakPath}:`, bakErr);
          afterBackup();
        });
      });
    });
  });
}

// Loads a JSON file at boot, falling back to its last '.bak' (see
// safeSaveJson above) and then to the newest readable snapshot in ./backups
// if the primary is missing, empty, zero-filled or otherwise not valid JSON
// -- and self-heals the primary from whichever one worked, so the next boot
// doesn't need the fallback again. Throws only if nothing on disk is usable.
function loadJsonWithFallback(fullPath) {
  const candidates = [fullPath, fullPath + '.bak'].concat(listSnapshots(fullPath));
  for (let i = 0; i < candidates.length; i++) {
    let raw, parsed;
    try {
      raw = fs.readFileSync(candidates[i], 'utf8');
      if (raw.trim().length === 0) throw new Error('file is empty');
      parsed = JSON.parse(raw);
    } catch (err) {
      console.error(`[safeSave] ${candidates[i]} failed to load (${err.message})`);
      continue;
    }
    if (i > 0) {
      console.error(`[safeSave] Recovered ${fullPath} from ${candidates[i]}`);
      try {
        writeFileDurableSync(fullPath, raw);
      } catch (restoreErr) {
        console.error(`[safeSave] Recovered in memory but failed to restore ${fullPath} on disk:`, restoreErr);
      }
    }
    return parsed;
  }
  throw new Error(`[safeSave] ${fullPath}: primary, .bak and all ${candidates.length - 2} snapshots are unreadable -- nothing to recover`);
}

// One save at a time per file. A save that comes in while one is running waits;
// if several wait, only the newest data is written (once) and all their callbacks
// get that result. Saves of different files still run side by side.
const saving = {};
function safeSaveJson(fullPath, jsonObj, callerOnDone) {
  const running = saving[fullPath];
  if (running) {
    if (!running.next) running.next = { obj: jsonObj, callbacks: [] };
    else running.next.obj = jsonObj;
    if (callerOnDone) running.next.callbacks.push(callerOnDone);
    return;
  }
  saving[fullPath] = { next: null };
  saveNow(fullPath, jsonObj, (err) => {
    const next = saving[fullPath].next;
    delete saving[fullPath];
    if (callerOnDone) { try { callerOnDone(err); } catch (cbErr) { console.error('[safeSave] save callback threw:', cbErr); } }
    if (next) safeSaveJson(fullPath, next.obj, (err2) => next.callbacks.forEach((cb) => cb(err2)));
  });
}

module.exports = { safeSaveJson, loadJsonWithFallback, setSaveObserver };
