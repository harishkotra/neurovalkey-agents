#!/usr/bin/env node

require('dotenv').config();

const crypto = require('crypto');
const chalk = require('chalk');
const ora = require('ora');
const Valkey = require('iovalkey');
const OpenAI = require('openai');

const CONFIG = {
  valkeyUrl: process.env.VALKEY_URL || 'redis://127.0.0.1:6379',
  openaiModel: process.env.OPENAI_MODEL || 'gpt-4o-mini',
  embeddingModel: process.env.OPENAI_EMBEDDING_MODEL || 'text-embedding-3-small',
  embeddingDim: Number(process.env.OPENAI_EMBEDDING_DIM || 1536),
  indexName: process.env.VALKEY_INDEX || 'idx:research_facts',
  manifestKey: process.env.MANIFEST_KEY || 'swarm:manifest:global',
};

const CHANNELS = {
  topicSubmitted: 'topic-submitted',
  researchComplete: 'research-complete',
  writingComplete: 'writing-complete',
};

function toFloat32Buffer(vector) {
  const float32 = new Float32Array(vector);
  return Buffer.from(float32.buffer);
}

function parseJsonPayload(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return { raw };
  }
}

class ValkeySystem {
  constructor({ commandClient, openai }) {
    this.commandClient = commandClient;
    this.openai = openai;
    this.indexName = CONFIG.indexName;
    this.manifestKey = CONFIG.manifestKey;
  }

  async init() {
    await this.ensureSearchIndex();
  }

  async ensureSearchIndex() {
    let existing = [];
    try {
      existing = await this.commandClient.call('FT._LIST');
    } catch {
      throw new Error(
        'Valkey Search module is unavailable. Start valkey extensions first (docker-compose up -d).'
      );
    }

    if (existing.includes(this.indexName)) {
      return;
    }

    await this.commandClient.call(
      'FT.CREATE',
      this.indexName,
      'ON',
      'HASH',
      'PREFIX',
      '1',
      'fact:',
      'SCHEMA',
      'topic',
      'TAG',
      'agent',
      'TAG',
      'embedding',
      'VECTOR',
      'FLAT',
      '6',
      'TYPE',
      'FLOAT32',
      'DIM',
      String(CONFIG.embeddingDim),
      'DISTANCE_METRIC',
      'COSINE'
    );
  }

  async embedText(text) {
    const response = await this.openai.embeddings.create({
      model: CONFIG.embeddingModel,
      input: text,
    });

    return response.data[0].embedding;
  }

  async storeFact({ topic, text, agent = 'researcher' }) {
    const id = crypto.randomUUID();
    const key = `fact:${id}`;
    const embedding = await this.embedText(text);

    await this.commandClient.hset(
      key,
      'text',
      text,
      'topic',
      topic.replace(/\s+/g, '_').toLowerCase(),
      'agent',
      agent,
      'embedding',
      toFloat32Buffer(embedding)
    );

    return key;
  }

  async semanticSearch({ query, k = 3 }) {
    const embedding = await this.embedText(query);
    const vector = toFloat32Buffer(embedding);

    const response = await this.commandClient.call(
      'FT.SEARCH',
      this.indexName,
      `*=>[KNN ${k} @embedding $vec AS score]`,
      'PARAMS',
      '2',
      'vec',
      vector,
      'NOCONTENT',
      'DIALECT',
      '2'
    );

    const total = Number(response[0] || 0);
    const docs = [];

    for (let i = 1; i < response.length; i += 1) {
      const key = response[i];
      const [text, topic, agent] = await this.commandClient.hmget(key, 'text', 'topic', 'agent');
      docs.push({ key, text, topic, agent });
    }

    return { total, docs };
  }

  async setJson(key, value) {
    await this.commandClient.call('JSON.SET', key, '$', JSON.stringify(value));
  }

  async getJson(key) {
    const raw = await this.commandClient.call('JSON.GET', key, '$');
    if (!raw) return null;

    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed[0] : parsed;
  }

  async updateManifest(mutator) {
    const current = (await this.getJson(this.manifestKey)) || {};
    const next = typeof mutator === 'function' ? mutator(current) : { ...current, ...mutator };
    await this.setJson(this.manifestKey, next);
    return next;
  }

  async publish(channel, payload) {
    await this.commandClient.publish(channel, JSON.stringify(payload));
  }
}

class Agent {
  constructor({ name, color, channel, subscriptionClient, handler }) {
    this.name = name;
    this.color = color;
    this.channel = channel;
    this.subscriptionClient = subscriptionClient;
    this.handler = handler;
  }

  async start() {
    await this.subscriptionClient.subscribe(this.channel);
    console.log(this.color(`[${this.name}] listening on ${this.channel}`));
  }

  async onMessage(channel, message) {
    if (channel !== this.channel) return;

    const payload = parseJsonPayload(message);
    const spinner = ora({
      text: `${this.name} received ${channel}`,
      color: 'cyan',
    }).start();

    try {
      await this.handler(payload, spinner);
      spinner.succeed(`${this.name} completed ${channel}`);
    } catch (error) {
      spinner.fail(`${this.name} failed on ${channel}: ${error.message}`);
      throw error;
    }
  }
}

async function generateFacts(openai, topic) {
  const completion = await openai.chat.completions.create({
    model: CONFIG.openaiModel,
    temperature: 0.2,
    messages: [
      {
        role: 'system',
        content:
          'You are a precise research assistant. Return exactly 3 factual bullets as a JSON array of strings.',
      },
      {
        role: 'user',
        content: `Research topic: ${topic}`,
      },
    ],
  });

  const content = completion.choices[0]?.message?.content?.trim() || '[]';

  try {
    const maybeArray = JSON.parse(content);
    if (Array.isArray(maybeArray)) {
      return maybeArray.slice(0, 3).map(String);
    }
  } catch {
    // Fall back below.
  }

  return content
    .split('\n')
    .map((line) => line.replace(/^[-*\d.\s]+/, '').trim())
    .filter(Boolean)
    .slice(0, 3);
}

async function writeSummary(openai, topic, contextFacts) {
  const completion = await openai.chat.completions.create({
    model: CONFIG.openaiModel,
    temperature: 0.4,
    messages: [
      {
        role: 'system',
        content:
          'You are an expert technical writer. Write a concise, presentation-ready paragraph using only provided context facts.',
      },
      {
        role: 'user',
        content: `Topic: ${topic}\n\nContext facts:\n${contextFacts.map((f, i) => `${i + 1}. ${f}`).join('\n')}`,
      },
    ],
  });

  return completion.choices[0]?.message?.content?.trim() || 'No summary produced.';
}

async function gradeDraft(openai, draft) {
  const completion = await openai.chat.completions.create({
    model: CONFIG.openaiModel,
    temperature: 0,
    messages: [
      {
        role: 'system',
        content:
          'You are a strict editor. Return JSON only with shape: {"grade":"A|A-|B+|B|B-|C|D","feedback":"..."}.',
      },
      {
        role: 'user',
        content: `Draft:\n${draft}`,
      },
    ],
  });

  const content = completion.choices[0]?.message?.content?.trim() || '{}';
  try {
    const parsed = JSON.parse(content);
    return {
      grade: parsed.grade || 'B',
      feedback: parsed.feedback || 'Clear draft with room for tighter sourcing language.',
    };
  } catch {
    return {
      grade: 'B',
      feedback: content,
    };
  }
}

async function main() {
  const topic =
    process.argv.slice(2).join(' ') ||
    'The impact of Valkey on the open source ecosystem';

  if (!process.env.OPENAI_API_KEY) {
    throw new Error('Missing OPENAI_API_KEY in environment.');
  }

  const header = chalk.black.bgGreen(' NEUROVALKEY AGENTS COMMAND CENTER ');
  console.log(`\n${header}`);
  console.log(chalk.gray(`Topic: ${topic}`));

  const commandClient = new Valkey(CONFIG.valkeyUrl);
  const subscriptionClient = new Valkey(CONFIG.valkeyUrl);
  const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

  const system = new ValkeySystem({ commandClient, openai });
  const runId = crypto.randomUUID();
  const draftKey = `swarm:draft:${runId}`;
  const finalKey = `swarm:final:${runId}`;

  await commandClient.ping();
  await system.init();

  await system.setJson(CONFIG.manifestKey, {
    runId,
    topic,
    status: 'initialized',
    startedAt: new Date().toISOString(),
    factKeys: [],
    draftKey,
    finalKey,
    events: [],
  });

  let resolveDone;
  const finalOutput = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const researcher = new Agent({
    name: 'Agent 1 / Researcher',
    color: chalk.cyan,
    channel: CHANNELS.topicSubmitted,
    subscriptionClient,
    handler: async (payload) => {
      const facts = await generateFacts(openai, payload.topic);
      const factKeys = [];

      for (const fact of facts) {
        const key = await system.storeFact({ topic: payload.topic, text: fact, agent: 'researcher' });
        factKeys.push(key);
      }

      await system.updateManifest((manifest) => ({
        ...manifest,
        status: 'research-complete',
        factKeys,
        events: [
          ...(manifest.events || []),
          { at: new Date().toISOString(), event: CHANNELS.researchComplete, factKeys },
        ],
      }));

      await system.publish(CHANNELS.researchComplete, {
        runId,
        topic: payload.topic,
        factKeys,
      });

      console.log(chalk.cyan(`Research facts stored: ${factKeys.length}`));
    },
  });

  const writer = new Agent({
    name: 'Agent 2 / Writer',
    color: chalk.yellow,
    channel: CHANNELS.researchComplete,
    subscriptionClient,
    handler: async (payload) => {
      const search = await system.semanticSearch({
        query: `Key context for summary: ${payload.topic}`,
        k: 3,
      });

      const contextFacts = search.docs.map((doc) => doc.text).filter(Boolean);
      const summary = await writeSummary(openai, payload.topic, contextFacts);

      await system.setJson(draftKey, {
        runId,
        topic: payload.topic,
        draft: summary,
        context: contextFacts,
        createdAt: new Date().toISOString(),
      });

      await system.updateManifest((manifest) => ({
        ...manifest,
        status: 'writing-complete',
        events: [
          ...(manifest.events || []),
          { at: new Date().toISOString(), event: CHANNELS.writingComplete, draftKey },
        ],
      }));

      await system.publish(CHANNELS.writingComplete, {
        runId,
        topic: payload.topic,
        draftKey,
      });

      console.log(chalk.yellow(`Draft saved to JSON key: ${draftKey}`));
    },
  });

  const editor = new Agent({
    name: 'Agent 3 / Editor',
    color: chalk.magenta,
    channel: CHANNELS.writingComplete,
    subscriptionClient,
    handler: async () => {
      const draftDoc = await system.getJson(draftKey);
      const draftText = draftDoc?.draft || '';
      const review = await gradeDraft(openai, draftText);

      const finalDoc = {
        runId,
        topic,
        draft: draftText,
        finalGrade: review.grade,
        editorFeedback: review.feedback,
        finishedAt: new Date().toISOString(),
      };

      await system.setJson(finalKey, finalDoc);

      await system.updateManifest((manifest) => ({
        ...manifest,
        status: 'complete',
        completedAt: new Date().toISOString(),
        events: [
          ...(manifest.events || []),
          { at: new Date().toISOString(), event: 'editing-complete', finalKey, grade: review.grade },
        ],
      }));

      console.log(chalk.magenta('\nFinal Output:'));
      console.log(chalk.white(`Summary: ${finalDoc.draft}`));
      console.log(chalk.green(`Final Grade: ${finalDoc.finalGrade}`));
      console.log(chalk.gray(`Feedback: ${finalDoc.editorFeedback}`));

      resolveDone(finalDoc);
    },
  });

  const agents = [researcher, writer, editor];
  await Promise.all(agents.map((agent) => agent.start()));

  subscriptionClient.on('message', async (channel, message) => {
    for (const agent of agents) {
      await agent.onMessage(channel, message);
    }
  });

  const bootSpinner = ora({ text: 'Publishing initial research topic...', color: 'green' }).start();

  await system.updateManifest((manifest) => ({
    ...manifest,
    status: 'topic-submitted',
    events: [
      ...(manifest.events || []),
      { at: new Date().toISOString(), event: CHANNELS.topicSubmitted, topic },
    ],
  }));

  await system.publish(CHANNELS.topicSubmitted, { runId, topic });
  bootSpinner.succeed('Topic published. Swarm is active.');

  const result = await finalOutput;

  const manifest = await system.getJson(CONFIG.manifestKey);
  console.log(chalk.black.bgBlue('\n GLOBAL MANIFEST '));
  console.log(JSON.stringify(manifest, null, 2));

  await Promise.all([subscriptionClient.unsubscribe(), commandClient.quit(), subscriptionClient.quit()]);
  return result;
}

main().catch(async (error) => {
  console.error(chalk.red(`\n[Swarm Error] ${error.message}`));
  process.exitCode = 1;
});
