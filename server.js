require('dotenv').config();

const http = require('http');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const QRCode = require('qrcode');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = parseInt(process.env.PORT || '3000', 10);
const TRIP_TTL_MS = 24 * 60 * 60 * 1000; // 24 horas
const OFFLINE_GRACE_MS = 90 * 1000; // 90s para túneis e serras sem sinal 4G antes de remover
const MAX_MESSAGE_BYTES = 8 * 1024;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const ALLOWED_STATUSES = new Set(['a_caminho', 'parado', 'pausa', 'cheguei']);
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const DEFAULT_COLORS = [
  '#1A73E8',
  '#188038',
  '#D93025',
  '#E37400',
  '#007B83',
  '#B0265F',
  '#3C4043',
  '#1967D2'
];

const app = express();
app.use(express.json({ limit: '32kb' }));

// Cabeçalhos básicos de segurança
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Armazenamento em memória das viagens ativas
/** @type {Map<string, TripRoom>} */
const trips = new Map();

function normalizeCode(raw) {
  if (typeof raw !== 'string') return '';
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

function generateTripCode() {
  for (let attempt = 0; attempt < 25; attempt++) {
    let code = '';
    const bytes = crypto.randomBytes(6);
    for (let i = 0; i < 6; i++) {
      code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    }
    if (!trips.has(code)) return code;
  }
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

function cleanText(value, maxLen, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  return trimmed.slice(0, maxLen) || fallback;
}

function isValidCoord(lat, lng) {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

function sanitizeColor(raw, fallbackIndex = 0) {
  if (typeof raw === 'string' && HEX_COLOR_RE.test(raw)) {
    return raw.toUpperCase();
  }
  return DEFAULT_COLORS[fallbackIndex % DEFAULT_COLORS.length];
}

function serializeParticipant(p) {
  return {
    userId: p.userId,
    name: p.name,
    color: p.color,
    lat: p.lat,
    lng: p.lng,
    heading: p.heading,
    speed: p.speed,
    accuracy: p.accuracy,
    status: p.status,
    sharing: p.sharing,
    online: p.online,
    isSimulated: p.isSimulated,
    joinedAt: p.joinedAt,
    lastSeen: p.lastSeen,
    lastLocationAt: p.lastLocationAt,
    ping: p.ping
  };
}

function serializeTrip(room) {
  const participants = Array.from(room.participants.values()).map(serializeParticipant);
  return {
    code: room.code,
    name: room.name,
    hostId: room.hostId,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
    expiresAt: room.expiresAt,
    destination: room.destination,
    regroupPoint: room.regroupPoint || null,
    convoyAlertMeters: room.convoyAlertMeters,
    participantCount: participants.length,
    onlineCount: participants.filter((p) => p.online).length,
    participants
  };
}

const ALLOWED_ALERT_METERS = new Set([0, 500, 1000, 2000, 5000, 10000]);
const DEFAULT_ALERT_METERS = 2000;

function getOrCreateTrip(code, options = {}) {
  const normalized = normalizeCode(code);
  if (!normalized || normalized.length < 4) return null;

  let room = trips.get(normalized);
  if (room && room.expiresAt < Date.now()) {
    trips.delete(normalized);
    room = null;
  }

  if (!room && options.create) {
    const now = Date.now();
    room = {
      code: normalized,
      name: cleanText(options.name, 60, 'Viagem em Grupo'),
      hostId: cleanText(options.hostId, 64, ''),
      createdAt: now,
      updatedAt: now,
      expiresAt: now + TRIP_TTL_MS,
      destination: options.destination || null,
      regroupPoint: null,
      convoyAlertMeters: DEFAULT_ALERT_METERS,
      participants: new Map(),
      sockets: new Map() // userId -> Set<WebSocket>
    };
    trips.set(normalized, room);
  }

  return room;
}

function sendJson(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // ignora erro de socket em encerramento
    }
  }
}

function broadcast(room, payload, excludeWs = null) {
  const encoded = JSON.stringify(payload);
  for (const wsSet of room.sockets.values()) {
    for (const client of wsSet) {
      if (client !== excludeWs && client.readyState === WebSocket.OPEN) {
        try {
          client.send(encoded);
        } catch {
          // ignora erro de socket em encerramento
        }
      }
    }
  }
}

function registerSocket(room, userId, ws) {
  if (!room.sockets.has(userId)) {
    room.sockets.set(userId, new Set());
  }
  room.sockets.get(userId).add(ws);
}

function unregisterSocket(room, userId, ws) {
  const set = room.sockets.get(userId);
  if (!set) return 0;
  set.delete(ws);
  if (set.size === 0) {
    room.sockets.delete(userId);
    return 0;
  }
  return set.size;
}

function removeParticipant(room, userId, reason = 'left') {
  const participant = room.participants.get(userId);
  if (!participant) return;

  if (participant._removeTimer) {
    clearTimeout(participant._removeTimer);
    participant._removeTimer = null;
  }

  room.participants.delete(userId);
  room.updatedAt = Date.now();

  // Transfere liderança se o anfitrião sair definitivamente
  if (room.hostId === userId) {
    const nextReal = Array.from(room.participants.values()).find((p) => !p.isSimulated && p.online);
    const nextAny = Array.from(room.participants.values())[0];
    room.hostId = nextReal ? nextReal.userId : (nextAny ? nextAny.userId : '');
  }

  broadcast(room, {
    type: 'participant_left',
    userId,
    name: participant.name,
    reason,
    hostId: room.hostId,
    timestamp: Date.now()
  });
}

// ---------- ROTAS REST ----------

app.get('/api/config', (_req, res) => {
  const key = cleanText(process.env.GOOGLE_MAPS_API_KEY || '', 200, '');
  const mapId = cleanText(process.env.GOOGLE_MAPS_MAP_ID || '', 120, '');
  res.json({
    hasGoogleMapsKey: Boolean(key),
    googleMapsApiKey: key || null,
    googleMapsMapId: mapId || null
  });
});

app.get('/api/health', (_req, res) => {
  let activeConnections = 0;
  for (const room of trips.values()) {
    for (const set of room.sockets.values()) {
      activeConnections += set.size;
    }
  }
  res.json({
    ok: true,
    activeTrips: trips.size,
    activeConnections,
    uptimeSeconds: Math.floor(process.uptime())
  });
});

app.get('/api/qr', async (req, res) => {
  const text = cleanText(String(req.query.text || ''), 400, '');
  if (!text || (!text.startsWith('http://') && !text.startsWith('https://'))) {
    return res.status(400).json({ error: 'URL inválida para QR Code.' });
  }
  try {
    const svg = await QRCode.toString(text, {
      type: 'svg',
      margin: 1,
      width: 240,
      color: { dark: '#17202E', light: '#FFFFFF' }
    });
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(svg);
  } catch {
    res.status(500).json({ error: 'Não foi possível gerar o QR Code.' });
  }
});

app.post('/api/trips', (req, res) => {
  const body = req.body || {};
  const name = cleanText(body.name, 60, 'Viagem em Grupo');
  const hostId = cleanText(body.hostId, 64, '');
  let destination = null;

  if (body.destination && isValidCoord(Number(body.destination.lat), Number(body.destination.lng))) {
    destination = {
      name: cleanText(body.destination.name, 80, 'Destino da viagem'),
      lat: Number(body.destination.lat),
      lng: Number(body.destination.lng),
      setBy: cleanText(body.hostName, 30, 'Anfitrião'),
      updatedAt: Date.now()
    };
  }

  const code = generateTripCode();
  const room = getOrCreateTrip(code, {
    create: true,
    name,
    hostId,
    destination
  });

  res.status(201).json({
    trip: serializeTrip(room)
  });
});

app.get('/api/trips/:code', (req, res) => {
  const code = normalizeCode(req.params.code);
  const room = getOrCreateTrip(code);
  if (!room) {
    return res.status(404).json({
      error: 'Viagem não encontrada ou expirada.'
    });
  }
  res.json({ trip: serializeTrip(room) });
});

// Arquivos estáticos
app.use(express.static(path.join(__dirname, 'public')));

// Rota amigável de compartilhamento: /viagem/CODIGO
app.get('/viagem/:code', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ---------- SERVIDOR HTTP + WEBSOCKET ----------

const server = http.createServer(app);
const wss = new WebSocketServer({
  server,
  path: '/ws',
  maxPayload: MAX_MESSAGE_BYTES
});

wss.on('connection', (ws) => {
  let boundRoom = null;
  let boundUserId = null;
  let lastLocationSentAt = 0;
  let isAlive = true;

  ws.on('pong', () => {
    isAlive = true;
  });

  ws._heartbeat = setInterval(() => {
    if (!isAlive) {
      ws.terminate();
      return;
    }
    isAlive = false;
    try {
      ws.ping();
    } catch {
      ws.terminate();
    }
  }, 25000);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      sendJson(ws, { type: 'error', message: 'Formato de mensagem inválido.' });
      return;
    }

    if (!msg || typeof msg.type !== 'string') return;

    // 1. Entrada em uma sala de viagem
    if (msg.type === 'join') {
      const code = normalizeCode(msg.tripCode);
      if (!code || code.length < 4) {
        sendJson(ws, { type: 'error', message: 'Código de viagem inválido.' });
        return;
      }

      const room = getOrCreateTrip(code, {
        create: Boolean(msg.createIfMissing),
        name: msg.tripName,
        hostId: msg.userId
      });

      if (!room) {
        sendJson(ws, {
          type: 'trip_not_found',
          message: 'Essa viagem não existe ou já expirou.'
        });
        return;
      }

      // Se o socket estava em outra sala, desvincular
      if (boundRoom && boundUserId && (boundRoom.code !== room.code || boundUserId !== msg.userId)) {
        const remaining = unregisterSocket(boundRoom, boundUserId, ws);
        if (remaining === 0) {
          removeParticipant(boundRoom, boundUserId, 'switched');
        }
      }

      const userId = cleanText(msg.userId, 64, '') || crypto.randomUUID();
      const now = Date.now();
      const existing = room.participants.get(userId);

      if (existing && existing._removeTimer) {
        clearTimeout(existing._removeTimer);
        existing._removeTimer = null;
      }

      const lat = isValidCoord(Number(msg.lat), Number(msg.lng)) ? Number(msg.lat) : (existing?.lat ?? null);
      const lng = isValidCoord(Number(msg.lat), Number(msg.lng)) ? Number(msg.lng) : (existing?.lng ?? null);
      const status = ALLOWED_STATUSES.has(msg.status) ? msg.status : (existing?.status ?? 'a_caminho');
      const color = sanitizeColor(msg.color, room.participants.size);
      const name = cleanText(msg.name, 30, existing?.name || 'Viajante');
      const isSimulated = Boolean(msg.isSimulated);

      if (!room.hostId && !isSimulated) {
        room.hostId = userId;
      }

      const participant = {
        userId,
        name,
        color,
        lat,
        lng,
        heading: typeof msg.heading === 'number' && Number.isFinite(msg.heading) ? msg.heading : (existing?.heading ?? null),
        speed: typeof msg.speed === 'number' && Number.isFinite(msg.speed) && msg.speed >= 0 ? msg.speed : (existing?.speed ?? 0),
        accuracy: typeof msg.accuracy === 'number' && Number.isFinite(msg.accuracy) && msg.accuracy >= 0 ? msg.accuracy : (existing?.accuracy ?? null),
        status,
        sharing: msg.sharing !== undefined ? Boolean(msg.sharing) : (existing?.sharing ?? true),
        online: true,
        isSimulated,
        joinedAt: existing?.joinedAt ?? now,
        lastSeen: now,
        lastLocationAt: lat !== null && lng !== null ? now : (existing?.lastLocationAt ?? null),
        ping: existing?.ping ?? null,
        _removeTimer: null
      };

      room.participants.set(userId, participant);
      room.updatedAt = now;
      room.expiresAt = now + TRIP_TTL_MS;

      boundRoom = room;
      boundUserId = userId;
      registerSocket(room, userId, ws);

      // Confirmação e estado completo (inclui o próprio usuário!)
      sendJson(ws, {
        type: 'trip_state',
        selfId: userId,
        trip: serializeTrip(room)
      });

      // Notifica TODOS (incluindo outras abas do mesmo usuário)
      broadcast(room, {
        type: 'participant_joined',
        participant: serializeParticipant(participant),
        hostId: room.hostId,
        reconnected: Boolean(existing)
      }, ws);

      return;
    }

    if (!boundRoom || !boundUserId) return;
    const participant = boundRoom.participants.get(boundUserId);
    if (!participant) return;

    const now = Date.now();
    participant.lastSeen = now;
    participant.online = true;
    boundRoom.updatedAt = now;
    boundRoom.expiresAt = now + TRIP_TTL_MS;

    // 2. Atualização de localização em tempo real
    if (msg.type === 'location') {
      if (now - lastLocationSentAt < 100) return; // proteção contra flood
      const lat = Number(msg.lat);
      const lng = Number(msg.lng);
      if (!isValidCoord(lat, lng)) return;

      lastLocationSentAt = now;
      participant.lat = lat;
      participant.lng = lng;
      participant.heading = typeof msg.heading === 'number' && Number.isFinite(msg.heading)
        ? ((msg.heading % 360) + 360) % 360
        : participant.heading;
      participant.speed = typeof msg.speed === 'number' && Number.isFinite(msg.speed) && msg.speed >= 0
        ? Math.min(msg.speed, 120)
        : 0;
      participant.accuracy = typeof msg.accuracy === 'number' && Number.isFinite(msg.accuracy) && msg.accuracy >= 0
        ? Math.min(msg.accuracy, 50000)
        : null;
      participant.sharing = msg.sharing !== undefined ? Boolean(msg.sharing) : true;
      participant.lastLocationAt = now;

      // Broadcast simétrico para TODOS os membros da viagem (inclusive o remetente)
      broadcast(boundRoom, {
        type: 'participant_location',
        userId: participant.userId,
        lat: participant.lat,
        lng: participant.lng,
        heading: participant.heading,
        speed: participant.speed,
        accuracy: participant.accuracy,
        sharing: participant.sharing,
        lastLocationAt: participant.lastLocationAt,
        lastSeen: now
      });
      return;
    }

    // 3. Atualização de perfil / status / pausa de compartilhamento
    if (msg.type === 'update_profile') {
      if (typeof msg.name === 'string') {
        participant.name = cleanText(msg.name, 30, participant.name);
      }
      if (typeof msg.color === 'string' && HEX_COLOR_RE.test(msg.color)) {
        participant.color = msg.color.toUpperCase();
      }
      if (typeof msg.status === 'string' && ALLOWED_STATUSES.has(msg.status)) {
        participant.status = msg.status;
      }
      if (typeof msg.sharing === 'boolean') {
        participant.sharing = msg.sharing;
      }

      broadcast(boundRoom, {
        type: 'participant_updated',
        participant: serializeParticipant(participant)
      });
      return;
    }

    // 4. Definir ou limpar destino/ponto de encontro compartilhado
    if (msg.type === 'set_destination') {
      if (msg.destination === null) {
        boundRoom.destination = null;
      } else if (
        msg.destination &&
        isValidCoord(Number(msg.destination.lat), Number(msg.destination.lng))
      ) {
        boundRoom.destination = {
          name: cleanText(msg.destination.name, 80, 'Ponto de encontro'),
          lat: Number(msg.destination.lat),
          lng: Number(msg.destination.lng),
          setBy: participant.name,
          updatedAt: now
        };
      } else {
        return;
      }

      broadcast(boundRoom, {
        type: 'destination_updated',
        destination: boundRoom.destination,
        updatedBy: participant.name
      });
      return;
    }

    // 4b. Definir ou encerrar ponto de reagrupamento do comboio (preserva o destino final!)
    if (msg.type === 'set_regroup') {
      if (msg.regroup === null) {
        boundRoom.regroupPoint = null;
      } else if (
        msg.regroup &&
        isValidCoord(Number(msg.regroup.lat), Number(msg.regroup.lng))
      ) {
        boundRoom.regroupPoint = {
          name: cleanText(msg.regroup.name, 70, `Posição de ${participant.name}`),
          lat: Number(msg.regroup.lat),
          lng: Number(msg.regroup.lng),
          message: cleanText(msg.regroup.message, 100, 'Reagrupamento do comboio'),
          setBy: participant.name,
          setById: participant.userId,
          at: now
        };
      } else {
        return;
      }

      broadcast(boundRoom, {
        type: 'regroup_updated',
        regroupPoint: boundRoom.regroupPoint,
        updatedBy: participant.name
      });
      return;
    }

    // 5. Atualizar dados da viagem (nome e limite de alerta do comboio)
    if (msg.type === 'update_trip') {
      let changed = false;
      if (typeof msg.name === 'string') {
        boundRoom.name = cleanText(msg.name, 60, boundRoom.name);
        changed = true;
      }
      if (msg.convoyAlertMeters !== undefined) {
        const meters = Number(msg.convoyAlertMeters);
        if (ALLOWED_ALERT_METERS.has(meters)) {
          boundRoom.convoyAlertMeters = meters;
          changed = true;
        }
      }
      if (changed) {
        broadcast(boundRoom, {
          type: 'trip_updated',
          name: boundRoom.name,
          convoyAlertMeters: boundRoom.convoyAlertMeters,
          updatedBy: participant.name
        });
      }
      return;
    }

    // 6. Aviso rápido no mapa (ping)
    if (msg.type === 'ping') {
      const text = cleanText(msg.text, 80, '');
      if (!text) return;
      participant.ping = { text, at: now };

      broadcast(boundRoom, {
        type: 'participant_ping',
        userId: participant.userId,
        name: participant.name,
        color: participant.color,
        text,
        at: now
      });
      return;
    }

    // 7. Sair explicitamente da viagem
    if (msg.type === 'leave') {
      const room = boundRoom;
      const uid = boundUserId;
      boundRoom = null;
      boundUserId = null;
      unregisterSocket(room, uid, ws);
      removeParticipant(room, uid, 'left');
      return;
    }

    // 8. Encerrar viagem inteira (anfitrião)
    if (msg.type === 'end_trip') {
      if (boundRoom.hostId !== boundUserId) {
        sendJson(ws, { type: 'error', message: 'Apenas quem criou a viagem pode encerrá-la.' });
        return;
      }
      const room = boundRoom;
      broadcast(room, {
        type: 'trip_ended',
        endedBy: participant.name,
        timestamp: now
      });
      trips.delete(room.code);
      boundRoom = null;
      boundUserId = null;
    }
  });

  ws.on('close', () => {
    if (ws._heartbeat) clearInterval(ws._heartbeat);
    if (!boundRoom || !boundUserId) return;

    const room = boundRoom;
    const userId = boundUserId;
    const remaining = unregisterSocket(room, userId, ws);
    if (remaining > 0) return;

    const participant = room.participants.get(userId);
    if (!participant) return;

    // Amigos simulados são removidos imediatamente ao fechar a conexão
    if (participant.isSimulated) {
      removeParticipant(room, userId, 'left');
      return;
    }

    // Usuários reais têm período de tolerância para reconexão em túneis/4G
    participant.online = false;
    participant.lastSeen = Date.now();
    broadcast(room, {
      type: 'participant_updated',
      participant: serializeParticipant(participant)
    });

    participant._removeTimer = setTimeout(() => {
      if (room.participants.get(userId) === participant && !participant.online) {
        removeParticipant(room, userId, 'timeout');
      }
    }, OFFLINE_GRACE_MS);
  });
});

// Limpeza periódica de viagens expiradas
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of trips.entries()) {
    const emptyAndOld = room.participants.size === 0 && (now - room.updatedAt > 60 * 60 * 1000);
    if (room.expiresAt < now || emptyAndOld) {
      trips.delete(code);
    }
  }
}, 10 * 60 * 1000);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Compartilhamento de Viagens Criado por Abel Fernandez rodando em http://localhost:${PORT}`);
  if (process.env.GOOGLE_MAPS_API_KEY) {
    console.log('Google Maps API Key detectada via ambiente.');
  } else {
    console.log('Sem GOOGLE_MAPS_API_KEY no .env — modo prévia interativo (OpenStreetMap) disponível até configurar a chave.');
  }
});
