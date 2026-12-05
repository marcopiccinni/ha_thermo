/**
 * E2E compensazione su Home Assistant (Docker): browser + WS + flicker + editor picker.
 */
import { chromium } from "playwright";
import { ensureHaThermoConfigEntry, getAccessToken } from "./ha_auth.mjs";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const TOKEN_FILE = join(dirname(fileURLToPath(import.meta.url)), ".ha_refresh_token");

const HA_URL = process.env.HA_URL || "http://127.0.0.1:8123";
const USER = process.env.HA_USER || "e2e";
const PASS = process.env.HA_PASS || "e2etest1234";

async function ensureLoggedIn(page, accessToken) {
  const refresh = existsSync(TOKEN_FILE) ? readFileSync(TOKEN_FILE, "utf8").trim() : "";
  await page.addInitScript(
    ({ accessToken, refreshToken, hassUrl }) => {
      localStorage.setItem(
        "hassTokens",
        JSON.stringify({
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: 1800,
          refresh_token: refreshToken,
          hassUrl,
          clientId: `${hassUrl}/`,
        }),
      );
    },
    { accessToken, refreshToken: refresh, hassUrl: HA_URL },
  );
  await page.goto(HA_URL, { waitUntil: "domcontentloaded", timeout: 120000 });
  if (page.url().includes("onboarding")) {
    throw new Error("Onboarding incompleto: eseguire bootstrap_onboarding.sh");
  }
  await page.waitForFunction(
    () => document.querySelector("home-assistant")?.hass != null,
    null,
    { timeout: 90000 },
  );
  await page.waitForTimeout(3000);
}

async function mountCardOnPage(page) {
  await page.waitForFunction(
    () => document.querySelector("home-assistant")?.hass != null,
    null,
    { timeout: 60000 },
  );
  await page.evaluate(async () => {
    const ha = document.querySelector("home-assistant")?.hass;
    await customElements.whenDefined("ha-thermo-card");
    let card = document.querySelector("#e2e-card");
    if (!card) {
      card = document.createElement("ha-thermo-card");
      card.id = "e2e-card";
      document.body.prepend(card);
    }
    card.hass = ha;
    card.setConfig({
      climate_entity: "climate.termostato_demo_ha_thermo",
      show_graph: false,
    });
    await new Promise((r) => setTimeout(r, 2500));
  });
}

async function wsDisableEnableTest(page) {
  return page.evaluate(async () => {
    const ha = document.querySelector("home-assistant")?.hass;
    const cfg = await ha.callWS({ type: "ha_thermo/get_config" });
    const zone = cfg?.zones?.find((z) => z.climate_entity?.includes("demo"));
    if (!zone) throw new Error("no zone");
    await ha.callWS({
      type: "ha_thermo/thermostat/compensation/set",
      climate_entity: zone.climate_entity,
      enabled: true,
      sensors: ["sensor.temperatura_sala_demo", "sensor.temperatura_camera_demo"],
      max_correction: 2,
      window_minutes: 15,
      update_interval_minutes: 1,
    });
    const on = await ha.callWS({ type: "ha_thermo/get_config" });
    const z1 = on.zones.find((z) => z.id === zone.id);
    await ha.callWS({
      type: "ha_thermo/thermostat/compensation/set",
      climate_entity: zone.climate_entity,
      enabled: false,
    });
    const off = await ha.callWS({ type: "ha_thermo/get_config" });
    const z2 = off.zones.find((z) => z.id === zone.id);
    return {
      enabledOn: z1?.room_compensation?.enabled === true,
      enabledOff: z2?.room_compensation?.enabled === false,
      compInactive: z2?.compensation?.active === false,
    };
  });
}

async function compPanelVisible(page) {
  return page.evaluate(() => {
    const card = document.querySelector("#e2e-card");
    if (!card) return false;
    const zone = card._data?.zones?.find((z) => z.climate_entity?.includes("demo"));
    const enabled = zone?.room_compensation?.enabled === true;
    const panel = card.shadowRoot?.querySelector("[data-comp-panel]");
    if (!enabled) return false;
    if (!panel) return true;
    return panel.hidden !== true;
  });
}

async function flickerMonitor(page, seconds = 20) {
  const samples = [];
  const interval = 2000;
  const steps = Math.ceil((seconds * 1000) / interval);
  for (let i = 0; i < steps; i += 1) {
    samples.push(await compPanelVisible(page));
    await page.waitForTimeout(interval);
  }
  let changes = 0;
  for (let i = 1; i < samples.length; i += 1) {
    if (samples[i] !== samples[i - 1]) changes += 1;
  }
  return { changes, samples };
}

async function main() {
  const token = await getAccessToken();
  await ensureHaThermoConfigEntry(token);
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await ensureLoggedIn(page, token);
  const ws = await wsDisableEnableTest(page);
  await mountCardOnPage(page);
  await page.evaluate(async () => {
    const ha = document.querySelector("home-assistant")?.hass;
    const cfg = await ha.callWS({ type: "ha_thermo/get_config" });
    const zone = cfg.zones.find((z) => z.climate_entity?.includes("demo"));
    await ha.callWS({
      type: "ha_thermo/thermostat/compensation/set",
      climate_entity: zone.climate_entity,
      enabled: true,
      sensors: ["sensor.temperatura_sala_demo"],
    });
    const card = document.querySelector("#e2e-card");
    await card._load();
  });
  await page.waitForTimeout(2000);
  const panelOn = await compPanelVisible(page);
  const flicker = await flickerMonitor(page, 20);
  await page.evaluate(async () => {
    const ha = document.querySelector("home-assistant")?.hass;
    const cfg = await ha.callWS({ type: "ha_thermo/get_config" });
    const zone = cfg.zones.find((z) => z.climate_entity?.includes("demo"));
    await ha.callWS({
      type: "ha_thermo/thermostat/compensation/set",
      climate_entity: zone.climate_entity,
      enabled: false,
    });
    const card = document.querySelector("#e2e-card");
    await card._load();
  });
  await page.waitForTimeout(1500);
  const panelOff = await compPanelVisible(page);
  const pickerOk = await page.evaluate(async () => {
    await customElements.whenDefined("ha-thermo-card-editor");
    const Ed = customElements.get("ha-thermo-card-editor");
    const editor = new Ed();
    const ha = document.querySelector("home-assistant")?.hass;
    editor.hass = ha;
    editor._config = { climate_entity: "climate.termostato_demo_ha_thermo" };
    document.body.append(editor);
    await editor.updateComplete;
    await new Promise((r) => setTimeout(r, 2500));
    return editor.shadowRoot?.querySelector("ha-entities-picker") != null;
  });
  await browser.close();
  const report = {
    ws_enabledOn: ws.enabledOn,
    ws_enabledOff: ws.enabledOff,
    ws_compInactive: ws.compInactive,
    panelOnAfterEnable: panelOn,
    flickerVisibilityChangesIn20s: flicker.changes,
    panelOffAfterDisable: panelOff,
    editorEntityPicker: pickerOk,
    pass:
      ws.enabledOn &&
      ws.enabledOff &&
      ws.compInactive &&
      panelOn &&
      flicker.changes === 0 &&
      panelOff === false &&
      pickerOk,
  };
  console.log(JSON.stringify(report, null, 2));
  if (!report.pass) process.exit(1);
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });