/* Utilitários gerais do RotaJuntos */
window.RJUtils = (() => {
  const PALETTE = [
    '#1A73E8',
    '#188038',
    '#D93025',
    '#E37400',
    '#007B83',
    '#B0265F',
    '#3C4043'
  ];

  const STATUS_LABELS = {
    a_caminho: 'A caminho',
    parado: 'Parado',
    pausa: 'Em pausa',
    cheguei: 'Cheguei!'
  };

  function getInitials(name) {
    const clean = (name || 'V').trim();
    const parts = clean.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    }
    return clean.slice(0, 2).toUpperCase();
  }

  function haversineMeters(lat1, lng1, lat2, lng2) {
    const R = 6371000;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
      Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function bearingDegrees(lat1, lng1, lat2, lng2) {
    const toRad = (d) => (d * Math.PI) / 180;
    const toDeg = (r) => (r * 180) / Math.PI;
    const dLng = toRad(lng2 - lng1);
    const y = Math.sin(dLng) * Math.cos(toRad(lat2));
    const x =
      Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
      Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(dLng);
    return ((toDeg(Math.atan2(y, x)) % 360) + 360) % 360;
  }

  function formatDistance(meters) {
    if (meters == null || !Number.isFinite(meters)) return '—';
    if (meters < 1000) return `${Math.round(meters / 10) * 10} m`;
    if (meters < 10000) return `${(meters / 1000).toFixed(1).replace('.', ',')} km`;
    return `${Math.round(meters / 1000)} km`;
  }

  function formatSpeed(speedMs) {
    if (speedMs == null || !Number.isFinite(speedMs) || speedMs < 0.8) return '0 km/h';
    return `${Math.round(speedMs * 3.6)} km/h`;
  }

  function formatAgo(ts) {
    if (!ts) return 'aguardando';
    const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diff < 5) return 'agora';
    if (diff < 60) return `há ${diff}s`;
    const mins = Math.floor(diff / 60);
    if (mins < 60) return `há ${mins} min`;
    const hrs = Math.floor(mins / 60);
    return `há ${hrs}h`;
  }

  function normalizeCode(raw) {
    return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  }

  function createEl(tag, attrs = {}, children = []) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (value == null) continue;
      if (key === 'className') el.className = value;
      else if (key === 'text') el.textContent = value;
      else if (key.startsWith('data-')) el.setAttribute(key, String(value));
      else el.setAttribute(key, String(value));
    }
    for (const child of children) {
      if (child != null) el.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return el;
  }

  function buildGoogleMapsDirectionsUrl(lat, lng, originLat = null, originLng = null) {
    const params = new URLSearchParams({
      api: '1',
      destination: `${lat.toFixed(6)},${lng.toFixed(6)}`
    });
    if (originLat != null && originLng != null) {
      params.set('origin', `${originLat.toFixed(6)},${originLng.toFixed(6)}`);
    }
    return `https://www.google.com/maps/dir/?${params.toString()}`;
  }

  function getOrCreateUserId() {
    const key = 'rotajuntos_user_id';
    let id = sessionStorage.getItem(key);
    if (!id) {
      id = (crypto && crypto.randomUUID)
        ? crypto.randomUUID()
        : `u-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      sessionStorage.setItem(key, id);
    }
    return id;
  }

  function saveProfile(name, color) {
    try {
      localStorage.setItem('rotajuntos_profile', JSON.stringify({ name, color }));
    } catch {
      // ignora armazenamento indisponível
    }
  }

  function loadProfile() {
    try {
      const raw = localStorage.getItem('rotajuntos_profile');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.name === 'string') return parsed;
      }
    } catch {
      // ignora
    }
    return { name: '', color: PALETTE[0] };
  }

  async function copyToClipboard(text) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  }

  return {
    PALETTE,
    STATUS_LABELS,
    getInitials,
    haversineMeters,
    bearingDegrees,
    formatDistance,
    formatSpeed,
    formatAgo,
    normalizeCode,
    createEl,
    buildGoogleMapsDirectionsUrl,
    getOrCreateUserId,
    saveProfile,
    loadProfile,
    copyToClipboard
  };
})();
