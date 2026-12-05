/**
 * E2E focus: selezione sensori temperatura nell'editor visuale (Lovelace storage).
 */
import { chromium } from "playwright";
import { ensureHaThermoConfigEntry, getAccessToken } from "./ha_auth.mjs";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HA_URL = process.env.HA_URL || "http://127.0.0.1:8123";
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

async function openEditMode(page) {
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
  const editBtn = page
    .locator(
      'ha-icon-button[title*="Edit"], ha-icon-button[title*="Modifica"], button:has-text("Modifica")',
    )
    .first();
  if (await editBtn.count()) await editBtn.click({ timeout: 15000 });
  else await page.getByRole("button", { name: /edit|modifica dashboard/i }).first().click({ timeout: 15000 });
  await page.waitForTimeout(1200);
}

async function enterEditor(page, hardRefresh = false) {
  if (hardRefresh) {
    await openEditMode(page);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () => document.querySelector("home-assistant")?.hass?.connection?.connected,
      null,
      { timeout: 90000 },
    );
    await page.waitForTimeout(2000);
    const editBtn = page
      .locator('ha-icon-button[title*="Edit"], ha-icon-button[title*="Modifica"]')
      .first();
    if (await editBtn.count()) await editBtn.click({ timeout: 15000 });
  } else {
    await openEditMode(page);
  }
  const card = page.locator("ha-thermo-card").first();
  if (await card.count()) {
    await card.click({ button: "right" });
    await page.getByText(/edit|modifica card|modifica/i).first().click({ timeout: 10000 });
  } else {
    await page.getByRole("button", { name: /add card|aggiungi card|aggiungi/i }).first().click({
      timeout: 30000,
    });
    const search = page.locator("hui-card-picker ha-textfield input, input[type='search']").first();
    if (await search.count()) await search.fill("HA Thermo");
    await page.waitForTimeout(800);
    await page.getByText(/^HA Thermo$/i).first().click({ timeout: 20000 });
  }
  const ed = page.locator("ha-thermo-card-editor");
  await ed.waitFor({ state: "attached", timeout: 60000 });
  return ed;
}

async function main() {
  const token = await getAccessToken();
  await ensureHaThermoConfigEntry(token);
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await seedAuth(page, token);

  const ed = await enterEditor(page, true);
  const picker = ed.locator("ha-selector, ha-entities-picker").first();
  await picker.waitFor({ state: "visible", timeout: 60000 });
  const pickerVisible = await picker.isVisible();

  await ed.locator('select[data-f="climate_entity"]').selectOption("climate.termostato_demo_ha_thermo");
  const input = picker.locator("ha-entity-picker mwc-textfield input, ha-textfield input").last();
  await input.fill("cucina");
  await page.waitForTimeout(800);
  const suggestions = page.locator("ha-combo-box-item, mwc-list-item, paper-item");
  const suggCount = await suggestions.count();
  let onlyTempNames = true;
  let friendlyFound = false;
  for (let i = 0; i < Math.min(suggCount, 8); i += 1) {
    const t = (await suggestions.nth(i).textContent()) || "";
    if (/cucina/i.test(t)) friendlyFound = true;
    if (/umidit|consumo|power|lux|co2|pressione/i.test(t)) onlyTempNames = false;
  }
  await page.keyboard.press("Enter");
  await page.waitForTimeout(500);
  await input.fill("garage");
  await page.waitForTimeout(600);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(800);

  const chips = picker.locator("ha-chip, paper-chip, .mdc-chip, div.entity");
  const selectedCount = await chips.count();
  const pickSelector = "ha-selector, ha-entities-picker";
  const valuesBeforeSave = await page.evaluate((sel) => {
    const pick = document.querySelector(`ha-thermo-card-editor ${sel}`);
    return pick?.value || [];
  }, pickSelector);

  if (selectedCount >= 2) {
    await chips.last().locator("ha-icon-button, mwc-icon-button, button").first().click().catch(() => {});
    await page.waitForTimeout(500);
  }
  const valuesAfterRemove = await page.evaluate((sel) => {
    const pick = document.querySelector(`ha-thermo-card-editor ${sel}`);
    return pick?.value || [];
  }, pickSelector);

  await ed.locator('input[data-f="room_compensation_enabled"]').check();
  await page.waitForTimeout(2500);
  await page.getByRole("button", { name: /save|salva|fine|done/i }).first().click({ timeout: 15000 });
  await page.waitForTimeout(2500);

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2000);
  const ed2 = await enterEditor(page, false);
  const saved = await page.evaluate((sel) => {
    const pick = document.querySelector(`ha-thermo-card-editor ${sel}`);
    return pick?.value || [];
  }, pickSelector);

  await browser.close();
  const report = {
    pickerVisibleOnFirstHardRefresh: pickerVisible,
    searchSuggestionsCount: suggCount,
    suggestionsLookTemperatureOnly: onlyTempNames,
    friendlyNameInSuggestions: friendlyFound,
    selectedBeforeSave: valuesBeforeSave,
    selectedAfterRemove: valuesAfterRemove,
    persistedAfterReload: saved,
    pass:
      pickerVisible &&
      friendlyFound &&
      onlyTempNames &&
      valuesBeforeSave.length >= 1 &&
      valuesAfterRemove.length < valuesBeforeSave.length &&
      saved.length >= 1,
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