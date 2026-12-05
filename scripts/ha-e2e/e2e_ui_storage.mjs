/**
 * E2E UI reale: Lovelace storage, editor visuale, compensazione (no mount/WS manuali).
 */
import { chromium } from "playwright";
import { bootstrapFreshHa, ensureHaThermoConfigEntry, getAccessToken } from "./ha_auth.mjs";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HA_URL = process.env.HA_URL || "http://127.0.0.1:8123";
const USER = process.env.HA_USER || "e2e";
const PASS = process.env.HA_PASS || "e2etest1234";
const TOKEN_FILE = join(dirname(fileURLToPath(import.meta.url)), ".ha_refresh_token");

async function seedAuth(page, accessToken) {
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
}

async function getBackendComp(token, climate) {
  const body = JSON.stringify({
    id: 9,
    type: "ha_thermo/get_config",
  });
  const wsUrl = HA_URL.replace(/^http/, "ws") + "/api/websocket";
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let step = 0;
    ws.addEventListener("message", (ev) => {
      const data = JSON.parse(ev.data);
      if (data.type === "auth_required") {
        ws.send(JSON.stringify({ type: "auth", access_token: token }));
        return;
      }
      if (data.type === "auth_ok") {
        ws.send(JSON.stringify({ id: 1, type: "ha_thermo/get_config" }));
        return;
      }
      if (data.id === 1) {
        ws.close();
        if (data.success === false) reject(data.error);
        else {
          const zone = data.result?.zones?.find((z) => z.climate_entity === climate);
          resolve(zone);
        }
      }
    });
    ws.addEventListener("error", reject);
    setTimeout(() => reject(new Error("ws timeout")), 15000);
  });
}

async function openCardEditor(page) {
  await page.goto(`${HA_URL}/lovelace/default_view`, {
    waitUntil: "domcontentloaded",
    timeout: 120000,
  });
  await page.waitForFunction(
    () => document.querySelector("home-assistant")?.hass?.connection?.connected,
    null,
    { timeout: 90000 },
  );
  await page.waitForTimeout(2000);
  const editBtn = page.locator(
    'ha-icon-button[title*="Edit"], ha-icon-button[title*="Modifica"], button:has-text("Modifica")',
  ).first();
  if (await editBtn.count()) await editBtn.click({ timeout: 15000 });
  else await page.getByRole("button", { name: /edit|modifica dashboard/i }).first().click({ timeout: 15000 });
  await page.waitForTimeout(1500);
  const addBtn = page.getByRole("button", { name: /add card|aggiungi card|aggiungi/i }).first();
  await addBtn.click({ timeout: 30000 });
  await page.waitForTimeout(1000);
  const search = page.locator('hui-card-picker ha-textfield input, input[type="search"]').first();
  if (await search.count()) {
    await search.fill("HA Thermo");
    await page.waitForTimeout(800);
  }
  await page.getByText(/^HA Thermo$/i).first().click({ timeout: 20000 });
  await page.waitForTimeout(1500);
}

async function editorRoot(page) {
  const ed = page.locator("ha-thermo-card-editor");
  await ed.waitFor({ state: "attached", timeout: 60000 });
  return ed;
}

async function main() {
  const token = await getAccessToken();
  await ensureHaThermoConfigEntry(token);
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const consoleErrors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && /ha_thermo|ha-thermo/i.test(msg.text())) {
      consoleErrors.push(msg.text());
    }
  });
  await seedAuth(page, token);
  const climate = "climate.termostato_demo_ha_thermo";
  const sensorA = "sensor.temperatura_sala_demo";
  const sensorB = "sensor.temperatura_studio_demo";

  await openCardEditor(page);
  const ed = await editorRoot(page);
  const climateSel = ed.locator('select[data-f="climate_entity"]');
  await climateSel.selectOption(climate);

  const picker = ed.locator("ha-selector, ha-entities-picker").first();
  await picker.waitFor({ state: "attached", timeout: 60000 });

  const compCheck = ed.locator('input[data-f="room_compensation_enabled"]');
  await compCheck.check();
  await page.waitForTimeout(2500);

  const pickerInput = picker.locator("ha-entity-picker mwc-textfield input, ha-textfield input").first();
  if (await pickerInput.count()) {
    await pickerInput.fill("temperatura_sala");
    await page.waitForTimeout(600);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(500);
    await pickerInput.fill("temperatura_studio");
    await page.waitForTimeout(600);
    await page.keyboard.press("Enter");
  }

  const status = ed.locator("#comp-status");
  await page.waitForTimeout(2000);
  const statusText = (await status.textContent()) || "";

  await page.getByRole("button", { name: /save|salva|fine|done|salvare/i }).first().click({ timeout: 20000 });
  await page.waitForTimeout(3000);

  let zone = await getBackendComp(token, climate);
  const enabled1 = zone?.room_compensation?.enabled === true;
  const sensors1 = (zone?.room_compensation?.sensors || []).length >= 1;

  await page.waitForSelector("ha-thermo-card", { timeout: 60000 });
  await page.waitForTimeout(4000);
  const panelVisible = await page.evaluate(() => {
    const card = document.querySelector("ha-thermo-card");
    const panel = card?.shadowRoot?.querySelector("[data-comp-panel]");
    return panel != null && panel.hidden !== true;
  });

  const flicker = [];
  for (let i = 0; i < 8; i += 1) {
    flicker.push(
      await page.evaluate(() => {
        const card = document.querySelector("ha-thermo-card");
        const panel = card?.shadowRoot?.querySelector("[data-comp-panel]");
        return panel != null && panel.hidden !== true;
      }),
    );
    await page.waitForTimeout(2000);
  }
  let flickerChanges = 0;
  for (let i = 1; i < flicker.length; i += 1) {
    if (flicker[i] !== flicker[i - 1]) flickerChanges += 1;
  }

  await openCardEditor(page);
  const ed2 = await editorRoot(page);
  await ed2.locator('input[data-f="room_compensation_enabled"]').uncheck();
  await page.waitForTimeout(2000);
  await page.getByRole("button", { name: /save|salva|fine|done/i }).first().click({ timeout: 20000 });
  await page.waitForTimeout(2000);
  await page.reload();
  await page.waitForTimeout(3000);
  zone = await getBackendComp(token, climate);
  const disabledOk = zone?.room_compensation?.enabled === false;

  const legacyConfig = {
    type: "custom:ha-thermo-card",
    climate_entity: climate,
    room_sensors: `${sensorA}, ${sensorB}`,
    room_compensation_enabled: false,
  };
  const legacyOk = await page.evaluate((cfg) => {
    const ed = document.createElement("ha-thermo-card-editor");
    document.body.append(ed);
    ed.setConfig(cfg);
    const sensors = ed._config?.room_sensors;
    return Array.isArray(sensors) && sensors.length === 2;
  }, legacyConfig);

  await browser.close();

  const report = {
    pickerAttached: true,
    statusAfterEnable: statusText,
    backendEnabledAfterSave: enabled1,
    backendSensorsAfterSave: sensors1,
    cardCompPanelVisible: panelVisible,
    flickerChangesIn16s: flickerChanges,
    backendDisabledAfterUncheck: disabledOk,
    legacy014ConfigMigratesSensors: legacyOk,
    consoleHaThermoErrors: consoleErrors,
    pass:
      enabled1 &&
      sensors1 &&
      panelVisible &&
      flickerChanges === 0 &&
      disabledOk &&
      legacyOk &&
      consoleErrors.length === 0 &&
      /attiva|✓/i.test(statusText),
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