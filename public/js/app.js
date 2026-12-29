/* Controlador principal do RotaJuntos */
(() => {
  const {
    PALETTE,
    STATUS_LABELS,
    getInitials,
    haversineMeters,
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
  } = window.RJUtils;

  const { MapController } = window.RJMapAdapter;
  const Simulator = window.RJSimulator;

  const DEFAULT_CENTER = { lat: -23.561414, lng: -46.655881 }; // Av. Paulista, São Paulo
  const MAX_TRAIL_POINTS = 28;
  const GPS_MIN_INTERVAL_MS = 3000; // economiza bateria/4G para até 20 participantes na estrada
  const GPS_MIN_DISTANCE_M = 25; // envia imediatamente se mover 25m+
  const LS_GMAPS_KEY = 'rotajuntos_google_maps_key';
  const LS_FORCE_PREVIEW = 'rotajuntos_force_preview';
  const LS_SOUND_ENABLED = 'rotajuntos_convoy_sound';
  const LAG_TOAST_COOLDOWN_MS = 2 * 60 * 1000;

  const state = {
    userId: getOrCreateUserId(),
    profile: loadProfile(),
    selectedColor: PALETTE[0],
    serverConfig: { hasGoogleMapsKey: false, googleMapsApiKey: null, googleMapsMapId: null },
    activeGoogleKey: null,
    activeEngine: 'leaflet',

    trip: null, // { code, name, hostId, destination, regroupPoint, convoyAlertMeters }
    participants: new Map(), // userId -> Participant
    trails: new Map(), // userId -> [{ lat, lng }]
    laggingMap: new Map(), // userId -> { distMeters, label }
    lagAlertCooldown: new Map(), // userId -> timestamp
    selectedUserId: null,
    followUserId: null,
    pickingDestination: false,
    pickingMode: 'destination', // 'destination' | 'regroup'
    soundEnabled: localStorage.getItem(LS_SOUND_ENABLED) === '1',
    gpsSharing: true,
    gpsStatus: 'idle', // idle | active | denied | paused
    gpsWatchId: null,
    lastCoords: null, // { lat, lng, heading, speed, accuracy }
    lastSentAt: 0,
    lastSentCoords: null,
    wakeLockEnabled: false,
    wakeLockSentinel: null,
    hasFittedOnce: false,

    ws: null,
    wsReconnectTimer: null,
    wsShouldReconnect: false,
    reconnectAttempts: 0
  };

  if (state.profile.color && PALETTE.includes(state.profile.color)) {
    state.selectedColor = state.profile.color;
  }

  const mapCtrl = new MapController();
  const $ = (id) => document.getElementById(id);

  // ---------- Toasts ----------
  function showToast(message, variant = 'default', durationMs = 3600) {
    const stack = $('toast-stack');
    const toast = createEl('div', {
      className: `toast${variant === 'success' ? ' is-success' : ''}${variant === 'error' ? ' is-error' : ''}`,
      text: message
    });
    stack.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transition = 'opacity 0.2s ease';
      setTimeout(() => toast.remove(), 220);
    }, durationMs);
  }

  // ---------- Modais ----------
  function openModal(id) {
    const el = $(id);
    if (el) el.classList.remove('hidden');
  }

  function closeModal(id) {
    const el = $(id);
    if (el) el.classList.add('hidden');
  }

  // ---------- Motor de Mapa (Google Maps + Fallback) ----------
  function resolveGoogleMapsKey() {
    if (localStorage.getItem(LS_FORCE_PREVIEW) === '1') return null;
    const localKey = (localStorage.getItem(LS_GMAPS_KEY) || '').trim();
    if (localKey) return localKey;
    return state.serverConfig.googleMapsApiKey || null;
  }

  function updateEngineBadge() {
    const btn = $('maps-config-btn');
    const label = $('maps-engine-label');
    const badge = $('maps-engine-badge');
    if (state.activeEngine === 'google') {
      btn.classList.remove('is-preview');
      btn.classList.add('is-google');
      label.textContent = 'Google Maps';
      badge.textContent = 'Ativo';
    } else {
      btn.classList.add('is-preview');
      btn.classList.remove('is-google');
      label.textContent = 'Modo Prévia';
      badge.textContent = 'Configurar Google Maps';
    }
  }

  async function initMapEngine() {
    const key = resolveGoogleMapsKey();
    state.activeGoogleKey = key;

    const currentCenter = state.lastCoords
      ? { lat: state.lastCoords.lat, lng: state.lastCoords.lng }
      : (state.trip?.destination
          ? { lat: state.trip.destination.lat, lng: state.trip.destination.lng }
          : DEFAULT_CENTER);

    const engine = await mapCtrl.init($('map-canvas'), {
      engine: key ? 'google' : 'leaflet',
      apiKey: key,
      mapId: state.serverConfig.googleMapsMapId,
      center: currentCenter,
      zoom: 13,
      onMapClick: handleMapClick,
      onAuthError: () => {
        showToast('A chave do Google Maps foi recusada. Verifique as permissões e faturamento.', 'error', 5500);
        localStorage.setItem(LS_FORCE_PREVIEW, '1');
        initMapEngine();
      },
      onFallback: () => {
        showToast('Não foi possível carregar o Google Maps. Usando modo prévia.', 'error', 4500);
      }
    });

    state.activeEngine = engine;
    updateEngineBadge();
    rerenderAllOnMap();
  }

  function rerenderAllOnMap() {
    if (state.trip?.destination) {
      mapCtrl.setDestination(state.trip.destination, () => {
        mapCtrl.panTo(state.trip.destination.lat, state.trip.destination.lng, 16);
      });
    } else {
      mapCtrl.setDestination(null);
    }

    if (state.trip?.regroupPoint) {
      mapCtrl.setRegroupPoint(state.trip.regroupPoint, () => {
        mapCtrl.panTo(state.trip.regroupPoint.lat, state.trip.regroupPoint.lng, 16);
      });
    } else {
      mapCtrl.setRegroupPoint(null);
    }

    for (const participant of state.participants.values()) {
      if (participant.lat != null && participant.lng != null) {
        mapCtrl.upsertParticipant(participant, {
          isSelf: participant.userId === state.userId,
          isSelected: participant.userId === state.selectedUserId,
          isLagging: state.laggingMap.has(participant.userId),
          onClick: () => selectParticipant(participant.userId, true)
        });
      }
      const trail = state.trails.get(participant.userId);
      if (trail && trail.length >= 2) {
        mapCtrl.drawTrail(participant.userId, trail, participant.color || '#1A73E8');
      }
    }
  }

  // ---------- Seletor de cores ----------
  function renderColorPickers() {
    ['create-color-row', 'join-color-row'].forEach((containerId) => {
      const container = $(containerId);
      container.innerHTML = '';
      PALETTE.forEach((hex) => {
        const swatch = createEl('button', {
          type: 'button',
          className: `color-swatch${state.selectedColor === hex ? ' selected' : ''}`,
          'aria-label': `Cor ${hex}`,
          'aria-pressed': state.selectedColor === hex ? 'true' : 'false'
        });
        swatch.style.backgroundColor = hex;
        swatch.addEventListener('click', () => {
          state.selectedColor = hex;
          renderColorPickers();
        });
        container.appendChild(swatch);
      });
    });
  }

  // ---------- Conexão WebSocket ----------
  function setConnStatus(status) {
    const pill = $('conn-status-pill');
    const label = $('conn-status-label');
    if (!state.trip) {
      pill.classList.add('hidden');
      return;
    }
    pill.classList.remove('hidden', 'is-online', 'is-connecting');
    if (status === 'online') {
      pill.classList.add('is-online');
      label.textContent = 'Ao vivo';
    } else if (status === 'connecting') {
      pill.classList.add('is-connecting');
      label.textContent = 'Conectando…';
    } else {
      label.textContent = 'Reconectando…';
    }
  }

  function wsSend(payload) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  function connectToTrip(tripCode, opts = {}) {
    if (state.wsReconnectTimer) {
      clearTimeout(state.wsReconnectTimer);
      state.wsReconnectTimer = null;
    }
    if (state.ws) {
      try { state.ws.close(); } catch {}
      state.ws = null;
    }

    state.wsShouldReconnect = true;
    setConnStatus('connecting');

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws`);
    state.ws = ws;
    let didOpen = false;

    ws.addEventListener('open', () => {
      didOpen = true;
      state.reconnectAttempts = 0;
      setConnStatus('online');

      const joinMsg = {
        type: 'join',
        tripCode,
        createIfMissing: Boolean(opts.createIfMissing),
        tripName: opts.tripName || undefined,
        userId: state.userId,
        name: state.profile.name || 'Viajante',
        color: state.selectedColor,
        lat: state.lastCoords?.lat ?? null,
        lng: state.lastCoords?.lng ?? null,
        heading: state.lastCoords?.heading ?? null,
        speed: state.lastCoords?.speed ?? 0,
        accuracy: state.lastCoords?.accuracy ?? null,
        status: 'a_caminho',
        sharing: state.gpsSharing,
        isSimulated: false
      };
      wsSend(joinMsg);
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      handleServerMessage(msg, opts);
    });

    ws.addEventListener('close', () => {
      if (!state.wsShouldReconnect) return;
      if (!didOpen && !state.trip) {
        state.wsShouldReconnect = false;
        showToast('Não foi possível conectar ao servidor em tempo real. Verifique sua rede ou servidor WebSocket.', 'error', 5200);
        return;
      }
      setConnStatus('offline');
      state.reconnectAttempts += 1;
      const delay = Math.min(8000, 1000 * Math.pow(1.6, state.reconnectAttempts - 1));
      state.wsReconnectTimer = setTimeout(() => {
        if (state.wsShouldReconnect && state.trip?.code) {
          connectToTrip(state.trip.code);
        }
      }, delay);
    });
  }

  function pushTrailPoint(userId, lat, lng) {
    if (lat == null || lng == null) return;
    if (!state.trails.has(userId)) state.trails.set(userId, []);
    const trail = state.trails.get(userId);
    const last = trail[trail.length - 1];
    if (last && haversineMeters(last.lat, last.lng, lat, lng) < 8) return;
    trail.push({ lat, lng });
    if (trail.length > MAX_TRAIL_POINTS) trail.shift();
  }

  function handleServerMessage(msg, opts = {}) {
    if (msg.type === 'trip_not_found') {
      state.wsShouldReconnect = false;
      showToast(msg.message || 'Viagem não encontrada.', 'error', 4500);
      exitToEntryScreen();
      return;
    }

    if (msg.type === 'error') {
      showToast(msg.message || 'Ocorreu um erro.', 'error');
      return;
    }

    if (msg.type === 'trip_state') {
      const trip = msg.trip;
      state.trip = {
        code: trip.code,
        name: trip.name,
        hostId: trip.hostId,
        destination: trip.destination || null,
        regroupPoint: trip.regroupPoint || null,
        convoyAlertMeters: trip.convoyAlertMeters !== undefined ? Number(trip.convoyAlertMeters) : 2000
      };

      state.participants.clear();
      for (const p of trip.participants || []) {
        state.participants.set(p.userId, p);
        if (p.lat != null && p.lng != null) {
          pushTrailPoint(p.userId, p.lat, p.lng);
        }
      }

      // Atualiza URL compartilhável sem recarregar
      const desiredPath = `/viagem/${trip.code}`;
      if (location.pathname !== desiredPath) {
        history.pushState(null, '', desiredPath);
      }

      showActiveTripUI();
      evaluateConvoySpread(true);
      rerenderAllOnMap();
      renderParticipantsList();
      renderDestinationStrip();
      renderRegroupBanner();
      syncConvoySettingsUi();
      updateSimButtons();

      // Inicia GPS (ou ponto inicial se ainda não tiver)
      startGpsTracking();

      if (!state.hasFittedOnce) {
        state.hasFittedOnce = true;
        setTimeout(fitAllParticipants, 250);
      }

      if (opts.openShareAfterJoin) {
        opts.openShareAfterJoin = false;
        setTimeout(openShareModal, 220);
      }
      return;
    }

    if (msg.type === 'participant_joined') {
      const p = msg.participant;
      if (msg.hostId) state.trip.hostId = msg.hostId;
      state.participants.set(p.userId, p);
      if (p.lat != null && p.lng != null) {
        pushTrailPoint(p.userId, p.lat, p.lng);
      }
      evaluateConvoySpread(false);
      rerenderAllOnMap();
      renderParticipantsList();
      updateSimButtons();
      if (!msg.reconnected && p.userId !== state.userId) {
        showToast(`${p.name} entrou na viagem!`, 'success');
      }
      return;
    }

    if (msg.type === 'participant_location') {
      const p = state.participants.get(msg.userId);
      if (!p) return;
      p.lat = msg.lat;
      p.lng = msg.lng;
      p.heading = msg.heading;
      p.speed = msg.speed;
      p.accuracy = msg.accuracy;
      p.sharing = msg.sharing;
      p.online = true;
      p.lastLocationAt = msg.lastLocationAt;
      p.lastSeen = msg.lastSeen;

      pushTrailPoint(p.userId, p.lat, p.lng);
      const changedLag = evaluateConvoySpread(false);

      if (changedLag) {
        rerenderAllOnMap();
      } else {
        mapCtrl.upsertParticipant(p, {
          isSelf: p.userId === state.userId,
          isSelected: p.userId === state.selectedUserId,
          isLagging: state.laggingMap.has(p.userId),
          onClick: () => selectParticipant(p.userId, true)
        });
      }
      const trail = state.trails.get(p.userId);
      if (trail && trail.length >= 2) {
        mapCtrl.drawTrail(p.userId, trail, p.color || '#1A73E8');
      }

      if (state.followUserId === p.userId) {
        mapCtrl.panTo(p.lat, p.lng, 15);
      }

      renderParticipantsList();
      renderRegroupBanner();
      if (state.selectedUserId === p.userId) {
        renderFocusCard();
      }
      return;
    }

    if (msg.type === 'participant_updated') {
      const p = msg.participant;
      state.participants.set(p.userId, p);
      evaluateConvoySpread(false);
      rerenderAllOnMap();
      renderParticipantsList();
      if (state.selectedUserId === p.userId) renderFocusCard();
      return;
    }

    if (msg.type === 'participant_left') {
      state.participants.delete(msg.userId);
      state.trails.delete(msg.userId);
      state.lagAlertCooldown.delete(msg.userId);
      mapCtrl.removeParticipant(msg.userId);
      if (msg.hostId && state.trip) state.trip.hostId = msg.hostId;
      if (state.selectedUserId === msg.userId) {
        state.selectedUserId = null;
        $('focus-card').classList.add('hidden');
      }
      if (state.followUserId === msg.userId) state.followUserId = null;
      evaluateConvoySpread(false);
      rerenderAllOnMap();
      renderParticipantsList();
      updateSimButtons();
      if (msg.userId !== state.userId && msg.name) {
        showToast(`${msg.name} saiu da viagem.`);
      }
      return;
    }

    if (msg.type === 'participant_ping') {
      const p = state.participants.get(msg.userId);
      if (p) {
        p.ping = { text: msg.text, at: msg.at };
        mapCtrl.showPingBubble(msg.userId, msg.text);
      }
      showToast(`${msg.name}: "${msg.text}"`, 'default', 4500);
      return;
    }

    if (msg.type === 'destination_updated') {
      if (!state.trip) return;
      state.trip.destination = msg.destination;
      renderDestinationStrip();
      evaluateConvoySpread(true);
      rerenderAllOnMap();
      renderParticipantsList();
      if (msg.destination) {
        showToast(`Destino atualizado por ${msg.updatedBy}: ${msg.destination.name}`, 'success');
      } else {
        showToast(`Destino removido por ${msg.updatedBy}.`);
      }
      return;
    }

    if (msg.type === 'regroup_updated') {
      if (!state.trip) return;
      state.trip.regroupPoint = msg.regroupPoint || null;
      renderRegroupBanner();
      if (msg.regroupPoint) {
        mapCtrl.setRegroupPoint(msg.regroupPoint, () => {
          mapCtrl.panTo(msg.regroupPoint.lat, msg.regroupPoint.lng, 16);
        });
        playAlertTone('regroup');
        if (navigator.vibrate) {
          try { navigator.vibrate([180, 90, 180]); } catch {}
        }
        showToast(`Reagrupamento pedido por ${msg.updatedBy}: ${msg.regroupPoint.message}`, 'default', 6000);
        setTimeout(() => mapCtrl.panTo(msg.regroupPoint.lat, msg.regroupPoint.lng, 15), 250);
      } else {
        mapCtrl.setRegroupPoint(null);
        showToast(`Reagrupamento encerrado por ${msg.updatedBy}.`, 'success');
      }
      return;
    }

    if (msg.type === 'trip_updated') {
      if (!state.trip) return;
      if (typeof msg.name === 'string') {
        state.trip.name = msg.name;
        $('active-trip-name').textContent = msg.name;
      }
      if (msg.convoyAlertMeters !== undefined) {
        state.trip.convoyAlertMeters = Number(msg.convoyAlertMeters);
        syncConvoySettingsUi();
        evaluateConvoySpread(false);
        rerenderAllOnMap();
        renderParticipantsList();
      }
      return;
    }

    if (msg.type === 'trip_ended') {
      showToast(`A viagem foi encerrada por ${msg.endedBy}.`, 'default', 5000);
      exitToEntryScreen();
    }
  }

  // ---------- GPS em tempo real (com economia de bateria e dados) ----------
  function sendLocationUpdate(coords, force = false) {
    state.lastCoords = coords;
    if (!state.gpsSharing) return;

    const now = Date.now();
    if (!force && state.lastSentCoords) {
      const elapsed = now - state.lastSentAt;
      const movedMeters = haversineMeters(
        state.lastSentCoords.lat,
        state.lastSentCoords.lng,
        coords.lat,
        coords.lng
      );
      if (elapsed < GPS_MIN_INTERVAL_MS && movedMeters < GPS_MIN_DISTANCE_M) {
        return;
      }
    }

    state.lastSentAt = now;
    state.lastSentCoords = { lat: coords.lat, lng: coords.lng };
    wsSend({
      type: 'location',
      lat: coords.lat,
      lng: coords.lng,
      heading: coords.heading ?? null,
      speed: coords.speed ?? 0,
      accuracy: coords.accuracy ?? null,
      sharing: true
    });
  }

  // ---------- Manter tela acesa (Screen Wake Lock para suporte de moto) ----------
  function updateWakeLockUi() {
    const btn = $('toggle-wake-btn');
    const lbl = $('toggle-wake-label');
    if (!btn || !lbl) return;
    btn.classList.toggle('is-active', state.wakeLockEnabled);
    btn.setAttribute('aria-pressed', state.wakeLockEnabled ? 'true' : 'false');
    lbl.textContent = state.wakeLockEnabled ? 'Tela ligada' : 'Tela acesa';
  }

  async function requestWakeLock(silent = false) {
    if (!('wakeLock' in navigator)) {
      if (!silent) {
        showToast('Seu navegador não suporta travar a tela acesa automaticamente. Ajuste o tempo de tela do celular.', 'default', 5200);
      }
      state.wakeLockEnabled = false;
      updateWakeLockUi();
      return false;
    }

    try {
      const sentinel = await navigator.wakeLock.request('screen');
      state.wakeLockSentinel = sentinel;
      state.wakeLockEnabled = true;
      updateWakeLockUi();
      sentinel.addEventListener('release', () => {
        if (state.wakeLockSentinel === sentinel) {
          state.wakeLockSentinel = null;
          if (!state.wakeLockEnabled) updateWakeLockUi();
        }
      });
      if (!silent) {
        showToast('Tela mantida acesa enquanto o app estiver aberto!', 'success');
      }
      return true;
    } catch {
      state.wakeLockEnabled = false;
      updateWakeLockUi();
      if (!silent) {
        showToast('Não foi possível manter a tela acesa agora.', 'error');
      }
      return false;
    }
  }

  async function releaseWakeLock(silent = false) {
    state.wakeLockEnabled = false;
    if (state.wakeLockSentinel) {
      try {
        await state.wakeLockSentinel.release();
      } catch {
        // já liberado
      }
      state.wakeLockSentinel = null;
    }
    updateWakeLockUi();
    if (!silent) {
      showToast('Bloqueio de tela acesa desativado.');
    }
  }

  function startGpsTracking() {
    if (Simulator.isSelfSimulating()) return;
    if (!state.gpsSharing) {
      updateGpsUi('paused');
      return;
    }

    if (!('geolocation' in navigator)) {
      seedFallbackLocation();
      updateGpsUi('denied');
      return;
    }

    if (state.gpsWatchId != null) return;

    updateGpsUi('active');
    state.gpsWatchId = navigator.geolocation.watchPosition(
      (pos) => {
        if (Simulator.isSelfSimulating() || !state.gpsSharing) return;
        updateGpsUi('active');
        sendLocationUpdate({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          heading: pos.coords.heading,
          speed: pos.coords.speed ?? 0,
          accuracy: pos.coords.accuracy
        });
      },
      () => {
        if (state.lastCoords == null) {
          seedFallbackLocation();
          showToast('GPS indisponível aqui — usando posição inicial para você testar. Use "Simular meu trajeto"!', 'default', 5200);
        }
        updateGpsUi('denied');
      },
      {
        enableHighAccuracy: true,
        maximumAge: 3000,
        timeout: 12000
      }
    );
  }

  function stopGpsTracking() {
    if (state.gpsWatchId != null && 'geolocation' in navigator) {
      navigator.geolocation.clearWatch(state.gpsWatchId);
      state.gpsWatchId = null;
    }
  }

  function seedFallbackLocation() {
    const anchor = state.trip?.destination || DEFAULT_CENTER;
    const offsetLat = (Math.random() - 0.5) * 0.008;
    const offsetLng = (Math.random() - 0.5) * 0.008;
    sendLocationUpdate({
      lat: anchor.lat + offsetLat,
      lng: anchor.lng + offsetLng,
      heading: 0,
      speed: 0,
      accuracy: 30
    }, true);
  }

  function updateGpsUi(status) {
    state.gpsStatus = status;
    const text = $('gps-state-text');
    const btn = $('toggle-gps-btn');
    const lbl = $('toggle-gps-label');

    if (Simulator.isSelfSimulating()) {
      text.textContent = 'Simulação ativa';
      btn.classList.remove('is-paused');
      lbl.textContent = 'Pausar GPS';
      return;
    }

    if (!state.gpsSharing || status === 'paused') {
      text.textContent = 'GPS pausado';
      btn.classList.add('is-paused');
      lbl.textContent = 'Ativar GPS';
    } else if (status === 'denied') {
      text.textContent = 'Posição simulada/fixa';
      btn.classList.remove('is-paused');
      lbl.textContent = 'Pausar GPS';
    } else {
      text.textContent = 'Localização ativa';
      btn.classList.remove('is-paused');
      lbl.textContent = 'Pausar GPS';
    }
  }

  // ---------- UI da Viagem Ativa ----------
  function showActiveTripUI() {
    $('entry-shell').classList.add('hidden');
    $('trip-panel').classList.remove('hidden');
    $('map-fab-stack').classList.remove('hidden');
    $('active-trip-name').textContent = state.trip.name;
    $('active-trip-code').textContent = state.trip.code;
    setConnStatus('online');
  }

  function exitToEntryScreen() {
    state.wsShouldReconnect = false;
    if (state.wsReconnectTimer) clearTimeout(state.wsReconnectTimer);
    if (state.ws) {
      try {
        wsSend({ type: 'leave' });
        state.ws.close();
      } catch {}
      state.ws = null;
    }
    Simulator.stopSelfSimulation();
    Simulator.clearAllBots();
    stopGpsTracking();
    releaseWakeLock(true);

    for (const id of Array.from(state.participants.keys())) {
      mapCtrl.removeParticipant(id);
    }
    mapCtrl.setDestination(null);
    mapCtrl.setRegroupPoint(null);

    state.trip = null;
    state.participants.clear();
    state.trails.clear();
    state.laggingMap.clear();
    state.lagAlertCooldown.clear();
    state.selectedUserId = null;
    state.followUserId = null;
    state.hasFittedOnce = false;
    state.gpsSharing = true;
    state.lastSentAt = 0;
    state.lastSentCoords = null;
    setPickingDestination(false);

    $('trip-panel').classList.add('hidden');
    $('map-fab-stack').classList.add('hidden');
    $('focus-card').classList.add('hidden');
    $('conn-status-pill').classList.add('hidden');
    $('regroup-alert-banner').classList.add('hidden');
    $('lag-alert-banner').classList.add('hidden');
    $('entry-shell').classList.remove('hidden');
    document.body.classList.remove('sheet-expanded');

    if (location.pathname !== '/') {
      history.pushState(null, '', '/');
    }
  }

  // ---------- Alerta sonoro opcional (Web Audio) ----------
  function playAlertTone(kind = 'lag') {
    if (!state.soundEnabled) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const now = ctx.currentTime;
      const freqs = kind === 'regroup' ? [660, 880] : [520];
      freqs.forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + i * 0.16);
        gain.gain.setValueAtTime(0.08, now + i * 0.16);
        gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.16 + 0.14);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + i * 0.16);
        osc.stop(now + i * 0.16 + 0.15);
      });
      setTimeout(() => ctx.close().catch(() => {}), 600);
    } catch {
      // ignora se bloqueado pelo navegador
    }
  }

  function medianValue(nums) {
    if (nums.length === 0) return 0;
    const sorted = [...nums].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  }

  function syncConvoySettingsUi() {
    const sel = $('convoy-alert-select');
    if (sel && state.trip) {
      sel.value = String(state.trip.convoyAlertMeters ?? 2000);
    }
    const soundBtn = $('toggle-sound-btn');
    const soundLbl = $('toggle-sound-label');
    if (soundBtn && soundLbl) {
      soundBtn.classList.toggle('is-active', state.soundEnabled);
      soundBtn.setAttribute('aria-pressed', state.soundEnabled ? 'true' : 'false');
      soundLbl.textContent = state.soundEnabled ? 'Som: ligado' : 'Som: desligado';
    }
  }

  // Detecta quem ficou para trás ou se afastou do comboio
  function evaluateConvoySpread(silent = false) {
    const prevIds = Array.from(state.laggingMap.keys()).sort().join(',');
    state.laggingMap.clear();

    const threshold = Number(state.trip?.convoyAlertMeters ?? 2000);
    const active = Array.from(state.participants.values()).filter(
      (p) => p.online !== false && p.sharing !== false && p.lat != null && p.lng != null
    );

    if (threshold > 0 && active.length >= 2) {
      const dest = state.trip?.destination;
      const medLat = medianValue(active.map((p) => p.lat));
      const medLng = medianValue(active.map((p) => p.lng));

      if (active.length === 2) {
        const [a, b] = active;
        const dist = haversineMeters(a.lat, a.lng, b.lat, b.lng);
        if (dist > threshold) {
          let lagging = b;
          let label = 'Afastado';
          if (dest) {
            const da = haversineMeters(a.lat, a.lng, dest.lat, dest.lng);
            const db = haversineMeters(b.lat, b.lng, dest.lat, dest.lng);
            lagging = da > db ? a : b;
            label = 'Atrás';
          }
          state.laggingMap.set(lagging.userId, { distMeters: dist, label });
        }
      } else {
        const medDestDist = dest ? haversineMeters(medLat, medLng, dest.lat, dest.lng) : null;
        for (const p of active) {
          const distFromPack = haversineMeters(p.lat, p.lng, medLat, medLng);
          if (distFromPack <= threshold) continue;
          let label = 'Afastado';
          if (dest && medDestDist != null) {
            const pDestDist = haversineMeters(p.lat, p.lng, dest.lat, dest.lng);
            if (pDestDist > medDestDist + threshold * 0.4) {
              label = 'Atrás';
            }
          }
          state.laggingMap.set(p.userId, { distMeters: distFromPack, label });
        }
      }
    }

    renderLagAlertBanner();

    const now = Date.now();
    if (!silent && state.laggingMap.size > 0) {
      let alerted = false;
      for (const [uid, info] of state.laggingMap.entries()) {
        const lastTs = state.lagAlertCooldown.get(uid) || 0;
        if (now - lastTs > LAG_TOAST_COOLDOWN_MS) {
          state.lagAlertCooldown.set(uid, now);
          const p = state.participants.get(uid);
          if (p) {
            const who = uid === state.userId ? 'Você está' : `${p.name} está`;
            const where = info.label === 'Atrás' ? 'atrás do grupo' : 'afastado do grupo';
            showToast(`Atenção: ${who} ${formatDistance(info.distMeters)} ${where}!`, 'default', 5200);
            alerted = true;
          }
        }
      }
      if (alerted) playAlertTone('lag');
    }

    const nextIds = Array.from(state.laggingMap.keys()).sort().join(',');
    return prevIds !== nextIds;
  }

  function renderLagAlertBanner() {
    const card = $('lag-alert-banner');
    const title = $('lag-alert-title');
    const list = $('lag-alert-list');
    if (!card || !title || !list) return;

    if (state.laggingMap.size === 0) {
      card.classList.add('hidden');
      return;
    }

    const count = state.laggingMap.size;
    title.textContent = count === 1
      ? '1 moto afastada do comboio'
      : `${count} motos afastadas do comboio`;

    list.innerHTML = '';
    const self = state.participants.get(state.userId);
    for (const [uid, info] of state.laggingMap.entries()) {
      const p = state.participants.get(uid);
      if (!p) continue;

      const labelText = uid === state.userId
        ? `Você (${formatDistance(info.distMeters)})`
        : `${p.name} (${formatDistance(info.distMeters)} ${info.label === 'Atrás' ? 'atrás' : 'longe'})`;

      const row = createEl('div', { className: 'lag-alert-row' });
      row.appendChild(createEl('span', { text: labelText }));

      const actions = createEl('div', { className: 'lag-alert-row-actions' });
      const viewBtn = createEl('button', { type: 'button', className: 'mini-btn', text: 'Ver' });
      viewBtn.addEventListener('click', () => selectParticipant(uid, true));
      actions.appendChild(viewBtn);

      if (uid !== state.userId && p.lat != null && p.lng != null) {
        const routeLink = createEl('a', {
          className: 'mini-btn accent',
          href: buildGoogleMapsDirectionsUrl(p.lat, p.lng, self?.lat, self?.lng),
          target: '_blank',
          rel: 'noopener noreferrer',
          text: 'Rota'
        });
        actions.appendChild(routeLink);
      }

      row.appendChild(actions);
      list.appendChild(row);
    }

    card.classList.remove('hidden');
  }

  function renderRegroupBanner() {
    const banner = $('regroup-alert-banner');
    if (!banner) return;
    const rg = state.trip?.regroupPoint;
    if (!rg) {
      banner.classList.add('hidden');
      return;
    }

    const self = state.participants.get(state.userId);
    let distPart = '';
    if (self && self.lat != null && self.lng != null) {
      distPart = ` · ${formatDistance(haversineMeters(self.lat, self.lng, rg.lat, rg.lng))}`;
    }

    $('regroup-banner-title').textContent = `Reagrupamento · ${rg.setBy}`;
    $('regroup-banner-sub').textContent = `${rg.message || rg.name}${distPart}`;
    $('regroup-banner-route-btn').href = buildGoogleMapsDirectionsUrl(rg.lat, rg.lng, self?.lat, self?.lng);
    banner.classList.remove('hidden');
  }

  function openRegroupModal() {
    if (!state.trip) return;
    $('regroup-dest-btn').classList.toggle('hidden', !state.trip.destination);
    $('regroup-clear-btn').classList.toggle('hidden', !state.trip.regroupPoint);
    $('regroup-here-btn').disabled = !state.lastCoords;
    openModal('regroup-modal');
  }

  function sendRegroupPoint(name, lat, lng) {
    const message = ($('regroup-message-input').value || '').trim() || 'Vamos reagrupar aqui!';
    wsSend({
      type: 'set_regroup',
      regroup: { name, lat, lng, message }
    });
    closeModal('regroup-modal');
  }

  function renderDestinationStrip() {
    const dest = state.trip?.destination;
    const display = $('destination-display');
    const gmapsLink = $('destination-gmaps-link');
    const clearBtn = $('dest-clear-btn');

    if (dest) {
      const self = state.participants.get(state.userId);
      let extra = '';
      if (self && self.lat != null && self.lng != null) {
        const d = haversineMeters(self.lat, self.lng, dest.lat, dest.lng);
        extra = ` · ${formatDistance(d)}`;
      }
      display.textContent = `${dest.name}${extra}`;
      gmapsLink.href = buildGoogleMapsDirectionsUrl(dest.lat, dest.lng, self?.lat, self?.lng);
      gmapsLink.classList.remove('hidden');
      clearBtn.classList.remove('hidden');
    } else {
      display.textContent = 'Nenhum destino definido';
      gmapsLink.classList.add('hidden');
      clearBtn.classList.add('hidden');
    }
  }

  function renderParticipantsList() {
    const list = $('participants-list');
    list.innerHTML = '';

    const self = state.participants.get(state.userId);
    const items = Array.from(state.participants.values()).sort((a, b) => {
      if (a.userId === state.userId) return -1;
      if (b.userId === state.userId) return 1;
      const aLag = state.laggingMap.has(a.userId) ? 1 : 0;
      const bLag = state.laggingMap.has(b.userId) ? 1 : 0;
      if (aLag !== bLag) return bLag - aLag;
      if (a.online !== b.online) return a.online ? -1 : 1;
      return a.name.localeCompare(b.name, 'pt-BR');
    });

    const onlineCount = items.filter((p) => p.online !== false).length;
    $('active-people-count').textContent =
      items.length === 1
        ? '1 pessoa no mapa'
        : `${onlineCount} de ${items.length} online`;

    for (const p of items) {
      const isSelf = p.userId === state.userId;
      const isSelected = p.userId === state.selectedUserId;
      const lagInfo = state.laggingMap.get(p.userId);

      const row = createEl('button', {
        type: 'button',
        className: `participant-row${isSelected ? ' is-selected' : ''}${p.online === false ? ' is-offline' : ''}${lagInfo ? ' is-lagging' : ''}`
      });

      const avatar = createEl('div', {
        className: 'avatar-circle',
        text: getInitials(p.name)
      });
      avatar.style.backgroundColor = p.color || '#1A73E8';
      const dot = createEl('span', {
        className: `live-indicator${p.online === false ? ' offline' : (p.sharing === false ? ' paused' : '')}`
      });
      avatar.appendChild(dot);

      const info = createEl('div', { className: 'participant-info' });
      const nameRow = createEl('div', { className: 'participant-name-row' });
      nameRow.appendChild(createEl('span', { className: 'participant-name', text: p.name }));
      if (isSelf) nameRow.appendChild(createEl('span', { className: 'tag-you', text: 'Você' }));
      if (lagInfo) nameRow.appendChild(createEl('span', { className: 'tag-lag', text: lagInfo.label }));
      if (p.isSimulated) nameRow.appendChild(createEl('span', { className: 'tag-sim', text: 'Simulado' }));

      const statusText = p.online === false
        ? 'Reconectando…'
        : (p.sharing === false ? 'GPS pausado' : (STATUS_LABELS[p.status] || 'A caminho'));
      const subText = p.lat != null ? `${statusText} · ${formatAgo(p.lastLocationAt)}` : 'Aguardando localização…';
      info.appendChild(nameRow);
      info.appendChild(createEl('div', { className: 'participant-sub', text: subText }));

      const metrics = createEl('div', { className: 'participant-metrics' });
      let primaryMetric = formatSpeed(p.speed);
      let secondaryMetric = '';

      if (!isSelf && self && self.lat != null && self.lng != null && p.lat != null && p.lng != null) {
        const dist = haversineMeters(self.lat, self.lng, p.lat, p.lng);
        primaryMetric = formatDistance(dist);
        secondaryMetric = formatSpeed(p.speed);
      } else if (isSelf && state.trip?.destination && p.lat != null && p.lng != null) {
        const distDest = haversineMeters(p.lat, p.lng, state.trip.destination.lat, state.trip.destination.lng);
        secondaryMetric = `destino ${formatDistance(distDest)}`;
      }

      metrics.appendChild(createEl('span', { className: 'metric-primary', text: primaryMetric }));
      if (secondaryMetric) {
        metrics.appendChild(createEl('span', { className: 'metric-secondary', text: secondaryMetric }));
      }

      row.appendChild(avatar);
      row.appendChild(info);
      row.appendChild(metrics);

      row.addEventListener('click', () => {
        selectParticipant(p.userId, true);
        if (window.innerWidth <= 780) {
          $('trip-panel').classList.add('is-collapsed');
          document.body.classList.remove('sheet-expanded');
        }
      });

      list.appendChild(row);
    }

    renderDestinationStrip();
  }

  function selectParticipant(userId, pan = false) {
    state.selectedUserId = userId;
    const p = state.participants.get(userId);
    if (!p) return;

    if (pan && p.lat != null && p.lng != null) {
      mapCtrl.panTo(p.lat, p.lng, 15);
    }
    rerenderAllOnMap();
    renderParticipantsList();
    renderFocusCard();
  }

  function renderFocusCard() {
    const card = $('focus-card');
    const p = state.participants.get(state.selectedUserId);
    if (!p || p.lat == null || p.lng == null) {
      card.classList.add('hidden');
      return;
    }

    const isSelf = p.userId === state.userId;
    const self = state.participants.get(state.userId);

    const avatar = $('focus-avatar');
    avatar.textContent = getInitials(p.name);
    avatar.style.backgroundColor = p.color || '#1A73E8';

    $('focus-name').textContent = isSelf ? `${p.name} (Você)` : p.name;
    $('focus-sub').textContent =
      p.online === false ? 'Reconectando…' : (STATUS_LABELS[p.status] || 'A caminho');

    let distText = 'Você';
    if (!isSelf && self && self.lat != null && self.lng != null) {
      distText = formatDistance(haversineMeters(self.lat, self.lng, p.lat, p.lng));
    } else if (isSelf && state.trip?.destination) {
      distText = formatDistance(haversineMeters(p.lat, p.lng, state.trip.destination.lat, state.trip.destination.lng));
    }

    $('focus-distance').textContent = distText;
    $('focus-speed').textContent = formatSpeed(p.speed);
    $('focus-updated').textContent = formatAgo(p.lastLocationAt);

    const gmapsBtn = $('focus-gmaps-btn');
    gmapsBtn.href = buildGoogleMapsDirectionsUrl(
      p.lat,
      p.lng,
      !isSelf ? self?.lat : null,
      !isSelf ? self?.lng : null
    );
    gmapsBtn.textContent = isSelf ? 'Ver no Google Maps' : 'Navegar até aqui';

    const followBtn = $('focus-follow-btn');
    followBtn.textContent = state.followUserId === p.userId ? 'Seguindo' : 'Seguir';

    card.classList.remove('hidden');
  }

  function fitAllParticipants() {
    const coords = [];
    for (const p of state.participants.values()) {
      if (p.lat != null && p.lng != null) {
        coords.push({ lat: p.lat, lng: p.lng });
      }
    }
    if (state.trip?.destination) {
      coords.push({ lat: state.trip.destination.lat, lng: state.trip.destination.lng });
    }
    if (state.trip?.regroupPoint) {
      coords.push({ lat: state.trip.regroupPoint.lat, lng: state.trip.regroupPoint.lng });
    }
    if (coords.length > 0) {
      state.followUserId = null;
      mapCtrl.fitAll(coords);
    }
  }

  // ---------- Compartilhamento ----------
  function getShareUrl() {
    if (!state.trip) return location.href;
    return `${location.origin}/viagem/${state.trip.code}`;
  }

  function openShareModal() {
    if (!state.trip) return;
    const url = getShareUrl();
    $('share-link-input').value = url;
    $('share-code-big').textContent = state.trip.code;
    $('share-qr-img').src = `/api/qr?text=${encodeURIComponent(url)}`;

    const msg = `Compartilhamento de Viagens Criado por Abel Fernandez\nAcompanhe nossa viagem "${state.trip.name}" ao vivo no mapa! Todos conseguem ver uns aos outros em tempo real (inclusive você):\n${url}\nCódigo: ${state.trip.code}`;
    $('share-whatsapp-btn').href = `https://wa.me/?text=${encodeURIComponent(msg)}`;

    const nativeBtn = $('native-share-btn');
    nativeBtn.classList.toggle('hidden', !navigator.share);
    openModal('share-modal');
  }

  // ---------- Destino ou ponto de reagrupamento no mapa ----------
  function setPickingDestination(active, mode = 'destination') {
    state.pickingDestination = active;
    state.pickingMode = mode;
    const bannerText = $('pick-destination-banner-text');
    if (bannerText) {
      bannerText.textContent = mode === 'regroup'
        ? 'Toque no mapa para escolher o ponto de reagrupamento'
        : 'Toque em qualquer ponto do mapa para definir o destino';
    }
    $('map-viewport').classList.toggle('picking-destination', active);
    $('pick-destination-banner').classList.toggle('hidden', !active);
    $('fab-pick-dest').classList.toggle('active', active && mode === 'destination');
  }

  function handleMapClick(lat, lng) {
    if (!state.pickingDestination || !state.trip) {
      if (state.selectedUserId) {
        state.selectedUserId = null;
        $('focus-card').classList.add('hidden');
        rerenderAllOnMap();
        renderParticipantsList();
      }
      return;
    }

    const mode = state.pickingMode;
    setPickingDestination(false);
    const label = `Ponto (${lat.toFixed(4)}, ${lng.toFixed(4)})`;
    if (mode === 'regroup') {
      sendRegroupPoint(label, lat, lng);
    } else {
      wsSend({
        type: 'set_destination',
        destination: { name: label, lat, lng }
      });
    }
  }

  // ---------- Simulação ----------
  function updateSimButtons() {
    const selfBtn = $('sim-self-btn');
    const clearBtn = $('sim-clear-btn');
    const hasBots = Simulator.getBotCount() > 0 ||
      Array.from(state.participants.values()).some((p) => p.isSimulated);

    selfBtn.classList.toggle('active', Simulator.isSelfSimulating());
    selfBtn.textContent = Simulator.isSelfSimulating() ? 'Parar meu trajeto' : 'Simular meu trajeto';
    clearBtn.classList.toggle('hidden', !hasBots);
  }

  // ---------- Prévia de viagem ao digitar/abrir código ----------
  let previewAbort = null;
  async function fetchTripPreview(code) {
    const clean = normalizeCode(code);
    const preview = $('join-trip-preview');
    if (clean.length < 4) {
      preview.classList.add('hidden');
      return;
    }

    if (previewAbort) previewAbort.abort();
    previewAbort = new AbortController();

    try {
      const res = await fetch(`/api/trips/${encodeURIComponent(clean)}`, { signal: previewAbort.signal });
      if (!res.ok) {
        preview.classList.add('hidden');
        return;
      }
      const { trip } = await res.json();
      $('join-preview-title').textContent = trip.name;
      $('join-preview-meta').textContent =
        trip.onlineCount === 0
          ? 'Sala pronta para entrar'
          : `${trip.onlineCount} pessoa(s) ao vivo agora`;
      preview.classList.remove('hidden');
    } catch {
      // cancelado ou offline
    }
  }

  // ---------- Eventos da Interface ----------
  function bindEvents() {
    // Tabs Criar / Entrar
    $('tab-create').addEventListener('click', () => {
      $('tab-create').classList.add('active');
      $('tab-create').setAttribute('aria-selected', 'true');
      $('tab-join').classList.remove('active');
      $('tab-join').setAttribute('aria-selected', 'false');
      $('create-trip-form').classList.remove('hidden');
      $('join-trip-form').classList.add('hidden');
    });

    $('tab-join').addEventListener('click', () => {
      $('tab-join').classList.add('active');
      $('tab-join').setAttribute('aria-selected', 'true');
      $('tab-create').classList.remove('active');
      $('tab-create').setAttribute('aria-selected', 'false');
      $('join-trip-form').classList.remove('hidden');
      $('create-trip-form').classList.add('hidden');
    });

    // Formulário Criar Viagem
    $('create-trip-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const tripName = $('create-trip-name').value.trim();
      const userName = $('create-user-name').value.trim();
      if (!tripName || !userName) return;

      const btn = $('create-submit-btn');
      btn.disabled = true;
      state.profile = { name: userName, color: state.selectedColor };
      saveProfile(userName, state.selectedColor);

      try {
        const res = await fetch('/api/trips', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: tripName,
            hostId: state.userId,
            hostName: userName
          })
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const { trip } = await res.json();
        connectToTrip(trip.code, { openShareAfterJoin: true });
      } catch {
        // Fallback direto via WebSocket caso um proxy local bloqueie POST
        const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        let code = '';
        for (let i = 0; i < 6; i++) {
          code += alphabet[Math.floor(Math.random() * alphabet.length)];
        }
        connectToTrip(code, {
          createIfMissing: true,
          tripName,
          openShareAfterJoin: true
        });
      } finally {
        btn.disabled = false;
      }
    });

    // Formulário Entrar na Viagem
    $('join-trip-code').addEventListener('input', (e) => {
      const cleaned = normalizeCode(e.target.value);
      e.target.value = cleaned;
      fetchTripPreview(cleaned);
    });

    $('join-trip-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const code = normalizeCode($('join-trip-code').value);
      const userName = $('join-user-name').value.trim();
      if (code.length < 4 || !userName) {
        showToast('Digite um código válido e seu nome.', 'error');
        return;
      }

      state.profile = { name: userName, color: state.selectedColor };
      saveProfile(userName, state.selectedColor);
      connectToTrip(code, { createIfMissing: false });
    });

    // Sheet mobile expand/collapse
    $('sheet-toggle-btn').addEventListener('click', () => {
      const panel = $('trip-panel');
      const collapsed = panel.classList.toggle('is-collapsed');
      document.body.classList.toggle('sheet-expanded', !collapsed);
    });

    // Compartilhar
    $('open-share-btn').addEventListener('click', openShareModal);
    $('copy-code-chip').addEventListener('click', async () => {
      if (!state.trip) return;
      await copyToClipboard(state.trip.code);
      showToast(`Código ${state.trip.code} copiado!`, 'success');
    });

    $('copy-link-btn').addEventListener('click', async () => {
      const url = getShareUrl();
      await copyToClipboard(url);
      showToast('Link da viagem copiado!', 'success');
    });

    $('native-share-btn').addEventListener('click', async () => {
      if (!navigator.share || !state.trip) return;
      try {
        await navigator.share({
          title: `Viagem: ${state.trip.name}`,
          text: `Entre na nossa viagem "${state.trip.name}" para vermos uns aos outros ao vivo no mapa!`,
          url: getShareUrl()
        });
      } catch {
        // cancelado pelo usuário
      }
    });

    $('open-new-tab-btn').addEventListener('click', () => {
      window.open(getShareUrl(), '_blank', 'noopener');
    });

    // Controles do mapa
    $('fit-all-header-btn').addEventListener('click', fitAllParticipants);
    $('fab-fit-all').addEventListener('click', fitAllParticipants);
    $('fab-center-me').addEventListener('click', () => {
      const self = state.participants.get(state.userId);
      if (self && self.lat != null && self.lng != null) {
        state.followUserId = state.userId;
        mapCtrl.panTo(self.lat, self.lng, 16);
      } else {
        showToast('Aguardando sua posição no mapa…');
      }
    });
    $('fab-pick-dest').addEventListener('click', () => {
      setPickingDestination(!state.pickingDestination);
    });
    $('cancel-pick-dest-btn').addEventListener('click', () => setPickingDestination(false));

    // Focus card
    $('focus-close-btn').addEventListener('click', () => {
      state.selectedUserId = null;
      $('focus-card').classList.add('hidden');
      rerenderAllOnMap();
      renderParticipantsList();
    });
    $('focus-follow-btn').addEventListener('click', () => {
      if (!state.selectedUserId) return;
      state.followUserId = state.followUserId === state.selectedUserId ? null : state.selectedUserId;
      renderFocusCard();
      if (state.followUserId) {
        const p = state.participants.get(state.followUserId);
        if (p && p.lat != null && p.lng != null) mapCtrl.panTo(p.lat, p.lng, 15);
      }
    });

    // Status chips
    document.querySelectorAll('.status-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        const status = btn.getAttribute('data-status');
        document.querySelectorAll('.status-chip').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        wsSend({ type: 'update_profile', status });
      });
    });

    // Avisos rápidos
    document.querySelectorAll('.ping-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const text = btn.getAttribute('data-ping');
        if (text) wsSend({ type: 'ping', text });
      });
    });

    // GPS toggle
    $('toggle-gps-btn').addEventListener('click', () => {
      state.gpsSharing = !state.gpsSharing;
      if (state.gpsSharing) {
        startGpsTracking();
        showToast('Compartilhamento de localização reativado.', 'success');
      } else {
        stopGpsTracking();
        Simulator.stopSelfSimulation();
        updateSimButtons();
        showToast('Localização pausada para os outros participantes.');
      }
      wsSend({ type: 'update_profile', sharing: state.gpsSharing });
      updateGpsUi(state.gpsSharing ? 'active' : 'paused');
    });

    // Manter tela acesa (Screen Wake Lock)
    $('toggle-wake-btn').addEventListener('click', () => {
      if (state.wakeLockEnabled) {
        releaseWakeLock();
      } else {
        requestWakeLock();
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && state.wakeLockEnabled && state.trip) {
        requestWakeLock(true);
      }
    });

    // Sair da viagem
    $('leave-trip-btn').addEventListener('click', () => {
      exitToEntryScreen();
      showToast('Você saiu da viagem.');
    });

    // Simulação
    $('sim-toggle-header').addEventListener('click', () => {
      const box = $('sim-actions');
      const hidden = box.classList.toggle('hidden');
      $('sim-toggle-header').setAttribute('aria-expanded', hidden ? 'false' : 'true');
    });

    $('sim-self-btn').addEventListener('click', () => {
      if (Simulator.isSelfSimulating()) {
        Simulator.stopSelfSimulation();
        startGpsTracking();
        showToast('Simulação do seu trajeto parada.');
      } else {
        state.gpsSharing = true;
        stopGpsTracking();
        const anchor = () => state.lastCoords || state.trip?.destination || DEFAULT_CENTER;
        Simulator.startSelfSimulation(anchor, (coords) => sendLocationUpdate(coords, true));
        showToast('Simulando seu deslocamento em tempo real!', 'success');
      }
      updateGpsUi(state.gpsSharing ? 'active' : 'paused');
      updateSimButtons();
    });

    $('sim-add-friend-btn').addEventListener('click', () => {
      if (!state.trip) return;
      const center = state.trip.destination || state.lastCoords || DEFAULT_CENTER;
      const bot = Simulator.addSimulatedFriend(state.trip.code, center);
      showToast(`Adicionando ${bot.name} (simulado) via WebSocket…`);
      updateSimButtons();
      setTimeout(fitAllParticipants, 600);
    });

    $('sim-clear-btn').addEventListener('click', () => {
      Simulator.clearAllBots();
      updateSimButtons();
      showToast('Amigos simulados removidos.');
    });

    // Reagrupamento do comboio
    $('open-regroup-btn').addEventListener('click', openRegroupModal);
    $('lag-alert-regroup-btn').addEventListener('click', openRegroupModal);

    document.querySelectorAll('.regroup-preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        $('regroup-message-input').value = btn.getAttribute('data-msg') || '';
      });
    });

    $('regroup-here-btn').addEventListener('click', () => {
      if (!state.lastCoords) {
        showToast('Aguardando sua posição no mapa…', 'error');
        return;
      }
      sendRegroupPoint(`Posição de ${state.profile.name || 'Líder'}`, state.lastCoords.lat, state.lastCoords.lng);
    });

    $('regroup-dest-btn').addEventListener('click', () => {
      if (!state.trip?.destination) return;
      sendRegroupPoint(state.trip.destination.name, state.trip.destination.lat, state.trip.destination.lng);
    });

    $('regroup-pick-map-btn').addEventListener('click', () => {
      closeModal('regroup-modal');
      setPickingDestination(true, 'regroup');
    });

    $('regroup-clear-btn').addEventListener('click', () => {
      wsSend({ type: 'set_regroup', regroup: null });
      closeModal('regroup-modal');
    });

    $('regroup-banner-view-btn').addEventListener('click', () => {
      if (state.trip?.regroupPoint) {
        mapCtrl.panTo(state.trip.regroupPoint.lat, state.trip.regroupPoint.lng, 16);
      }
    });

    $('regroup-banner-clear-btn').addEventListener('click', () => {
      wsSend({ type: 'set_regroup', regroup: null });
    });

    // Configuração do alerta de separação e som
    $('convoy-alert-select').addEventListener('change', (e) => {
      const meters = Number(e.target.value);
      if (!state.trip) return;
      state.trip.convoyAlertMeters = meters;
      wsSend({ type: 'update_trip', convoyAlertMeters: meters });
      evaluateConvoySpread(true);
      rerenderAllOnMap();
      renderParticipantsList();
      showToast(meters === 0 ? 'Alerta de separação desligado.' : `Alerta ajustado para ${formatDistance(meters)}.`);
    });

    $('toggle-sound-btn').addEventListener('click', () => {
      state.soundEnabled = !state.soundEnabled;
      try {
        localStorage.setItem(LS_SOUND_ENABLED, state.soundEnabled ? '1' : '0');
      } catch {}
      syncConvoySettingsUi();
      if (state.soundEnabled) {
        playAlertTone('lag');
        showToast('Som de alerta ativado!', 'success');
      } else {
        showToast('Som de alerta desligado.');
      }
    });

    // Modal de destino
    $('open-dest-modal-btn').addEventListener('click', () => {
      $('dest-search-results').innerHTML = '';
      openModal('dest-modal');
      setTimeout(() => $('dest-search-input').focus(), 80);
    });

    $('dest-pick-on-map-btn').addEventListener('click', () => {
      closeModal('dest-modal');
      setPickingDestination(true);
    });

    $('dest-clear-btn').addEventListener('click', () => {
      wsSend({ type: 'set_destination', destination: null });
      closeModal('dest-modal');
    });

    $('dest-search-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const query = $('dest-search-input').value.trim();
      if (!query) return;
      const resultsEl = $('dest-search-results');
      resultsEl.innerHTML = '';
      resultsEl.appendChild(createEl('div', {
        className: 'search-result-sub',
        text: 'Buscando endereços…'
      }));

      try {
        const results = await mapCtrl.searchPlaces(query);
        resultsEl.innerHTML = '';
        if (results.length === 0) {
          resultsEl.appendChild(createEl('div', {
            className: 'search-result-sub',
            text: 'Nenhum lugar encontrado. Tente outro termo ou marque direto no mapa.'
          }));
          return;
        }
        for (const item of results) {
          const btn = createEl('button', { type: 'button', className: 'search-result-item' }, [
            createEl('div', { className: 'search-result-title', text: item.name }),
            createEl('div', { className: 'search-result-sub', text: item.subtitle })
          ]);
          btn.addEventListener('click', () => {
            wsSend({
              type: 'set_destination',
              destination: { name: item.name, lat: item.lat, lng: item.lng }
            });
            closeModal('dest-modal');
            mapCtrl.panTo(item.lat, item.lng, 15);
          });
          resultsEl.appendChild(btn);
        }
      } catch {
        resultsEl.innerHTML = '';
        resultsEl.appendChild(createEl('div', {
          className: 'search-result-sub',
          text: 'Erro ao buscar. Você pode marcar o destino clicando direto no mapa.'
        }));
      }
    });

    // Modal Google Maps API Key
    $('maps-config-btn').addEventListener('click', () => {
      $('google-maps-key-input').value =
        localStorage.getItem(LS_GMAPS_KEY) || state.serverConfig.googleMapsApiKey || '';
      openModal('maps-modal');
    });

    $('maps-key-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const key = $('google-maps-key-input').value.trim();
      if (!key) {
        showToast('Cole uma chave válida da Google Maps API.', 'error');
        return;
      }
      localStorage.setItem(LS_GMAPS_KEY, key);
      localStorage.removeItem(LS_FORCE_PREVIEW);
      closeModal('maps-modal');
      showToast('Carregando Google Maps…');
      await initMapEngine();
    });

    $('maps-use-preview-btn').addEventListener('click', async () => {
      localStorage.setItem(LS_FORCE_PREVIEW, '1');
      closeModal('maps-modal');
      await initMapEngine();
      showToast('Alternado para modo prévia (OpenStreetMap).');
    });

    // Fechar modais
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.getAttribute('data-close-modal')));
    });
    document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) backdrop.classList.add('hidden');
      });
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (state.pickingDestination) setPickingDestination(false);
        document.querySelectorAll('.modal-backdrop').forEach((m) => m.classList.add('hidden'));
      }
    });

    // Atualiza contadores "há Xs" periodicamente
    setInterval(() => {
      if (state.trip && state.participants.size > 0) {
        renderParticipantsList();
        if (state.selectedUserId) renderFocusCard();
      }
    }, 5000);
  }

  // ---------- Bootstrap ----------
  async function init() {
    renderColorPickers();
    if (state.profile.name) {
      $('create-user-name').value = state.profile.name;
      $('join-user-name').value = state.profile.name;
    }

    try {
      const res = await fetch('/api/config');
      if (res.ok) state.serverConfig = await res.json();
    } catch {
      // ignora e segue em modo prévia
    }

    await initMapEngine();
    bindEvents();

    // Detecta código de viagem na URL (/viagem/CODIGO ou ?viagem=CODIGO)
    const pathMatch = location.pathname.match(/\/viagem\/([A-Za-z0-9]+)/i);
    const queryCode = new URLSearchParams(location.search).get('viagem');
    const initialCode = normalizeCode(pathMatch ? pathMatch[1] : queryCode);

    if (initialCode && initialCode.length >= 4) {
      $('tab-join').click();
      $('join-trip-code').value = initialCode;
      fetchTripPreview(initialCode);
      setTimeout(() => $('join-user-name').focus(), 150);
    }

    // Registra Service Worker para instalação como PWA
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
  }

  init();
})();
