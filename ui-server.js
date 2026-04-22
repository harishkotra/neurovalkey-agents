#!/usr/bin/env node

require('dotenv').config();

const path = require('path');
const express = require('express');
const { spawn } = require('child_process');
const Valkey = require('iovalkey');

const CONFIG = {
  port: Number(process.env.UI_PORT || 3055),
  manifestKey: process.env.MANIFEST_KEY || 'swarm:manifest:global',
  valkeyUrl: process.env.VALKEY_URL || 'redis://127.0.0.1:6379',
  indexName: process.env.VALKEY_INDEX || 'idx:research_facts',
};

const app = express();
const valkey = new Valkey(CONFIG.valkeyUrl);

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

let runProcess = null;
let runMeta = {
  running: false,
  startedAt: null,
  endedAt: null,
  exitCode: null,
  topic: null,
};

let logSeq = 0;
const logs = [];

function stripAnsiAndNoise(line) {
  return line
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/[\u2800-\u28ff]/g, '')
    .replace(/\r/g, '')
    .trim();
}

function pushLog(level, message) {
  const cleaned = stripAnsiAndNoise(message);
  if (!cleaned) return;

  logSeq += 1;
  logs.push({
    id: logSeq,
    at: new Date().toISOString(),
    level,
    message: cleaned,
  });

  if (logs.length > 500) {
    logs.shift();
  }
}

function pairsToObject(arr) {
  const out = {};
  if (!Array.isArray(arr)) return out;
  for (let i = 0; i < arr.length; i += 2) {
    const key = arr[i];
    out[key] = arr[i + 1];
  }
  return out;
}

async function getJson(key) {
  const raw = await valkey.call('JSON.GET', key, '$');
  if (!raw) return null;
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed[0] : parsed;
}

async function scanKeys(pattern, limit = 100) {
  let cursor = '0';
  const keys = [];

  do {
    const reply = await valkey.scan(cursor, 'MATCH', pattern, 'COUNT', '50');
    cursor = String(reply[0]);
    keys.push(...reply[1]);
    if (keys.length >= limit) break;
  } while (cursor !== '0');

  return keys.slice(0, limit);
}

async function getIndexInfo() {
  try {
    const raw = await valkey.call('FT.INFO', CONFIG.indexName);
    const info = pairsToObject(raw);
    return {
      indexName: CONFIG.indexName,
      numDocs: Number(info.num_docs || 0),
      numRecords: Number(info.num_records || 0),
      indexingFailures: Number(info.hash_indexing_failures || 0),
      bytesPerRecordAvg: Number(info.bytes_per_record_avg || 0),
      raw: info,
    };
  } catch (error) {
    return {
      indexName: CONFIG.indexName,
      error: error.message,
    };
  }
}

async function getState() {
  const state = {
    manifest: null,
    draft: null,
    final: null,
    facts: [],
    run: runMeta,
    now: new Date().toISOString(),
    connected: false,
    storage: {
      keys: [],
      index: null,
      manifestRaw: null,
      draftRaw: null,
      finalRaw: null,
      factsRaw: [],
    },
  };

  try {
    await valkey.ping();
    state.connected = true;

    const manifest = await getJson(CONFIG.manifestKey);
    state.manifest = manifest;
    state.storage.manifestRaw = manifest;

    if (manifest?.draftKey) {
      state.draft = await getJson(manifest.draftKey);
      state.storage.draftRaw = state.draft;
    }

    if (manifest?.finalKey) {
      state.final = await getJson(manifest.finalKey);
      state.storage.finalRaw = state.final;
    }

    const [swarmKeys, factKeysScanned] = await Promise.all([
      scanKeys('swarm:*', 60),
      scanKeys('fact:*', 60),
    ]);

    const allKeys = [...new Set([CONFIG.manifestKey, ...swarmKeys, ...factKeysScanned])];
    for (const key of allKeys) {
      const type = await valkey.type(key);
      state.storage.keys.push({ key, type });
    }

    const factKeys = Array.isArray(manifest?.factKeys) && manifest.factKeys.length
      ? manifest.factKeys
      : factKeysScanned;

    for (const key of factKeys.slice(0, 12)) {
      const [text, topic, agent] = await valkey.hmget(key, 'text', 'topic', 'agent');
      const embeddingBytes = Number(await valkey.call('HSTRLEN', key, 'embedding'));

      const row = { key, text, topic, agent, embeddingBytes };
      state.facts.push(row);
      state.storage.factsRaw.push(row);
    }

    state.storage.index = await getIndexInfo();
  } catch (error) {
    state.error = error.message;
  }

  return state;
}

app.get('/api/health', async (_req, res) => {
  try {
    await valkey.ping();
    return res.json({ ok: true, valkey: 'up' });
  } catch (error) {
    return res.status(500).json({ ok: false, error: error.message });
  }
});

app.get('/api/state', async (_req, res) => {
  const state = await getState();
  res.json(state);
});

app.get('/api/logs', (req, res) => {
  const since = Number(req.query.since || 0);
  const data = logs.filter((entry) => entry.id > since);
  res.json({ entries: data, latest: logSeq });
});

app.post('/api/run', async (req, res) => {
  if (runProcess) {
    return res.status(409).json({ ok: false, error: 'A run is already in progress.' });
  }

  const topic = String(req.body?.topic || '').trim() || 'The impact of Valkey on the open source ecosystem';

  runMeta = {
    running: true,
    startedAt: new Date().toISOString(),
    endedAt: null,
    exitCode: null,
    topic,
  };

  logs.length = 0;
  logSeq = 0;
  pushLog('system', `Starting swarm for topic: ${topic}`);

  const child = spawn('node', ['swarm.js', topic], {
    cwd: __dirname,
    env: {
      ...process.env,
      FORCE_COLOR: '0',
      NO_COLOR: '1',
    },
  });

  runProcess = child;

  child.stdout.on('data', (chunk) => {
    const text = chunk.toString();
    text.split('\n').forEach((line) => pushLog('stdout', line));
  });

  child.stderr.on('data', (chunk) => {
    const text = chunk.toString();
    text.split('\n').forEach((line) => pushLog('stderr', line));
  });

  child.on('close', (code) => {
    runMeta.running = false;
    runMeta.endedAt = new Date().toISOString();
    runMeta.exitCode = code;
    pushLog('system', `Swarm process exited with code ${code}`);
    runProcess = null;
  });

  return res.json({ ok: true, topic });
});

app.post('/api/stop', (_req, res) => {
  if (!runProcess) {
    return res.status(404).json({ ok: false, error: 'No active run to stop.' });
  }

  runProcess.kill('SIGTERM');
  pushLog('system', 'Stop requested: sent SIGTERM to swarm process.');
  res.json({ ok: true });
});

app.listen(CONFIG.port, () => {
  console.log(`NeuroValkey UI server running on http://localhost:${CONFIG.port}`);
});
