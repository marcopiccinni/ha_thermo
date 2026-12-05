# E2E Home Assistant (Docker)

Verifica locale di compensazione stanza su `homeassistant/home-assistant:stable`.

```bash
cd scripts/ha-e2e
sudo docker compose up -d
# attendere ~60s, poi primo avvio:
./bootstrap_onboarding.sh   # crea utente, salva .ha_refresh_token
node e2e_ws_compensation.mjs
node e2e_compensation.mjs   # browser (richiede token in .ha_refresh_token)
```

- Config entry: REST `POST /api/config/config_entries/flow` (HA 202.6+ non espone più il flow via WebSocket).
- Token: salvare `HA_REFRESH_TOKEN` o file `.ha_refresh_token` (ignorato da git).