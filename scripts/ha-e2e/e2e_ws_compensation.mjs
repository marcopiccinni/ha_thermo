/**
 * E2E WebSocket su Home Assistant (docker): compensazione attiva/disattiva e stabilità snapshot.
 */
import { ensureHaThermoConfigEntry, getAccessToken } from "./ha_auth.mjs";

const HA_URL = process.env.HA_URL || "http://127.0.0.1:8123";

class HaWs {
  constructor(token) {
    this.token = token;
    this.ws = null;
    this.msgId = 1;
    this.pending = new Map();
  }

  async connect() {
    const wsUrl = HA_URL.replace(/^http/, "ws") + "/api/websocket";
    this.ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const onMessage = (ev) => {
        const data = JSON.parse(ev.data);
        if (data.type === "auth_required") {
          this.ws.send(JSON.stringify({ type: "auth", access_token: this.token }));
          return;
        }
        if (data.type === "auth_ok") {
          resolve();
          return;
        }
        if (data.id != null && this.pending.has(data.id)) {
          const { resolve: res, reject: rej } = this.pending.get(data.id);
          this.pending.delete(data.id);
          if (data.success === false) rej(data.error);
          else res(data.result);
        }
      };
      this.ws.addEventListener("message", onMessage);
      this.ws.addEventListener("error", reject);
    });
  }

  call(type, payload = {}) {
    const id = this.msgId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, type, ...payload }));
    });
  }

  close() {
    this.ws?.close();
  }
}

async function main() {
  const token = await getAccessToken();
  const api = new HaWs(token);
  await api.connect();
  try {
    let cfg;
    try {
      cfg = await api.call("ha_thermo/get_config");
    } catch {
      await ensureHaThermoConfigEntry(token);
      await new Promise((r) => setTimeout(r, 2000));
      cfg = await api.call("ha_thermo/get_config");
    }
    let zone = cfg?.zones?.find((z) => z.climate_entity?.includes("demo"));
    if (!zone) throw new Error("zone missing — verifica climate e config entry HA Thermo");
    const ce = zone.climate_entity;
    await api.call("ha_thermo/thermostat/compensation/set", {
      climate_entity: ce,
      enabled: true,
      sensors: ["sensor.temperatura_sala_demo", "sensor.temperatura_studio_demo"],
      max_correction: 2,
      window_minutes: 15,
      update_interval_minutes: 1,
    });
    const samples = [];
    for (let i = 0; i < 12; i += 1) {
      cfg = await api.call("ha_thermo/get_config");
      zone = cfg.zones.find((z) => z.id === zone.id);
      samples.push({
        enabled: zone.room_compensation?.enabled,
        active: zone.compensation?.active,
      });
      await new Promise((r) => setTimeout(r, 2000));
    }
    await api.call("ha_thermo/thermostat/compensation/set", {
      climate_entity: ce,
      enabled: false,
    });
    cfg = await api.call("ha_thermo/get_config");
    const off = cfg.zones.find((z) => z.climate_entity === ce);
    const report = {
      climate: ce,
      enabledStable: samples.every((s) => s.enabled === true),
      activeFlagStable: samples.every((s) => s.active === true),
      disabledOk: off?.room_compensation?.enabled === false,
      inactiveOk: off?.compensation?.active === false,
      pass:
        samples.every((s) => s.enabled === true && s.active === true) &&
        off?.room_compensation?.enabled === false &&
        off?.compensation?.active === false,
    };
    console.log(JSON.stringify(report, null, 2));
    if (!report.pass) process.exit(1);
  } finally {
    api.close();
  }
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });