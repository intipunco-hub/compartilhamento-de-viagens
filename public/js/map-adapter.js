/* Adaptador unificado de mapa: Google Maps JS API (principal) + Leaflet/OSM (prévia sem chave) */
window.RJMapAdapter = (() => {
  const { getInitials, createEl } = window.RJUtils;

  function buildMarkerDom(participant, isSelf, isSelected, isLagging) {
    const root = createEl('div', {
      className: `rj-marker${participant.online === false ? ' is-offline' : ''}${isSelected ? ' is-selected' : ''}${isLagging ? ' is-lagging' : ''}`
    });
    root.style.setProperty('--marker-color', participant.color || '#1A73E8');

    const bubble = createEl('div', { className: 'rj-marker-bubble hidden' });
    const label = createEl('div', {
      className: 'rj-marker-label',
      text: isSelf ? `${participant.name} (Você)` : participant.name
    });

    const ring = createEl('div', { className: 'rj-marker-ring' });
    const halo = createEl('div', { className: 'rj-marker-halo' });
    const heading = createEl('div', { className: 'rj-marker-heading hidden' });
    const core = createEl('div', {
      className: 'rj-marker-core',
      text: getInitials(participant.name)
    });

    ring.appendChild(halo);
    ring.appendChild(heading);
    ring.appendChild(core);

    root.appendChild(bubble);
    root.appendChild(label);
    root.appendChild(ring);

    return { root, bubble, label, heading, core };
  }

  function updateMarkerDom(dom, participant, isSelf, isSelected, isLagging) {
    dom.root.style.setProperty('--marker-color', participant.color || '#1A73E8');
    dom.root.classList.toggle('is-offline', participant.online === false);
    dom.root.classList.toggle('is-selected', Boolean(isSelected));
    dom.root.classList.toggle('is-lagging', Boolean(isLagging));
    dom.label.textContent = isSelf ? `${participant.name} (Você)` : participant.name;
    dom.core.textContent = getInitials(participant.name);

    const moving = Number.isFinite(participant.speed) && participant.speed >= 0.9;
    if (moving && Number.isFinite(participant.heading)) {
      dom.heading.classList.remove('hidden');
      dom.heading.style.transform = `rotate(${Math.round(participant.heading)}deg)`;
    } else {
      dom.heading.classList.add('hidden');
    }
  }

  function buildDestDom(dest) {
    const root = createEl('div', { className: 'rj-dest-marker' });
    const label = createEl('div', {
      className: 'rj-dest-label',
      text: dest.name || 'Destino'
    });
    const pin = createEl('div', { className: 'rj-dest-pin' });
    root.appendChild(label);
    root.appendChild(pin);
    return { root, label };
  }

  function buildRegroupDom(regroup) {
    const root = createEl('div', { className: 'rj-regroup-marker' });
    const pulse = createEl('div', { className: 'rj-regroup-pulse' });
    const label = createEl('div', {
      className: 'rj-regroup-label',
      text: `Reagrupar · ${regroup.name || 'Ponto'}`
    });
    const badge = createEl('div', { className: 'rj-regroup-pin' });
    root.appendChild(label);
    root.appendChild(pulse);
    root.appendChild(badge);
    return { root, label };
  }

  function getPadding() {
    const mobile = window.innerWidth <= 780;
    if (mobile) {
      return { top: 76, right: 36, bottom: 185, left: 36 };
    }
    return { top: 76, right: 82, bottom: 64, left: 404 };
  }

  // ---------- Carregador dinâmico do Google Maps ----------
  let googleLoadPromise = null;
  let loadedGoogleKey = null;

  function loadGoogleMapsScript(apiKey) {
    if (window.google && window.google.maps && loadedGoogleKey === apiKey) {
      return Promise.resolve();
    }
    if (googleLoadPromise && loadedGoogleKey === apiKey) {
      return googleLoadPromise;
    }

    loadedGoogleKey = apiKey;
    googleLoadPromise = new Promise((resolve, reject) => {
      const existing = document.getElementById('google-maps-sdk-script');
      if (existing) existing.remove();

      const callbackName = '__rjInitGoogleMaps';
      window[callbackName] = () => {
        delete window[callbackName];
        resolve();
      };

      const script = document.createElement('script');
      script.id = 'google-maps-sdk-script';
      script.async = true;
      script.defer = true;
      const params = new URLSearchParams({
        key: apiKey,
        language: 'pt-BR',
        region: 'BR',
        libraries: 'places',
        callback: callbackName
      });
      script.src = `https://maps.googleapis.com/maps/api/js?${params.toString()}`;
      script.onerror = () => {
        googleLoadPromise = null;
        reject(new Error('Falha ao carregar o script do Google Maps.'));
      };
      document.head.appendChild(script);
    });

    return googleLoadPromise;
  }

  function createGoogleOverlayClass() {
    return class RJHtmlOverlay extends window.google.maps.OverlayView {
      constructor(position, element, onClick) {
        super();
        this.position = position;
        this.element = element;
        this.onClick = onClick;
      }

      onAdd() {
        this.element.style.position = 'absolute';
        if (this.onClick) {
          this.element.addEventListener('click', this._handleClick = (e) => {
            e.stopPropagation();
            this.onClick();
          });
        }
        const panes = this.getPanes();
        panes.overlayMouseTarget.appendChild(this.element);
      }

      draw() {
        const proj = this.getProjection();
        if (!proj || !this.position) return;
        const point = proj.fromLatLngToDivPixel(this.position);
        if (point) {
          this.element.style.left = `${point.x}px`;
          this.element.style.top = `${point.y}px`;
        }
      }

      onRemove() {
        if (this._handleClick) {
          this.element.removeEventListener('click', this._handleClick);
        }
        if (this.element.parentNode) {
          this.element.parentNode.removeChild(this.element);
        }
      }

      setPosition(pos) {
        this.position = pos;
        this.draw();
      }
    };
  }

  class MapController {
    constructor() {
      this.engine = 'leaflet';
      this.map = null;
      this.markers = new Map(); // userId -> { overlay/marker, dom, lat, lng, animId, bubbleTimer }
      this.trails = new Map(); // userId -> polyline
      this.destMarker = null;
      this.destDom = null;
      this.regroupMarker = null;
      this.regroupDom = null;
      this.onMapClick = null;
      this.googleOverlayClass = null;
      this.container = null;
    }

    async init(container, options = {}) {
      this.destroy();
      this.container = container;
      this.onMapClick = options.onMapClick || null;
      const center = options.center || { lat: -23.55052, lng: -46.633308 };
      const zoom = options.zoom || 13;

      if (options.engine === 'google' && options.apiKey) {
        try {
          let authFailed = false;
          window.gm_authFailure = () => {
            authFailed = true;
            if (options.onAuthError) options.onAuthError();
          };
          await loadGoogleMapsScript(options.apiKey);
          if (authFailed) {
            throw new Error('Chave do Google Maps recusada.');
          }
          this._initGoogle(container, center, zoom, options.mapId);
          this.engine = 'google';
          return 'google';
        } catch (err) {
          if (options.onFallback) options.onFallback(err);
        }
      }

      this._initLeaflet(container, center, zoom);
      this.engine = 'leaflet';
      return 'leaflet';
    }

    _initGoogle(container, center, zoom, mapId) {
      container.innerHTML = '';
      this.googleOverlayClass = createGoogleOverlayClass();

      const mapOptions = {
        center,
        zoom,
        disableDefaultUI: true,
        zoomControl: false,
        mapTypeControl: false,
        streetViewControl: false,
        fullscreenControl: false,
        clickableIcons: false,
        gestureHandling: 'greedy'
      };
      if (mapId) {
        mapOptions.mapId = mapId;
      } else {
        // Estilo leve e limpo que destaca os pinos coloridos da viagem
        mapOptions.styles = [
          { featureType: 'poi.business', stylers: [{ visibility: 'off' }] },
          { featureType: 'transit.station', stylers: [{ visibility: 'simplified' }] }
        ];
      }

      this.map = new window.google.maps.Map(container, mapOptions);
      this.map.addListener('click', (e) => {
        if (this.onMapClick && e.latLng) {
          this.onMapClick(e.latLng.lat(), e.latLng.lng());
        }
      });
    }

    _initLeaflet(container, center, zoom) {
      container.innerHTML = '';
      this.map = window.L.map(container, {
        center: [center.lat, center.lng],
        zoom,
        zoomControl: false,
        attributionControl: true
      });

      window.L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', {
        attribution: 'Tiles &copy; Esri &mdash; OpenStreetMap contributors',
        maxZoom: 19
      }).addTo(this.map);

      this.map.on('click', (e) => {
        if (this.onMapClick && e.latlng) {
          this.onMapClick(e.latlng.lat, e.latlng.lng);
        }
      });
    }

    upsertParticipant(participant, { isSelf = false, isSelected = false, isLagging = false, onClick = null } = {}) {
      if (!this.map || participant.lat == null || participant.lng == null) return;

      const targetLat = participant.lat;
      const targetLng = participant.lng;
      const existing = this.markers.get(participant.userId);

      if (!existing) {
        const dom = buildMarkerDom(participant, isSelf, isSelected, isLagging);
        updateMarkerDom(dom, participant, isSelf, isSelected, isLagging);

        if (this.engine === 'google') {
          const pos = new window.google.maps.LatLng(targetLat, targetLng);
          const overlay = new this.googleOverlayClass(pos, dom.root, onClick);
          overlay.setMap(this.map);
          this.markers.set(participant.userId, {
            handle: overlay,
            dom,
            lat: targetLat,
            lng: targetLng,
            animId: null,
            bubbleTimer: null
          });
        } else {
          const icon = window.L.divIcon({
            html: dom.root,
            className: 'rj-leaflet-icon',
            iconSize: [0, 0],
            iconAnchor: [0, 0]
          });
          const marker = window.L.marker([targetLat, targetLng], {
            icon,
            zIndexOffset: isSelected ? 1000 : (isLagging ? 750 : (isSelf ? 500 : 100))
          }).addTo(this.map);
          if (onClick) {
            marker.on('click', (e) => {
              window.L.DomEvent.stopPropagation(e);
              onClick();
            });
          }
          this.markers.set(participant.userId, {
            handle: marker,
            dom,
            lat: targetLat,
            lng: targetLng,
            animId: null,
            bubbleTimer: null
          });
        }
        return;
      }

      updateMarkerDom(existing.dom, participant, isSelf, isSelected, isLagging);
      if (this.engine === 'leaflet') {
        existing.handle.setZIndexOffset(isSelected ? 1000 : (isLagging ? 750 : (isSelf ? 500 : 100)));
      } else {
        existing.dom.root.style.zIndex = isSelected ? '30' : (isLagging ? '25' : (isSelf ? '20' : '10'));
      }

      // Animação suave entre atualizações GPS (evita saltos bruscos)
      const startLat = existing.lat;
      const startLng = existing.lng;
      const dist = Math.hypot(targetLat - startLat, targetLng - startLng);

      if (existing.animId) cancelAnimationFrame(existing.animId);

      if (dist < 0.00001 || dist > 0.2) {
        this._setMarkerLatLng(existing, targetLat, targetLng);
        return;
      }

      const duration = 680;
      const startTime = performance.now();

      const tick = (now) => {
        const t = Math.min(1, (now - startTime) / duration);
        const eased = 1 - Math.pow(1 - t, 3);
        const lat = startLat + (targetLat - startLat) * eased;
        const lng = startLng + (targetLng - startLng) * eased;
        this._setMarkerLatLng(existing, lat, lng);
        if (t < 1) {
          existing.animId = requestAnimationFrame(tick);
        } else {
          existing.animId = null;
        }
      };

      existing.animId = requestAnimationFrame(tick);
    }

    _setMarkerLatLng(entry, lat, lng) {
      entry.lat = lat;
      entry.lng = lng;
      if (this.engine === 'google') {
        entry.handle.setPosition(new window.google.maps.LatLng(lat, lng));
      } else {
        entry.handle.setLatLng([lat, lng]);
      }
    }

    showPingBubble(userId, text) {
      const entry = this.markers.get(userId);
      if (!entry) return;
      entry.dom.bubble.textContent = text;
      entry.dom.bubble.classList.remove('hidden');
      if (entry.bubbleTimer) clearTimeout(entry.bubbleTimer);
      entry.bubbleTimer = setTimeout(() => {
        entry.dom.bubble.classList.add('hidden');
        entry.bubbleTimer = null;
      }, 6500);
    }

    removeParticipant(userId) {
      const entry = this.markers.get(userId);
      if (!entry) return;
      if (entry.animId) cancelAnimationFrame(entry.animId);
      if (entry.bubbleTimer) clearTimeout(entry.bubbleTimer);
      if (this.engine === 'google') {
        entry.handle.setMap(null);
      } else {
        this.map.removeLayer(entry.handle);
      }
      this.markers.delete(userId);
      this.clearTrail(userId);
    }

    drawTrail(userId, points, color) {
      if (!this.map || !Array.isArray(points) || points.length < 2) return;
      const existing = this.trails.get(userId);

      if (this.engine === 'google') {
        const path = points.map((pt) => ({ lat: pt.lat, lng: pt.lng }));
        if (existing) {
          existing.setPath(path);
          existing.setOptions({ strokeColor: color });
        } else {
          const line = new window.google.maps.Polyline({
            path,
            geodesic: true,
            strokeColor: color,
            strokeOpacity: 0.42,
            strokeWeight: 4,
            map: this.map
          });
          this.trails.set(userId, line);
        }
      } else {
        const latLngs = points.map((pt) => [pt.lat, pt.lng]);
        if (existing) {
          existing.setLatLngs(latLngs);
          existing.setStyle({ color });
        } else {
          const line = window.L.polyline(latLngs, {
            color,
            weight: 4,
            opacity: 0.42,
            lineCap: 'round',
            lineJoin: 'round'
          }).addTo(this.map);
          this.trails.set(userId, line);
        }
      }
    }

    clearTrail(userId) {
      const existing = this.trails.get(userId);
      if (!existing || !this.map) return;
      if (this.engine === 'google') {
        existing.setMap(null);
      } else {
        this.map.removeLayer(existing);
      }
      this.trails.delete(userId);
    }

    setDestination(dest, onClick = null) {
      if (!this.map) return;
      if (!dest) {
        if (this.destMarker) {
          if (this.engine === 'google') this.destMarker.setMap(null);
          else this.map.removeLayer(this.destMarker);
          this.destMarker = null;
          this.destDom = null;
        }
        return;
      }

      if (!this.destMarker) {
        this.destDom = buildDestDom(dest);
        if (this.engine === 'google') {
          const pos = new window.google.maps.LatLng(dest.lat, dest.lng);
          this.destMarker = new this.googleOverlayClass(pos, this.destDom.root, onClick);
          this.destMarker.setMap(this.map);
        } else {
          const icon = window.L.divIcon({
            html: this.destDom.root,
            className: 'rj-leaflet-icon',
            iconSize: [0, 0],
            iconAnchor: [0, 0]
          });
          this.destMarker = window.L.marker([dest.lat, dest.lng], {
            icon,
            zIndexOffset: 800
          }).addTo(this.map);
          if (onClick) {
            this.destMarker.on('click', (e) => {
              window.L.DomEvent.stopPropagation(e);
              onClick();
            });
          }
        }
      } else {
        this.destDom.label.textContent = dest.name || 'Destino';
        if (this.engine === 'google') {
          this.destMarker.setPosition(new window.google.maps.LatLng(dest.lat, dest.lng));
        } else {
          this.destMarker.setLatLng([dest.lat, dest.lng]);
        }
      }
    }

    setRegroupPoint(regroup, onClick = null) {
      if (!this.map) return;
      if (!regroup) {
        if (this.regroupMarker) {
          if (this.engine === 'google') this.regroupMarker.setMap(null);
          else this.map.removeLayer(this.regroupMarker);
          this.regroupMarker = null;
          this.regroupDom = null;
        }
        return;
      }

      if (!this.regroupMarker) {
        this.regroupDom = buildRegroupDom(regroup);
        if (this.engine === 'google') {
          const pos = new window.google.maps.LatLng(regroup.lat, regroup.lng);
          this.regroupMarker = new this.googleOverlayClass(pos, this.regroupDom.root, onClick);
          this.regroupMarker.setMap(this.map);
        } else {
          const icon = window.L.divIcon({
            html: this.regroupDom.root,
            className: 'rj-leaflet-icon',
            iconSize: [0, 0],
            iconAnchor: [0, 0]
          });
          this.regroupMarker = window.L.marker([regroup.lat, regroup.lng], {
            icon,
            zIndexOffset: 920
          }).addTo(this.map);
          if (onClick) {
            this.regroupMarker.on('click', (e) => {
              window.L.DomEvent.stopPropagation(e);
              onClick();
            });
          }
        }
      } else {
        this.regroupDom.label.textContent = `Reagrupar · ${regroup.name || 'Ponto'}`;
        if (this.engine === 'google') {
          this.regroupMarker.setPosition(new window.google.maps.LatLng(regroup.lat, regroup.lng));
        } else {
          this.regroupMarker.setLatLng([regroup.lat, regroup.lng]);
        }
      }
    }

    panTo(lat, lng, minZoom = 15) {
      if (!this.map) return;
      if (this.engine === 'google') {
        this.map.panTo({ lat, lng });
        if ((this.map.getZoom() || 0) < minZoom) {
          this.map.setZoom(minZoom);
        }
      } else {
        const nextZoom = Math.max(this.map.getZoom() || 0, minZoom);
        this.map.setView([lat, lng], nextZoom, { animate: true, duration: 0.45 });
      }
    }

    fitAll(coordsList) {
      if (!this.map || !coordsList || coordsList.length === 0) return;
      if (coordsList.length === 1) {
        this.panTo(coordsList[0].lat, coordsList[0].lng, 15);
        return;
      }

      const pad = getPadding();
      if (this.engine === 'google') {
        const bounds = new window.google.maps.LatLngBounds();
        for (const c of coordsList) bounds.extend({ lat: c.lat, lng: c.lng });
        this.map.fitBounds(bounds, pad);
      } else {
        const bounds = window.L.latLngBounds(coordsList.map((c) => [c.lat, c.lng]));
        this.map.fitBounds(bounds, {
          paddingTopLeft: [pad.left, pad.top],
          paddingBottomRight: [pad.right, pad.bottom],
          maxZoom: 16,
          animate: true
        });
      }
    }

    async searchPlaces(query) {
      const clean = (query || '').trim();
      if (!clean) return [];

      if (this.engine === 'google' && window.google && window.google.maps && window.google.maps.Geocoder) {
        try {
          const geocoder = new window.google.maps.Geocoder();
          const result = await geocoder.geocode({ address: clean, region: 'BR' });
          if (result && Array.isArray(result.results)) {
            return result.results.slice(0, 5).map((r) => ({
              name: r.address_components?.[0]?.short_name || r.formatted_address.split(',')[0],
              subtitle: r.formatted_address,
              lat: r.geometry.location.lat(),
              lng: r.geometry.location.lng()
            }));
          }
        } catch {
          // cai para Nominatim se geocoder não estiver habilitado na chave
        }
      }

      const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&accept-language=pt-BR&q=${encodeURIComponent(clean)}`;
      const res = await fetch(url);
      if (!res.ok) return [];
      const items = await res.json();
      return items.map((item) => ({
        name: item.name || item.display_name.split(',')[0],
        subtitle: item.display_name,
        lat: Number(item.lat),
        lng: Number(item.lon)
      }));
    }

    destroy() {
      for (const entry of this.markers.values()) {
        if (entry.animId) cancelAnimationFrame(entry.animId);
        if (entry.bubbleTimer) clearTimeout(entry.bubbleTimer);
      }
      this.markers.clear();
      this.trails.clear();
      this.destMarker = null;
      this.destDom = null;
      this.regroupMarker = null;
      this.regroupDom = null;
      if (this.map && this.engine === 'leaflet') {
        try {
          this.map.remove();
        } catch {
          // ignora
        }
      }
      this.map = null;
    }
  }

  return { MapController };
})();
