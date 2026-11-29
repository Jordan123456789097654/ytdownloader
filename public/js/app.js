// Main app: analyze links, manage the queue, and show saved history.
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const CAPS = [2160, 1440, 1080, 720, 480, 360];
  const STATE_LABEL = { queued: 'Queued', downloading: 'Working', done: 'Ready', error: 'Failed', cancelled: 'Cancelled' };
  const prefs = {
    get(key, fallback) { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } },
    set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} },
  };

  let kind = prefs.get('ytdl.kind', 'video');
  let single = null;      // last /api/info result (one video)
  let playlist = null;    // last /api/info result (playlist)
  let batch = null;       // last /api/batch results
  let historyRows = [];   // saved downloads from the server
  let jobsState = [];     // last queue snapshot from the server
  const lastState = new Map();
  let seeded = false;

  // ----- formatting -----
  function fmtDuration(s) {
    if (!s) return '';
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = String(Math.floor(s % 60)).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
  }
  function fmtSize(bytes) {
    if (!bytes) return '';
    return bytes > 1073741824 ? (bytes / 1073741824).toFixed(1) + ' GB' : (bytes / 1048576).toFixed(1) + ' MB';
  }
  function fmtAgo(ts) {
    const m = Math.round((Date.now() - ts) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return m + ' min ago';
    const h = Math.round(m / 60);
    return h < 24 ? h + ' h ago' : new Date(ts).toLocaleDateString();
  }
  function fmtLeft(ms) {
    const m = Math.ceil(ms / 60000);
    return m <= 0 ? 'moments' : m + ' min';
  }

  // ----- feedback -----
  function setStatus(msg, cls = '', spin = false) {
    const el = $('analyze-status');
    el.className = 'status ' + cls;
    el.innerHTML = (spin && msg ? '<span class="spinner"></span>' : '') + esc(msg);
  }
  function toast(msg, cls = '') {
    const t = document.createElement('div');
    t.className = 'toast ' + cls;
    t.textContent = msg;
    $('toasts').append(t);
    setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 300); }, 4000);
  }

  // ----- API -----
  async function api(url, opts = {}) {
    const res = await fetch(url, opts);
    if (res.status === 401) {
      location.href = '/login';
      throw new Error('Please sign in.');
    }
    let data = {};
    try { data = await res.json(); } catch {}
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status}).`);
    return data;
  }
  const jsonOpts = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  // ----- format + quality selects -----
  function fillSelect(sel, options, preferred) {
    sel.innerHTML = '';
    for (const o of options) sel.add(new Option(o.text, o.value));
    if (preferred !== undefined && [...sel.options].some((o) => o.value === String(preferred))) sel.value = String(preferred);
    sel.disabled = kind === 'audio';
  }
  function videoOptions(qualities) {
    if (kind === 'audio') return [{ text: 'MP3 (best available)', value: 'audio' }];
    const list = qualities && qualities.length ? qualities : CAPS.slice(3).map((h) => ({ label: h + 'p', height: h }));
    return list.map((q) => ({ text: q.label + (q.size ? `  ·  ~${fmtSize(q.size)}` : ''), value: q.height }));
  }
  function capOptions() {
    if (kind === 'audio') return [{ text: 'MP3 (best available)', value: 'audio' }];
    return CAPS.map((h) => ({ text: `up to ${h}p`, value: h }));
  }
  function refreshSelects() {
    if (single) fillSelect($('q-single'), videoOptions(single.qualities));
    if (playlist) fillSelect($('q-playlist'), capOptions(), 720);
    if (batch) fillSelect($('q-batch'), capOptions(), 720);
  }
  function setKind(k) {
    kind = k;
    prefs.set('ytdl.kind', k);
    document.querySelectorAll('#kind-seg button').forEach((b) => b.classList.toggle('on', b.dataset.kind === k));
    refreshSelects();
  }
  document.querySelectorAll('#kind-seg button').forEach((b) => b.addEventListener('click', () => setKind(b.dataset.kind)));

  // ----- views -----
  document.querySelectorAll('.view').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('on', v === b));
    $('view-get').hidden = b.dataset.view !== 'get';
    $('view-history').hidden = b.dataset.view !== 'history';
    if (b.dataset.view === 'history') loadHistory();
  }));

  // ----- analyze -----
  const linesOf = () => $('input').value.split(/\s+/).map((s) => s.trim()).filter(Boolean);

  $('input').addEventListener('input', () => {
    const urls = linesOf();
    const one = urls.length === 1 ? urls[0] : '';
    const hasList = /[?&]list=/.test(one);
    const hasVideo = /[?&]v=/.test(one) || /youtu\.be\//.test(one);
    $('playlist-toggle').hidden = !hasList;
    $('want-playlist').checked = hasList && !hasVideo;
  });
  $('input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); $('analyze-form').requestSubmit(); }
  });

  function hideResults() {
    $('result-single').hidden = true;
    $('result-playlist').hidden = true;
    $('result-batch').hidden = true;
  }

  $('analyze-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const urls = linesOf();
    if (!urls.length) return setStatus('Paste a YouTube link first.', 'error');
    hideResults();
    $('analyze').disabled = true;
    try {
      if (urls.length > 1) await analyzeBatch(urls);
      else await analyzeOne(urls[0]);
    } catch (err) {
      setStatus(err.message, 'error');
    } finally {
      $('analyze').disabled = false;
    }
  });

  async function analyzeOne(url) {
    const playlistOn = $('want-playlist').checked;
    setStatus(playlistOn ? 'Loading playlist… this can take a moment' : 'Fetching video info…', '', true);
    const data = await api(`/api/info?url=${encodeURIComponent(url)}&playlist=${playlistOn ? 1 : 0}`);
    setStatus('');
    if (data.type === 'playlist') showPlaylist(data);
    else showSingle(data);
  }

  async function analyzeBatch(urls) {
    setStatus(`Checking ${urls.length} links…`, '', true);
    const data = await api('/api/batch', jsonOpts('POST', { urls }));
    batch = data.results;
    setStatus('');
    showBatch();
  }

  function showSingle(d) {
    single = d;
    $('s-thumb').src = d.thumbnail || '';
    $('s-title').textContent = d.title;
    $('s-up').textContent = d.uploader;
    $('s-dur').textContent = fmtDuration(d.duration);
    $('clip-start').value = '';
    $('clip-end').value = '';
    fillSelect($('q-single'), videoOptions(d.qualities));
    $('result-single').hidden = false;
  }

  const rowHtml = (i, r) => `
    <label class="row-item">
      <input type="checkbox" data-i="${i}" checked />
      <img src="${esc(r.thumbnail)}" alt="" loading="lazy" />
      <span class="ptitle">${esc(r.title)}</span>
      <span class="pdur">${esc(fmtDuration(r.duration))}</span>
    </label>`;

  function showPlaylist(d) {
    playlist = d;
    $('p-title').textContent = d.title;
    $('p-count').textContent = `${d.count} videos`;
    $('plist').innerHTML = d.items.map((it, i) => rowHtml(i, it)).join('') || '<div class="empty">No videos found.</div>';
    refreshSelects();
    updateAddCounts();
    $('result-playlist').hidden = false;
  }

  function showBatch() {
    const ok = batch.filter((r) => r.ok).length;
    const bad = batch.length - ok;
    $('b-summary').textContent = `${ok} ready${bad ? `, ${bad} failed` : ''}`;
    $('batch-list').innerHTML = batch.map((r, i) => r.ok
      ? rowHtml(i, r)
      : `<div class="row-item bad"><span>!</span><span class="ptitle">${esc(r.url)}</span><span class="err">${esc(r.error)}</span></div>`
    ).join('');
    refreshSelects();
    updateAddCounts();
    $('result-batch').hidden = false;
  }

  // Select all / none buttons.
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-check]');
    if (!b) return;
    document.querySelectorAll(`#${b.dataset.check} input[type=checkbox]`).forEach((c) => (c.checked = b.dataset.v === '1'));
    updateAddCounts();
  });
  document.addEventListener('change', (e) => {
    if (e.target.closest('#plist, #batch-list')) updateAddCounts();
  });
  function updateAddCounts() {
    const pl = document.querySelectorAll('#plist input:checked').length;
    const bt = document.querySelectorAll('#batch-list input:checked').length;
    $('add-playlist').textContent = `Add ${pl} selected`;
    $('add-playlist').disabled = pl === 0;
    $('add-batch').textContent = `Queue ${bt} selected`;
    $('add-batch').disabled = bt === 0;
  }

  // ----- queue actions -----
  async function addToQueue(items, { quality, start = '', end = '', k = kind }) {
    const data = await api('/api/jobs', jsonOpts('POST', {
      items: items.map((it) => ({ url: it.url, title: it.title, thumbnail: it.thumbnail || '' })),
      kind: k,
      height: k === 'audio' ? 720 : Number(quality),
      start,
      end,
    }));
    loadHistory();
    return data.jobs.length;
  }

  $('add-single').addEventListener('click', async () => {
    try {
      const n = await addToQueue(
        [{ url: single.url, title: single.title, thumbnail: single.thumbnail }],
        { quality: $('q-single').value, start: $('clip-start').value.trim(), end: $('clip-end').value.trim() },
      );
      toast(`Added ${n} item to the queue.`, 'ok');
    } catch (err) { toast(err.message, 'bad'); }
  });

  $('add-playlist').addEventListener('click', async () => {
    const picked = [...document.querySelectorAll('#plist input:checked')].map((c) => playlist.items[Number(c.dataset.i)]);
    try {
      const n = await addToQueue(picked, { quality: $('q-playlist').value });
      toast(`Added ${n} videos to the queue.`, 'ok');
    } catch (err) { toast(err.message, 'bad'); }
  });

  $('add-batch').addEventListener('click', async () => {
    const picked = [...document.querySelectorAll('#batch-list input:checked')].map((c) => batch[Number(c.dataset.i)]);
    try {
      const n = await addToQueue(picked, { quality: $('q-batch').value });
      toast(`Queued ${n} videos.`, 'ok');
    } catch (err) { toast(err.message, 'bad'); }
  });

  $('clear-done').addEventListener('click', async () => {
    const finished = jobsState.filter((j) => ['done', 'error', 'cancelled'].includes(j.state));
    await Promise.all(finished.map((j) => fetch(`/api/jobs/${j.id}`, { method: 'DELETE' })));
  });

  $('jobs').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const id = btn.dataset.id;
    if (btn.dataset.action === 'cancel') await fetch(`/api/jobs/${id}/cancel`, { method: 'POST' });
    else if (btn.dataset.action === 'remove') await fetch(`/api/jobs/${id}`, { method: 'DELETE' });
  });

  // ----- history (saved on the server, per account) -----
  let historyTimer = null;
  async function loadHistory() {
    const q = $('hist-search').value.trim();
    try {
      const data = await api(`/api/history?q=${encodeURIComponent(q)}`);
      historyRows = data.history;
      renderHistory();
    } catch (err) {
      if (err.message !== 'Please sign in.') toast(err.message, 'bad');
    }
  }

  function renderHistory() {
    const byId = new Map(jobsState.map((j) => [j.id, j]));
    const q = $('hist-search').value.trim();
    $('hist-count').textContent = historyRows.length ? `(${historyRows.length})` : '';
    $('hist-list').innerHTML = historyRows.map((h) => {
      const job = byId.get(h.jobId);
      const quality = h.kind === 'audio' ? 'MP3' : `${h.height}p`;
      const clip = h.start || h.end ? ` · clip ${esc(h.start || '0:00')} → ${esc(h.end || 'end')}` : '';
      let badge = '<span class="badge">Expired</span>';
      let action = `<button class="small" type="button" data-redo="${esc(h.id)}">Re-download</button>`;
      if (job && job.state === 'done') {
        badge = '<span class="badge ok">Ready</span>';
        action = `<a class="btn small" href="/api/jobs/${esc(job.id)}/file" download>Save file</a>`;
      } else if (job && (job.state === 'queued' || job.state === 'downloading')) {
        badge = `<span class="badge live">${STATE_LABEL[job.state]}${job.state === 'downloading' ? ` · ${job.percent}%` : ''}</span>`;
        action = '';
      } else if (job && job.state === 'error') {
        badge = '<span class="badge bad">Failed</span>';
      } else if (job && job.state === 'cancelled') {
        badge = '<span class="badge">Cancelled</span>';
      }
      return `
        <div class="hitem">
          <img src="${esc(h.thumbnail)}" alt="" loading="lazy" />
          <div style="min-width:0">
            <div class="htitle">${esc(h.title)}</div>
            <div class="hmeta">${badge}<span>${esc(quality)}${clip}</span><span>· ${esc(fmtAgo(h.addedAt))}</span></div>
          </div>
          <div class="hact">
            ${action}
            <button class="ghost small" type="button" data-del="${esc(h.id)}">Remove</button>
          </div>
        </div>`;
    }).join('') || `<div class="empty">${q ? 'No matches.' : 'No downloads yet. Your history will show up here.'}</div>`;
  }

  $('hist-search').addEventListener('input', () => {
    clearTimeout(historyTimer);
    historyTimer = setTimeout(loadHistory, 250);
  });

  $('hist-list').addEventListener('click', async (e) => {
    const redo = e.target.closest('[data-redo]');
    const del = e.target.closest('[data-del]');
    try {
      if (redo) {
        await api(`/api/history/${encodeURIComponent(redo.dataset.redo)}/redownload`, { method: 'POST' });
        toast('Re-queued.', 'ok');
        loadHistory();
      } else if (del) {
        await api(`/api/history/${encodeURIComponent(del.dataset.del)}`, { method: 'DELETE' });
        loadHistory();
      }
    } catch (err) { toast(err.message, 'bad'); }
  });

  $('hist-clear').addEventListener('click', async () => {
    if (!historyRows.length || !confirm('Clear all of your saved download history?')) return;
    try {
      await api('/api/history', { method: 'DELETE' });
      loadHistory();
    } catch (err) { toast(err.message, 'bad'); }
  });

  // ----- queue rendering -----
  function renderJob(j) {
    const working = j.state === 'downloading';
    const quality = j.kind === 'audio' ? 'MP3' : j.quality;
    const clip = j.section ? ` · clip ${esc(j.section.slice(1).replace('inf', 'end').replace('-', ' → '))}` : '';
    const indeterminate = working && j.percent === 0 && !j.speed;
    const width = j.state === 'done' ? 100 : j.percent;

    let detail = '';
    if (working) {
      detail = [j.phase, j.speed && j.speed !== 'Unknown speed' ? j.speed : '', j.eta && j.eta !== 'Unknown' ? `ETA ${j.eta}` : '']
        .filter(Boolean).join(' · ');
    } else if (j.state === 'queued') detail = 'Waiting for a free slot';
    else if (j.state === 'done') {
      const left = j.expiresAt ? ` · deletes in ${fmtLeft(j.expiresAt - Date.now())}` : '';
      detail = `${fmtSize(j.size)}${left}`;
    }

    let actions;
    if (j.state === 'done') {
      actions = `<a class="btn small" href="/api/jobs/${j.id}/file" download>Save file</a>
                 <button class="ghost small" data-action="remove" data-id="${j.id}">Remove</button>`;
    } else if (working || j.state === 'queued') {
      actions = `<button class="ghost small" data-action="cancel" data-id="${j.id}">Cancel</button>`;
    } else {
      actions = `<button class="ghost small" data-action="remove" data-id="${j.id}">Remove</button>`;
    }

    return `
      <article class="job">
        <div class="jtop">
          <div class="jtitle">${esc(j.title)}</div>
          <span class="jstate s-${j.state}">${STATE_LABEL[j.state] || j.state}${working ? ` · ${j.percent}%` : ''}</span>
        </div>
        <div class="jmeta">${esc(quality)}${clip}</div>
        ${j.state === 'error' ? '' : `<div class="bar ${indeterminate ? 'indeterminate' : ''}"><div style="width:${width}%"></div></div>`}
        <div class="jfoot"><span>${esc(detail)}</span><span class="jactions">${actions}</span></div>
        ${j.state === 'error' ? `<div class="jerror">${esc(j.error)}</div>` : ''}
      </article>`;
  }

  function renderQueue() {
    $('jobs').innerHTML = jobsState.slice().reverse().map(renderJob).join('');
    $('queue-empty').hidden = jobsState.length > 0;
    $('clear-done').disabled = !jobsState.some((j) => ['done', 'error', 'cancelled'].includes(j.state));
  }

  function updateChips() {
    $('chip-active').textContent = jobsState.filter((j) => j.state === 'queued' || j.state === 'downloading').length;
    $('chip-ready').textContent = jobsState.filter((j) => j.state === 'done').length;
  }

  // ----- alerts (browser notifications) -----
  function updateAlertsButton() {
    const btn = $('alerts-btn');
    if (!('Notification' in window)) { btn.textContent = 'Alerts unsupported'; btn.disabled = true; return; }
    const p = Notification.permission;
    btn.textContent = p === 'granted' ? 'Alerts on' : p === 'denied' ? 'Alerts blocked' : 'Enable alerts';
  }
  $('alerts-btn').addEventListener('click', async () => {
    if (!('Notification' in window)) return;
    if (Notification.permission === 'default') await Notification.requestPermission();
    else if (Notification.permission === 'denied') toast('Alerts are blocked. Allow notifications for this site in your browser settings.', 'bad');
    updateAlertsButton();
  });
  function notifyJob(j) {
    const ok = j.state === 'done';
    toast(ok ? `Ready: ${j.title}` : `Failed: ${j.title}`, ok ? 'ok' : 'bad');
    if ('Notification' in window && Notification.permission === 'granted') {
      const n = new Notification(ok ? 'Download ready' : 'Download failed', { body: j.title, tag: j.id });
      n.onclick = () => { window.focus(); n.close(); };
    }
  }

  // ----- live updates -----
  function onJobs(list) {
    for (const j of list) {
      const prev = lastState.get(j.id);
      if (seeded && prev && (prev === 'queued' || prev === 'downloading') && (j.state === 'done' || j.state === 'error')) {
        notifyJob(j);
      }
      lastState.set(j.id, j.state);
    }
    seeded = true;
    jobsState = list;
    renderQueue();
    renderHistory();
    updateChips();
  }

  function connect() {
    const es = new EventSource('/api/events');
    es.onopen = () => { $('conn').className = 'conn on'; $('conn').parentElement.title = 'Connected'; };
    es.onmessage = (e) => onJobs(JSON.parse(e.data));
    es.onerror = () => { $('conn').className = 'conn off'; $('conn').parentElement.title = 'Reconnecting…'; };
  }

  // ----- account + theme -----
  function applyTheme(t) {
    document.documentElement.dataset.theme = t;
    $('theme-btn').textContent = t === 'light' ? 'Dark mode' : 'Light mode';
  }
  $('theme-btn').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    prefs.set('ytdl.theme', next);
    applyTheme(next);
  });

  $('logout-btn').addEventListener('click', async () => {
    await fetch('/api/auth/logout', { method: 'POST' });
    location.href = '/login';
  });

  // ----- boot -----
  async function boot() {
    applyTheme(prefs.get('ytdl.theme', 'dark'));
    setKind(kind);
    updateAlertsButton();
    updateAddCounts();
    try {
      const status = await api('/api/auth/status');
      if (status.user) $('user-chip').textContent = status.user.username;
    } catch {}
    loadHistory();
    connect();
    setInterval(renderQueue, 30000); // keeps "deletes in N min" fresh
  }
  boot();
})();
