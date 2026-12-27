/* Simulador de trajeto e amigos via WebSocket real (para testar viagens sem sair do lugar) */
window.RJSimulator = (() => {
  const { bearingDegrees, PALETTE } = window.RJUtils;

  const SAMPLE_FRIENDS = [
    { name: 'Ana Clara', color: '#188038' },
    { name: 'Bruno Silva', color: '#E37400' },
    { name: 'Camila Rocha', color: '#B0265F' },
    { name: 'Diego Souza', color: '#007B83' },
    { name: 'Elena Martins', color: '#D93025' }
  ];

  let selfInterval = null;
  let selfAngle = 0;
  const activeBots = []; // { userId, ws, timer, name }

  function buildCurvePoints(centerLat, centerLng, count = 12) {
    // Cria rota suave de ~3 km convergindo ao destino/centro
    const startAngle = Math.random() * Math.PI * 2;
    const radiusLat = 0.018 + Math.random() * 0.014;
    const radiusLng = 0.022 + Math.random() * 0.016;
    const startLat = centerLat + Math.sin(startAngle) * radiusLat;
    const startLng = centerLng + Math.cos(startAngle) * radiusLng;

    const controlLat = (startLat + centerLat) / 2 + (Math.random() - 0.5) * 0.01;
    const controlLng = (startLng + centerLng) / 2 + (Math.random() - 0.5) * 0.01;

    const pts = [];
    for (let i = 0; i <= count; i++) {
      const t = i / count;
      const inv = 1 - t;
      const lat = inv * inv * startLat + 2 * inv * t * controlLat + t * t * centerLat;
      const lng = inv * inv * startLng + 2 * inv * t * controlLng + t * t * centerLng;
      pts.push({ lat, lng });
    }
    return pts;
  }

  function startSelfSimulation(getAnchor, onLocation) {
    stopSelfSimulation();
    const anchor = getAnchor();
    let prevLat = anchor.lat;
    let prevLng = anchor.lng;
    const radiusLat = 0.008;
    const radiusLng = 0.010;
    selfAngle = Math.random() * Math.PI * 2;

    const step = () => {
      selfAngle += 0.08;
      const lat = anchor.lat + Math.sin(selfAngle) * radiusLat + Math.sin(selfAngle * 2.2) * 0.0018;
      const lng = anchor.lng + Math.cos(selfAngle) * radiusLng;
      const heading = bearingDegrees(prevLat, prevLng, lat, lng);
      prevLat = lat;
      prevLng = lng;

      onLocation({
        lat,
        lng,
        heading,
        speed: 11.5 + Math.sin(selfAngle * 3) * 2.5, // ~41 km/h
        accuracy: 8
      });
    };

    step();
    selfInterval = setInterval(step, 1100);
  }

  function stopSelfSimulation() {
    if (selfInterval) {
      clearInterval(selfInterval);
      selfInterval = null;
    }
  }

  function isSelfSimulating() {
    return selfInterval !== null;
  }

  function addSimulatedFriend(tripCode, targetCenter) {
    const preset = SAMPLE_FRIENDS[activeBots.length % SAMPLE_FRIENDS.length];
    const userId = `sim-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const color = preset.color || PALETTE[(activeBots.length + 1) % PALETTE.length];

    const route = buildCurvePoints(targetCenter.lat, targetCenter.lng, 48);
    let idx = 0;
    let forward = true;

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws`);

    const bot = { userId, ws, timer: null, name: preset.name };
    activeBots.push(bot);

    ws.addEventListener('open', () => {
      const start = route[0];
      ws.send(JSON.stringify({
        type: 'join',
        tripCode,
        userId,
        name: preset.name,
        color,
        lat: start.lat,
        lng: start.lng,
        heading: bearingDegrees(start.lat, start.lng, route[1].lat, route[1].lng),
        speed: 12.2,
        accuracy: 10,
        status: 'a_caminho',
        sharing: true,
        isSimulated: true
      }));

      bot.timer = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const current = route[idx];
        const nextIdx = forward ? idx + 1 : idx - 1;
        if (nextIdx >= route.length) {
          forward = false;
        } else if (nextIdx < 0) {
          forward = true;
        }
        const safeNext = Math.max(0, Math.min(route.length - 1, forward ? idx + 1 : idx - 1));
        const next = route[safeNext];
        const heading = bearingDegrees(current.lat, current.lng, next.lat, next.lng);

        idx = safeNext;
        ws.send(JSON.stringify({
          type: 'location',
          lat: next.lat,
          lng: next.lng,
          heading,
          speed: 10 + Math.random() * 5.5,
          accuracy: 9,
          sharing: true
        }));
      }, 1250);
    });

    return bot;
  }

  function clearAllBots() {
    while (activeBots.length > 0) {
      const bot = activeBots.pop();
      if (bot.timer) clearInterval(bot.timer);
      try {
        if (bot.ws.readyState === WebSocket.OPEN) {
          bot.ws.send(JSON.stringify({ type: 'leave' }));
        }
        bot.ws.close();
      } catch {
        // ignora
      }
    }
  }

  function getBotCount() {
    return activeBots.length;
  }

  return {
    startSelfSimulation,
    stopSelfSimulation,
    isSelfSimulating,
    addSimulatedFriend,
    clearAllBots,
    getBotCount
  };
})();
