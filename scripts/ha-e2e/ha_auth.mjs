/**
 * Token e config entry Home Assistant per e2e (HA 2026+: flow via REST).
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HA_URL = process.env.HA_URL || "http://127.0.0.1:8123";
const USER = process.env.HA_USER || "e2e";
const PASS = process.env.HA_PASS || "e2etest1234";
const TOKEN_FILE = join(dirname(fileURLToPath(import.meta.url)), ".ha_refresh_token");

function loadRefreshFromFile() {
  if (process.env.HA_REFRESH_TOKEN) return process.env.HA_REFRESH_TOKEN;
  if (!existsSync(TOKEN_FILE)) return "";
  return readFileSync(TOKEN_FILE, "utf8").trim();
}

export function saveRefreshToken(refresh) {
  if (refresh) writeFileSync(TOKEN_FILE, `${refresh}\n`, { mode: 0o600 });
}

/** Istituto già onboardato (API /onboarding assente o completata). */
async function loginWithPassword() {
  const redirectUri = `${HA_URL}/`;
  const clientId = redirectUri;
  const start = await fetch(`${HA_URL}/auth/login_flow`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: clientId,
      handler: ["homeassistant", null],
      redirect_uri: redirectUri,
    }),
  }).then((r) => r.json());
  if (!start?.flow_id) return "";
  const done = await fetch(`${HA_URL}/auth/login_flow/${start.flow_id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: USER,
      password: PASS,
      client_id: clientId,
    }),
  }).then((r) => r.json());
  if (done?.type !== "create_entry" || !done.result) return "";
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: done.result,
    client_id: clientId,
  });
  const tok = await fetch(`${HA_URL}/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  }).then((r) => r.json());
  if (tok.refresh_token) saveRefreshToken(tok.refresh_token);
  return tok.access_token || "";
}

async function refreshAccessToken(refresh) {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refresh,
    client_id: `${HA_URL}/`,
  });
  const tok = await fetch(`${HA_URL}/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  }).then((r) => r.json());
  if (tok.refresh_token) saveRefreshToken(tok.refresh_token);
  return tok.access_token || "";
}

/** Primo avvio: crea utente, completa onboarding, persiste refresh token. */
export async function bootstrapFreshHa() {
  const steps = await fetch(`${HA_URL}/api/onboarding`).then((r) => r.json());
  let access = "";
  if (steps.some((s) => s.step === "user" && !s.done)) {
    const created = await fetch(`${HA_URL}/api/onboarding/users`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Home",
        username: USER,
        password: PASS,
        client_id: `${HA_URL}/`,
        language: "it",
      }),
    }).then((r) => r.json());
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code: created.auth_code,
      client_id: `${HA_URL}/`,
    });
    const tok = await fetch(`${HA_URL}/auth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    }).then((r) => r.json());
    access = tok.access_token;
    if (tok.refresh_token) saveRefreshToken(tok.refresh_token);
  } else {
    access = await refreshAccessToken(loadRefreshFromFile());
    if (!access) access = await loginWithPassword();
  }
  if (!access) {
    throw new Error("Token assente: resetta .storage e rilancia bootstrap_onboarding.sh");
  }
  const stepDone = async (name) => {
    const st = await fetch(`${HA_URL}/api/onboarding`).then((r) => r.json());
    return st.find((s) => s.step === name)?.done;
  };
  if (!(await stepDone("core_config"))) {
    await fetch(`${HA_URL}/api/onboarding/core_config`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${access}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        latitude: 41.9,
        longitude: 12.5,
        elevation: 0,
        unit_system: "metric",
        time_zone: "Europe/Rome",
      }),
    });
  }
  if (!(await stepDone("analytics"))) {
    await fetch(`${HA_URL}/api/onboarding/analytics`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${access}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ analytics: false }),
    });
  }
  if (!(await stepDone("integration"))) {
    const integ = await fetch(`${HA_URL}/api/onboarding/integration`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${access}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        client_id: `${HA_URL}/`,
        redirect_uri: `${HA_URL}/`,
      }),
    }).then((r) => r.json());
    if (integ.auth_code) {
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        code: integ.auth_code,
        client_id: `${HA_URL}/`,
      });
      const tok = await fetch(`${HA_URL}/auth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      }).then((r) => r.json());
      if (tok.refresh_token) saveRefreshToken(tok.refresh_token);
      access = tok.access_token || access;
    }
  }
  return access;
}

export async function getAccessToken() {
  if (process.env.HA_TOKEN) return process.env.HA_TOKEN;
  const refresh = loadRefreshFromFile();
  if (refresh) {
    const access = await refreshAccessToken(refresh);
    if (access) return access;
  }
  const viaLogin = await loginWithPassword();
  if (viaLogin) return viaLogin;
  return bootstrapFreshHa();
}

export async function ensureHaThermoConfigEntry(token) {
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "HA-Frontend-Base": `${HA_URL}`,
  };
  const listRes = await fetch(`${HA_URL}/api/config/config_entries/entry`, {
    headers: { Authorization: `Bearer ${token}` },
  }).catch(() => null);
  let list = [];
  if (listRes?.ok) {
    try {
      list = await listRes.json();
    } catch {
      list = [];
    }
  }
  if (!Array.isArray(list)) list = [];
  if (list.some((e) => e.domain === "ha_thermo")) return true;
  const startRes = await fetch(`${HA_URL}/api/config/config_entries/flow`, {
    method: "POST",
    headers,
    body: JSON.stringify({ handler: "ha_thermo" }),
  });
  if (!startRes.ok) {
    throw new Error(`config flow start failed: ${startRes.status}`);
  }
  const started = await startRes.json();
  const result = await fetch(
    `${HA_URL}/api/config/config_entries/flow/${started.flow_id}`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "HA Thermo",
        climate_entities: ["climate.termostato_demo_ha_thermo"],
      }),
    },
  ).then((r) => r.json());
  return result?.type === "create_entry";
}