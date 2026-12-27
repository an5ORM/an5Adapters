#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const REPO = 'N2FlowJS/nbase';
const SDK_PATH = 'sdk/nodejs';
const FILES = [
  { remote: `${SDK_PATH}/src/index.js`, local: 'index.js' },
  { remote: `${SDK_PATH}/types/index.d.ts`, local: 'index.d.ts' },
  { remote: `${SDK_PATH}/package.json`, local: 'package.json' },
];

const ADAPTER_ROOT = path.resolve(__dirname, '..');
const NBASE_DIR = path.join(ADAPTER_ROOT, 'typescript', 'src', 'nbase');
const VENDOR_DIR = path.join(NBASE_DIR, 'vendor');
const MANIFEST_PATH = path.join(NBASE_DIR, 'upstream.json');

function sha256(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function parseArgs(argv) {
  const args = { check: false, offline: false, ref: 'main' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') args.check = true;
    else if (arg === '--offline') args.offline = true;
    else if (arg === '--ref' && argv[i + 1]) {
      args.ref = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--ref=')) {
      args.ref = arg.slice('--ref='.length);
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/sync-nbase-sdk.js [--check] [--offline] [--ref <branch|tag|sha>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!/^[A-Za-z0-9._/-]{1,128}$/.test(args.ref)) {
    throw new Error(`Invalid git ref: ${args.ref}`);
  }
  return args;
}

function githubHeaders() {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'an5-adapters-nbase-sync',
  };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function fetchText(url, headers = {}) {
  const response = await fetch(url, { headers, redirect: 'error' });
  if (!response.ok) {
    throw new Error(`GitHub request failed (${response.status}): ${url}`);
  }
  return response.text();
}

async function resolveCommitSha(ref) {
  if (/^[0-9a-f]{40}$/i.test(ref)) return ref.toLowerCase();
  const apiUrl = `https://api.github.com/repos/${REPO}/commits/${encodeURIComponent(ref)}`;
  const raw = await fetchText(apiUrl, githubHeaders());
  const data = JSON.parse(raw);
  if (!data || typeof data.sha !== 'string' || !/^[0-9a-f]{40}$/i.test(data.sha)) {
    throw new Error(`Unexpected commit payload from ${apiUrl}`);
  }
  return data.sha.toLowerCase();
}

function readManifest() {
  if (!fs.existsSync(MANIFEST_PATH)) {
    throw new Error(`Missing upstream manifest: ${MANIFEST_PATH}`);
  }
  return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
}

function verifyLocalVendor(manifest) {
  const errors = [];
  if (manifest.repo !== REPO || manifest.sdkPath !== SDK_PATH) {
    errors.push(`Unexpected upstream source: ${manifest.repo}/${manifest.sdkPath}`);
  }
  if (!manifest.commitSha || !/^[0-9a-f]{40}$/i.test(manifest.commitSha)) {
    errors.push(`Invalid pinned commitSha: ${manifest.commitSha}`);
  }
  for (const file of FILES) {
    const filePath = path.join(VENDOR_DIR, file.local);
    if (!fs.existsSync(filePath)) {
      errors.push(`Missing vendored file: ${path.relative(ADAPTER_ROOT, filePath)}`);
      continue;
    }
    const actual = sha256(fs.readFileSync(filePath));
    const expected = manifest.files && manifest.files[file.local] && manifest.files[file.local].sha256;
    if (actual !== expected) {
      errors.push(`Checksum mismatch for ${file.local}: expected ${expected}, got ${actual}`);
    }
  }
  return errors;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.check) {
    const manifest = readManifest();
    const localErrors = verifyLocalVendor(manifest);
    if (localErrors.length > 0) {
      throw new Error(`NBase vendor verification failed:\n- ${localErrors.join('\n- ')}`);
    }
    if (args.offline) {
      console.log(`NBase SDK vendor OK (offline, pinned to ${REPO}@${manifest.commitSha.slice(0, 7)})`);
      return;
    }
    const remoteSha = await resolveCommitSha(args.ref);
    const drift = [];
    for (const file of FILES) {
      const url = `https://raw.githubusercontent.com/${REPO}/${remoteSha}/${file.remote}`;
      const content = await fetchText(url);
      const remoteHash = sha256(Buffer.from(content, 'utf8'));
      const localHash = manifest.files[file.local].sha256;
      if (remoteHash !== localHash) {
        drift.push(`${file.remote} (${localHash.slice(0, 12)} -> ${remoteHash.slice(0, 12)})`);
      }
    }
    if (drift.length > 0) {
      throw new Error(
        `NBase SDK drift detected against ${REPO}@${remoteSha.slice(0, 7)}:\n- ${drift.join('\n- ')}\nRun: npm run sync:nbase -w an5Adapters`,
      );
    }
    console.log(
      `NBase SDK up to date with GitHub ${REPO}@${remoteSha.slice(0, 7)} (pinned ${manifest.commitSha.slice(0, 7)})`,
    );
    return;
  }

  const commitSha = await resolveCommitSha(args.ref);
  fs.mkdirSync(VENDOR_DIR, { recursive: true });
  const fileMeta = {};
  for (const file of FILES) {
    const url = `https://raw.githubusercontent.com/${REPO}/${commitSha}/${file.remote}`;
    const content = await fetchText(url);
    const buf = Buffer.from(content, 'utf8');
    fs.writeFileSync(path.join(VENDOR_DIR, file.local), buf);
    fileMeta[file.local] = {
      remotePath: file.remote,
      sha256: sha256(buf),
      bytes: buf.length,
    };
  }

  const manifest = {
    repo: REPO,
    sdkPath: SDK_PATH,
    ref: args.ref,
    commitSha,
    sourceUrl: `https://github.com/${REPO}/tree/${commitSha}/${SDK_PATH}`,
    syncedAt: new Date().toISOString(),
    files: fileMeta,
  };
  fs.writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`Synced NBase SDK directly from GitHub ${REPO}@${commitSha.slice(0, 7)} -> typescript/src/nbase/vendor/`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
