export const DOMAIN = "ha_thermo";
export const INTEGRATION_VERSION = "0.4.16";
export const EVENT_TYPES = [
  `${DOMAIN}_profile_changed`,
  `${DOMAIN}_bypass_started`,
  `${DOMAIN}_bypass_ended`,
  `${DOMAIN}_target_changed`,
  `${DOMAIN}_manual_override`,
  `${DOMAIN}_profile_override_started`,
  `${DOMAIN}_profile_override_ended`,
  `${DOMAIN}_profiles_changed`,
  `${DOMAIN}_zone_schedule_changed`,
];
export const WEEK_DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
export const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
export const DAY_LABELS = { mon: "Lun", tue: "Mar", wed: "Mer", thu: "Gio", fri: "Ven", sat: "Sab", sun: "Dom" };

export const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export const round = (v) => (v == null ? null : Math.round(v * 2) / 2);

export const formatTemp = (v) => (v == null || Number.isNaN(Number(v)) ? "--" : `${(Math.round(Number(v) * 10) / 10).toFixed(1)}°`);

export const formatRemaining = (s) => {
  if (s == null) return "--";
  const m = Math.max(0, Math.round(Number(s) / 60));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  return r ? `${h}h ${r}m` : `${h}h`;
};

export const todayKey = () => DAY_KEYS[new Date().getDay()];

export const findZone = (data, zoneFilter) => {
  if (!data?.zones?.length) return null;
  if (!zoneFilter) return data.zones.length === 1 ? data.zones[0] : null;
  const v = String(zoneFilter).trim();
  if (!v) return data.zones.length === 1 ? data.zones[0] : null;
  for (const z of data.zones) {
    if (z.id === v || z.climate_entity === v || z.name.toLowerCase() === v.toLowerCase()) return z;
  }
  return null;
};

/** Config key for card thermostat selection (climate entity id or legacy zone id). */
export const cardClimateFilter = (config = {}) => {
  const climate = String(config.climate_entity || "").trim();
  if (climate.startsWith("climate.")) return climate;
  const legacy = String(config.zone || "").trim();
  if (legacy.startsWith("climate.")) return legacy;
  return legacy;
};

/** Migrate Lovelace card config from legacy zone id to climate_entity. */
export const migrateCardConfig = (config = {}, data = null) => {
  const next = { ...config };
  const key = cardClimateFilter(next);
  if (!key) return next;
  if (key.startsWith("climate.")) {
    next.climate_entity = key;
    if (next.zone && next.zone !== key) delete next.zone;
    return next;
  }
  if (data) {
    const zone = findZone(data, key);
    if (zone?.climate_entity) {
      next.climate_entity = zone.climate_entity;
      delete next.zone;
    }
  }
  return next;
};

export const listPhysicalClimateEntities = (hass) => {
  if (!hass?.states) return [];
  return Object.keys(hass.states)
    .filter((id) => id.startsWith("climate."))
    .sort((a, b) => {
      const na = hass.states[a]?.attributes?.friendly_name || a;
      const nb = hass.states[b]?.attributes?.friendly_name || b;
      return String(na).localeCompare(String(nb), undefined, { sensitivity: "base" });
    });
};

export const getClimateEntityOptions = (hass, selected) => {
  const ids = listPhysicalClimateEntities(hass);
  const sel = String(selected || "").trim();
  let html = `<option value="" ${!sel ? "selected" : ""}>—</option>`;
  for (const id of ids) {
    const name = hass.states[id]?.attributes?.friendly_name || id;
    html += `<option value="${esc(id)}" ${sel === id ? "selected" : ""}>${esc(name)}</option>`;
  }
  if (sel && !ids.includes(sel)) {
    const name = hass.states[sel]?.attributes?.friendly_name || sel;
    html += `<option value="${esc(sel)}" selected>${esc(name)}</option>`;
  }
  return html;
};

export const ensureThermostatLinked = async (hass, config, data) => {
  const climate = String(config?.climate_entity || cardClimateFilter(config) || "").trim();
  if (!climate.startsWith("climate.") || !hass) return data;
  if (findZone(data, climate)) return data;
  try {
    await callWS(hass, { type: `${DOMAIN}/thermostat/ensure`, climate_entity: climate });
    return await callWS(hass, { type: `${DOMAIN}/get_config` });
  } catch (e) {
    return data;
  }
};

export const getZoneOptions = (zones, includeAll = false, allLabel = "Tutti i termostati") => {
  const opts = includeAll ? [`<option value="all">${esc(allLabel)}</option>`] : [];
  for (const z of zones)
    opts.push(`<option value="${esc(z.climate_entity || z.id)}">${esc(z.name || z.climate_entity)}</option>`);
  return opts.join("");
};

export const profileOptions = (profiles, selected) =>
  (profiles || [])
    .map((p) => `<option value="${esc(p.id)}" ${selected === p.id ? "selected" : ""}>${esc(p.name)}</option>`)
    .join("");

export const zoneIsManual = (zone) => {
  if (!zone) return false;
  if (zone.control_mode === "manual" || zone.manual === true) return true;
  return false;
};

/** Ensure thermostat is linked and refresh integration snapshot for editors. */
export const refreshEditorIntegration = async (hass, config, snapshot = {}) => {
  const climate = String(cardClimateFilter(config) || "").trim();
  if (!climate.startsWith("climate.") || !hass) {
    return {
      zones: snapshot.zones || [],
      profiles: snapshot.profiles || [],
      weekly_profiles: snapshot.weekly_profiles || snapshot.weekly || {},
    };
  }
  const linked = await ensureThermostatLinked(hass, config, {
    zones: snapshot.zones,
    profiles: snapshot.profiles,
    weekly_profiles: snapshot.weekly_profiles || snapshot.weekly,
  });
  return await callWS(hass, { type: `${DOMAIN}/get_config` }).catch(() => linked);
};

/** Persist one weekday profile (integration storage) and return refreshed config. */
/** Payload WebSocket da campi editor/YAML card. */
export const roomCompensationFromConfig = (config = {}) => ({
  enabled: config.room_compensation_enabled === true,
  sensors: parseRoomSensorList(config.room_sensors),
  max_correction:
    config.room_compensation_max != null ? Number(config.room_compensation_max) : 2,
  window_minutes:
    config.room_compensation_window != null ? Number(config.room_compensation_window) : 20,
  update_interval_minutes:
    config.room_compensation_interval != null ? Number(config.room_compensation_interval) : 5,
});

/**
 * Fonte di verità: integrazione (backend). Il YAML card è solo cache portabile.
 * Non usare OR su `enabled`: impediva la disattivazione se il YAML restava a true.
 */
export const roomCompensationView = (integration = null, card = {}) => {
  const fromBackend =
    integration != null && typeof integration === "object" && "enabled" in integration;
  if (fromBackend) {
    return {
      room_compensation_enabled: integration.enabled === true,
      room_sensors: Array.isArray(integration.sensors) ? integration.sensors : [],
      room_compensation_max: integration.max_correction ?? 2,
      room_compensation_window: integration.window_minutes ?? 20,
      room_compensation_interval: integration.update_interval_minutes ?? 5,
      source: "integration",
    };
  }
  return {
    room_compensation_enabled: card.room_compensation_enabled === true,
    room_sensors: parseRoomSensorList(card.room_sensors),
    room_compensation_max: card.room_compensation_max ?? 2,
    room_compensation_window: card.room_compensation_window ?? 20,
    room_compensation_interval: card.room_compensation_interval ?? 5,
    source: "card",
  };
};

/** @deprecated usa roomCompensationView */
export const roomCompensationToCardConfig = (integration = {}, card = {}) =>
  roomCompensationView(
    integration != null && Object.keys(integration).length ? integration : null,
    card,
  );

export const cardCompensationEnabled = (zone, cardConfig = {}) =>
  zone?.room_compensation != null && "enabled" in zone.room_compensation
    ? zone.room_compensation.enabled === true
    : cardConfig.room_compensation_enabled === true;

/** Selettore entità temperatura (compatibile con ha-form / HA 202.6+). */
export const ROOM_TEMP_SENSOR_SELECTOR = {
  entity: {
    multiple: true,
    filter: { domain: "sensor", device_class: "temperature" },
  },
};

async function _preloadLovelaceEditor(cardType) {
  const loadCardHelpers = window.loadCardHelpers;
  if (typeof loadCardHelpers !== "function") return;
  const helpers = await loadCardHelpers();
  const card = await helpers.createCardElement({ type: cardType, entities: [] });
  const el = card?.constructor?.getConfigElement?.();
  const editorEl = el?.then ? await el : el;
  if (editorEl?.parentNode) editorEl.remove();
}

/**
 * Carica ha-selector / ha-entities-picker per l'editor card (lazy HA 202.6).
 * Non attendere updateComplete su editor staccati: blocca il caricamento.
 */
export async function ensureHaSelector(timeoutMs = 15000) {
  if (customElements.get("ha-selector")) return true;
  try {
    await _preloadLovelaceEditor("glance");
    await _preloadLovelaceEditor("entities");
  } catch (e) {
    console.warn("[ha_thermo] preload selector:", e);
  }
  if (customElements.get("ha-selector")) return true;
  try {
    await Promise.race([
      customElements.whenDefined("ha-selector"),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), timeoutMs)),
    ]);
    return customElements.get("ha-selector") != null;
  } catch (e) {
    return customElements.get("ha-selector") != null;
  }
}

/** @deprecated usa ensureHaSelector */
export async function ensureHaEntitiesPicker(timeoutMs = 15000) {
  if (customElements.get("ha-entities-picker")) return true;
  if (await ensureHaSelector(timeoutMs)) return customElements.get("ha-entities-picker") != null;
  try {
    await _preloadLovelaceEditor("entities");
  } catch {
    /* ignore */
  }
  return customElements.get("ha-entities-picker") != null;
}

export const saveRoomCompensation = async (hass, climateEntity, payload) => {
  await callWS(hass, {
    type: `${DOMAIN}/thermostat/compensation/set`,
    climate_entity: climateEntity,
    ...payload,
  });
  return await callWS(hass, { type: `${DOMAIN}/get_config` });
};

export const saveWeeklyDayProfile = async (hass, config, snapshot, climateEntity, day, profileId) => {
  const data = await refreshEditorIntegration(hass, config, snapshot);
  const zone = findZone(data, climateEntity);
  if (!zone?.id) throw new Error("Termostato non collegato all'integrazione");
  const schedule = { ...(data.weekly_profiles?.[zone.id] || {}) };
  schedule[day] = profileId;
  await callWS(hass, {
    type: `${DOMAIN}/zone/weekly/set`,
    climate_entity: climateEntity,
    schedule,
  });
  return await callWS(hass, { type: `${DOMAIN}/get_config` });
};

export const callWS = async (hass, msg) => await hass.callWS(msg);

export const slugProfileId = (name) =>
  String(name || "profilo")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 48) || "profilo";

export const newProfileDraft = (name, temperature = 20) => ({
  id: slugProfileId(name),
  name: name || "Nuovo profilo",
  icon: "mdi:home-thermometer",
  hourly: Array.from({ length: 24 }, () => Number(temperature)),
});

export const uniformProfileHourly = (profile, temperature) => {
  const next = JSON.parse(JSON.stringify(profile));
  next.hourly = Array.from({ length: 24 }, () => Number(temperature));
  return next;
};

export const profileAverageTemp = (profile, fallback = 20) => {
  if (!Array.isArray(profile?.hourly) || !profile.hourly.length) return fallback;
  const sum = profile.hourly.reduce((a, b) => a + Number(b), 0);
  return Math.round((sum / profile.hourly.length) * 10) / 10;
};

export const GRAPH_TIME_RANGES = [
  { key: "6h", hours: 6, label: "6 ore" },
  { key: "12h", hours: 12, label: "12 ore" },
  { key: "24h", hours: 24, label: "24 ore" },
  { key: "48h", hours: 48, label: "48 ore" },
  { key: "7d", hours: 168, label: "7 giorni" },
];

export const graphHoursToShow = (config = {}, fallbackHours = 48) => {
  const h = Number(config.hours_to_show);
  if (h > 0 && h <= 168) return h;
  const preset = GRAPH_TIME_RANGES.find((r) => r.key === config.time_range);
  return preset?.hours ?? fallbackHours;
};

export const HISTORY_SERIES_COLORS = {
  current: "#2196F3",
  target: "#FFC107",
  profile: "#4CAF50",
  sensors: ["#03A9F4", "#9C27B0", "#009688", "#E91E63"],
};

export const parseRoomSensorList = (value) => {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter((v) => v.startsWith("sensor."));
  if (value == null || value === "") return [];
  return String(value)
  .split(/[,;\s]+/)
  .map((s) => s.trim())
  .filter((s) => s.startsWith("sensor."));
};

const CLIMATE_HISTORY_DOMAINS = new Set(["climate", "humidifier", "water_heater"]);

const _tsFromState = (state) => {
  if (!state) return null;
  if (state.lu != null) return Number(state.lu) * 1000;
  if (state.last_updated) return new Date(state.last_updated).getTime();
  if (state.last_changed) return new Date(state.last_changed).getTime();
  if (state.lc != null) return Number(state.lc) * 1000;
  return null;
};

export const resolvePhysicalClimateEntity = (hass, zone, config = {}) => {
  const candidates = [config.climate_entity, zone?.climate_entity, cardClimateFilter(config)]
    .map((v) => String(v || "").trim())
    .filter(Boolean);
  for (const id of candidates) {
    if (!id.startsWith("climate.")) continue;
    return id;
  }
  return null;
};

export const deviceClimateReadout = (hass, climateEntityId) => {
  if (!hass || !climateEntityId) return { current: null, target: null };
  return {
    current: liveClimateValue(hass, climateEntityId, "current"),
    target: liveClimateValue(hass, climateEntityId, "target"),
  };
};

/** Current from optional room sensor + setpoint from physical climate. */
export const zoneClimateReadout = (hass, zone, climateEntityId) => {
  const physical = deviceClimateReadout(hass, climateEntityId);
  let current = physical.current;
  const sid = zone?.temperature_sensor;
  if (sid && hass?.states?.[sid]) {
    const v = parseFloat(hass.states[sid].state);
    if (!Number.isNaN(v)) current = v;
  }
  return { current, target: physical.target };
};

export const normalizeHistoryStates = (states) => {
  if (!Array.isArray(states)) return [];
  return states.map((raw) => {
    const attrs = raw.a ?? raw.attributes ?? {};
    const luSec = raw.lu != null ? Number(raw.lu) : null;
    const lcSec = raw.lc != null ? Number(raw.lc) : luSec;
    const luIso = luSec != null ? new Date(luSec * 1000).toISOString() : raw.last_updated;
    const lcIso = lcSec != null ? new Date(lcSec * 1000).toISOString() : raw.last_changed;
    if (raw.last_changed || raw.last_updated) {
      return {
        ...raw,
        state: raw.s ?? raw.state,
        attributes: attrs,
        lu: luSec ?? (raw.last_updated ? new Date(raw.last_updated).getTime() / 1000 : undefined),
        lc: lcSec,
      };
    }
    return {
      state: raw.s ?? raw.state,
      last_changed: lcIso,
      last_updated: luIso,
      attributes: attrs,
      lu: luSec,
      lc: lcSec,
    };
  });
};

/** Forward-merge partial attribute deltas (HA climate history / stream). */
export const expandHistoryStates = (entityId, states) => {
  const domain = String(entityId || "").split(".")[0];
  const useLu = CLIMATE_HISTORY_DOMAINS.has(domain);
  const normalized = normalizeHistoryStates(states);
  const expanded = [];
  let attrs = {};
  for (const raw of normalized) {
    const delta = raw.attributes || {};
    if (delta && Object.keys(delta).length) attrs = { ...attrs, ...delta };
    const ms = useLu ? _tsFromState(raw) : _tsFromState(raw);
    if (ms == null) continue;
    expanded.push({ state: raw.state, attributes: { ...attrs }, _ms: ms });
  }
  return expanded;
};

/** @param {unknown} raw @param {string[]} entityIds */
export const historyByEntity = (raw, entityIds = []) => {
  const out = {};
  if (!raw) return out;
  if (Array.isArray(raw)) {
    if (raw.length && (raw[0]?.entity_id || raw[0]?.e)) {
      for (const block of raw) {
        const id = block.entity_id || block.e;
        if (id) out[id] = normalizeHistoryStates(block.states || block.s || []);
      }
      return out;
    }
    if (entityIds.length === raw.length) {
      entityIds.forEach((id, i) => {
        out[id] = normalizeHistoryStates(raw[i]);
      });
      return out;
    }
    if (entityIds.length === 1) {
      out[entityIds[0]] = normalizeHistoryStates(raw);
    }
    return out;
  }
  if (typeof raw === "object") {
    for (const [id, states] of Object.entries(raw)) {
      out[id] = normalizeHistoryStates(states);
    }
  }
  return out;
};

export const climateSetpointFromState = (state) => {
  const a = state?.attributes || {};
  if (a.temperature != null && !Number.isNaN(Number(a.temperature))) return Number(a.temperature);
  const low = a.target_temp_low;
  const high = a.target_temp_high;
  if (low != null && high != null && !Number.isNaN(Number(low)) && !Number.isNaN(Number(high))) {
    return (Number(low) + Number(high)) / 2;
  }
  if (low != null && !Number.isNaN(Number(low))) return Number(low);
  if (high != null && !Number.isNaN(Number(high))) return Number(high);
  return NaN;
};

export const climateCurrentFromState = (state) => {
  const a = state?.attributes || {};
  if (a.current_temperature != null && !Number.isNaN(Number(a.current_temperature))) {
    return Number(a.current_temperature);
  }
  return NaN;
};

export const sensorTempFromState = (state) => {
  const n = parseFloat(state?.state);
  if (Number.isNaN(n) || state?.state === "unavailable" || state?.state === "unknown") return NaN;
  return n;
};

export const historyPointsFromExpanded = (expanded, valueFn) => {
  const points = [];
  let prevY = NaN;
  for (const s of expanded || []) {
    const y = valueFn(s);
    if (Number.isNaN(y)) continue;
    if (!points.length || y !== prevY) {
      points.push({ x: s._ms, y });
      prevY = y;
    }
  }
  return points;
};

export const historySetpointPoints = (states, entityId) =>
  historyPointsFromExpanded(expandHistoryStates(entityId, states), climateSetpointFromState);

export const historyClimateCurrentPoints = (states, entityId) =>
  historyPointsFromExpanded(expandHistoryStates(entityId, states), climateCurrentFromState);

export const historySensorPoints = (states) => {
  const points = [];
  let prevY = NaN;
  for (const raw of normalizeHistoryStates(states)) {
    const y = sensorTempFromState(raw);
    const x = _tsFromState(raw);
    if (x == null || Number.isNaN(y)) continue;
    if (!points.length || y !== prevY) {
      points.push({ x, y });
      prevY = y;
    }
  }
  return points;
};

export const yDomainPadded = (values, minOverride, maxOverride, minSpan = 1.5) => {
  const nums = values.filter((v) => v != null && !Number.isNaN(v));
  if (!nums.length) return { min: 18, max: 24 };
  let min = minOverride != null ? Number(minOverride) : Math.min(...nums);
  let max = maxOverride != null ? Number(maxOverride) : Math.max(...nums);
  if (minOverride == null && maxOverride == null) {
    if (max - min < minSpan) {
      const mid = (min + max) / 2;
      min = mid - minSpan / 2;
      max = mid + minSpan / 2;
    }
    const pad = Math.max(0.4, (max - min) * 0.1);
    min -= pad;
    max += pad;
  }
  return { min, max };
};

export const stepLinePath = (points, xScale, yScale, rangeStart, rangeEnd) => {
  if (!points?.length) return "";
  const sorted = [...points].sort((a, b) => a.x - b.x);
  let idx = 0;
  while (idx < sorted.length - 1 && sorted[idx + 1].x <= rangeStart) idx += 1;
  let y = sorted[idx].y;
  let x = rangeStart;
  const parts = [`M ${xScale(x).toFixed(2)} ${yScale(y).toFixed(2)}`];
  for (let i = idx; i < sorted.length; i += 1) {
    const p = sorted[i];
    if (p.x > rangeEnd) break;
    const px = Math.max(p.x, rangeStart);
    if (px > x) {
      parts.push(`L ${xScale(px).toFixed(2)} ${yScale(y).toFixed(2)}`);
      x = px;
    }
    if (p.y !== y) {
      parts.push(`L ${xScale(x).toFixed(2)} ${yScale(p.y).toFixed(2)}`);
      y = p.y;
    }
  }
  parts.push(`L ${xScale(rangeEnd).toFixed(2)} ${yScale(y).toFixed(2)}`);
  return parts.join(" ");
};

export const linePath = (points, xScale, yScale, rangeStart, rangeEnd) => {
  const inRange = (points || [])
    .filter((p) => p.x >= rangeStart && p.x <= rangeEnd)
    .sort((a, b) => a.x - b.x);
  if (!inRange.length) return "";
  return inRange.map((p, i) => `${i === 0 ? "M" : "L"} ${xScale(p.x).toFixed(2)} ${yScale(p.y).toFixed(2)}`).join(" ");
};

/** Today's scheduled hourly profile mapped onto the time axis (step segments). */
export const profileSchedulePoints = (hourly, rangeStart, rangeEnd) => {
  if (!Array.isArray(hourly) || hourly.length < 24) return [];
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const points = [];
  for (let h = 0; h < 24; h += 1) {
    const x = dayStart.getTime() + h * 3600000;
    if (x > rangeEnd) break;
    if (x + 3600000 < rangeStart) continue;
    const y = Number(hourly[h]);
    if (!Number.isNaN(y)) points.push({ x, y });
  }
  return points;
};

export const formatChartTime = (ms, spanHours) => {
  const d = new Date(ms);
  if (spanHours > 48) {
    return d.toLocaleString("it-IT", { weekday: "short", hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" });
};

export const formatTempLegend = (v) => {
  if (v == null || Number.isNaN(Number(v))) return "--";
  const n = Math.round(Number(v) * 10) / 10;
  return `${n.toLocaleString("it-IT", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} °C`;
};

const _lastY = (points) => (points?.length ? points[points.length - 1].y : null);

export const liveClimateValue = (hass, entityId, kind) => {
  const st = hass?.states?.[entityId];
  if (!st) return null;
  if (kind === "current") return climateCurrentFromState(st);
  if (kind === "target") return climateSetpointFromState(st);
  return sensorTempFromState(st);
};

export async function fetchRecorderHistory(hass, entityIds, startMs, endMs) {
  if (!hass || !entityIds?.length) return {};
  const needsAttrs = entityIds.some((eid) => CLIMATE_HISTORY_DOMAINS.has(String(eid).split(".")[0]));
  try {
    const raw = await hass.callWS({
      type: "history/history_during_period",
      start_time: new Date(startMs).toISOString(),
      end_time: new Date(endMs).toISOString(),
      entity_ids: entityIds,
      include_start_time_state: true,
      minimal_response: false,
      no_attributes: !needsAttrs,
      significant_changes_only: false,
    });
    return historyByEntity(raw, entityIds);
  } catch (e) {
    return {};
  }
}

export class HistoryStreamAccumulator {
  constructor(hoursToShow) {
    this._hours = hoursToShow;
    this._data = {};
  }

  merge(message) {
    if (!message?.states) return this._data;
    if (!Object.keys(this._data).length) {
      this._data = { ...message.states };
      return this._data;
    }
    const next = { ...this._data };
    const purgeBefore = this._hours ? Date.now() / 1000 - this._hours * 3600 : null;
    for (const [entityId, chunk] of Object.entries(message.states)) {
      const prev = next[entityId] || [];
      const merged = prev.concat(chunk || []);
      merged.sort((a, b) => (a.lu ?? 0) - (b.lu ?? 0));
      next[entityId] = purgeBefore ? merged.filter((s) => (s.lu ?? 0) >= purgeBefore) : merged;
    }
    this._data = next;
    return this._data;
  }

  snapshot() {
    return this._data;
  }
}

export const appendLivePoints = (series, hass, climateId) => {
  if (!series?.length || !hass || !climateId) return series;
  const now = Date.now();
  const push = (points, y) => {
    if (y == null || Number.isNaN(y) || !points) return;
    const last = points[points.length - 1];
    if (!last) points.push({ x: now, y });
    else if (last.y !== y) points.push({ x: now, y });
  };
  for (const s of series) {
    if (s.id === "target") push(s.points, liveClimateValue(hass, climateId, "target"));
    else if (s.id === "current") push(s.points, liveClimateValue(hass, climateId, "current"));
    else if (s.id.startsWith("sensor:")) {
      const eid = s.id.slice(7);
      push(s.points, liveClimateValue(hass, eid, "sensor"));
    }
    if (s.id === "target" || s.id === "current") {
      s.currentValue = liveClimateValue(hass, climateId, s.id === "target" ? "target" : "current") ?? _lastY(s.points);
    }
  }
  return series;
};

export function buildClimateHistorySeries(hass, byEntity, climateId, options = {}) {
  const {
    sensorIds = [],
    includeCurrent = true,
    includeTarget = true,
    profilePoints = null,
    colors = {},
  } = options;
  const climateHist = byEntity[climateId] || [];
  const series = [];
  if (includeTarget) {
    const points = historySetpointPoints(climateHist, climateId);
    series.push({
      id: "target",
      label: "temperatura destinataria",
      color: colors.target || HISTORY_SERIES_COLORS.target,
      points,
      step: true,
      currentValue: liveClimateValue(hass, climateId, "target") ?? _lastY(points),
    });
  }
  if (includeCurrent) {
    const points = historyClimateCurrentPoints(climateHist, climateId);
    series.push({
      id: "current",
      label: "temperatura attuale",
      color: colors.current || HISTORY_SERIES_COLORS.current,
      points,
      step: true,
      currentValue: liveClimateValue(hass, climateId, "current") ?? _lastY(points),
    });
  }
  sensorIds.forEach((sid, i) => {
    if (sid === climateId) return;
    const points = historySensorPoints(byEntity[sid] || []);
    const label = hass?.states?.[sid]?.attributes?.friendly_name || sid;
    series.push({
      id: `sensor:${sid}`,
      label,
      color: (colors.sensors && colors.sensors[i]) || HISTORY_SERIES_COLORS.sensors[i % HISTORY_SERIES_COLORS.sensors.length],
      points,
      step: true,
      currentValue: liveClimateValue(hass, sid, "sensor") ?? _lastY(points),
    });
  });
  if (profilePoints?.length) {
    series.push({
      id: "profile",
      label: "profilo programmato",
      color: colors.profile || HISTORY_SERIES_COLORS.profile,
      points: profilePoints,
      step: true,
      dashed: true,
      currentValue: null,
    });
  }
  return appendLivePoints(series, hass, climateId);
}

export function yDomainHistory(values, minOverride, maxOverride) {
  const nums = (values || []).filter((v) => v != null && !Number.isNaN(v));
  if (!nums.length) return { min: 16, max: 22 };
  let min = minOverride != null ? Number(minOverride) : Math.floor(Math.min(...nums)) - 1;
  let max = maxOverride != null ? Number(maxOverride) : Math.ceil(Math.max(...nums)) + 1;
  if (max <= min) max = min + 2;
  return { min, max };
}

/** Plot margins in CSS px (fonts stay 1:1 with the SVG). */
export function historyChartMargins(width, height) {
  const left = Math.max(40, Math.min(56, Math.round(width * 0.1)));
  const right = 14;
  const top = 22;
  const bottom = height >= 200 ? 40 : 34;
  const plotW = Math.max(8, width - left - right);
  const plotH = Math.max(8, height - top - bottom);
  return { left, right, top, bottom, plotW, plotH };
}

/** Time step ladder (fine → coarse), ms. */
export const TIME_TICK_STEPS_MS = [
  15 * 60 * 1000,
  30 * 60 * 1000,
  3600000,
  2 * 3600000,
  3 * 3600000,
  4 * 3600000,
  6 * 3600000,
  12 * 3600000,
  24 * 3600000,
];

const Y_TICK_STEPS = [0.5, 1, 2, 5];

/** Finest step that still fits ~labelPx between ticks (smallest step first). */
export function pickTimeTickStepMs(spanMs, plotWidthPx, labelPx = 80) {
  if (!plotWidthPx || plotWidthPx < 40) return 6 * 3600000;
  for (const stepMs of TIME_TICK_STEPS_MS) {
    const tickCount = Math.ceil(spanMs / stepMs) + 1;
    if (tickCount * labelPx <= plotWidthPx + labelPx * 0.5) return stepMs;
  }
  return TIME_TICK_STEPS_MS[TIME_TICK_STEPS_MS.length - 1];
}

/** @deprecated use pickTimeTickStepMs */
export function pickTimeTickStepHours(spanMs, plotWidthPx, labelPx = 80) {
  return pickTimeTickStepMs(spanMs, plotWidthPx, labelPx) / 3600000;
}

export function alignTimeToStep(ms, stepMs) {
  const d = new Date(ms);
  d.setSeconds(0, 0);
  d.setMilliseconds(0);
  if (stepMs < 3600000) {
    const stepMin = stepMs / 60000;
    const m = d.getMinutes();
    const off = m % stepMin;
    if (off) d.setMinutes(m + (stepMin - off));
    return d.getTime();
  }
  if (stepMs < 24 * 3600000) {
    const stepH = stepMs / 3600000;
    let h = d.getHours();
    const off = h % stepH;
    if (off) h += stepH - off;
    d.setHours(h, 0, 0, 0);
    return d.getTime();
  }
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function xAxisTickMarks(start, end, plotWidthPx, labelPx = 80) {
  const span = Math.max(1, end - start);
  const stepMs = pickTimeTickStepMs(span, plotWidthPx, labelPx);
  const marks = [];
  let cursor = alignTimeToStep(start, stepMs);
  if (cursor < start - stepMs) cursor += stepMs;
  let prevDay = null;
  while (cursor <= end + stepMs) {
    const ms = cursor;
    if (ms >= start - 1 && ms <= end + stepMs) {
      const d = new Date(ms);
      const dayKey = d.toDateString();
      const isMidnight = d.getHours() === 0 && d.getMinutes() === 0;
      const dayBoundary = prevDay != null && dayKey !== prevDay;
      const showDate = isMidnight || dayBoundary;
      marks.push({
        ms,
        isMidnight: showDate,
        time: d.toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" }),
        date: showDate
          ? d.toLocaleDateString("it-IT", { day: "numeric", month: "short" }).replace(/\./g, "")
          : null,
      });
      prevDay = dayKey;
    }
    cursor += stepMs;
  }
  return marks;
}

export function pickYAxisStep(minY, maxY, plotHeightPx, pxPerTick = 30) {
  const range = maxY - minY;
  if (range <= 0) return 1;
  const maxTicks = Math.max(2, Math.floor(plotHeightPx / pxPerTick));
  let chosen = Y_TICK_STEPS[Y_TICK_STEPS.length - 1];
  for (const step of Y_TICK_STEPS) {
    const n = Math.ceil(range / step) + 1;
    if (n <= maxTicks) {
      chosen = step;
      break;
    }
  }
  return chosen;
}

export function yAxisTickValues(minY, maxY, plotHeightPx, pxPerTick = 30) {
  const range = maxY - minY;
  if (range <= 0) return [minY, maxY];
  const step = pickYAxisStep(minY, maxY, plotHeightPx, pxPerTick);
  const ticks = [];
  const start = Math.ceil(minY / step) * step;
  for (let v = start; v <= maxY + step * 0.01; v += step) {
    ticks.push(Math.round(v * 10) / 10);
  }
  return ticks;
}

export function assembleHistorySeries(opts) {
  return buildClimateHistorySeries(opts.hass, opts.byEntity, opts.climateId, opts);
}

export function renderHistoryChartSvg({
  series,
  visibility = {},
  start,
  end,
  width = 480,
  height = 200,
  minY,
  maxY,
}) {
  const w = Math.max(80, Math.round(width));
  const h = Math.max(100, Math.round(height));
  const { left, right, top, bottom, plotW, plotH } = historyChartMargins(w, h);
  const span = Math.max(1, end - start);
  const ySpan = Math.max(0.001, maxY - minY);
  const xScale = (t) => left + ((t - start) / span) * plotW;
  const yScale = (v) => top + (1 - (v - minY) / ySpan) * plotH;
  const font = 'font-size="11" font-family="var(--ha-font-family,Roboto,sans-serif)"';

  const visible = series.filter((s) => visibility[s.id] !== false);
  const hasData = visible.some((s) => s.points?.length);
  const svgOpen = (extra) =>
    `<svg class="curve" data-history-chart xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" data-range-start="${start}" data-range-end="${end}" data-min-y="${minY}" data-max-y="${maxY}" data-plot-left="${left}" data-plot-top="${top}" data-plot-w="${plotW}" data-plot-h="${plotH}"${extra || ""}>`;

  if (!hasData) {
    return `${svgOpen("")}><text x="${w / 2}" y="${h / 2}" text-anchor="middle" fill="var(--secondary-text-color)" ${font}>Nessun dato storico</text></svg>`;
  }

  const unitY = top - 8;
  const yGrid = [
    `<text x="${left - 8}" y="${unitY}" text-anchor="end" fill="var(--secondary-text-color)" ${font}>°C</text>`,
  ];
  for (const v of yAxisTickValues(minY, maxY, plotH)) {
    const y = yScale(v);
    if (y < top - 2 || y > top + plotH + 2) continue;
    const label = Number.isInteger(v) ? String(v) : v.toFixed(1).replace(/\.0$/, "");
    yGrid.push(
      `<line x1="${left}" y1="${y.toFixed(2)}" x2="${w - right}" y2="${y.toFixed(2)}" stroke="var(--divider-color)" stroke-width="1" opacity="0.5"/>` +
        `<text x="${left - 8}" y="${(y + 4).toFixed(2)}" text-anchor="end" fill="var(--secondary-text-color)" ${font}>${label}</text>`,
    );
  }

  const xGrid = xAxisTickMarks(start, end, plotW).map((m) => {
    const x = xScale(m.ms);
    if (x < left - 1 || x > w - right + 1) return "";
    const labelY = m.isMidnight ? h - 10 : h - bottom + 14;
    const weight = m.isMidnight ? "600" : "400";
    const fill = m.isMidnight ? "var(--primary-text-color)" : "var(--secondary-text-color)";
    const text = m.isMidnight ? m.date : m.time;
    return (
      `<line x1="${x.toFixed(2)}" y1="${top}" x2="${x.toFixed(2)}" y2="${top + plotH}" stroke="var(--divider-color)" stroke-width="1" opacity="0.4"/>` +
      `<text x="${x.toFixed(2)}" y="${labelY}" text-anchor="middle" font-weight="${weight}" fill="${fill}" ${font}>${esc(text)}</text>`
    );
  });

  const paths = visible
    .map((s) => {
      const d = stepLinePath(s.points, xScale, yScale, start, end);
      if (!d) return "";
      const dash = s.dashed ? ` stroke-dasharray="6 4" stroke-width="1.5"` : ` stroke-width="2"`;
      return `<path data-series-path="${esc(s.id)}" d="${d}" fill="none" stroke="${esc(s.color)}"${dash}/>`;
    })
    .join("");

  return `${svgOpen("")}>
    ${yGrid.join("")}
    ${xGrid.join("")}
  <rect class="chart-hit" x="${left}" y="${top}" width="${plotW}" height="${plotH}" fill="transparent" pointer-events="all"/>
  ${paths}
    <line class="chart-crosshair" x1="${left}" y1="${top}" x2="${left}" y2="${top + plotH}" stroke="var(--secondary-text-color)" stroke-width="1" opacity="0" pointer-events="none"/>
</svg>`;
}

export const chartVisibilityStorageKey = (cardKind, entityId) =>
  `ha_thermo:vis:${cardKind}:${String(entityId || "unknown").replace(/[^a-z0-9._-]/gi, "_")}`;

export function loadChartVisibility(storageKey, defaults = {}) {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return { ...defaults };
    const parsed = JSON.parse(raw);
    return { ...defaults, ...(parsed && typeof parsed === "object" ? parsed : {}) };
  } catch (e) {
    return { ...defaults };
  }
}

export function saveChartVisibility(storageKey, visibility) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(visibility));
  } catch (e) {
    /* ignore quota */
  }
}

export function renderHistoryLegend(series, visibility = {}) {
  return `<div class="hist-legend">${series
    .filter((s) => visibility[s.id] !== false)
    .map(
      (s) =>
        `<span class="hist-legend-item"><span class="hist-swatch" style="background:${esc(s.color)}${s.dashed ? ";opacity:0.65;border-bottom:2px dashed currentColor" : ""}"></span><span class="hist-label">${esc(s.label)}</span></span>`,
    )
    .join("")}</div>`;
}

export function renderHistoryChartBlock(model, visibility) {
  const svg = renderHistoryChartSvg({ ...model, visibility, series: model.series });
  const legend = renderHistoryLegend(model.series, visibility);
  return `${svg}${legend}<div class="chart-tooltip" hidden></div>`;
}

export const CHART_HEIGHT_MIN = 100;
export const CHART_HEIGHT_MAX = 480;

export function clampChartHeight(h, fallback = 200) {
  const n = Number(h);
  const v = Number.isFinite(n) ? n : fallback;
  return Math.min(CHART_HEIGHT_MAX, Math.max(CHART_HEIGHT_MIN, Math.round(v)));
}

/** Chart width from container; never derive height from the chart host (avoids RO loops). */
export function measureChartWidth(host, fallbackWidth = 480) {
  if (!host) return Math.max(80, fallbackWidth);
  const w = host.clientWidth || host.getBoundingClientRect().width;
  return Math.max(80, Math.floor(w) || fallbackWidth);
}

export function measureHistoryChartHost(host, chartHeight = 200) {
  return {
    width: measureChartWidth(host),
    height: clampChartHeight(chartHeight),
  };
}

/** ResizeObserver: width only; fixed/bounded height from config + optional card chrome. */
export function bindHistoryChartResize(host, { getModel, getChartHeight, onResize, observeTarget }) {
  if (!host) return null;
  if (host._haThermoChartRo) return host._haThermoChartRo;
  const target = observeTarget || host;
  let raf = 0;
  const run = () => {
    raf = 0;
    const model = getModel?.();
    if (!model || !host.isConnected) return;
    const width = measureChartWidth(host);
    const height = clampChartHeight(getChartHeight?.() ?? model.height ?? 200);
    const lastW = host._haThermoLastDrawW ?? -1;
    const lastH = host._haThermoLastDrawH ?? -1;
    if (Math.abs(width - lastW) < 1 && Math.abs(height - lastH) < 1) return;
    host._haThermoLastDrawW = width;
    host._haThermoLastDrawH = height;
    model.width = width;
    model.height = height;
    onResize?.();
  };
  const ro = new ResizeObserver(() => {
    if (!raf) raf = requestAnimationFrame(run);
  });
  ro.observe(target);
  host._haThermoChartRo = ro;
  host._haThermoChartRoTarget = target;
  requestAnimationFrame(run);
  return ro;
}

export function unbindHistoryChartResize(host) {
  if (host?._haThermoChartRo) {
    host._haThermoChartRo.disconnect();
    host._haThermoChartRo = null;
    host._haThermoChartRoTarget = null;
    host._haThermoLastDrawW = null;
    host._haThermoLastDrawH = null;
  }
}

export function wireHistoryChartUI(host, model, visibility) {
  if (!host) return;
  const svg = host.querySelector("svg[data-history-chart]");
  const tip = host.querySelector(".chart-tooltip");
  const hit = host.querySelector(".chart-hit");
  const cross = host.querySelector(".chart-crosshair");
  if (!svg || !tip || !hit || !model) return;

  const left = Number(svg.dataset.plotLeft) || historyChartMargins(model.width, model.height).left;
  const top = Number(svg.dataset.plotTop) || historyChartMargins(model.width, model.height).top;
  const plotW = Number(svg.dataset.plotW) || 1;
  const plotH = Number(svg.dataset.plotH) || 1;
  const { start, end, minY, maxY, series } = model;
  const span = end - start;
  const ySpan = Math.max(0.001, maxY - minY);

  const valueAtTime = (points, t) => {
    if (!points?.length) return null;
    let idx = 0;
    while (idx < points.length - 1 && points[idx + 1].x <= t) idx += 1;
    return points[idx].y;
  };

  const showTip = (ev) => {
    const rect = svg.getBoundingClientRect();
    const relInPlot = Math.min(Math.max(ev.clientX - rect.left - left, 0), plotW);
    const relX = left + relInPlot;
    const t = start + (relInPlot / plotW) * span;
    const x = left + ((t - start) / span) * plotW;
    if (cross) {
      cross.setAttribute("x1", String(x));
      cross.setAttribute("x2", String(x));
      cross.setAttribute("opacity", "0.35");
    }
    const rows = series
      .filter((s) => visibility[s.id] !== false)
      .map((s) => {
        const y = valueAtTime(s.points, t);
        if (y == null) return null;
        return `<div style="color:${esc(s.color)}">${esc(s.label)}: ${esc(formatTempLegend(y))}</div>`;
      })
      .filter(Boolean);
    if (!rows.length) {
      tip.setAttribute("hidden", "");
      return;
    }
    tip.innerHTML = rows.join("");
    tip.removeAttribute("hidden");
    tip.style.left = `${relX}px`;
    tip.style.top = "4px";
  };

  hit.addEventListener("mousemove", showTip);
  hit.addEventListener("mouseleave", () => {
    tip.setAttribute("hidden", "");
    cross?.setAttribute("opacity", "0");
  });
}
