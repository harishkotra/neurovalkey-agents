const dom = {
  topic: document.getElementById('topic'),
  runBtn: document.getElementById('run-btn'),
  stopBtn: document.getElementById('stop-btn'),
  runPill: document.getElementById('run-pill'),
  manifestStatus: document.getElementById('manifest-status'),
  facts: document.getElementById('facts'),
  draft: document.getElementById('draft'),
  grade: document.getElementById('grade'),
  feedback: document.getElementById('feedback'),
  events: document.getElementById('events'),
  logs: document.getElementById('logs'),
  researcher: document.getElementById('agent-researcher'),
  writer: document.getElementById('agent-writer'),
  editor: document.getElementById('agent-editor'),
  keysTableBody: document.getElementById('keys-table-body'),
  manifestJson: document.getElementById('manifest-json'),
  draftJson: document.getElementById('draft-json'),
  finalJson: document.getElementById('final-json'),
  indexRaw: document.getElementById('index-raw'),
  indexStats: document.getElementById('index-stats'),
};

let latestLogId = 0;

const statusToAgentState = {
  initialized: ['active', '', ''],
  'topic-submitted': ['active', '', ''],
  'research-complete': ['complete', 'active', ''],
  'writing-complete': ['complete', 'complete', 'active'],
  complete: ['complete', 'complete', 'complete'],
};

function pretty(value) {
  return JSON.stringify(value || {}, null, 2);
}

function applyAgentState(status) {
  const [a1, a2, a3] = statusToAgentState[status] || ['', '', ''];

  [dom.researcher, dom.writer, dom.editor].forEach((el) => {
    el.classList.remove('active', 'complete');
    el.querySelector('.state').textContent = 'Waiting';
  });

  if (a1) {
    dom.researcher.classList.add(a1);
    dom.researcher.querySelector('.state').textContent = a1 === 'active' ? 'Running' : 'Done';
  }
  if (a2) {
    dom.writer.classList.add(a2);
    dom.writer.querySelector('.state').textContent = a2 === 'active' ? 'Running' : 'Done';
  }
  if (a3) {
    dom.editor.classList.add(a3);
    dom.editor.querySelector('.state').textContent = a3 === 'active' ? 'Running' : 'Done';
  }
}

function renderFacts(facts) {
  dom.facts.innerHTML = '';
  if (!facts?.length) {
    dom.facts.innerHTML = '<li>No fact hashes yet.</li>';
    return;
  }

  facts.forEach((fact) => {
    const li = document.createElement('li');
    li.textContent = `[${fact.key}] text="${fact.text || ''}" | topic=${fact.topic || '-'} | agent=${fact.agent || '-'} | embeddingBytes=${fact.embeddingBytes || 0}`;
    dom.facts.appendChild(li);
  });
}

function renderEvents(events) {
  dom.events.innerHTML = '';
  if (!events?.length) {
    dom.events.innerHTML = '<li>No events yet.</li>';
    return;
  }

  events.slice().reverse().forEach((event) => {
    const li = document.createElement('li');
    li.textContent = `${new Date(event.at).toLocaleTimeString()} | ${event.event}`;
    dom.events.appendChild(li);
  });
}

function renderKeys(keys) {
  dom.keysTableBody.innerHTML = '';
  if (!keys?.length) {
    dom.keysTableBody.innerHTML = '<tr><td colspan="2">No keys found.</td></tr>';
    return;
  }

  keys.forEach((row) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${row.key}</td><td>${row.type}</td>`;
    dom.keysTableBody.appendChild(tr);
  });
}

function renderIndex(index) {
  const stats = [
    ['Index', index?.indexName || 'n/a'],
    ['Docs', String(index?.numDocs ?? 0)],
    ['Records', String(index?.numRecords ?? 0)],
    ['Indexing Failures', String(index?.indexingFailures ?? 0)],
    ['Bytes/Record Avg', String(index?.bytesPerRecordAvg ?? 0)],
    ['Status', index?.error ? `error: ${index.error}` : 'ok'],
  ];

  dom.indexStats.innerHTML = '';
  stats.forEach(([k, v]) => {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    dom.indexStats.appendChild(dt);
    dom.indexStats.appendChild(dd);
  });

  dom.indexRaw.textContent = pretty(index?.raw || {});
}

function renderState(payload) {
  const status = payload?.manifest?.status || 'idle';
  const running = payload?.run?.running;

  dom.runPill.textContent = running ? `Running: ${payload.run.topic}` : `Idle / ${status}`;
  dom.manifestStatus.textContent = `Manifest status: ${status}`;

  applyAgentState(status);
  renderFacts(payload.facts || []);
  renderEvents(payload?.manifest?.events || []);
  renderKeys(payload?.storage?.keys || []);
  renderIndex(payload?.storage?.index || {});

  dom.draft.textContent = payload?.draft?.draft || 'No draft yet.';
  dom.grade.textContent = `Final grade: ${payload?.final?.finalGrade || 'n/a'}`;
  dom.feedback.textContent = payload?.final?.editorFeedback || 'Editor feedback will appear here.';

  dom.manifestJson.textContent = pretty(payload?.storage?.manifestRaw || {});
  dom.draftJson.textContent = pretty(payload?.storage?.draftRaw || {});
  dom.finalJson.textContent = pretty(payload?.storage?.finalRaw || {});
}

function appendLogs(entries) {
  if (!entries?.length) return;

  entries.forEach((entry) => {
    const line = `[${new Date(entry.at).toLocaleTimeString()}] ${entry.level.toUpperCase()} ${entry.message}`;
    dom.logs.textContent += `${line}\n`;
    latestLogId = Math.max(latestLogId, entry.id);
  });

  dom.logs.scrollTop = dom.logs.scrollHeight;
}

async function pollState() {
  const res = await fetch('/api/state');
  const data = await res.json();
  renderState(data);
}

async function pollLogs() {
  const res = await fetch(`/api/logs?since=${latestLogId}`);
  const data = await res.json();
  appendLogs(data.entries || []);
}

dom.runBtn.addEventListener('click', async () => {
  const topic = dom.topic.value.trim();

  const res = await fetch('/api/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic }),
  });

  const data = await res.json();
  if (!res.ok) {
    alert(data.error || 'Failed to start run.');
    return;
  }

  dom.logs.textContent = '';
  latestLogId = 0;
});

dom.stopBtn.addEventListener('click', async () => {
  const res = await fetch('/api/stop', { method: 'POST' });
  if (!res.ok) {
    const data = await res.json();
    alert(data.error || 'No active run to stop.');
  }
});

setInterval(() => {
  pollState().catch(() => {});
}, 1300);

setInterval(() => {
  pollLogs().catch(() => {});
}, 550);

pollState().catch(() => {});
pollLogs().catch(() => {});
