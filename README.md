# NeuroValkey Agents

Valkey as the Nervous System for a multi-agent AI workflow.

This project demonstrates a 3-agent swarm (Researcher -> Writer -> Editor) coordinated entirely through Valkey using:

- Pub/Sub for event-driven orchestration
- Valkey Search vector KNN for semantic memory retrieval
- Valkey JSON for global run state and document snapshots
- Hashes for high-throughput fact + embedding storage

It also includes a presentation-grade web dashboard to visualize keyspace, index telemetry, raw JSON, event flow, and process logs in real time.

<img width="3222" height="3802" alt="neurovalkey-demo" src="https://github.com/user-attachments/assets/bbba10e6-5e34-47f4-a744-c2b6dbd4abc3" />

## Stack

- Runtime: Node.js (CommonJS)
- Data plane: Valkey + Valkey Search + Valkey JSON
- Valkey client: `iovalkey`
- LLM + embeddings: OpenAI API (`openai` npm package)
- UI backend: `express`
- UI frontend: vanilla HTML/CSS/JS
- Terminal visuals: `chalk`, `ora`
- Local infra: Docker Compose

## Project Structure

```txt
.
├── swarm.js                 # Core agent orchestration demo
├── ui-server.js             # API + UI host for real-time visualization
├── docker-compose.yml       # Valkey + Redis Insight services
├── public/
│   ├── index.html           # Dashboard layout
│   ├── styles.css           # Monochrome presentation styling
│   └── app.js               # Live polling and rendering logic
```

## Architecture

```mermaid
flowchart LR
  U[User Topic Input] --> VS[(Valkey Pub/Sub: topic-submitted)]

  VS --> R[Agent 1: Researcher]
  R -->|facts + embeddings| H[(fact:* Hash Keys)]
  R -->|run status| J[(swarm:manifest:global JSON)]
  R --> VSC[(Valkey Pub/Sub: research-complete)]

  VSC --> W[Agent 2: Writer]
  W -->|KNN query| IDX[(FT.SEARCH idx:research_facts)]
  IDX --> H
  W -->|draft| JD[(swarm:draft:* JSON)]
  W --> J
  W --> VSW[(Valkey Pub/Sub: writing-complete)]

  VSW --> E[Agent 3: Editor]
  E -->|final grade + feedback| JF[(swarm:final:* JSON)]
  E --> J

  UI[Dashboard UI] --> API[ui-server.js /api/state]
  API --> J
  API --> JD
  API --> JF
  API --> H
  API --> IDX
```

## Agent Workflow

1. User submits a research topic.
2. Researcher agent subscribes to `topic-submitted`, generates 3 facts, embeds each fact, stores them in `fact:*` hashes.
3. Writer agent subscribes to `research-complete`, runs semantic KNN search against the vector index, builds a concise summary, stores draft in JSON.
4. Editor agent subscribes to `writing-complete`, reads draft JSON, grades it, stores final output JSON.
5. Global Manifest JSON tracks lifecycle status and event history.

## Data Model (Valkey)

### Hash Keys (`fact:*`)

- `text` (fact sentence)
- `topic` (normalized tag)
- `agent` (`researcher`)
- `embedding` (`FLOAT32` vector bytes)

### JSON Keys

- `swarm:manifest:global`
  - run metadata, status, event timeline, pointers to draft/final keys
- `swarm:draft:<runId>`
  - generated summary + context
- `swarm:final:<runId>`
  - final graded output + feedback

## Key Implementation Snippets

### Create vector index (raw command)

```js
await this.commandClient.call(
  'FT.CREATE',
  this.indexName,
  'ON', 'HASH',
  'PREFIX', '1', 'fact:',
  'SCHEMA',
  'topic', 'TAG',
  'agent', 'TAG',
  'embedding', 'VECTOR', 'FLAT', '6',
  'TYPE', 'FLOAT32',
  'DIM', String(CONFIG.embeddingDim),
  'DISTANCE_METRIC', 'COSINE'
);
```

### Semantic KNN query

```js
const response = await this.commandClient.call(
  'FT.SEARCH',
  this.indexName,
  `*=>[KNN ${k} @embedding $vec AS score]`,
  'PARAMS', '2', 'vec', vector,
  'NOCONTENT',
  'DIALECT', '2'
);
```

### JSON state updates

```js
await this.commandClient.call('JSON.SET', key, '$', JSON.stringify(value));
const raw = await this.commandClient.call('JSON.GET', key, '$');
```

## Run Locally

### 1. Infrastructure

```bash
docker compose up -d
```

### 2. Install dependencies

```bash
npm install
```

### 3. Configure env

```bash
cp .env.example .env
# set OPENAI_API_KEY
```

### 4. Run terminal demo

```bash
node swarm.js
```

### 5. Run web dashboard

```bash
npm run ui
# open http://localhost:3055
```

## Contributing

### Fork workflow

1. Fork this repository.
2. Create a feature branch: `git checkout -b feat/your-feature`.
3. Run app locally and verify both `swarm.js` and UI behavior.
4. Commit with clear scope.
5. Open a PR with:
   - problem statement
   - approach
   - testing notes
   - screenshots/GIF for UI changes

### Suggested contribution areas

- Add agent retry + dead-letter queue behavior
- Add multi-topic batch mode and run history
- Add real-time updates via Server-Sent Events/WebSockets instead of polling
- Add semantic memory pruning/TTL policies
- Add role-specific system prompts and evaluation metrics
- Add test suite for Valkey command compatibility across module versions
- Add OpenTelemetry traces for full run observability

## Potential Feature Roadmap

- RBAC + API keys for dashboard run controls
- Multi-tenant namespace strategy (`tenant:<id>:...`)
- Distributed workers instead of single-process subscriptions
- Dynamic agent graph (N agents) with manifest-defined workflow edges
- Hybrid memory: recent context cache + long-term vector memory

## Troubleshooting

- `Invalid field type ... TEXT`: Some module variants reject TEXT schema usage in this setup. Current implementation uses `TAG + VECTOR` and fetches full fact text from hash keys.
- `Unexpected argument SORTBY`: Some variants reject `SORTBY` in KNN search syntax. Current query relies on KNN default distance ordering.
- `OPENAI_API_KEY missing`: Set it in `.env`.

## License

MITNC-1.1: MIT-style terms plus a No Capture clause.

Use, copy, modify, merge, publish, distribute and sell this freely, commercial use included.

It is not OSI open source. A lab that trains on public knowledge and then restricts public
research, or VIP-gates frontier models to a hand-picked few, is excluded from the license
until that conduct has been cured publicly for 30 consecutive days.

See [LICENSE](LICENSE) for the full text.
