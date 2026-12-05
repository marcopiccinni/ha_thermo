import {
  DOMAIN,
  EVENT_TYPES,
  WEEK_DAYS,
  DAY_LABELS,
  esc,
  formatTemp,
  findZone,
  cardClimateFilter,
  migrateCardConfig,
  getClimateEntityOptions,
  ensureThermostatLinked,
  profileOptions,
  zoneIsManual,
  refreshEditorIntegration,
  saveWeeklyDayProfile,
  saveRoomCompensation,
  roomCompensationFromConfig,
  roomCompensationView,
  cardCompensationEnabled,
  ensureHaEntitiesPicker,
  ensureHaSelector,
  ROOM_TEMP_SENSOR_SELECTOR,
  parseRoomSensorList,
  fetchRecorderHistory,
  buildClimateHistorySeries,
  resolvePhysicalClimateEntity,
  zoneClimateReadout,
  renderHistoryChartBlock,
  wireHistoryChartUI,
  yDomainHistory,
  HistoryStreamAccumulator,
  callWS,
  todayKey,
  bindHistoryChartResize,
  clampChartHeight,
  measureHistoryChartHost,
  unbindHistoryChartResize,
} from "./ha-thermo-common.js?v=0.4.16";

class HaThermoCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this.shadowRoot.addEventListener("click", (e) => this._onClick(e));
    this.shadowRoot.addEventListener("change", (e) => this._onChange(e));
    this._config = {};
    this._data = null;
    this._error = null;
    this._hass = null;
    this._unsubs = [];
    this._timer = null;
    this._started = false;
    this._prevHvacMode = null;
    this._chartModel = null;
    this._chartTimer = null;
    this._historyStream = null;
    this._historyAccumulator = null;
    this._plottedClimateId = null;
    this._lastByEntity = null;
  }

  static getStubConfig(hass, entities) {
    const climate = entities?.find((id) => id.startsWith("climate."));
    return climate ? { climate_entity: climate, title: "Termostato" } : { title: "Termostato" };
  }

  static getConfigElement() {
    return document.createElement("ha-thermo-card-editor");
  }

  static getGridOptions() {
    return {
      rows: 4,
      columns: 6,
      min_rows: 3,
      max_rows: 10,
      min_columns: 3,
      max_columns: 12,
    };
  }

  static getLayoutOptions() {
    return {
      grid_rows: 4,
      grid_columns: 6,
      grid_min_rows: 3,
      grid_max_rows: 10,
    };
  }

  disconnectedCallback() {
    const host = this.shadowRoot?.querySelector("#mini-chart-host");
    unbindHistoryChartResize(host);
  }

  _resolveChartHeight() {
    const cfg = clampChartHeight(this._config.chart_height ?? 180, 180);
    const root = this.shadowRoot?.querySelector(".card");
    if (!root || root.clientHeight < 120) return cfg;
    const head = this.shadowRoot.querySelector(".head")?.offsetHeight ?? 0;
    const controls = this.shadowRoot.querySelector(".controls")?.offsetHeight ?? 0;
    const meta = this.shadowRoot.querySelector(".meta")?.offsetHeight ?? 0;
    const avail = root.clientHeight - head - controls - meta - 36;
    if (avail >= 100) return clampChartHeight(Math.min(cfg, avail));
    return cfg;
  }

  setConfig(config) {
    if (!config) throw new Error("Configurazione non valida");
    this._config = migrateCardConfig(
      {
        title: "Termostato",
        show_graph: true,
        show_graph_current: true,
        show_graph_target: true,
        show_slider: true,
        show_status: true,
        chart_height: 180,
        ...config,
      },
      this._data,
    );
    this._render();
    if (this._hass) this._refreshMiniChart();
  }

  _chartVisibility() {
    const cfg = this._config;
    return {
      current: cfg.show_graph_current !== false,
      target: cfg.show_graph_target !== false,
    };
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._started) {
      this._started = true;
      this._load();
      this._subscribe();
      this._timer = window.setInterval(() => {
        if (!document.hidden) this._load();
      }, 30000);
    }
  }

  connectedCallback() {
    if (!this._hass) return;
    if (!this._data) this._load();
    if (!this._unsubs.length) this._subscribe();
    if (!this._timer) {
      this._timer = window.setInterval(() => {
        if (!document.hidden) this._load();
      }, 30000);
    }
  }

  disconnectedCallback() {
    window.clearInterval(this._timer);
    window.clearTimeout(this._chartTimer);
    this._timer = null;
    this._unsubs.forEach((u) => {
      try {
        u();
      } catch (e) {}
    });
    this._unsubs = [];
  }

  getCardSize() {
    return 5;
  }

  async _subscribe() {
    for (const et of EVENT_TYPES) {
      try {
        const unsub = await this._hass.connection.subscribeEvents(() => this._load(), et);
        this._unsubs.push(unsub);
      } catch (e) {}
    }
      try {
        const unsub = await this._hass.connection.subscribeEvents((ev) => {
        const zone = this._zone();
        const climateId = resolvePhysicalClimateEntity(this._hass, zone, this._config);
        const eid = ev?.data?.entity_id;
        if (!zone || !eid) return;
        const watch = [climateId, zone.temperature_sensor].filter(Boolean);
        const compSensors = zone.room_compensation?.sensors || [];
        if (!watch.includes(eid) && !compSensors.includes(eid)) return;
        if (eid === climateId) this._onLiveClimateUpdate(ev);
        this._refreshTempsUI(zone, climateId);
        if (eid === climateId) this._refreshPowerButton(climateId);
      }, "state_changed");
      this._unsubs.push(unsub);
    } catch (e) {}
  }

  _scheduleMiniChart() {
    window.clearTimeout(this._chartTimer);
    this._chartTimer = window.setTimeout(() => this._refreshMiniChart(), 280);
  }

  async _load() {
    if (!this._hass) return;
    try {
      this._data = await callWS(this._hass, { type: `${DOMAIN}/get_config` });
      this._config = migrateCardConfig(this._config, this._data);
      this._data = await ensureThermostatLinked(this._hass, this._config, this._data);
      this._error = null;
      this._pendingProfile = null;
    } catch (e) {
      this._error = e?.message || String(e);
    }
    this._render();
    const zone = this._zone();
  const climateId = zone ? this._climatePlotId(zone) : null;
    if (zone && climateId) this._refreshCompPanel(zone, zoneClimateReadout(this._hass, zone, climateId).target);
    await this._refreshMiniChart();
  }

  _climatePlotId(zone) {
    return resolvePhysicalClimateEntity(this._hass, zone, this._config);
  }

  _onLiveClimateUpdate(ev) {
    if (!this._chartModel?.series) {
      this._scheduleMiniChart();
      return;
    }
    const zone = this._zone();
    const climateId = this._climatePlotId(zone);
    if (!climateId) return;
    if (ev?.data?.new_state) {
      const ns = ev.data.new_state;
      const row = {
        s: ns.state,
        a: { ...(ns.attributes || {}) },
        lu: Math.floor(new Date(ns.last_updated).getTime() / 1000),
      };
      let rows = this._historyAccumulator?.snapshot()?.[climateId] || this._lastByEntity?.[climateId] || [];
      const last = rows[rows.length - 1];
      if (!last || last.lu !== row.lu) rows = rows.concat(row);
      if (!this._historyAccumulator) this._historyAccumulator = new HistoryStreamAccumulator(24);
      this._historyAccumulator._data = { [climateId]: rows };
    }
    const byEntity = {
      [climateId]: this._historyAccumulator?.snapshot()?.[climateId] || this._lastByEntity?.[climateId] || [],
    };
    const series = buildClimateHistorySeries(this._hass, byEntity, climateId, {
      includeCurrent: true,
      includeTarget: true,
    });
    this._chartModel.series = series;
    const allY = series.flatMap((s) => s.points.map((p) => p.y));
    const domain = yDomainHistory(allY);
    this._chartModel.minY = domain.min;
    this._chartModel.maxY = domain.max;
    this._chartModel.end = Date.now();
    this._paintMiniChart();
    this._updateTempReadout(zone, climateId);
  }

  _paintMiniChart() {
    const host = this.shadowRoot?.querySelector("#mini-chart-host");
    if (!host || !this._chartModel) return;
    const chartH = this._resolveChartHeight();
    host.style.height = `${chartH}px`;
    const { width, height } = measureHistoryChartHost(host, chartH);
    this._chartModel.width = width;
    this._chartModel.height = height;
    host.innerHTML = renderHistoryChartBlock(this._chartModel, this._chartVisibility());
    wireHistoryChartUI(host, this._chartModel, this._chartVisibility());
    const card = this.shadowRoot?.querySelector(".card");
    bindHistoryChartResize(host, {
      getModel: () => this._chartModel,
      getChartHeight: () => this._resolveChartHeight(),
      onResize: () => this._paintMiniChart(),
      observeTarget: card || host,
    });
  }

  _refreshTempsUI(zone, climateId) {
    if (!zone || !climateId) return;
    const ro = zoneClimateReadout(this._hass, zone, climateId);
    const cur = this.shadowRoot?.querySelector("[data-temp='current']");
    const tgt = this.shadowRoot?.querySelector("[data-temp='target']");
    const slider = this.shadowRoot?.querySelector("input[data-action='slider']");
    if (cur && ro.current != null) cur.textContent = formatTemp(ro.current);
    if (tgt && ro.target != null) tgt.textContent = formatTemp(ro.target);
    if (slider && ro.target != null && !cardCompensationEnabled(zone, this._config)) {
      slider.value = ro.target;
    }
    this._refreshCompPanel(zone, ro.target);
  }

  _refreshCompPanel(zone, physicalFallback) {
    if (!zone) return;
    const panel = this.shadowRoot?.querySelector("[data-comp-panel]");
    const compOn = cardCompensationEnabled(zone, this._config);
    if (!compOn) {
      if (panel) panel.hidden = true;
      return;
    }
    if (panel) panel.hidden = false;
    const comp = zone.compensation || {};
    const set = (key, text) => {
      const el = this.shadowRoot?.querySelector(`[data-comp="${key}"]`);
      if (el) el.textContent = text;
    };
    set("room_target", formatTemp(comp.room_target ?? zone.room_target));
    set("room_avg", formatTemp(comp.room_temperature));
    set("correction", this._formatCorrection(comp.correction));
    set("sent", formatTemp(comp.physical_setpoint ?? physicalFallback));
  }

  _refreshPowerButton(climateId) {
    const btn = this.shadowRoot?.querySelector("button[data-action='power']");
    if (!btn || !climateId) return;
    const off = this._climateIsOff(climateId);
    btn.classList.toggle("active", !off);
    btn.textContent = off ? "Off" : "On";
    btn.title = off ? "Accendi" : "Spegni";
  }

  _updateTempReadout(zone, climateId) {
    this._refreshTempsUI(zone, climateId);
  }

  async _ensureHistoryStream(climateId, hours) {
    if (!this._hass?.connection?.subscribeMessage || this._plottedClimateId === climateId) return;
    this._plottedClimateId = climateId;
    this._historyAccumulator = new HistoryStreamAccumulator(hours);
    const end = Date.now();
    const start = end - hours * 3600000;
    try {
      const unsub = await this._hass.connection.subscribeMessage(
        (msg) => {
          this._historyAccumulator.merge(msg);
          this._onLiveClimateUpdate();
        },
        {
          type: "history/stream",
          entity_ids: [climateId],
          start_time: new Date(start).toISOString(),
          end_time: new Date(end).toISOString(),
          minimal_response: true,
          no_attributes: false,
          significant_changes_only: false,
        },
      );
      this._unsubs.push(unsub);
    } catch (e) {
      /* optional */
    }
  }

  async _refreshMiniChart() {
    const zone = this._zone();
    const cfg = this._config;
    if (!this._hass || !zone || cfg.show_graph === false) return;
    const host = this.shadowRoot?.querySelector("#mini-chart-host");
    if (!host) return;
    const hours = 24;
    const end = Date.now();
    const start = end - hours * 3600000;
    const climateId = this._climatePlotId(zone);
    if (!climateId) return;
    const byEntity = await fetchRecorderHistory(this._hass, [climateId], start, end);
    this._lastByEntity = byEntity;
    if (!this._historyAccumulator) this._historyAccumulator = new HistoryStreamAccumulator(hours);
    this._historyAccumulator._data = { ...byEntity };
    const vis = this._chartVisibility();
    const series = buildClimateHistorySeries(this._hass, byEntity, climateId, {
      includeCurrent: vis.current,
      includeTarget: vis.target,
    });
    const visSeries = series.filter((s) => vis[s.id] !== false);
    const allY = visSeries.flatMap((s) => s.points.map((p) => p.y));
    const { min: minY, max: maxY } = yDomainHistory(allY);
    this._chartModel = {
      series,
      start,
      end,
      spanHours: hours,
      minY,
      maxY,
    };
    this._paintMiniChart();
    this._updateTempReadout(zone, climateId);
    await this._ensureHistoryStream(climateId, hours);
  }

  _call(msg, okText) {
    if (!this._hass) return Promise.resolve();
    return this._hass
      .callWS(msg)
      .then(() => {
        if (okText) this._toast(okText);
        return this._load();
      })
      .catch((e) => {
        this._toast(e?.message || String(e), true);
      });
  }

  _toast(txt, err = false) {
    const el = this.shadowRoot.getElementById("toast");
    if (!el) return;
    el.textContent = txt;
    el.classList.toggle("error", err);
    el.classList.add("show");
    setTimeout(() => el.classList.remove("show"), 3000);
  }

  _zone() {
    return findZone(this._data, cardClimateFilter(this._config));
  }

  _thermostatTarget() {
    const zone = this._zone();
    const climate = resolvePhysicalClimateEntity(this._hass, zone, this._config);
    return climate || cardClimateFilter(this._config);
  }

  _climateIsOff(entityId) {
    const st = this._hass?.states?.[entityId];
    if (!st) return true;
    const mode = st.attributes?.hvac_mode ?? st.state;
    return mode === "off" || st.state === "off";
  }

  _formatCorrection(correction) {
    if (correction == null || Number.isNaN(Number(correction))) return "--";
    const n = Number(correction);
    const prefix = n > 0 ? "+" : n < 0 ? "" : "";
    return `${prefix}${formatTemp(n)}`;
  }

  _compPanelHtml(zone, physical) {
    const compOn = cardCompensationEnabled(zone, this._config);
    if (!compOn) return "";
    const comp = zone?.compensation || {};
    const roomTarget = comp.room_target ?? zone?.room_target;
    const sent = comp.physical_setpoint ?? physical;
    return `<div class="comp meta" data-comp-panel="1">
        <div class="comp-title">Compensazione stanza</div>
        <span>Obiettivo stanza: <strong data-comp="room_target">${formatTemp(roomTarget)}</strong></span>
        <span>Media stanza: <span data-comp="room_avg">${formatTemp(comp.room_temperature)}</span></span>
        <span>Correzione: <span data-comp="correction">${this._formatCorrection(comp.correction)}</span></span>
        <span>Inviato al climate: <span data-comp="sent">${formatTemp(sent)}</span></span>
      </div>`;
  }

  _tempBlock(zone, cfg, disabled, manual) {
    const climateId = this._climatePlotId(zone);
    const ro = zoneClimateReadout(this._hass, zone, climateId);
    const current = ro.current ?? zone?.current_temperature;
    const physical = ro.target ?? zone?.target_temperature;
    const compOn = cardCompensationEnabled(zone, cfg);
    const comp = zone?.compensation || {};
    const roomTarget = comp.room_target ?? zone?.room_target ?? physical;
    const sliderTarget = compOn ? roomTarget ?? physical : physical;
    const temps = `
      <div class="temps">
        <div class="temp-chip"><span class="lbl">Attuale</span><span class="val" data-temp="current">${formatTemp(current)}</span></div>
        <div class="temp-chip"><span class="lbl">Impostata</span><span class="val" data-temp="target">${formatTemp(physical)}</span></div>
      </div>`;
    const compBlock = this._compPanelHtml(zone, physical);
    if (manual && cfg.show_slider !== false) {
      return `${temps}${compBlock}
        <div class="slider-row">
          <button type="button" data-action="down" ${disabled ? "disabled" : ""}>−</button>
          <input type="range" min="${zone.min_temp}" max="${zone.max_temp}" step="0.5" value="${sliderTarget ?? 20}" data-action="slider" ${disabled ? "disabled" : ""}>
          <button type="button" data-action="up" ${disabled ? "disabled" : ""}>+</button>
        </div>`;
    }
    return `${temps}${compBlock}`;
  }

  _render() {
    if (!this.shadowRoot) return;
    const zone = this._zone();
    const cfg = this._config;
    const disabled = !this._data || !zone;
    const manual = zoneIsManual(zone);
    const profiles = this._data?.profiles || [];
    const today = todayKey();
    const todayProfile = zone && (this._data?.weekly_profiles?.[zone.id]?.[today] || zone.active_profile);
    const todayName = profiles.find((p) => p.id === todayProfile)?.name || zone?.active_profile_name;

    const climateId = zone ? this._climatePlotId(zone) : null;
    const climateOff = climateId ? this._climateIsOff(climateId) : true;
    const body = !this._data
      ? `<div class="empty">${this._error ? esc(this._error) : "Caricamento…"}</div>`
      : !zone
        ? `<div class="empty">Configura la card (modifica dashboard)</div>`
        : `
      <div class="head">
        <div class="title">${esc(cfg.title || zone.name)}</div>
        <div class="sub">${manual ? "Manuale" : "Automatico"} · Oggi: ${esc(todayName || "--")}</div>
      </div>
      ${cfg.show_graph !== false ? `<div class="mini-chart" id="mini-chart-host" style="height:${clampChartHeight(cfg.chart_height ?? 180, 180)}px"><div class="empty chart-loading">Caricamento grafico…</div></div>` : ""}
      <div class="controls">
        ${this._tempBlock(zone, cfg, disabled, manual)}
        <div class="mode-row">
          <button type="button" class="toggle ${manual ? "" : "active"}" data-action="mode-auto">Automatico</button>
          <button type="button" class="toggle ${manual ? "active" : ""}" data-action="mode-manual">Manuale</button>
          <button type="button" class="toggle power ${climateOff ? "" : "active"}" data-action="power" title="${climateOff ? "Accendi" : "Spegni"}">${climateOff ? "Off" : "On"}</button>
        </div>
      </div>
      ${cfg.show_status !== false && !manual ? `<div class="meta">Profilo di oggi: ${esc(todayName || "--")}</div>` : ""}`;

    this.shadowRoot.innerHTML = `<style>
      :host{display:block}
      .card{background:var(--ha-card-background,var(--card-background-color,#fff));color:var(--primary-text-color);border-radius:12px;border:1px solid var(--divider-color);padding:16px}
      .head{display:grid;gap:2px}
      .title{font-weight:600}
      .sub{font-size:0.8rem;color:var(--secondary-text-color)}
      .controls{display:grid;gap:10px;margin-top:10px}
      .temps{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:4px 0}
      .temp-chip{display:flex;flex-direction:column;align-items:center;gap:2px;padding:10px 8px;border-radius:10px;background:var(--secondary-background-color,rgba(0,0,0,.04));border:1px solid var(--divider-color)}
      .temp-chip .lbl{font-size:0.72rem;color:var(--secondary-text-color);text-transform:uppercase;letter-spacing:.03em}
      .temp-chip .val{font-size:1.35rem;font-weight:600;line-height:1.2}
      .mode-row{display:flex;gap:8px}
      .toggle{flex:1;padding:8px;border-radius:6px;border:1px solid var(--divider-color);cursor:pointer;background:var(--card-background-color,#fff);font-size:0.85rem}
      .toggle.active{background:var(--primary-color);color:#fff;border-color:var(--primary-color)}
      .toggle.power{flex:0 0 3.2rem;font-weight:600}
      .slider-row{display:flex;align-items:center;gap:8px}
      .slider-row button{width:36px;height:36px;border-radius:6px;border:1px solid var(--divider-color);cursor:pointer}
      .slider-row input{flex:1}
      .temp-display{text-align:center;font-size:1.4rem;margin:4px 0}
      .temp-readonly{text-align:center;font-size:1.35rem;margin:6px 0;display:flex;justify-content:center;align-items:baseline;gap:6px;flex-wrap:wrap}
      .temp-readonly .ambient{font-weight:600}
      .temp-readonly .sep,.temp-readonly .setpoint{color:var(--secondary-text-color);font-size:1rem}
      .target{font-size:0.95rem;color:var(--secondary-text-color)}
      .meta{font-size:0.8rem;color:var(--secondary-text-color);margin-top:8px}
      .comp{display:grid;gap:2px;margin:4px 0 2px;padding:8px;border-radius:8px;background:var(--secondary-background-color,rgba(0,0,0,.03));border:1px dashed var(--divider-color);min-height:4.5rem}
      .comp-title{font-size:0.72rem;font-weight:600;text-transform:uppercase;color:var(--secondary-text-color)}
      .comp span{font-size:0.78rem}
      :host{display:block;height:auto;max-height:100%;box-sizing:border-box}
      .card{display:flex;flex-direction:column;min-height:0;max-height:100%;overflow:hidden;box-sizing:border-box}
      .mini-chart{position:relative;flex:0 0 auto;margin:8px 0 4px;width:100%;min-height:0;max-height:480px;overflow:hidden;box-sizing:border-box}
      .mini-chart .curve{display:block;vertical-align:top}
      .hist-legend{display:flex;flex-direction:column;gap:4px;margin-top:6px;font-size:0.72rem}
      .hist-legend-item{display:inline-flex;align-items:center;gap:6px;margin-right:10px}
      .hist-swatch{width:14px;height:3px;border-radius:1px}
      .chart-tooltip{position:absolute;z-index:2;transform:translateX(-50%);background:var(--card-background-color,#fff);border:1px solid var(--divider-color);border-radius:6px;padding:4px 6px;font-size:0.7rem;box-shadow:0 2px 6px rgba(0,0,0,.12);pointer-events:none}
      .chart-loading{font-size:0.8rem;padding:8px}
      .empty{text-align:center;color:var(--secondary-text-color);padding:16px}
      .toast{position:fixed;bottom:20px;left:50%;transform:translateX(-50%);background:rgba(0,0,0,.85);color:#fff;padding:8px 14px;border-radius:8px;opacity:0;pointer-events:none;z-index:5}.toast.show{opacity:1}.toast.error{background:#c62828}
    </style><div class="card">${body}<div id="toast" class="toast"></div></div>`;
  }

  _onClick(e) {
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    const zone = this._zone();
    const action = btn.dataset.action;
    if (action === "power" && zone) {
      this._toggleClimatePower(zone);
      return;
    }
    if (action === "up" || action === "down") {
      const slider = this.shadowRoot.querySelector("input[type=range]");
      if (!slider) return;
      const step = parseFloat(slider.step || "0.5");
      let val = parseFloat(slider.value) + (action === "up" ? step : -step);
      slider.value = val;
      slider.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }
    if (action === "mode-auto" && zone) {
      this._call(
        { type: `${DOMAIN}/thermostat/mode`, mode: "auto", thermostats: [this._thermostatTarget()] },
        "Automatico",
      );
      return;
    }
    if (action === "mode-manual" && zone) {
      this._call(
        { type: `${DOMAIN}/thermostat/mode`, mode: "manual", thermostats: [this._thermostatTarget()] },
        "Manuale",
      );
    }
  }

  async _toggleClimatePower(zone) {
    if (!this._hass || !zone) return;
    const off = this._climateIsOff(this._climatePlotId(zone));
    await this._call(
      {
        type: `${DOMAIN}/thermostat/power`,
        enabled: off,
        thermostats: [this._thermostatTarget()],
      },
      off ? "Acceso" : "Spento",
    );
  }

  _onChange(e) {
    const t = e.target;
    if (t.matches("input[type=range][data-action='slider']")) {
      const zone = this._zone();
      if (!zone) return;
      this._call(
        {
          type: `${DOMAIN}/set_temperature`,
          thermostats: [this._thermostatTarget()],
          temperature: parseFloat(t.value),
        },
        "Temperatura impostata",
      );
      return;
    }
  }
}

class HaThermoCardEditor extends HTMLElement {
  constructor() {
    super();
    this._root = null;
    this._config = {};
    this._zones = [];
    this._profiles = [];
    this._weekly = {};
    this._loaded = false;
    this._shellReady = false;
    this._editorTouch = 0;
    this._sensorPicker = null;
    this._compUiReady = false;
    this._syncingCompensation = false;
  }

  connectedCallback() {
    if (!this._root) {
      this._root = document.createElement("div");
      this._root.className = "htc-editor-root";
    }
    if (this._root.parentNode !== this) {
      this.appendChild(this._root);
    }
  }

  set hass(h) {
    this._hass = h;
    if (!this._loaded) {
      this._loaded = true;
      void this._loadIntegration();
      void ensureHaSelector().then(() => {
        void this._ensureSensorPicker();
        this._syncFormFields();
      });
    } else if (this._sensorPicker) {
      this._sensorPicker.hass = h;
    }
  }

  _dom() {
    if (!this._root) {
      this._root = document.createElement("div");
      this._root.className = "htc-editor-root";
    }
    if (this.isConnected && this._root.parentNode !== this) {
      this.appendChild(this._root);
    }
    return this._root;
  }

  setConfig(config) {
    const base = {
      title: "Termostato",
      show_graph: true,
      show_graph_current: true,
      show_graph_target: true,
      show_slider: true,
      show_status: true,
      ...config,
    };
    if (base.room_sensors != null && !Array.isArray(base.room_sensors)) {
      base.room_sensors = parseRoomSensorList(base.room_sensors);
    }
    this._config = migrateCardConfig(base, { zones: this._zones });
    this._render();
  }

  _editorClimate() {
    const sel = this._dom()?.querySelector('[data-f="climate_entity"]');
    const picked = String(sel?.value || "").trim();
    if (picked.startsWith("climate.")) return picked;
    return cardClimateFilter(this._config);
  }

  _zoneRecord() {
    return findZone({ zones: this._zones }, this._editorClimate());
  }

  async _loadIntegration() {
    if (!this._hass) return;
  const editorConfig = { ...this._config, climate_entity: this._editorClimate() };
    try {
      const d = await refreshEditorIntegration(this._hass, editorConfig, {
        zones: this._zones,
        profiles: this._profiles,
        weekly: this._weekly,
      });
      this._zones = d?.zones || [];
      this._profiles = d?.profiles || [];
      this._weekly = d?.weekly_profiles || {};
      const z = findZone({ zones: this._zones }, this._editorClimate());
      if (z?.room_compensation) {
        const v = roomCompensationView(z.room_compensation, this._config);
        const { source, ...fields } = v;
        this._config = { ...this._config, ...fields };
      }
    } catch (e) {
      /* ignore */
    }
    this._render();
  }

  _weeklyStatus(text, err = false) {
    const el = this._dom()?.querySelector("#weekly-status");
    if (!el) return;
    el.textContent = text || "";
    el.classList.toggle("error", err);
  }

  _renderShell() {
    this._dom().innerHTML = `<style>
      .htc-editor-root{display:block}
      .form{display:grid;gap:10px;padding:4px 0;font-size:0.9rem}
      label{display:grid;gap:4px}
      input,select,textarea{padding:6px;border-radius:6px;border:1px solid var(--divider-color);font:inherit}
      .section{font-weight:600;margin-top:8px}
      .row{display:flex;align-items:center;gap:8px}
      .weekly-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:6px}
      .weekly-day{font-size:0.85rem}
      .hint{color:var(--secondary-text-color);font-size:0.8rem}
      .hint.error{color:var(--error-color,#c62828)}
    </style><div class="form">
      <label>Titolo<input data-f="title" value="${esc(this._config.title || "")}"></label>
      <label>Termostato<select data-f="climate_entity"></select></label>
      <div class="section">Grafico</div>
      <label class="row"><input type="checkbox" data-f="show_graph" checked> Mostra grafico</label>
      <label class="row"><input type="checkbox" data-f="show_graph_current" checked> Serie: temperatura attuale</label>
      <label class="row"><input type="checkbox" data-f="show_graph_target" checked> Serie: temperatura destinataria</label>
      <div class="section">Termostato</div>
      <label class="row"><input type="checkbox" data-f="show_slider" checked> Slider in Manuale</label>
      <label class="row"><input type="checkbox" data-f="show_status" checked> Mostra profilo del giorno (solo Automatico)</label>
      <div class="section">Compensazione temperatura stanza</div>
      <p class="hint">Salvata nell'integrazione per il termostato selezionato. Disattivandola, il climate riceve di nuovo solo l'obiettivo (profilo o manuale).</p>
      <label class="row"><input type="checkbox" data-f="room_compensation_enabled"> Attiva compensazione temperatura stanza</label>
      <label id="comp-sensors-label">Sensori temperatura stanza</label>
      <div id="comp-sensors-host"></div>
      <p class="hint" id="comp-sensors-fallback" hidden>Caricamento selettore entità… riapri l'editor tra qualche secondo se non compare.</p>
      <label>Correzione massima (°C)<input type="number" data-f="room_compensation_max" min="0" max="10" step="0.5" value="2"></label>
      <label>Finestra media mobile (minuti)<input type="number" data-f="room_compensation_window" min="5" max="180" step="5" value="20"></label>
      <label>Aggiornamento setpoint (minuti)<input type="number" data-f="room_compensation_interval" min="1" max="60" step="1" value="5"></label>
      <p class="hint" id="comp-status"></p>
      <div class="section">Settimana (integrazione)</div>
      <p class="hint">Ogni giorno viene salvato nell'integrazione al cambio. Gestione curve: Impostazioni → HA Thermo → Profili.</p>
      <p class="hint" id="weekly-status"></p>
      <div class="weekly-grid" id="weekly-host"></div>
    </div>`;
    this._weeklyHost = this._dom().querySelector("#weekly-host");
    this._dom().querySelectorAll("[data-f]").forEach((el) => {
      const key = el.dataset.f;
      if (key === "room_compensation_enabled" || key?.startsWith("room_compensation")) {
        el.addEventListener("change", () => {
          void this._syncCompensation().then(() => this._emitConfig());
        });
      } else {
        el.addEventListener("change", () => this._emitConfig());
      }
    });
    this._shellReady = true;
    void this._ensureSensorPicker();
  }

  async _ensureSensorPicker() {
    if (!this._hass || !this._dom()) return;
    const host = this._dom().querySelector("#comp-sensors-host");
    const fallback = this._dom().querySelector("#comp-sensors-fallback");
    if (!host) return;
    const hasSelector = await ensureHaSelector();
    const hasLegacyPicker = hasSelector ? false : await ensureHaEntitiesPicker();
    if (!hasSelector && !hasLegacyPicker) {
      if (fallback) fallback.hidden = false;
      return;
    }
    if (fallback) fallback.hidden = true;
    if (!this._sensorPicker) {
      if (customElements.get("ha-selector")) {
        this._sensorPicker = document.createElement("ha-selector");
        this._sensorPicker.selector = ROOM_TEMP_SENSOR_SELECTOR;
        host.appendChild(this._sensorPicker);
        this._sensorPicker.addEventListener("value-changed", (ev) => {
          if (ev.target !== this._sensorPicker || this._syncingCompensation) return;
          const val = parseRoomSensorList(ev.detail?.value ?? []);
          this._config = { ...this._config, room_sensors: val };
          this._syncingCompensation = true;
          this._sensorPicker.value = val;
          this._syncingCompensation = false;
          void this._syncCompensation().then(() => this._emitConfig());
        });
      } else {
        this._sensorPicker = document.createElement("ha-entities-picker");
        this._sensorPicker.allowCustomEntity = false;
        host.appendChild(this._sensorPicker);
        this._sensorPicker.addEventListener("value-changed", (ev) => {
          if (this._syncingCompensation) return;
          const val = ev.detail?.value || [];
          this._config = { ...this._config, room_sensors: val };
          void this._syncCompensation().then(() => this._emitConfig());
        });
        this._sensorPicker.includeDomains = ["sensor"];
        if ("includeDeviceClasses" in this._sensorPicker) {
          this._sensorPicker.includeDeviceClasses = ["temperature"];
        }
        this._sensorPicker.entityFilter = (entityId) => {
          const st = this._hass?.states?.[entityId];
          return st?.attributes?.device_class === "temperature";
        };
      }
    }
    this._sensorPicker.hass = this._hass;
    this._compUiReady = true;
    this._applySensorPickerValue();
  }

  _applySensorPickerValue() {
    if (!this._sensorPicker) return;
    const zone = this._zoneRecord();
    const view = roomCompensationView(zone?.room_compensation, this._config);
    this._syncingCompensation = true;
    this._sensorPicker.value = parseRoomSensorList(view.room_sensors);
    this._syncingCompensation = false;
  }

  _syncFormFields() {
    const c = this._config;
    const g = (k) => this._dom().querySelector(`[data-f="${k}"]`);
    if (g("title")) g("title").value = c.title || "";
    const climateSel = g("climate_entity");
    if (climateSel && this._hass) {
      climateSel.innerHTML = getClimateEntityOptions(
        this._hass,
        cardClimateFilter(c) || c.climate_entity,
      );
    }
    if (g("show_graph")) g("show_graph").checked = c.show_graph !== false;
    if (g("show_graph_current")) g("show_graph_current").checked = c.show_graph_current !== false;
    if (g("show_graph_target")) g("show_graph_target").checked = c.show_graph_target !== false;
    if (g("show_slider")) g("show_slider").checked = c.show_slider !== false;
    if (g("show_status")) g("show_status").checked = c.show_status !== false;
    const zone = this._zoneRecord();
    const rc = roomCompensationView(zone?.room_compensation ?? null, c);
    if (g("room_compensation_enabled")) g("room_compensation_enabled").checked = rc.room_compensation_enabled === true;
    if (g("room_compensation_max")) g("room_compensation_max").value = rc.room_compensation_max ?? 2;
    if (g("room_compensation_window")) g("room_compensation_window").value = rc.room_compensation_window ?? 20;
    if (g("room_compensation_interval")) g("room_compensation_interval").value = rc.room_compensation_interval ?? 5;
    this._applySensorPickerValue();
  }

  _compStatus(text, err = false) {
    const el = this._dom()?.querySelector("#comp-status");
    if (!el) return;
    el.textContent = text || "";
    el.classList.toggle("error", err);
  }

  async _paintWeekly() {
    if (!this._weeklyHost || !this._hass) return;
    const climate = this._editorClimate();
    if (!climate?.startsWith("climate.")) {
      this._weeklyHost.innerHTML = `<p class="hint">Seleziona un termostato.</p>`;
      return;
    }
    let z = this._zoneRecord();
    if (!z) {
      this._weeklyHost.innerHTML = `<p class="hint">Collegamento termostato…</p>`;
      try {
        const d = await refreshEditorIntegration(this._hass, { ...this._config, climate_entity: climate }, {
          zones: this._zones,
          profiles: this._profiles,
          weekly: this._weekly,
        });
        this._zones = d?.zones || [];
        this._profiles = d?.profiles || this._profiles;
        this._weekly = d?.weekly_profiles || this._weekly;
        z = findZone({ zones: this._zones }, climate);
      } catch (e) {
        this._weeklyHost.innerHTML = `<p class="hint error">${esc(e?.message || "Termostato non disponibile")}</p>`;
        return;
      }
    }
    if (!z) {
      this._weeklyHost.innerHTML = `<p class="hint">Seleziona un termostato collegato a HA Thermo.</p>`;
      return;
    }
    const schedule = this._weekly[z.id] || {};
    const ce = z.climate_entity || climate;
    this._weeklyHost.innerHTML = WEEK_DAYS.map((day) => {
      const value = schedule[day] || "";
      return `<label class="weekly-day"><span>${DAY_LABELS[day]}</span><select data-weekly data-day="${day}" data-climate="${esc(ce)}">${profileOptions(this._profiles, value)}</select></label>`;
    }).join("");
    this._weeklyHost.querySelectorAll("[data-weekly]").forEach((el) =>
      el.addEventListener("change", () => this._onWeeklyChange(el)),
    );
  }

  _render() {
    if (!this._shellReady) this._renderShell();
    this._syncFormFields();
    void this._paintWeekly();
    void this._ensureSensorPicker();
  }

  _readCompensationFields() {
    const g = (k) => this._dom().querySelector(`[data-f="${k}"]`);
    let sensors = parseRoomSensorList(this._config.room_sensors);
    if (!sensors.length && this._sensorPicker?.value != null) {
      sensors = parseRoomSensorList(this._sensorPicker.value);
    }
    return {
      room_compensation_enabled: g("room_compensation_enabled")?.checked === true,
      room_sensors: sensors,
      room_compensation_max: Number(g("room_compensation_max")?.value ?? 2),
      room_compensation_window: Number(g("room_compensation_window")?.value ?? 20),
      room_compensation_interval: Number(g("room_compensation_interval")?.value ?? 5),
    };
  }

  _mergeCompensationIntoConfig(config) {
    const zone = this._zoneRecord();
    const rc = roomCompensationView(zone?.room_compensation ?? null, config);
    const { source, ...fields } = rc;
    return { ...config, ...fields };
  }

  async _syncCompensation() {
    if (!this._hass) return;
    const climate = this._editorClimate();
    if (!climate?.startsWith("climate.")) return;
    const cardFields = this._readCompensationFields();
    const payload = roomCompensationFromConfig(cardFields);
    this._compStatus("Salvataggio compensazione…");
    try {
      const d = await saveRoomCompensation(this._hass, climate, payload);
      this._zones = d?.zones || [];
      const z = findZone(d, climate);
      if (z?.room_compensation) {
        const v = roomCompensationView(z.room_compensation, this._config);
        const { source, ...fields } = v;
        this._config = { ...this._config, ...fields };
      }
      this._compStatus(
        payload.enabled ? "✓ Compensazione attiva (integrazione)" : "✓ Compensazione disattivata",
      );
      this._editorTouch = Date.now();
      this._syncFormFields();
      this.dispatchEvent(
        new CustomEvent("config-changed", {
          detail: { config: { ...this._config } },
          bubbles: true,
          composed: true,
        }),
      );
    } catch (e) {
      this._compStatus(e?.message || String(e), true);
    }
  }

  _emitConfig() {
    const g = (k) => this._dom().querySelector(`[data-f="${k}"]`);
    const prevClimate = cardClimateFilter(this._config);
    const compFields = this._readCompensationFields();
    const config = migrateCardConfig(
      {
        ...this._config,
        title: g("title")?.value,
        climate_entity: g("climate_entity")?.value,
      show_graph: g("show_graph")?.checked,
      show_graph_current: g("show_graph_current")?.checked,
      show_graph_target: g("show_graph_target")?.checked,
      show_slider: g("show_slider")?.checked,
        show_status: g("show_status")?.checked,
        ...compFields,
        editor_touch: this._editorTouch || this._config.editor_touch,
      },
      { zones: this._zones },
    );
  delete config.zone;
    this._config = config;
    if (cardClimateFilter(config) !== prevClimate) {
      void this._loadIntegration();
    }
    this.dispatchEvent(new CustomEvent("config-changed", { detail: { config }, bubbles: true, composed: true }));
  }

  async _onWeeklyChange(el) {
    if (!this._hass) return;
    this._weeklyStatus("Salvataggio…");
    try {
      const d = await saveWeeklyDayProfile(this._hass, this._config, {
        zones: this._zones,
        profiles: this._profiles,
        weekly: this._weekly,
      }, el.dataset.climate, el.dataset.day, el.value);
      this._zones = d?.zones || this._zones;
      this._profiles = d?.profiles || this._profiles;
      this._weekly = d?.weekly_profiles || this._weekly;
      this._weeklyStatus("✓ Pianificazione salvata (integrazione)");
      this._editorTouch = Date.now();
      this._emitConfig();
    } catch (e) {
      this._weeklyStatus(e?.message || String(e), true);
    }
  }
}

if (typeof window !== "undefined" && window.loadCardHelpers) {
  void ensureHaSelector().catch(() => {});
}

if (!customElements.get("ha-thermo-card")) customElements.define("ha-thermo-card", HaThermoCard);
if (!customElements.get("ha-thermo-card-editor")) customElements.define("ha-thermo-card-editor", HaThermoCardEditor);

window.customCards = window.customCards || [];
if (!window.customCards.some((c) => c.type === "ha-thermo-card")) {
  window.customCards.push({
    type: "ha-thermo-card",
    name: "HA Thermo",
    description: "Termostato: automatico/manuale, temperature e pianificazione settimanale nell'editor.",
    preview: true,
    documentationURL: "https://github.com/marcopiccinni/ha_thermo",
  });
}
