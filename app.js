'use strict';

const STORAGE_TRIPS = 'kj_trips';
const STORAGE_ACTIVE = 'kj_active';
const STORAGE_FAVORITES = 'kj_favorites';
const STORAGE_PURPOSES = 'kj_purposes';

const statusCard = document.getElementById('statusCard');
const historyEl = document.getElementById('history');
const tripCountEl = document.getElementById('tripCount');
const exportBtn = document.getElementById('exportBtn');
const clearBtn = document.getElementById('clearBtn');

const kmModal = document.getElementById('kmModal');
const kmModalAddress = document.getElementById('kmModalAddress');
const kmInput = document.getElementById('kmInput');
const purposeChips = document.getElementById('purposeChips');
const purposeInput = document.getElementById('purposeInput');
const kmCancelBtn = document.getElementById('kmCancelBtn');
const kmConfirmBtn = document.getElementById('kmConfirmBtn');

const settingsBtn = document.getElementById('settingsBtn');
const settingsModal = document.getElementById('settingsModal');
const favListEl = document.getElementById('favList');
const favAddBtn = document.getElementById('favAddBtn');
const purposeListEl = document.getElementById('purposeList');
const purposeAddBtn = document.getElementById('purposeAddBtn');
const settingsCancelBtn = document.getElementById('settingsCancelBtn');
const settingsSaveBtn = document.getElementById('settingsSaveBtn');

const toastEl = document.getElementById('toast');

let pendingEnd = null; // { tripId, endAt, endAddress, endLat, endLon }
const resolvers = {};  // `${tripId}:${field}` -> resolver instance (in-memory only)

// ---------- storage helpers ----------

function loadTrips() {
  try { return JSON.parse(localStorage.getItem(STORAGE_TRIPS)) || []; }
  catch (e) { return []; }
}
function saveTrips(trips) {
  localStorage.setItem(STORAGE_TRIPS, JSON.stringify(trips));
}

function loadActive() {
  try { return JSON.parse(localStorage.getItem(STORAGE_ACTIVE)) || null; }
  catch (e) { return null; }
}
function saveActive(active) {
  if (active) localStorage.setItem(STORAGE_ACTIVE, JSON.stringify(active));
  else localStorage.removeItem(STORAGE_ACTIVE);
}

function defaultFavorites() {
  return [
    { id: 'fav-home', label: 'Domov / Garáž', address: '' },
    { id: 'fav-work', label: 'Práca', address: '' },
  ];
}
function loadFavorites() {
  try {
    const raw = localStorage.getItem(STORAGE_FAVORITES);
    if (!raw) return defaultFavorites();
    return JSON.parse(raw) || defaultFavorites();
  } catch (e) { return defaultFavorites(); }
}
function saveFavorites(list) {
  localStorage.setItem(STORAGE_FAVORITES, JSON.stringify(list));
}

function defaultPurposes() {
  return [
    { id: 'purpose-private', label: 'Súkromná jazda' },
    { id: 'purpose-business', label: 'Pracovná cesta' },
    { id: 'purpose-service', label: 'Servis / údržba' },
  ];
}
function loadPurposes() {
  try {
    const raw = localStorage.getItem(STORAGE_PURPOSES);
    if (!raw) return defaultPurposes();
    return JSON.parse(raw) || defaultPurposes();
  } catch (e) { return defaultPurposes(); }
}
function savePurposes(list) {
  localStorage.setItem(STORAGE_PURPOSES, JSON.stringify(list));
}

function newId() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  return 'id-' + Date.now() + '-' + Math.random().toString(16).slice(2);
}

// ---------- location + geocoding ----------

async function reverseGeocode(lat, lon) {
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lon}&zoom=18&addressdetails=1`;
    const res = await fetch(url, { headers: { 'Accept': 'application/json' } });
    if (!res.ok) throw new Error('geocoding failed');
    const data = await res.json();
    const a = data.address || {};
    const street = [a.road, a.house_number].filter(Boolean).join(' ');
    const city = a.city || a.town || a.village || a.municipality || '';
    const parts = [street, city].filter(Boolean);
    if (parts.length) return parts.join(', ');
    return data.display_name || `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
  } catch (e) {
    return `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
  }
}

// Tries to get a GPS fix over ~1.5 minutes (several attempts, increasingly lenient),
// without ever blocking the UI - runs entirely in the background.
function createAddressResolver() {
  let cancelled = false;
  const attempts = [
    { enableHighAccuracy: true, timeout: 8000 },
    { enableHighAccuracy: true, timeout: 15000 },
    { enableHighAccuracy: false, timeout: 20000 },
    { enableHighAccuracy: false, timeout: 20000 },
  ];
  const WAIT_BETWEEN_MS = 8000;

  async function run(onResolved, onGiveUp) {
    if (!navigator.geolocation) { onGiveUp('unsupported'); return; }
    for (let i = 0; i < attempts.length; i++) {
      if (cancelled) return;
      try {
        const pos = await new Promise((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(resolve, reject, attempts[i]);
        });
        if (cancelled) return;
        const address = await reverseGeocode(pos.coords.latitude, pos.coords.longitude);
        if (cancelled) return;
        onResolved(address, pos.coords.latitude, pos.coords.longitude);
        return;
      } catch (err) {
        if (cancelled) return;
        if (err && err.code === 1) { // PERMISSION_DENIED - retrying won't help
          onGiveUp('permission_denied');
          return;
        }
        if (i < attempts.length - 1) {
          await new Promise((r) => setTimeout(r, WAIT_BETWEEN_MS));
        }
      }
    }
    if (!cancelled) onGiveUp('timeout');
  }

  return { run, cancel() { cancelled = true; } };
}

function resolverKey(tripId, field) { return `${tripId}:${field}`; }

function beginAddressResolution(tripId, field) {
  const key = resolverKey(tripId, field);
  if (resolvers[key]) return; // already trying
  const resolver = createAddressResolver();
  resolvers[key] = resolver;
  resolver.run(
    (address, lat, lon) => {
      delete resolvers[key];
      applyResolvedAddress(tripId, field, address, lat, lon);
    },
    (reason) => {
      delete resolvers[key];
      const msg = reason === 'permission_denied'
        ? 'Poloha nedostupná (skontrolujte povolenie polohy v Nastaveniach)'
        : 'Adresu sa nepodarilo zistiť (slabý GPS signál)';
      applyResolvedAddress(tripId, field, msg, null, null);
    }
  );
}

function cancelResolver(tripId, field) {
  const key = resolverKey(tripId, field);
  if (resolvers[key]) { resolvers[key].cancel(); delete resolvers[key]; }
}

// Writes a resolved/given-up address wherever the trip currently lives:
// still-active trip, the open "end trip" modal, or already in history.
function applyResolvedAddress(tripId, field, address, lat, lon) {
  const active = loadActive();
  if (active && active.id === tripId && active[field + 'Address'] === null) {
    active[field + 'Address'] = address;
    active[field + 'Lat'] = lat;
    active[field + 'Lon'] = lon;
    saveActive(active);
    renderStatus();
    return;
  }
  if (pendingEnd && pendingEnd.tripId === tripId && field === 'end' && pendingEnd.endAddress === null) {
    pendingEnd.endAddress = address;
    pendingEnd.endLat = lat;
    pendingEnd.endLon = lon;
    refreshKmModalAddressUI();
    return;
  }
  const trips = loadTrips();
  const t = trips.find((x) => x.id === tripId);
  if (t && t[field + 'Address'] === null) {
    t[field + 'Address'] = address;
    t[field + 'Lat'] = lat;
    t[field + 'Lon'] = lon;
    saveTrips(trips);
    renderHistory();
  }
}

function setManualAddress(tripId, field, text) {
  cancelResolver(tripId, field);
  const active = loadActive();
  if (active && active.id === tripId) {
    active[field + 'Address'] = text;
    saveActive(active);
    renderStatus();
    return;
  }
  if (pendingEnd && pendingEnd.tripId === tripId && field === 'end') {
    pendingEnd.endAddress = text;
    refreshKmModalAddressUI();
    return;
  }
  const trips = loadTrips();
  const t = trips.find((x) => x.id === tripId);
  if (t) {
    t[field + 'Address'] = text;
    saveTrips(trips);
    renderHistory();
  }
}

// ---------- formatting ----------

function fmtDate(iso) { return new Date(iso).toLocaleDateString('sk-SK'); }
function fmtTime(iso) { return new Date(iso).toLocaleTimeString('sk-SK', { hour: '2-digit', minute: '2-digit' }); }

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str == null ? '' : String(str);
  return div.innerHTML;
}
function escapeAttr(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;').replace(/"/g, '&quot;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ---------- toast ----------

let toastTimer = null;
function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 3200);
}

// ---------- address block (shared by status card / km modal / history) ----------

function renderAddressBlock(tripId, field, value) {
  if (value === null) {
    const chips = loadFavorites()
      .filter((f) => f.address)
      .map((f) => `<button class="chip" data-trip="${tripId}" data-field="${field}" data-fav="${f.id}" type="button">${escapeHtml(f.label)}</button>`)
      .join('');
    return `
      <div class="status-address pending">Zisťuje sa adresa…</div>
      <div class="chip-row">${chips}<button class="chip chip-manual" data-trip="${tripId}" data-field="${field}" data-manual="1" type="button">✎ Zadať ručne</button></div>
    `;
  }
  return `
    <div class="status-address">${escapeHtml(value)} <button class="edit-link" data-trip="${tripId}" data-field="${field}" data-manual="1" data-current="${escapeAttr(value)}" type="button">✎</button></div>
  `;
}

// ---------- rendering ----------

function render() {
  renderStatus();
  renderHistory();
}

function renderStatus() {
  const active = loadActive();
  statusCard.innerHTML = '';

  if (!active) {
    statusCard.classList.remove('status-active');
    statusCard.classList.add('status-idle');
    statusCard.innerHTML = `
      <div class="status-title">Žiadna prebiehajúca jazda</div>
      <button id="startBtn" class="btn btn-start">Štart jazdy</button>
    `;
    document.getElementById('startBtn').addEventListener('click', onStart);
  } else {
    statusCard.classList.remove('status-idle');
    statusCard.classList.add('status-active');
    statusCard.innerHTML = `
      <div class="status-row">
        <div>
          <div class="status-title">Jazda prebieha</div>
          ${renderAddressBlock(active.id, 'start', active.startAddress)}
          <div class="status-time">od ${fmtDate(active.startAt)} ${fmtTime(active.startAt)}</div>
        </div>
      </div>
      <button id="endBtn" class="btn btn-end">Koniec jazdy</button>
    `;
    document.getElementById('endBtn').addEventListener('click', onEnd);
    if (active.startAddress === null) beginAddressResolution(active.id, 'start');
  }
}

function renderHistory() {
  const trips = loadTrips().slice().sort((a, b) => new Date(b.startAt) - new Date(a.startAt));
  tripCountEl.textContent = trips.length ? `${trips.length}` : '';

  if (!trips.length) {
    historyEl.innerHTML = `<div class="empty-state">Zatiaľ žiadne uložené jazdy.</div>`;
    return;
  }

  historyEl.innerHTML = trips.map((t) => `
    <div class="trip-row" data-id="${t.id}">
      <div class="trip-line"><span class="trip-dot start"></span>
        <div>
          <strong>${fmtDate(t.startAt)} ${fmtTime(t.startAt)}</strong>
          ${renderAddressBlock(t.id, 'start', t.startAddress)}
        </div>
      </div>
      <div class="trip-line"><span class="trip-dot end"></span>
        <div>
          <strong>${fmtDate(t.endAt)} ${fmtTime(t.endAt)}</strong>
          ${renderAddressBlock(t.id, 'end', t.endAddress)}
        </div>
      </div>
      <div class="trip-meta">
        <span>Stav km: <strong>${t.odometerKm}</strong>${t.purpose ? ` · Účel: <strong>${escapeHtml(t.purpose)}</strong>` : ''}</span>
        <button class="trip-delete" data-id="${t.id}">Zmazať</button>
      </div>
    </div>
  `).join('');

  historyEl.querySelectorAll('.trip-delete').forEach((btn) => {
    btn.addEventListener('click', () => deleteTrip(btn.dataset.id));
  });
}

// ---------- delegated clicks for address chips / manual edit (works anywhere in the DOM) ----------

document.addEventListener('click', (e) => {
  const manualBtn = e.target.closest('[data-manual]');
  if (manualBtn) {
    const tripId = manualBtn.dataset.trip;
    const field = manualBtn.dataset.field;
    const current = manualBtn.dataset.current || '';
    const val = prompt('Zadajte adresu:', current);
    if (val && val.trim()) setManualAddress(tripId, field, val.trim());
    return;
  }
  const favBtn = e.target.closest('[data-fav]');
  if (favBtn) {
    const tripId = favBtn.dataset.trip;
    const field = favBtn.dataset.field;
    const fav = loadFavorites().find((f) => f.id === favBtn.dataset.fav);
    if (fav && fav.address) setManualAddress(tripId, field, fav.address);
    return;
  }
  const purposeBtn = e.target.closest('[data-purpose]');
  if (purposeBtn) {
    const p = loadPurposes().find((x) => x.id === purposeBtn.dataset.purpose);
    if (p) purposeInput.value = p.label;
    return;
  }
});

// ---------- start / end trip ----------

function onStart() {
  const id = newId();
  const active = {
    id,
    startAt: new Date().toISOString(),
    startAddress: null,
    startLat: null,
    startLon: null,
  };
  saveActive(active);
  render();
  showToast('Jazda spustená.');
  beginAddressResolution(id, 'start');
}

function refreshKmModalAddressUI() {
  if (!pendingEnd) { kmModalAddress.innerHTML = ''; return; }
  kmModalAddress.innerHTML = renderAddressBlock(pendingEnd.tripId, 'end', pendingEnd.endAddress);
}

function renderPurposeChips() {
  purposeChips.innerHTML = loadPurposes()
    .filter((p) => p.label)
    .map((p) => `<button class="chip" data-purpose="${p.id}" type="button">${escapeHtml(p.label)}</button>`)
    .join('');
}

function onEnd() {
  const active = loadActive();
  if (!active) return;
  pendingEnd = {
    tripId: active.id,
    endAt: new Date().toISOString(),
    endAddress: null,
    endLat: null,
    endLon: null,
  };
  kmInput.value = '';
  purposeInput.value = '';
  renderPurposeChips();
  refreshKmModalAddressUI();
  kmModal.classList.remove('hidden');
  kmInput.focus();
  beginAddressResolution(active.id, 'end');
}

kmCancelBtn.addEventListener('click', () => {
  kmModal.classList.add('hidden');
  if (pendingEnd) cancelResolver(pendingEnd.tripId, 'end');
  pendingEnd = null;
  render();
});

kmConfirmBtn.addEventListener('click', () => {
  const km = parseFloat(kmInput.value);
  if (isNaN(km) || km < 0) {
    showToast('Zadajte platný stav km.');
    return;
  }
  const active = loadActive();
  if (!active || !pendingEnd) { kmModal.classList.add('hidden'); return; }

  const trip = {
    id: active.id,
    startAddress: active.startAddress,
    startLat: active.startLat,
    startLon: active.startLon,
    startAt: active.startAt,
    endAddress: pendingEnd.endAddress,
    endLat: pendingEnd.endLat,
    endLon: pendingEnd.endLon,
    endAt: pendingEnd.endAt,
    odometerKm: km,
    purpose: purposeInput.value.trim(),
  };
  const trips = loadTrips();
  trips.push(trip);
  saveTrips(trips);
  saveActive(null);
  pendingEnd = null;
  kmModal.classList.add('hidden');
  render();
  showToast('Jazda uložená.');
});

function deleteTrip(id) {
  if (!confirm('Naozaj zmazať túto jazdu?')) return;
  cancelResolver(id, 'start');
  cancelResolver(id, 'end');
  const trips = loadTrips().filter((t) => t.id !== id);
  saveTrips(trips);
  render();
}

clearBtn.addEventListener('click', () => {
  const trips = loadTrips();
  if (!trips.length) return;
  if (!confirm(`Zmazať všetkých ${trips.length} záznamov jázd? Táto akcia sa nedá vrátiť späť.`)) return;
  saveTrips([]);
  render();
});

// ---------- settings: favorite places + trip purposes ----------

function renderFavList() {
  const favs = loadFavorites();
  favListEl.innerHTML = favs.map((f) => `
    <div class="fav-row" data-id="${f.id}">
      <input class="fav-label" type="text" placeholder="Názov (napr. Domov)" value="${escapeAttr(f.label)}">
      <input class="fav-address" type="text" placeholder="Adresa" value="${escapeAttr(f.address)}">
      <button class="fav-delete" data-id="${f.id}" type="button">✕</button>
    </div>
  `).join('');
}

function renderPurposeList() {
  const purposes = loadPurposes();
  purposeListEl.innerHTML = purposes.map((p) => `
    <div class="fav-row" data-id="${p.id}">
      <input class="purpose-label" type="text" placeholder="Napr. Pracovná cesta" value="${escapeAttr(p.label)}">
      <button class="fav-delete" data-id="${p.id}" type="button">✕</button>
    </div>
  `).join('');
}

settingsBtn.addEventListener('click', () => {
  renderFavList();
  renderPurposeList();
  settingsModal.classList.remove('hidden');
});

settingsCancelBtn.addEventListener('click', () => settingsModal.classList.add('hidden'));

favAddBtn.addEventListener('click', () => {
  const rows = favListEl.querySelectorAll('.fav-row');
  const current = [];
  rows.forEach((row) => {
    current.push({
      id: row.dataset.id,
      label: row.querySelector('.fav-label').value,
      address: row.querySelector('.fav-address').value,
    });
  });
  current.push({ id: newId(), label: '', address: '' });
  saveFavorites(current);
  renderFavList();
});

favListEl.addEventListener('click', (e) => {
  const delBtn = e.target.closest('.fav-delete');
  if (!delBtn) return;
  const rows = favListEl.querySelectorAll('.fav-row');
  const current = [];
  rows.forEach((row) => {
    if (row.dataset.id === delBtn.dataset.id) return;
    current.push({
      id: row.dataset.id,
      label: row.querySelector('.fav-label').value,
      address: row.querySelector('.fav-address').value,
    });
  });
  saveFavorites(current);
  renderFavList();
});

purposeAddBtn.addEventListener('click', () => {
  const rows = purposeListEl.querySelectorAll('.fav-row');
  const current = [];
  rows.forEach((row) => {
    current.push({ id: row.dataset.id, label: row.querySelector('.purpose-label').value });
  });
  current.push({ id: newId(), label: '' });
  savePurposes(current);
  renderPurposeList();
});

purposeListEl.addEventListener('click', (e) => {
  const delBtn = e.target.closest('.fav-delete');
  if (!delBtn) return;
  const rows = purposeListEl.querySelectorAll('.fav-row');
  const current = [];
  rows.forEach((row) => {
    if (row.dataset.id === delBtn.dataset.id) return;
    current.push({ id: row.dataset.id, label: row.querySelector('.purpose-label').value });
  });
  savePurposes(current);
  renderPurposeList();
});

settingsSaveBtn.addEventListener('click', () => {
  const favRows = favListEl.querySelectorAll('.fav-row');
  const favs = [];
  favRows.forEach((row) => {
    const label = row.querySelector('.fav-label').value.trim();
    const address = row.querySelector('.fav-address').value.trim();
    if (label || address) favs.push({ id: row.dataset.id, label: label || 'Miesto', address });
  });
  saveFavorites(favs);

  const purposeRows = purposeListEl.querySelectorAll('.fav-row');
  const purposes = [];
  purposeRows.forEach((row) => {
    const label = row.querySelector('.purpose-label').value.trim();
    if (label) purposes.push({ id: row.dataset.id, label });
  });
  savePurposes(purposes);

  settingsModal.classList.add('hidden');
  render();
  showToast('Nastavenia uložené.');
});

// ---------- CSV export ----------

function csvEscape(value) {
  const str = value == null ? '' : String(value);
  if (/[;"\n]/.test(str)) return '"' + str.replace(/"/g, '""') + '"';
  return str;
}

function buildCsv(trips) {
  const header = ['Datum_start', 'Cas_start', 'Adresa_start', 'Datum_koniec', 'Cas_koniec', 'Adresa_koniec', 'Stav_km', 'Ucel_jazdy'];
  const lines = [header.join(';')];
  trips
    .slice()
    .sort((a, b) => new Date(a.startAt) - new Date(b.startAt))
    .forEach((t) => {
      const row = [
        fmtDate(t.startAt), fmtTime(t.startAt), t.startAddress || '',
        fmtDate(t.endAt), fmtTime(t.endAt), t.endAddress || '',
        t.odometerKm, t.purpose || '',
      ];
      lines.push(row.map(csvEscape).join(';'));
    });
  return lines.join('\r\n');
}

async function exportCsv() {
  const trips = loadTrips();
  if (!trips.length) { showToast('Žiadne jazdy na export.'); return; }
  const csv = buildCsv(trips);
  const bom = '﻿';
  const blob = new Blob([bom + csv], { type: 'text/csv;charset=utf-8' });
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const filename = `kniha-jazd-${stamp}.csv`;

  const file = new File([blob], filename, { type: 'text/csv' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: 'Kniha jázd - export', text: 'Export knihy jázd (CSV)' });
      return;
    } catch (e) {
      if (e && e.name === 'AbortError') return;
    }
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  showToast('CSV súbor stiahnutý.');
}

exportBtn.addEventListener('click', exportCsv);

// ---------- service worker ----------

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}

// ---------- init ----------

render();
