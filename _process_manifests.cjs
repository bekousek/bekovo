'use strict';
// Process the nightly content queue. Reads manifests as BYTE-EXACT local files
// downloaded via rclone into _queue/ (no base64 transcription). For each new
// manifest: branch -> write content files -> ledger -> build -> commit -> push
// -> PR -> squash-merge. Sequential. Integrity-gated. Never touches main directly.
const fs = require('fs');
const path = require('path');
const { execSync, execFileSync } = require('child_process');
const os = require('os');

const BASE = 'C:\\Users\\bekon\\bekovo';
const QDIR = path.join(BASE, '_queue');
const GH_PATH = 'C:\\Program Files\\GitHub CLI\\gh.exe';

// Auto-discover manifests to process: every manifest-*.json in _queue/ whose
// manifestId isn't already in .routine/processed.json, in filename order
// (manifestId is date-prefixed, so this is date order). driveId is left blank —
// rclone copy doesn't hand us per-file Drive IDs for free, and the audit trail
// already tolerates "" (see existing processed.json history entries).
function discoverManifests() {
  const processed = readProcessed();
  let files;
  try {
    files = fs.readdirSync(QDIR).filter(f => /^manifest-.*\.json$/.test(f)).sort();
  } catch (e) {
    console.error(`Cannot read ${QDIR}: ${e.message}`);
    return [];
  }
  const out = [];
  for (const file of files) {
    let manifestId = null;
    try {
      manifestId = JSON.parse(fs.readFileSync(path.join(QDIR, file), 'utf-8')).manifestId;
    } catch {
      // Unparseable — enqueue anyway so the main loop's parse-error path records it as invalid.
    }
    // Fall back to the filename-derived id for malformed manifests with no
    // manifestId, so a manifest blacklisted under that id isn't re-enqueued
    // every run.
    const id = manifestId || deriveIdFromFilename(file);
    if (!processed.processedIds.includes(id)) out.push({ driveId: '', file });
  }
  return out;
}

const MANIFESTS = discoverManifests();

function run(cmd, opts = {}) {
  return execSync(cmd, {
    cwd: BASE,
    encoding: 'utf-8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 300000,
    ...opts
  }).toString().trim();
}

// Like run(), but takes argv as an array and never goes through a shell —
// manifest-controlled strings (branch/commit/prTitle, ultimately sourced from
// a Google Drive folder) are passed as literal argv, so shell metacharacters
// (&, |, %, ", `) in them can't be interpreted. No escaping needed either.
function runFile(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    cwd: BASE,
    encoding: 'utf-8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 300000,
    ...opts
  }).toString().trim();
}

const BRANCH_RE = /^routine\/nightly-[a-z0-9-]+$/;
const MAX_TEXT_LEN = 500;
// eslint-disable-next-line no-control-regex
const HAS_CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F]/; // allow \t \n, reject the rest

const MANIFEST_ID_RE = /^\d{4}-\d{2}-\d{2}-[a-z0-9-]+--[a-z0-9-]+$/;

function validateManifestFields(manifest) {
  if (manifest.version !== 1) {
    return `bad version: ${JSON.stringify(manifest.version)}`;
  }
  if (typeof manifest.manifestId !== 'string' || !MANIFEST_ID_RE.test(manifest.manifestId)) {
    return `bad manifestId: ${JSON.stringify(manifest.manifestId)}`;
  }
  if (typeof manifest.branch !== 'string' || !BRANCH_RE.test(manifest.branch)) {
    return `bad branch: ${JSON.stringify(manifest.branch)}`;
  }
  if (typeof manifest.commit !== 'string' || manifest.commit.length === 0 || manifest.commit.length > MAX_TEXT_LEN || HAS_CONTROL_CHARS.test(manifest.commit)) {
    return 'bad commit message (empty, too long, or contains control chars)';
  }
  if (typeof manifest.prTitle !== 'string' || manifest.prTitle.length === 0 || manifest.prTitle.length > MAX_TEXT_LEN || HAS_CONTROL_CHARS.test(manifest.prTitle)) {
    return 'bad prTitle (empty, too long, or contains control chars)';
  }
  return null;
}

function getGHToken() {
  try {
    const result = execSync('git credential fill', {
      cwd: BASE,
      input: 'protocol=https\nhost=github.com\n\n',
      encoding: 'utf-8',
      timeout: 10000
    });
    const match = result.match(/password=(.+)/);
    return match ? match[1].trim() : null;
  } catch (e) {
    return null;
  }
}

function readProcessed() {
  const p = path.join(BASE, '.routine', 'processed.json');
  try { return JSON.parse(fs.readFileSync(p, 'utf-8')); }
  catch { return { processedIds: [], history: [] }; }
}

function writeProcessed(data) {
  fs.writeFileSync(path.join(BASE, '.routine', 'processed.json'), JSON.stringify(data, null, 2) + '\n', 'utf-8');
}

function readLedger() {
  const p = path.join(BASE, '.routine', 'ledger.json');
  try { return JSON.parse(fs.readFileSync(p, 'utf-8')); }
  catch { return { history: [], lastPicked: null }; }
}

function writeLedger(data) {
  fs.writeFileSync(path.join(BASE, '.routine', 'ledger.json'), JSON.stringify(data, null, 2) + '\n', 'utf-8');
}

function deriveIdFromFilename(file) {
  const m = /^manifest-(.+)\.json$/.exec(file);
  return m ? m[1] : file;
}

// Permanently blacklists a manifest as invalid so it's never retried — per
// process-queue.md section 4, validation failures are terminal, unlike
// operational failures (build/sanity/branch-collision/push) which are retried
// nightly since they may be transient.
function markInvalid(manifestId, status, extra = {}) {
  const p = readProcessed();
  if (!p.processedIds.includes(manifestId)) p.processedIds.push(manifestId);
  p.history.push({ manifestId, status, processedAt: new Date().toISOString(), ...extra });
  writeProcessed(p);
}

const results = [];

for (const m of MANIFESTS) {
  let manifest;
  try {
    const json = fs.readFileSync(path.join(QDIR, m.file), 'utf-8');
    manifest = JSON.parse(json);
  } catch (e) {
    console.error(`READ/PARSE ERROR for ${m.file}: ${e.message}`);
    markInvalid(deriveIdFromFilename(m.file), 'invalid-parse-error', { error: e.message });
    results.push({ id: m.file, status: 'parse-error', error: e.message });
    continue;
  }

  // A malformed manifest may have no manifestId at all — key blacklisting off
  // the filename-derived id instead, so it's recorded once and never retried
  // (and processedIds never accumulates a null on every nightly run).
  const blacklistId = manifest.manifestId || deriveIdFromFilename(m.file);

  const processed = readProcessed();
  if (processed.processedIds.includes(blacklistId)) {
    console.log(`SKIP already processed: ${blacklistId}`);
    results.push({ id: blacklistId, status: 'already-processed' });
    continue;
  }

  // INTEGRITY GATE: a manifest only proceeds if its file count matches the
  // declared item count and every file's content is valid JSON with the
  // required identity fields and an allowed path. On any mismatch we skip —
  // no branch, no commit, no merge.
  const expectedItems = manifest.ledgerEntry && manifest.ledgerEntry.items;
  if (typeof expectedItems !== 'number' || manifest.files.length !== expectedItems) {
    console.error(`INTEGRITY FAIL ${blacklistId}: files=${manifest.files.length} but ledgerEntry.items=${expectedItems}. SKIPPING.`);
    markInvalid(blacklistId, 'invalid-integrity', { files: manifest.files.length, expected: expectedItems });
    results.push({ id: manifest.manifestId, status: 'integrity-fail', files: manifest.files.length, expected: expectedItems });
    continue;
  }
  let integrityOk = true;
  for (const file of manifest.files) {
    if (!/^src\/content\/(experiments|activities|materials|homework)\/[a-z0-9-]+\.json$/.test(file.path)) {
      console.error(`INTEGRITY FAIL ${manifest.manifestId}: bad path ${file.path}`);
      integrityOk = false; break;
    }
    try {
      const c = JSON.parse(file.content);
      if (!c.id || !c.subtopicId || !c.topicId) { integrityOk = false; break; }
    } catch { integrityOk = false; break; }
  }
  if (!integrityOk) {
    console.error(`INTEGRITY FAIL ${manifest.manifestId}: bad file content/path. SKIPPING.`);
    markInvalid(blacklistId, 'invalid-integrity-content');
    results.push({ id: manifest.manifestId, status: 'integrity-fail-content' });
    continue;
  }

  // FIELD VALIDATION: branch/commit/prTitle end up as git/gh argv (or,
  // historically, in a shell string) — reject anything that isn't a plain
  // routine branch slug or a reasonably-sized, control-char-free text before
  // it's used for anything.
  const fieldError = validateManifestFields(manifest);
  if (fieldError) {
    console.error(`FIELD VALIDATION FAIL ${manifest.manifestId}: ${fieldError}. SKIPPING.`);
    markInvalid(blacklistId, 'invalid-field', { error: fieldError });
    results.push({ id: manifest.manifestId, status: 'field-validation-fail', error: fieldError });
    continue;
  }

  console.log(`\n=== Processing: ${manifest.manifestId} (${manifest.files.length} files) ===`);

  // Branch
  try {
    run('git checkout main');
    try { runFile('git', ['branch', '-D', manifest.branch]); } catch {}
    runFile('git', ['checkout', '-b', manifest.branch]);
  } catch (e) {
    console.error(`Branch error: ${e.message.substring(0, 200)}`);
    results.push({ id: manifest.manifestId, status: 'branch-error' });
    try { run('git checkout main'); } catch {}
    continue;
  }

  // Write files (normalized JSON)
  let filesWritten = 0, fileError = null;
  try {
    for (const file of manifest.files) {
      const filePath = path.join(BASE, file.path);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const content = JSON.stringify(JSON.parse(file.content), null, 2) + '\n';
      fs.writeFileSync(filePath, content, 'utf-8');
      filesWritten++;
    }
    console.log(`Wrote ${filesWritten} files`);
  } catch (e) {
    fileError = e;
    console.error(`File write error at file ${filesWritten}: ${e.message}`);
  }
  if (fileError) {
    try { run('git checkout main'); runFile('git', ['branch', '-D', manifest.branch]); } catch {}
    results.push({ id: manifest.manifestId, status: 'file-error', error: fileError.message });
    continue;
  }

  // Ledger
  try {
    const ledger = readLedger();
    if (!ledger.history) ledger.history = [];
    ledger.history.push(manifest.ledgerEntry);
    ledger.lastPicked = manifest.ledgerEntry.date;
    writeLedger(ledger);
    console.log('Ledger updated');
  } catch (e) {
    console.error(`Ledger error: ${e.message}`);
  }

  // Build (2 attempts)
  let buildOk = false;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      console.log(`Build attempt ${attempt}...`);
      // Default V8 old-space (~4GB) is too small for this site's static build
      // (1875+ pages) and OOMs even with zero new content (confirmed on clean
      // main) — bump the heap for this child process only, nothing persisted.
      run('npm run build', { timeout: 180000, env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=8192' } });
      buildOk = true;
      console.log('Build OK');
      break;
    } catch (e) {
      console.error(`Build attempt ${attempt} failed: ${e.message.substring(0, 300)}`);
    }
  }
  if (!buildOk) {
    console.error('Build failed twice, skipping');
    try { run('git checkout main'); runFile('git', ['branch', '-D', manifest.branch]); } catch {}
    results.push({ id: manifest.manifestId, status: 'build-failed' });
    continue;
  }

  // Stage only what the routine itself writes. Using explicit paths (not `git
  // add -A`/`.`) means whatever else is dirty in the working tree — e.g. a
  // large unrelated in-progress redesign sitting uncommitted on main — never
  // enters the index and can't ride along into this commit.
  try {
    run('git add src/content/experiments src/content/activities src/content/materials src/content/homework');
    run('git add -f .routine/ledger.json');
  } catch (e) {
    console.error(`git add error: ${e.message.substring(0, 300)}`);
    try { run('git reset'); run('git checkout main'); runFile('git', ['branch', '-D', manifest.branch]); } catch {}
    results.push({ id: manifest.manifestId, status: 'add-error' });
    continue;
  }

  // Sanity: only allowed paths are STAGED. Checking the staged diff (not the
  // full working-tree diff) means pre-existing unstaged/unrelated dirt in the
  // tree can't fail this check — only what's actually about to be committed
  // matters here.
  try {
    const staged = run('git diff --cached --name-only').split('\n').filter(Boolean);
    // .claude/settings.local.json may already be staged as a deletion from
    // before this routine ran (an intentional pre-existing untrack-this-
    // gitignored-file action) — carrying it into the first routine commit is
    // harmless, and it won't reappear once committed.
    const allowedExact = new Set(['.routine/ledger.json', '.claude/settings.local.json']);
    const bad = staged.filter(p => !/^src\/content\/(experiments|activities|materials|homework)\//.test(p) && !allowedExact.has(p));
    if (bad.length) {
      console.error(`Sanity FAIL: unexpected staged paths: ${bad.join(', ')}`);
      run('git reset'); run('git checkout main'); runFile('git', ['branch', '-D', manifest.branch]);
      results.push({ id: manifest.manifestId, status: 'sanity-fail', bad });
      continue;
    }
  } catch (e) {
    console.error(`Sanity check error: ${e.message.substring(0, 200)}`);
  }

  // Commit + push
  try {
    runFile('git', ['commit', '-m', manifest.commit]);
    runFile('git', ['push', '-u', 'origin', manifest.branch]);
    console.log('Pushed branch');
  } catch (e) {
    console.error(`Commit/push error: ${e.message.substring(0, 300)}`);
    try { run('git checkout main'); } catch {}
    results.push({ id: manifest.manifestId, status: 'push-error' });
    continue;
  }

  // PR + squash-merge
  const token = getGHToken();
  if (!token) {
    console.error('Could not get GH token');
    results.push({ id: manifest.manifestId, status: 'no-token', branch: manifest.branch });
    run('git checkout main');
    continue;
  }
  const env = { ...process.env, GH_TOKEN: token };
  const tmpBodyPath = path.join(os.tmpdir(), `pr_body_${Date.now()}.md`);
  fs.writeFileSync(tmpBodyPath, manifest.prBody || '', 'utf-8');

  let prUrl = '';
  try {
    prUrl = runFile(GH_PATH, ['pr', 'create', '--title', manifest.prTitle, '--body-file', tmpBodyPath, '--base', 'main', '--head', manifest.branch], { env });
    console.log(`PR created: ${prUrl}`);
  } catch (e) {
    console.error(`PR create error: ${e.message.substring(0, 300)}`);
    const p2 = readProcessed();
    p2.processedIds.push(manifest.manifestId);
    p2.history.push({ manifestId: manifest.manifestId, subtopic: manifest.subtopic, branch: manifest.branch, prUrl: '', merged: false, processedAt: new Date().toISOString(), driveFileId: m.driveId, note: 'pr-create-failed' });
    writeProcessed(p2);
    results.push({ id: manifest.manifestId, status: 'pr-create-failed', branch: manifest.branch });
    run('git checkout main');
    continue;
  }

  let merged = false;
  try {
    runFile(GH_PATH, ['pr', 'merge', '--squash', '--delete-branch'], { env });
    merged = true;
    console.log('PR merged (squash)');
  } catch (e) {
    console.error(`PR merge error: ${e.message.substring(0, 300)}`);
  }

  // Mark processed
  const processed2 = readProcessed();
  processed2.processedIds.push(manifest.manifestId);
  processed2.history.push({
    manifestId: manifest.manifestId,
    subtopic: manifest.subtopic,
    branch: manifest.branch,
    prUrl, merged,
    processedAt: new Date().toISOString(),
    driveFileId: m.driveId
  });
  writeProcessed(processed2);

  // Back to main
  try {
    run('git checkout main');
    run('git pull --ff-only origin main');
  } catch (e) {
    console.error(`Checkout main error: ${e.message.substring(0, 200)}`);
    try { run('git checkout main'); } catch {}
  }

  results.push({ id: manifest.manifestId, status: merged ? 'merged' : 'pr-open', prUrl });
  console.log(`DONE: ${manifest.manifestId} => ${merged ? 'merged' : 'PR open'}`);
}

// Summary
console.log('\n========== SUMMARY ==========');
const merged_n = results.filter(r => r.status === 'merged').length;
const pr_open_n = results.filter(r => r.status === 'pr-open').length;
const skipped_n = results.filter(r => !['merged', 'pr-open', 'already-processed'].includes(r.status)).length;
console.log(`Merged: ${merged_n}, PR open: ${pr_open_n}, Skipped/other: ${skipped_n}`);
for (const r of results) {
  const url = r.prUrl ? ` => ${r.prUrl}` : '';
  console.log(`  ${r.id}: ${r.status}${url}`);
}
console.log('\nDone. Remember: git stash pop  (if STASHED=1)');
