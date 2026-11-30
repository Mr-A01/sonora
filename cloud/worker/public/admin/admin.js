/**
 * Admin SPA. Talks only to the Worker API. No secrets are stored here:
 * the session lives in an HttpOnly cookie and the CSRF token is a cookie too.
 */
'use strict';
const API = (window.SONORA_API_BASE || '').replace(/\/$/, '');
const state = { csrf: null, tracks: [], editId: null };

function cookie(name) {
  const part = document.cookie.split(';').map((c) => c.trim()).find((c) => c.startsWith(name + '='));
  return part ? decodeURIComponent(part.split('=').slice(1).join('=')) : null;
}

async function api(path, { method = 'GET', body, headers = {}, confirmDelete } = {}) {
  const opts = { method, credentials: 'include', headers: { ...headers } };
  if (body !== undefined) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  if (method !== 'GET') {
    const csrf = cookie('sonora_csrf') || state.csrf;
    if (csrf) opts.headers['x-csrf-token'] = csrf;
  }
  if (confirmDelete) opts.headers['x-confirm-delete'] = confirmDelete;
  const res = await fetch(API + path, opts);
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) throw Object.assign(new Error(data?.error?.message || `HTTP ${res.status}`), { status: res.status, data });
  return data;
}

const $ = (sel) => document.querySelector(sel);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function show(view) {
  document.querySelectorAll('main section').forEach((s) => s.classList.toggle('active', s.id === view));
  document.querySelectorAll('nav button[data-view]').forEach((b) => {
    if (b.dataset.view === view) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  if (view === 'dashboard') loadDashboard();
  if (view === 'tracks') loadTracks();
  if (view === 'drafts') loadDrafts();
  if (view === 'sources') loadSources();
  if (view === 'dropbox') loadDropbox();
  if (view === 'errors') loadErrors();
}

document.getElementById('nav').addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  if (btn.id === 'logout') return logout();
  if (btn.dataset.view) show(btn.dataset.view);
});

async function boot() {
  try {
    await api('/api/admin/me');
    $('#loginView').classList.remove('active');
    $('#nav').hidden = false;
    show('dashboard');
  } catch {
    $('#loginView').classList.add('active');
  }
}

$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#loginMsg').textContent = '';
  try {
    const res = await api('/api/admin/login', {
      method: 'POST',
      body: { username: $('#user').value, password: $('#pass').value },
    });
    state.csrf = res.csrfToken;
    $('#pass').value = '';
    $('#loginView').classList.remove('active');
    $('#nav').hidden = false;
    show('dashboard');
  } catch (err) {
    $('#loginMsg').textContent = err.status === 429 ? 'Too many attempts. Try again later.' : 'Invalid credentials.';
  }
});

async function logout() {
  try { await api('/api/admin/logout', { method: 'POST' }); } catch {}
  location.reload();
}

async function loadDashboard() {
  const data = await api('/api/admin/dashboard');
  $('#stats').innerHTML = Object.entries(data.tracks)
    .map(([k, v]) => `<div class="card stat"><span class="muted">${esc(k)}</span><b>${v}</b></div>`)
    .join('') || '<div class="card muted">No tracks yet.</div>';
  $('#recent').innerHTML =
    '<h2>Recent imports</h2>' +
    (data.recent.length
      ? `<table><tr><th>Title</th><th>Artist</th><th>Status</th><th>Created</th></tr>${data.recent
          .map((t) => `<tr><td>${esc(t.title || '—')}</td><td>${esc(t.artist || '—')}</td><td>${esc(t.status)}</td><td class="muted">${esc(t.created_at)}</td></tr>`)
          .join('')}</table>`
      : '<p class="muted">Empty catalog.</p>') +
    '<h2 style="margin-top:16px">Recent actions</h2>' +
    (data.audit.length
      ? `<table>${data.audit.map((a) => `<tr><td>${esc(a.action)}</td><td class="muted">${esc(a.target || '')}</td><td class="muted">${esc(a.created_at)}</td></tr>`).join('')}</table>`
      : '<p class="muted">No actions recorded.</p>');
  const gb = (n) => (n / 1e9).toFixed(2) + ' GB';
  $('#dashExtra').innerHTML =
    '<div class="card"><h2>Drafts</h2>' +
    (Object.keys(data.drafts || {}).length
      ? `<table>${Object.entries(data.drafts).map(([k, v]) => `<tr><td>${esc(k)}</td><td><b>${v}</b></td></tr>`).join('')}</table>`
      : '<p class="muted">No drafts.</p>') +
    '<h2 style="margin-top:16px">Storage (Dropbox only)</h2>' +
    `<p>${data.storage.objects} stored object(s), ${gb(data.storage.bytes)} total.</p>` +
    (data.storage.by_account.length
      ? `<table><tr><th>Account</th><th>Objects</th><th>Bytes</th></tr>${data.storage.by_account.map((r) => `<tr><td class="muted">${esc(r.dropbox_account_id || '—')}</td><td>${r.objects}</td><td>${gb(r.bytes)}</td></tr>`).join('')}</table>`
      : '') +
    '<h2 style="margin-top:16px">Dropbox accounts</h2>' +
    (data.dropbox.length
      ? `<table><tr><th>Label</th><th>Account</th><th>Health</th><th>Last verified</th></tr>${data.dropbox.map((a) => `<tr><td>${esc(a.label)}</td><td class="muted">${esc(a.display_name || a.account_id || '—')}</td><td class="${a.health === 'healthy' ? 'ok' : 'err'}">${esc(a.health)}</td><td class="muted">${esc(a.last_verified_at || 'never')}</td></tr>`).join('')}</table>`
      : '<p class="muted">No Dropbox accounts connected.</p>') +
    '<h2 style="margin-top:16px">Recent errors</h2>' +
    (data.errors.length
      ? `<table><tr><th>Category</th><th>Message</th><th>When</th></tr>${data.errors.map((e) => `<tr><td>${esc(e.category)}</td><td>${esc(e.message)}</td><td class="muted">${esc(e.created_at)}</td></tr>`).join('')}</table>`
      : '<p class="muted">No errors recorded.</p>') +
    '</div>';
}

async function loadDrafts() {
  const data = await api('/api/admin/drafts?limit=50');
  $('#draftList').innerHTML = data.drafts.length
    ? `<table><tr><th>Title</th><th>Artist</th><th>Status</th><th>Created</th><th></th></tr>${data.drafts
        .map((d) => {
          const f = (d.metadata && d.metadata.fields) || {};
          const title = (f.title && f.title.value) || '—';
          const artist = (f.artist && f.artist.value) || '—';
          return `<tr><td>${esc(title)}</td><td>${esc(artist)}</td><td>${esc(d.status)}${d.failure_reason ? ` <span class="err" title="${esc(d.failure_reason)}">!</span>` : ''}</td><td class="muted">${esc(d.created_at)}</td>
          <td class="row"><a class="act" href="${esc(API + '/api/admin/drafts/' + d.id + '/preview')}" target="_blank" rel="noopener">Preview</a>${d.status === 'awaiting_review' ? `<button class="act" data-approve="${esc(d.id)}">Approve</button>` : ''}<button class="act danger" data-discard="${esc(d.id)}">Discard</button></td></tr>`;
        })
        .join('')}</table>`
    : '<p class="muted">No drafts awaiting review.</p>';
}

$('#draftList').addEventListener('click', async (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  if (btn.dataset.approve) {
    await api(`/api/admin/drafts/${btn.dataset.approve}/approve`, { method: 'POST' });
    return loadDrafts();
  }
  if (btn.dataset.discard) {
    if (!confirm('Discard this draft? Its stored Dropbox files will be deleted.')) return;
    await api(`/api/admin/drafts/${btn.dataset.discard}/discard`, { method: 'POST' });
    return loadDrafts();
  }
});

$('#uploadForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const file = $('#upFile').files[0];
  const msg = $('#uploadMsg');
  if (!file) {
    msg.textContent = 'Choose an audio file first.';
    return;
  }
  msg.textContent = 'Uploading…';
  const csrf = cookie('sonora_csrf') || state.csrf;
  const headers = {
    // Header values are ByteStrings: non-ASCII names/titles are
    // percent-encoded here and decoded server-side.
    'x-file-name': encodeURIComponent(file.name),
    'x-content-type': file.type || 'application/octet-stream',
  };
  if (csrf) headers['x-csrf-token'] = csrf;
  const title = $('#upTitle').value.trim();
  const artist = $('#upArtist').value.trim();
  if (title) headers['x-title'] = encodeURIComponent(title);
  if (artist) headers['x-artist'] = encodeURIComponent(artist);
  try {
    const res = await fetch(API + '/api/admin/uploads', { method: 'POST', credentials: 'include', headers, body: file });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
    msg.textContent = `Uploaded ${data.filename} (${(data.size_bytes / 1048576).toFixed(1)} MB). Draft created — review it in Drafts.`;
    $('#uploadForm').reset();
  } catch (err) {
    msg.textContent = `Upload failed: ${err.message}`;
  }
});

async function loadTracks() {
  const q = encodeURIComponent($('#q').value || '');
  const data = await api(`/api/admin/tracks?q=${q}&limit=50`);
  state.tracks = data.tracks;
  $('#trackList').innerHTML = data.tracks.length
    ? `<table><tr><th>Title</th><th>Artist</th><th>Duration</th><th>Status</th><th></th></tr>${data.tracks
        .map(
          (t) => `<tr><td>${esc(t.title || t.id)}</td><td>${esc(t.artist || '—')}</td>
          <td>${t.duration_seconds != null ? esc(Math.floor(t.duration_seconds / 60) + ':' + String(t.duration_seconds % 60).padStart(2, '0')) : '—'}</td>
          <td>${esc(t.status)}${t.error ? ` <span class="err" title="${esc(t.error)}">!</span>` : ''}</td>
          <td class="row"><button class="act" data-edit="${esc(t.id)}">Edit</button><button class="act" data-retry="${esc(t.id)}">Retry</button><button class="act danger" data-del="${esc(t.id)}">Delete</button></td></tr>`
        )
        .join('')}</table>`
    : '<p class="muted">No tracks.</p>';
}

$('#search').addEventListener('click', loadTracks);
$('#trackList').addEventListener('click', async (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  if (btn.dataset.edit) return openEditor(btn.dataset.edit);
  if (btn.dataset.retry) {
    await api(`/api/admin/tracks/${btn.dataset.retry}/retry`, { method: 'POST' });
    return loadTracks();
  }
  if (btn.dataset.del) {
    const id = btn.dataset.del;
    const track = state.tracks.find((t) => t.id === id);
    if (!confirm(`Delete "${track?.title || id}"?\n\nIt leaves the public catalog immediately; files are removed in the background.`)) return;
    await api(`/api/admin/tracks/${id}`, { method: 'DELETE', confirmDelete: id });
    return loadTracks();
  }
});

async function openEditor(id) {
  const data = await api(`/api/admin/tracks/${id}`);
  state.editId = id;
  const t = data.track;
  const fields = [
    ['title', 'Title'], ['artist', 'Artist'], ['album', 'Album'], ['genre', 'Genre'],
    ['language', 'Language'], ['year', 'Year (blank = unknown)'], ['duration_seconds', 'Duration (seconds)'],
  ];
  $('#edFields').innerHTML = fields
    .map(([k, label]) => `<label for="f_${k}">${label}</label><input id="f_${k}" value="${esc(t[k] ?? '')}">`)
    .join('') + `<label for="f_lyrics" style="margin-top:10px">Lyrics (manual override)</label><textarea id="f_lyrics">${esc(data.lyrics?.text || '')}</textarea>`;
  $('#editor').showModal();
}

$('#edSave').addEventListener('click', async (e) => {
  e.preventDefault();
  const body = {};
  for (const k of ['title', 'artist', 'album', 'genre', 'language']) {
    const v = $(`#f_${k}`).value;
    if (v !== '') body[k] = v;
  }
  const year = $('#f_year').value.trim();
  body.year = year === '' ? null : Number(year);
  const dur = $('#f_duration_seconds').value.trim();
  body.duration_seconds = dur === '' ? null : Number(dur);
  try {
    await api(`/api/admin/tracks/${state.editId}`, { method: 'PATCH', body });
    const lyrics = $('#f_lyrics').value;
    if (lyrics.trim()) await api(`/api/admin/tracks/${state.editId}/lyrics`, { method: 'PUT', body: { text: lyrics } });
    $('#editor').close();
    loadTracks();
  } catch (err) {
    alert(err.message);
  }
});

async function loadSources() {
  const data = await api('/api/admin/sources');
  $('#sourceList').innerHTML = data.sources.length
    ? `<table><tr><th>Chat</th><th>Title</th><th>Enabled</th><th>Access</th><th></th></tr>${data.sources
        .map(
          (s) => `<tr><td class="muted">${esc(s.chat_id)}</td><td>${esc(s.title || '—')}</td>
      <td>${s.enabled ? 'yes' : 'no'}</td>
      <td>${esc(s.access_status)}${s.access_error ? `<div class="err">${esc(s.access_error)}</div>` : ''}</td>
      <td class="row"><button class="act" data-toggle="${esc(s.id)}" data-enabled="${s.enabled}">${s.enabled ? 'Disable' : 'Enable'}</button>
      <button class="act" data-check="${esc(s.id)}">Check access</button></td></tr>`
        )
        .join('')}</table>`
    : '<p class="muted">No sources yet. Register a chat id above; unknown chats are ignored by the webhook.</p>';
}

$('#registerSource').addEventListener('click', async () => {
  const chatId = $('#chatId').value.trim();
  const title = $('#chatTitle').value.trim();
  if (!chatId) return alert('Chat id is required');
  try {
    const result = await api('/api/admin/sources', { method: 'POST', body: { chat_id: chatId, title: title || null } });
    if (result.existing) alert('Source already registered and re-enabled.');
    $('#chatId').value = '';
    $('#chatTitle').value = '';
    loadSources();
  } catch (err) {
    alert(err.message);
  }
});

$('#sourceList').addEventListener('click', async (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  if (btn.dataset.toggle) {
    await api(`/api/admin/sources/${btn.dataset.toggle}`, { method: 'PATCH', body: { enabled: btn.dataset.enabled !== '1' } });
    return loadSources();
  }
  if (btn.dataset.check) {
    const result = await api(`/api/admin/sources/${btn.dataset.check}/check`, { method: 'POST' });
    if (!result.ok) alert(result.error);
    return loadSources();
  }
});

async function loadDropbox() {
  const data = await api('/api/admin/dropbox/accounts');
  $('#dbxList').innerHTML = data.accounts.length
    ? `<table><tr><th>Label</th><th>Health</th><th>Capacity</th><th>Enabled</th><th></th></tr>${data.accounts
        .map(
          (a) => `<tr><td>${esc(a.label)}</td><td class="${a.health === 'healthy' ? 'ok' : 'err'}">${esc(a.health)}</td>
        <td class="muted">${a.quota_total ? `${Math.round(a.quota_used / 1e9)} / ${Math.round(a.quota_total / 1e9)} GB` : '—'}</td>
        <td>${a.enabled ? 'yes' : 'no'}</td>
        <td class="row"><button class="act" data-check="${esc(a.id)}">Check</button>
        <button class="act" data-toggle="${esc(a.id)}" data-enabled="${a.enabled}">${a.enabled ? 'Disable' : 'Enable'}</button>
        <button class="act danger" data-disconnect="${esc(a.id)}">Disconnect</button></td></tr>`
        )
        .join('')}</table>`
    : '<p class="muted">No Dropbox accounts connected.</p>';
}

$('#connectDropbox').addEventListener('click', async () => {
  const { url } = await api('/api/admin/dropbox/connect', { method: 'POST' });
  window.open(url, '_blank', 'noopener');
});

$('#dbxList').addEventListener('click', async (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  if (btn.dataset.check) {
    const result = await api(`/api/admin/dropbox/accounts/${btn.dataset.check}/check`, { method: 'POST' });
    alert(result.ok ? `Healthy: ${result.email || ''}` : `Unhealthy: ${result.error}`);
    return loadDropbox();
  }
  if (btn.dataset.toggle) {
    await api(`/api/admin/dropbox/accounts/${btn.dataset.toggle}`, { method: 'PATCH', body: { enabled: btn.dataset.enabled !== '1' } });
    return loadDropbox();
  }
  if (btn.dataset.disconnect) {
    if (!confirm('Disconnect this account? Stored tokens are invalidated. Files already stored in Dropbox are NOT deleted.')) return;
    await api(`/api/admin/dropbox/accounts/${btn.dataset.disconnect}/disconnect`, { method: 'POST' });
    return loadDropbox();
  }
});

async function loadErrors() {
  const data = await api('/api/admin/errors');
  const rows = data.errors.length
    ? data.errors.map((e) => `<tr><td>${esc(e.category)}</td><td class="muted">${esc(e.stage || '')}</td><td>${esc(e.message)}</td><td class="muted">${esc(e.created_at)}</td></tr>`).join('')
    : '<tr><td colspan="4" class="muted">No errors recorded.</td></tr>';
  const dead = data.dead_letters.length
    ? data.dead_letters.map((j) => `<tr><td>${esc(j.type)}</td><td class="muted">${esc(j.track_id || '')}</td><td>${j.attempts}</td><td>${esc(j.last_error || '')}</td></tr>`).join('')
    : '<tr><td colspan="4" class="muted">No dead letters.</td></tr>';
  $('#errorList').innerHTML =
    `<table><tr><th>Category</th><th>Stage</th><th>Message</th><th>When</th></tr>${rows}</table>` +
    `<h2 style="margin-top:16px">Dead letters</h2><table><tr><th>Job</th><th>Track</th><th>Attempts</th><th>Error</th></tr>${dead}</table>`;
}

function renderHealth(title, data) {
  if (Array.isArray(data.checks)) {
    $('#healthOut').innerHTML =
      `<h2>${esc(title)}</h2><table><tr><th>Check</th><th>Result</th><th>Detail</th></tr>${data.checks
        .map((c) => `<tr><td>${esc(c.name)}</td><td class="${c.ok ? 'ok' : 'err'}">${c.ok ? 'ok' : 'failed'}</td><td class="muted">${esc(c.ok ? JSON.stringify(c.detail) : c.error)}</td></tr>`)
        .join('')}</table>`;
    return;
  }
  $('#healthOut').innerHTML = `<pre class="muted">${esc(JSON.stringify(data, null, 2))}</pre>`;
}

async function runHealthAction(title, path, options) {
  try {
    renderHealth(title, await api(path, options));
  } catch (err) {
    $('#healthOut').innerHTML =
      `<p class="err">${esc(title)} failed: ${esc(err.message || err)}${err.status ? ` (HTTP ${err.status})` : ''}` +
      `${err.status === 401 ? ' Your session may have expired — log out and log in again.' : ''}</p>`;
  }
}

$('#runHealth').addEventListener('click', () => runHealthAction('Health', '/api/admin/health'));
$('#testTg').addEventListener('click', () => runHealthAction('Telegram', '/api/admin/telegram/test', { method: 'POST' }));
$('#setHook').addEventListener('click', () => runHealthAction('Webhook', '/api/admin/telegram/webhook', { method: 'POST' }));

boot();
