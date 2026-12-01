// Jam: browser side. Plain JS, no build step.
// State arrives over a WebSocket (/api/ws); actions are plain POSTs.

// ---------- helpers ----------
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** Tiny DOM builder. Text is always inserted as text (no innerHTML). */
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const store = {
  get(k, d = '') { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

const fmt = (ms) => {
  if (!ms || ms < 0) ms = 0;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const me = () => store.get('jam.name');

let toastTimer;
function toast(msg, isErr = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = isErr ? 'err' : '';
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), isErr ? 6000 : 2800);
}

async function api(path, { method, body } = {}) {
  const res = await fetch(path, {
    method: method ?? (body ? 'POST' : 'GET'),
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/login') {
    showLogin(false);
    throw new Error('Please enter the passcode again.');
  }
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

/** Run an async action from a button: disable it meanwhile, toast errors. */
async function act(btn, fn) {
  if (btn) btn.disabled = true;
  try { return await fn(); }
  catch (e) { toast(e.message, true); }
  finally { if (btn) btn.disabled = false; }
}

// ---------- state + live connection ----------
let state = null;
let clockOffset = 0; // client clock minus server clock
let ws = null;
let wsRetry = 0;

function connect() {
  if (ws && ws.readyState <= 1) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/api/ws?name=${encodeURIComponent(me())}`);
  ws.onopen = () => { wsRetry = 0; ws.send('hello'); $('#conn').classList.add('on'); };
  ws.onmessage = (e) => {
    if (e.data === 'pong') return;
    const msg = JSON.parse(e.data);
    if (msg.type === 'state') {
      state = msg;
      clockOffset = Date.now() - msg.serverTime;
      render();
    }
  };
  ws.onclose = async () => {
    $('#conn').classList.remove('on');
    wsRetry++;
    if (wsRetry >= 3) {
      // Maybe our session ended (passcode changed)?
      try { const s = await api('/api/session'); if (!s.authed) return showLogin(false); } catch { /* offline */ }
    }
    setTimeout(connect, Math.min(15000, 400 * 2 ** wsRetry));
  };
}
setInterval(() => ws?.readyState === 1 && ws.send('ping'), 25000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden || $('#app').hidden) return;
  if (!ws || ws.readyState > 1) connect();
  else ws.send('refresh');
});

// ---------- rendering ----------
function art(url, alt = '') {
  return url ? h('img', { src: url, alt, loading: 'lazy' }) : h('div', { class: 'ph' });
}

function render() {
  if (!state) return;
  renderNow();
  renderQueue();
  renderOnline();
  renderPlaylists();
  renderSettings();
}

function renderOnline() {
  const box = $('#online');
  box.replaceChildren(...state.online.map((n) => h('span', { class: 'chip' }, n)));
}

function progressNow() {
  const pb = state?.playback;
  if (!pb?.active) return 0;
  const serverNow = Date.now() - clockOffset;
  const p = pb.progressMs + (pb.isPlaying ? serverNow - pb.fetchedAt : 0);
  return Math.min(p, pb.track?.durationMs ?? p);
}

function renderNow() {
  const box = $('#now');
  const { spotify, playback: pb, nowItem } = state;
  const banner = $('#banner');
  banner.hidden = !state.lastError;
  banner.textContent = state.lastError ?? '';

  if (!spotify.appConfigured) {
    box.replaceChildren(h('div', { class: 'empty' },
      h('h2', null, 'Spotify app not configured'),
      h('p', { class: 'muted' }, 'Set SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET on the server (see README).')));
    return;
  }
  if (!spotify.connected) {
    box.replaceChildren(h('div', { class: 'empty' },
      h('h2', null, 'Spotify isn’t connected yet'),
      h('p', { class: 'muted small' }, 'The person whose Spotify Premium plays the music taps this once, on any device.'),
      h('a', { class: 'btn primary', href: '/api/spotify/login' }, 'Connect Spotify (host)')));
    return;
  }

  const controls = h('div', { class: 'controls' },
    h('button', {
      class: 'primary',
      onclick: (e) => act(e.currentTarget, () => api(`/api/player/${pb?.isPlaying ? 'pause' : 'play'}`, { body: {} })),
    }, pb?.isPlaying ? '❚❚ Pause' : '▶ Play'),
    h('button', { onclick: (e) => act(e.currentTarget, () => api('/api/player/next', { body: {} })) }, '⏭ Skip'),
    h('button', { class: 'ghost device', onclick: openDevices, title: 'Choose speaker' },
      '🔈 ', pb?.device?.name ?? 'Choose device'),
  );

  if (!pb?.active) {
    box.replaceChildren(h('div', { class: 'empty' },
      h('div', { class: 'title' }, 'Nothing playing'),
      h('p', { class: 'muted small' }, state.queue.length
        ? 'Open Spotify on the phone, laptop or speaker, then press Play to start the queue.'
        : 'Add some songs, then press Play.')), controls);
    return;
  }

  const t = pb.track;
  const ours = nowItem && t && nowItem.uri === t.uri ? nowItem : null;
  box.replaceChildren(
    art(t?.imageUrl, t?.album ?? ''),
    h('div', null,
      h('div', { class: 'title' }, t?.title ?? pb.otherItem ?? 'Something else'),
      h('div', { class: 'meta' }, t ? `${t.artist} · ${t.album}` : ''),
      h('div', { class: 'meta' }, ours ? h('span', { class: 'badge' }, `added by ${ours.addedBy}`) : t ? h('span', { class: 'small' }, 'from Spotify') : ''),
    ),
    h('div', { class: 'progress' },
      h('span', { id: 'p-cur' }, fmt(progressNow())),
      h('div', { class: 'bar' }, h('span', { id: 'p-bar' })),
      h('span', null, fmt(t?.durationMs))),
    controls,
  );
  tickProgress();
}

function tickProgress() {
  const pb = state?.playback;
  const bar = $('#p-bar');
  if (!pb?.track || !bar) return;
  const p = progressNow();
  bar.style.width = `${(100 * p) / pb.track.durationMs}%`;
  $('#p-cur').textContent = fmt(p);
}
setInterval(tickProgress, 500);

function itemRow(item, actions, extraClass = '') {
  return h('li', { class: `item ${extraClass}` },
    art(item.imageUrl),
    h('div', null,
      h('div', { class: 't' }, item.title),
      h('div', { class: 's' }, `${item.artist} · added by ${item.addedBy}`)),
    h('div', { class: 'acts' }, actions));
}

function renderQueue() {
  const { upNext, queue, history } = state;
  $('#up-next').replaceChildren(upNext
    ? itemRow(upNext, h('span', { class: 'badge', title: 'Already handed to Spotify: plays next, can’t be moved' }, '🔒 next'), 'locked')
    : '');

  const list = $('#queue');
  if (!queue.length) {
    list.replaceChildren(h('li', { class: 'empty-note' }, upNext ? 'Nothing else queued.' : 'The queue is empty. Add something →'));
  } else {
    list.replaceChildren(...queue.map((item, i) => itemRow(item, [
      h('button', { class: 'ghost', title: 'Move up', 'aria-label': 'Move up', disabled: i === 0, onclick: (e) => move(e.currentTarget, item, i - 1) }, '↑'),
      h('button', { class: 'ghost', title: 'Move down', 'aria-label': 'Move down', disabled: i === queue.length - 1, onclick: (e) => move(e.currentTarget, item, i + 1) }, '↓'),
      h('button', { class: 'ghost', title: 'Play now', 'aria-label': 'Play now', onclick: (e) => act(e.currentTarget, () => api('/api/player/playnow', { body: { itemId: item.itemId } })) }, '▶'),
      h('button', { class: 'ghost danger', title: 'Remove', 'aria-label': 'Remove', onclick: (e) => act(e.currentTarget, () => api('/api/queue/remove', { body: { itemId: item.itemId } })) }, '✕'),
    ])));
  }

  $('#history-box').hidden = !history.length;
  $('#history').replaceChildren(...history.map((item) => itemRow(item, [
    h('button', { class: 'ghost', title: 'Queue again', onclick: (e) => act(e.currentTarget, () => addTrack(trackFromItem(item), 'spotify')) }, '+'),
  ])));
}

function move(btn, item, toIndex) {
  return act(btn, () => api('/api/queue/move', { body: { itemId: item.itemId, toIndex } }));
}

const trackFromItem = (i) => ({ uri: i.uri, id: i.trackId, title: i.title, artist: i.artist, artists: [i.artist], album: i.album, durationMs: i.durationMs, imageUrl: i.imageUrl });

// ---------- adding songs ----------
async function addTrack(track, source, playNext = false, matchFor = null) {
  await api('/api/queue', { body: { track, source, playNext, matchFor, addedBy: me() } });
  toast(`Added “${track.title}”${playNext ? ' to play next' : ''}`);
}

/** Apple Music song -> find it on Spotify -> add (asking if unsure). */
async function addApple(song, source, playNext) {
  const m = await api('/api/match', { body: song });
  if (m.confident && m.best) return addTrack(m.best.track, source, playNext, song);
  const picked = await chooseMatch(song, m.candidates);
  if (picked) await addTrack(picked, source, playNext, song);
}

function addButtons(onAdd) {
  return [
    h('button', { class: 'ghost', title: 'Play next', onclick: (e) => act(e.currentTarget, () => onAdd(true)) }, 'Next'),
    h('button', { class: 'primary', title: 'Add to queue', 'aria-label': 'Add to queue', onclick: (e) => act(e.currentTarget, () => onAdd(false)) }, '+'),
  ];
}

function spotifyRow(t, source = 'spotify') {
  return h('li', { class: 'item' }, art(t.imageUrl),
    h('div', null, h('div', { class: 't' }, t.title), h('div', { class: 's' }, `${t.artist} · ${t.album} · ${fmt(t.durationMs)}`)),
    h('div', { class: 'acts' }, addButtons((next) => addTrack(t, source, next))));
}

function appleRow(song, source, imageUrl) {
  return h('li', { class: 'item' }, art(imageUrl),
    h('div', null, h('div', { class: 't' }, song.title),
      h('div', { class: 's' }, [song.artist, song.album, song.durationMs ? fmt(song.durationMs) : null].filter(Boolean).join(' · '))),
    h('div', { class: 'acts' }, addButtons((next) => addApple(song, source, next))));
}

// "Did you mean...?" dialog. Resolves with a Spotify track or null.
function chooseMatch(song, candidates) {
  const dlg = $('#match-dialog');
  $('#match-source').replaceChildren(
    h('strong', null, song.title), ' — ', song.artist,
    h('div', { class: 'muted small' }, [song.album, song.durationMs ? fmt(song.durationMs) : 'no duration'].filter(Boolean).join(' · ')));
  return new Promise((resolve) => {
    let picked = null;
    const list = $('#match-candidates');
    list.replaceChildren(...(candidates.length ? candidates.map((c) => {
      const t = c.track;
      const diff = c.durationDiffMs == null ? '' : ` · ${c.durationDiffMs < 1500 ? 'same length' : `${Math.round(c.durationDiffMs / 1000)}s off`}`;
      return h('li', { class: 'item' }, art(t.imageUrl),
        h('div', null, h('div', { class: 't' }, t.title), h('div', { class: 's' }, `${t.artist} · ${t.album} · ${fmt(t.durationMs)}${diff}`)),
        h('div', { class: 'acts' }, h('button', { class: 'primary', type: 'button', onclick: () => { picked = t; dlg.close(); } }, 'This one')));
    }) : [h('li', { class: 'empty-note' }, 'Spotify found nothing similar.')]));
    $('#match-search').onclick = () => {
      dlg.close();
      selectTab('spotify');
      const q = $('#sp-q');
      q.value = `${song.title} ${song.artist}`.trim();
      q.dispatchEvent(new Event('input'));
      q.focus();
    };
    dlg.addEventListener('close', () => resolve(picked), { once: true });
    dlg.showModal();
  });
}

// ---------- tabs ----------
function selectTab(name) {
  $$('.tabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === name)));
  $$('.tab').forEach((p) => (p.hidden = p.dataset.panel !== name));
  store.set('jam.tab', name);
}
$$('.tabs button').forEach((b) => b.addEventListener('click', () => selectTab(b.dataset.tab)));

// Spotify search (10 results per request in Development Mode)
let spQuery = '';
let spOffset = 0;
async function spotifySearch(more = false) {
  const q = $('#sp-q').value.trim();
  const list = $('#sp-results');
  if (!more) { spQuery = q; spOffset = 0; list.replaceChildren(); }
  $('#sp-more').hidden = true;
  if (!q) return;
  try {
    const { tracks } = await api(`/api/spotify/search?q=${encodeURIComponent(spQuery)}&offset=${spOffset}`);
    if (q !== $('#sp-q').value.trim()) return; // stale
    list.append(...tracks.map((t) => spotifyRow(t)));
    if (!list.children.length) list.append(h('li', { class: 'empty-note' }, 'No results.'));
    spOffset += tracks.length;
    $('#sp-more').hidden = tracks.length < 10;
  } catch (e) { toast(e.message, true); }
}
$('#sp-q').addEventListener('input', debounce(() => spotifySearch(false), 400));
$('#sp-more').addEventListener('click', () => spotifySearch(true));

// Apple Music catalog search: the free iTunes Search API, called from the browser.
const COUNTRIES = ['us', 'gb', 'ca', 'au', 'ie', 'fi', 'se', 'no', 'dk', 'de', 'fr', 'nl', 'es', 'it', 'jp'];
function initCountry() {
  const guess = (navigator.language.split('-')[1] ?? 'us').toLowerCase();
  const saved = store.get('jam.country', COUNTRIES.includes(guess) ? guess : 'us');
  const sel = $('#am-country');
  const all = COUNTRIES.includes(saved) ? COUNTRIES : [saved, ...COUNTRIES];
  sel.replaceChildren(...all.map((c) => h('option', { value: c, selected: c === saved }, c.toUpperCase())));
  sel.addEventListener('change', () => { store.set('jam.country', sel.value); appleSearch(); });
}
const country = () => $('#am-country').value || 'us';

function songFromItunes(r) {
  return { title: r.trackName, artist: r.artistName, album: r.collectionName ?? '', durationMs: r.trackTimeMillis ?? 0 };
}
const itunesArt = (r) => r.artworkUrl100?.replace('100x100bb', '200x200bb') ?? null;

async function itunes(path, params) {
  const res = await fetch(`https://itunes.apple.com/${path}?${new URLSearchParams(params)}`);
  if (!res.ok) throw new Error(res.status === 403 ? 'Apple is rate-limiting searches. Wait a minute.' : `Apple Music search failed (${res.status})`);
  return (await res.json()).results ?? [];
}

async function appleSearch() {
  const q = $('#am-q').value.trim();
  const list = $('#am-results');
  if (!q) return list.replaceChildren();
  try {
    const results = await itunes('search', { term: q, media: 'music', entity: 'song', limit: '25', country: country() });
    if (q !== $('#am-q').value.trim()) return;
    list.replaceChildren(...(results.length
      ? results.map((r) => appleRow(songFromItunes(r), 'apple', itunesArt(r)))
      : [h('li', { class: 'empty-note' }, 'No results.')]));
  } catch (e) { toast(e.message, true); }
}
$('#am-q').addEventListener('input', debounce(appleSearch, 450));

// Paste a link
async function lookupLink() {
  const out = $('#link-result');
  const url = $('#link-q').value.trim();
  if (!url) return;
  out.replaceChildren(h('p', { class: 'muted small' }, 'Looking up…'));
  try {
    const r = await api('/api/link', { body: { url } });
    if (r.kind === 'spotify-track') {
      out.replaceChildren(h('ol', { class: 'list' }, spotifyRow(r.track, 'link')));
    } else if (r.kind === 'apple-song') {
      const res = await itunes('lookup', { id: r.id, country: r.country, entity: 'song' });
      const song = res.find((x) => x.wrapperType === 'track');
      if (!song) throw new Error('Apple Music didn’t return that song (maybe not available in that country).');
      out.replaceChildren(h('ol', { class: 'list' }, appleRow(songFromItunes(song), 'link', itunesArt(song))));
    } else if (r.kind === 'apple-album') {
      const res = await itunes('lookup', { id: r.id, country: r.country, entity: 'song', limit: '200' });
      const album = res.find((x) => x.wrapperType === 'collection');
      const songs = res.filter((x) => x.wrapperType === 'track');
      if (!songs.length) throw new Error('Apple Music didn’t return songs for that album.');
      out.replaceChildren(
        h('p', { class: 'small' }, h('strong', null, album?.collectionName ?? 'Album'), ` — ${album?.artistName ?? ''}`),
        h('ol', { class: 'list' }, songs.map((s) => appleRow(songFromItunes(s), 'link', itunesArt(s)))));
    } else if (r.kind === 'apple-playlist') {
      out.replaceChildren(h('p', { class: 'small' }, 'Apple Music playlist links can’t be read without Apple’s paid developer program. Run the iPhone Shortcut instead; the playlist then shows up under “My playlists”.'));
    } else {
      out.replaceChildren(h('p', { class: 'small error' }, r.reason ?? 'Unsupported link'));
    }
  } catch (e) {
    out.replaceChildren(h('p', { class: 'small error' }, e.message));
  }
}
$('#link-form').addEventListener('submit', (e) => { e.preventDefault(); lookupLink(); });
$('#link-q').addEventListener('paste', () => setTimeout(lookupLink, 0));

// My playlists (imported by the iPhone Shortcut)
let openPlaylistId = null;
let lastPlaylistsKey = '';

function renderPlaylists() {
  const key = JSON.stringify(state.playlists);
  if (key === lastPlaylistsKey) return;
  lastPlaylistsKey = key;
  const box = $('#pl-list');
  if (!state.playlists.length) {
    box.replaceChildren(
      h('p', null, 'No playlists yet.'),
      h('p', { class: 'muted small' }, 'On your iPhone, run the “Send playlist to Jam” Shortcut and pick a playlist. Its songs appear here. Run it again any time to refresh. Setup: Settings ⚙︎ → iPhone Shortcut.'));
  } else {
    box.replaceChildren(h('ol', { class: 'list' }, state.playlists.map((p) =>
      h('li', { class: 'item' },
        h('div', { class: 'ph' }),
        h('div', null, h('div', { class: 't' }, p.name), h('div', { class: 's' }, `${p.trackCount} songs · updated ${new Date(p.importedAt).toLocaleDateString()}`)),
        h('div', { class: 'acts' }, h('button', { onclick: () => openPlaylist(p.id) }, 'Open'))))));
  }
  if (openPlaylistId && !state.playlists.some((p) => p.id === openPlaylistId)) closePlaylist();
  else if (openPlaylistId) openPlaylist(openPlaylistId, true); // refreshed by the Shortcut
}

async function openPlaylist(id, quiet = false) {
  try {
    const p = await api(`/api/playlists/${id}`);
    openPlaylistId = id;
    const filter = h('input', { type: 'search', placeholder: `Filter ${p.songs.length} songs…`, value: quiet ? ($('#pl-filter')?.value ?? '') : '', id: 'pl-filter' });
    const list = h('ol', { class: 'list' });
    const draw = () => {
      const f = filter.value.trim().toLowerCase();
      const rows = p.songs.filter((s) => !f || `${s.title} ${s.artist} ${s.album}`.toLowerCase().includes(f)).slice(0, 300);
      list.replaceChildren(...rows.map((s) => {
        const row = appleRow(s, 'playlist', s.matched?.imageUrl);
        if (s.matched) row.querySelector('.s').prepend(h('span', { class: 'ok', title: 'Spotify match remembered' }, '✓ '));
        return row;
      }));
    };
    filter.addEventListener('input', debounce(draw, 150));
    draw();
    $('#pl-detail').replaceChildren(
      h('div', { class: 'row' },
        h('button', { class: 'ghost', onclick: closePlaylist }, '← Back'),
        h('strong', { style: 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, p.name),
        h('button', {
          class: 'ghost danger',
          onclick: (e) => confirm(`Remove “${p.name}” from the jam? (Your Apple Music playlist is not touched.)`) &&
            act(e.currentTarget, () => api(`/api/playlists/${id}`, { method: 'DELETE' }).then(closePlaylist)),
        }, 'Remove')),
      filter, list);
    $('#pl-list').hidden = true;
    $('#pl-detail').hidden = false;
  } catch (e) { if (!quiet) toast(e.message, true); }
}
function closePlaylist() {
  openPlaylistId = null;
  $('#pl-detail').hidden = true;
  $('#pl-list').hidden = false;
}

// ---------- devices ----------
async function loadDevices() {
  const list = $('#device-list');
  list.replaceChildren(h('li', { class: 'empty-note' }, 'Loading…'));
  try {
    const { devices } = await api('/api/devices');
    list.replaceChildren(...(devices.length ? devices.map((d) =>
      h('li', { class: 'item' },
        h('div', { class: 'ph', style: 'display:grid;place-items:center' }, d.type === 'Smartphone' ? '📱' : d.type === 'Computer' ? '💻' : '🔊'),
        h('div', null, h('div', { class: 't' }, d.name), h('div', { class: 's' }, `${d.type}${d.isActive ? ' · playing here' : ''}${d.isRestricted ? ' · can’t be controlled' : ''}`)),
        h('div', { class: 'acts' }, h('button', {
          class: d.isActive ? 'ghost' : 'primary', type: 'button', disabled: d.isRestricted || !d.id,
          onclick: (e) => act(e.currentTarget, async () => {
            await api('/api/player/transfer', { body: { deviceId: d.id } });
            $('#device-dialog').close();
            toast(`Playing on ${d.name}`);
          }),
        }, d.isActive ? 'Active' : 'Use')))) : [h('li', { class: 'empty-note' }, 'No devices. Open the Spotify app on the phone, laptop or speaker (signed in to the host account), then Refresh.')]));
  } catch (e) {
    list.replaceChildren(h('li', { class: 'empty-note error' }, e.message));
  }
}
function openDevices() { $('#device-dialog').showModal(); loadDevices(); }
$('#device-refresh').addEventListener('click', loadDevices);

// ---------- settings ----------
function renderSettings() {
  const s = state.spotify;
  $('#set-spotify').textContent = s.connected ? `Connected as ${s.user ?? 'Spotify user'}.` : 'Not connected.';
  $('#set-connect').textContent = s.connected ? 'Reconnect Spotify' : 'Connect Spotify';
  $('#set-disconnect').hidden = !s.connected;
}
$('#open-settings').addEventListener('click', () => {
  $('#set-name').value = me();
  $('#set-import-url').value = `${location.origin}/api/playlists/import`;
  $('#settings-dialog').showModal();
});
$('#set-name').addEventListener('change', (e) => {
  const v = e.target.value.trim().slice(0, 40);
  if (!v) return;
  store.set('jam.name', v);
  ws?.close(); // reconnects with the new name
});
$('#set-disconnect').addEventListener('click', (e) =>
  confirm('Disconnect Spotify? Playback control stops until the host connects again.') &&
  act(e.currentTarget, () => api('/api/spotify/disconnect', { body: {} })));
$('#copy-import').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('#set-import-url').value); toast('Copied'); }
  catch { $('#set-import-url').select(); }
});
$('#set-check').addEventListener('click', (e) => act(e.currentTarget, async () => {
  const out = $('#check-result');
  out.replaceChildren(h('p', { class: 'muted small' }, 'Checking…'));
  const r = await api(`/api/spotify/diagnostics${$('#set-check-write').checked ? '?write=1' : ''}`);
  out.replaceChildren(h('table', null, r.checks.map((c) =>
    h('tr', null,
      h('td', null, c.ok === true ? '✅' : c.ok === false ? '❌' : '–'),
      h('td', null, h('code', null, c.check)),
      h('td', null, c.status ?? ''),
      h('td', null, c.note)))));
}));
$('#logout').addEventListener('click', async () => {
  await api('/api/logout', { body: {} }).catch(() => {});
  ws?.close();
  location.reload();
});

// ---------- login + boot ----------
function showLogin(authed) {
  $('#app').hidden = true;
  $('#login').hidden = false;
  $('#passcode-row').hidden = authed;
  $('#passcode').required = !authed;
  $('#login-hint').textContent = authed ? 'What should we call you?' : 'Enter the passcode and your name.';
  $('#name').value = me();
  (authed ? $('#name') : $('#passcode')).focus();
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#login-error');
  err.hidden = true;
  try {
    if (!$('#passcode-row').hidden) await api('/api/login', { body: { passcode: $('#passcode').value } });
    store.set('jam.name', $('#name').value.trim().slice(0, 40));
    showApp();
  } catch (ex) {
    err.textContent = ex.message;
    err.hidden = false;
  }
});

function showApp() {
  $('#login').hidden = true;
  $('#app').hidden = false;
  connect();
}

async function boot() {
  initCountry();
  selectTab(store.get('jam.tab', 'spotify'));
  const params = new URLSearchParams(location.search);
  const sp = params.get('spotify');
  if (sp) {
    history.replaceState(null, '', '/');
    setTimeout(() => toast(sp === 'connected' ? 'Spotify connected 🎉' : `Spotify login didn’t work: ${sp}`, sp !== 'connected'), 300);
  }
  const s = await api('/api/session').catch(() => null);
  if (!s) return toast('Can’t reach the server.', true);
  if (!s.setup.passcode) { $('#setup').hidden = false; return; }
  if (!s.authed || !me()) return showLogin(s.authed);
  showApp();
}
boot();
