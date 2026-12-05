# HA Thermo

Integrazione custom Home Assistant (HACS) per gestire i termostati tramite profili condivisi e bypass temporanei. Include due card Lovelace (`ha-thermo-card`, `ha-thermo-graph-card`).

**Una config entry per installazione**, con termostati illimitati.

## Caratteristiche

- Profili condivisi tra tutte le card, con curva oraria 7×24 (24 valori per ogni giorno).
- Profili predefiniti: **Comfort 20 °C**, **Eco 19 °C**, **Notte 18 °C**, **Fuori casa 17 °C**, **Estate 26 °C**.
- Import/Export profili come file JSON.
- Bypass temporanei assoluti, a offset o con blocco del target corrente (freeze).
- Override manuale con hold configurabile e riasserzione periodica.
- Card termostato con slider, profilo, bypass e stato.
- Card grafico con storico da Home Assistant (temperature attuale e target).

## Installazione

### HACS (consigliato)

1. Aggiungi questo repository come custom repository in HACS.
2. Installa "HA Thermo".
3. Riavvia Home Assistant.

### Manuale

1. Copia `custom_components/ha_thermo` in `<config>/custom_components/`.
2. Riavvia Home Assistant.

## Configurazione

1. **Impostazioni** → **Dispositivi e servizi** → **Aggiungi integrazione** → **HA Thermo**.
2. Configura i termostati dalle **Opzioni** dell'integrazione:
   - Aggiungi termostati con nome, entità `climate`, sensore temperatura opzionale, min/max, default.
   - Modifica temperature predefinite dei profili.
   - Configura hold manuale, intervallo di riasserzione, scansione.

## Card Lovelace

### Controlli (`ha-thermo-card`)

Card per un singolo termostato: grafico profilo di oggi, temperatura, automatico/manuale, accensione climate e settimana (matita in intestazione).

```yaml
type: custom:ha-thermo-card
title: Studio
climate_entity: climate.studio
show_graph: true
show_slider: true
show_weekly: true
show_status: true
```

| Opzione | Default | Descrizione |
| --- | --- | --- |
| `title` | `Termostato` | Titolo della card. |
| `climate_entity` | — | Entità `climate` del termostato. |
| `show_graph` | `true` | Mini grafico **storico 24h** (stile History HA). |
| `show_slider` | `true` | Slider e ± in modalità **Manuale** (in automatico solo lettura). |
| `show_weekly` | `true` | Abilita icona matita per pianificazione Lun–Dom. |
| `show_status` | `true` | Mostra profilo attivo. |
| `room_compensation_enabled` | `false` | Attiva compensazione temperatura stanza (salvata nell’integrazione). |
| `room_sensors` | `[]` | Sensori `sensor.*` per la media stanza (0..N). |
| `room_compensation_max` | `2` | Correzione massima in °C (simmetrica). |
| `room_compensation_window` | `20` | Finestra media mobile in minuti. |
| `room_compensation_interval` | `5` | Intervallo minimo tra aggiornamenti setpoint in minuti. |

Profili condivisi (curve 24h): **Impostazioni → Dispositivi e servizi → HA Thermo → Configura → Profili condivisi**.

### Compensazione temperatura stanza

Per i termostati fisici in sala corridoio (es. Tuya) che comandano caldaia o raffrescamento confrontando **il proprio** sensore con il setpoint, la temperatura nella stanza che interessa può discostarsi molto. L’offset di calibrazione Tuya spesso non è esposto in Home Assistant: HA Thermo corregge il setpoint inviato al `climate` che **comanda**, non la stanza remota.

**Formula** (valida anche in raffrescamento):

```text
setpoint_fisico = obiettivo + (T_attuale_climate − media_sensori_stanza)
```

- **Obiettivo**: profilo orario in **Automatico**, valore slider in **Manuale**.
- **Sensori stanza**: lista configurabile nell’editor della card; media dei valori validi (`unavailable` / `unknown` ignorati). Se nessun sensore valido → nessuna correzione (solo obiettivo).
- **Anti-oscillazione**: correzione limitata (default ±2 °C), delta su **media mobile** (default 20 min), aggiornamento al massimo ogni 5 min se il setpoint arrotondato cambia; rispetto di `min_temp` / `max_temp` e `target_temp_step` (o 0,5 °C).
- **Persistenza**: i parametri (incluso **attivo/disattivo**) sono salvati per termostato nello storage dell’integrazione quando modifichi la sezione *Compensazione* nell’editor Lovelace. La configurazione effettiva è sempre quella del **backend**; il YAML della card è allineato ma non può riattivare da solo la compensazione se l’hai disattivata in editor.
- **Sensori stanza**: nell’editor usa il **selettore entità** (sensori temperatura), non testo libero.
- **Modalità Manuale + compensazione**: lo slider è l’obiettivo stanza; un cambio sul pannello fisico aggiorna l’obiettivo (`obiettivo = setpoint_fisico − correzione` corrente), senza uscire dal Manuale.
- **Automatico**: un setpoint esterno passa ancora a **Manuale**; le scritture generate da HA Thermo non contano come override.
- **Disattivare**: nell’editor card, deseleziona *Attiva compensazione* (oppure svuota i sensori).

**Esempi**

| Stagione | T climate | Media stanza | Obiettivo | Correzione (max 2) | Inviato |
| --- | --- | --- | --- | --- | --- |
| Inverno (stanza fredda) | 21 °C | 18 °C | 20 °C | +2 °C | 22 °C |
| Estate (stanza calda) | 24 °C | 28 °C | 26 °C | −2 °C | 24 °C |

### Grafico (`ha-thermo-graph-card`)

Storico dal **recorder** HA: setpoint del termostato (attributi climate) e temperatura ambiente (`current_temperature` o sensori dedicati). Opzionale sovrapposizione del profilo assegnato a oggi.

```yaml
type: custom:ha-thermo-graph-card
title: Studio
climate_entity: climate.studio
time_range: 48h
room_sensors:
  - sensor.temperatura_sala
height: 200
show_current: true
show_target: true
show_profile_overlay: true
color_current: var(--primary-color)
color_target: "#ff9800"
color_profile: "#4caf50"
```

| Opzione | Default | Descrizione |
| --- | --- | --- |
| `title` | `Grafico` | Titolo della card. |
| `climate_entity` | — | Entità `climate` del termostato. |
| `room_sensors` | `[]` | Sensori `sensor.*` (ambiente); se vuoto usa `current_temperature` del climate o il sensore configurato nel termostato. |
| `time_range` | `48h` | `6h`, `12h`, `24h`, `48h`, `7d` (oppure `hours_to_show` 1–168). |
| `height` | `200` | Altezza grafico in px. |
| `min_temp` / `max_temp` | auto | Limiti Y (vuoto = auto con margine). |
| `show_current` | `true` | Temperatura ambiente (linea). |
| `show_target` | `true` | Setpoint storico (linea a gradino). |
| `show_profile_overlay` | `false` | Curva profilo di oggi (tratteggio). |
| `color_*` | tema | Colori ambiente, setpoint, profilo. |

## Logica di controllo

Per ogni termostato fisico collegato:

1. **Off** (card o pannello) → `hvac_mode: off`, nessuna scrittura temperatura finché è spento.
2. **Manuale** → obiettivo da slider/card; con compensazione attiva viene inviato il setpoint corretto al `climate`.
3. **Automatico** → obiettivo dalla pianificazione settimanale (profilo del giorno/ora); con compensazione attiva stessa correzione sul setpoint fisico.
4. **Bypass attivo** → temperatura assoluta, offset sul target di profilo o freeze (ha priorità sul profilo).
5. **Setpoint esterno in Automatico** → passa a **Manuale** conservando il valore (salvo eco delle proprie scritture).

## Servizi

Tutti i servizi accettano `thermostats` come lista di entità `climate.*` (collegate automaticamente al primo uso). Se omesso, si applicano a tutti i termostati. Il campo `zones` resta accettato come alias deprecato per le automazioni esistenti.

### Imposta profilo

```yaml
action: ha_thermo.set_profile
data:
  profile: comfort
  thermostats: [climate.studio]
  duration: 120
```

Usa `profile: __auto__` per tornare a seguire il profilo attivo. `duration` è in minuti oppure `HH:MM`.

### Bypass

```yaml
action: ha_thermo.start_bypass
data:
  thermostats: [climate.studio]
  temperature: 22.5
  duration: 60
```

```yaml
action: ha_thermo.start_bypass
data:
  thermostats: [climate.soggiorno]
  offset: -1.5
  until: "2026-11-02T22:00:00+01:00"
```

Senza `temperature` e `offset` il bypass congela il target corrente. Usa `source` per etichettare l'origine.

```yaml
action: ha_thermo.stop_bypass
data:
  thermostats: [climate.studio]
```

### Temperatura temporanea

```yaml
action: ha_thermo.set_temperature
data:
  thermostats: [climate.studio]
  temperature: 21.5
  duration: 45
```

### Abilita controllo

```yaml
action: ha_thermo.enable
data:
  enabled: false
  thermostats: [climate.studio]
```

### Gestione profili

- `ha_thermo.create_profile` / `ha_thermo.update_profile` con `profile` (oggetto completo).
- `ha_thermo.delete_profile` con `profile_id`.
- `ha_thermo.clone_profile` con `source_id`, `name` e `thermostats` opzionale.
- `ha_thermo.reload`.

## Automazioni esempio

### Fuori casa (override temperatura illimitato)

```yaml
alias: Fuori casa - temperature ridotte
trigger:
  - platform: state
    entity_id: person.marco
    to: not_home
condition:
  - condition: state
    entity_id: person.anna
    state: not_home
action:
  - action: ha_thermo.set_temperature
    data:
      thermostats: [climate.studio, climate.soggiorno]
      temperature: 17
```

### Ritorno a casa (ripristina profilo)

```yaml
alias: Ritorno a casa - ripristina
trigger:
  - platform: state
    entity_id: person.marco
    from: not_home
action:
  - action: ha_thermo.set_profile
    data:
      profile: comfort
      thermostats: [climate.studio, climate.soggiorno]
```

### Disattivazione completa (l'integrazione non scrive)

```yaml
alias: Vacanze - disattiva controllo
trigger:
  - platform: time
    at: "08:00:00"
action:
  - action: ha_thermo.enable
    data:
      enabled: false
      thermostats: [climate.studio]
```

```yaml
alias: Ritorno vacanze - riattiva
trigger:
  - platform: time
    at: "18:00:00"
action:
  - action: ha_thermo.enable
    data:
      enabled: true
      thermostats: [climate.studio]
  # L'integrazione reimposta automaticamente il profilo attivo
```

## Entità create

Per ogni termostato registrato:

| Entità | Descrizione |
| --- | --- |
| `sensor.<nome>_temperatura_attuale` | Temperatura ambiente dal sensore dedicato o dal termostato. |
| `sensor.<nome>_temperatura_target` | Target effettivo. |
| `sensor.<nome>_prossimo_cambio` | Prossimo cambio previsto (ogni ora). |
| `sensor.<nome>_bypass_rimanente` | Secondi rimanenti del bypass. |
| `binary_sensor.<nome>_bypass_attivo` | Bypass in corso. |
| `binary_sensor.<nome>_override_manuale` | Override manuale in corso. |
| `select.<nome>_profilo` | Profilo fissato o `Auto`. |
| `switch.<nome>_controllo_automatico` | Abilita il controllo del termostato. |

## Import/Export profili

Dalle impostazioni della card termostato (matita) → Gestione profili:

- **Esporta**: scarica un file JSON con tutti i profili.
- **Importa**: carica un file JSON o incolla il contenuto testuale.

Formato JSON compatto:

```json
{
  "profiles": [
    {"id":"comfort","name":"Comfort","icon":"mdi:home-thermometer","hvac_mode":"heat","targets":{"studio":20},"curves":{"studio":{"mon":[20,20,20,20,20,20,20,20,20,20,20,20,20,20,20,20,20,20,20,20,20,20,20,20]}},"days":{"studio":["mon","tue","wed","thu","fri","sat","sun"]}}
  ]
}
```

## Struttura

```text
custom_components/ha_thermo/
├── __init__.py          setup, card statiche, servizi, websocket
├── config_flow.py       configurazione e opzioni
├── coordinator.py       scansione periodica
├── manager.py           risoluzione target e stato persistente
├── models.py            Profile, Bypass (registro termostati interno)
├── bypass.py            helper per bypass temporanei
├── storage.py           Store versionato
├── entity.py            base entity
├── sensor.py / binary_sensor.py / select.py / switch.py
├── services.py          servizi HA
├── websocket_api.py     API per le card
├── const.py             costanti
├── strings.json         traduzioni
└── www/
    ├── ha-thermo-card.js
    ├── ha-thermo-graph-card.js
    └── ha-thermo-common.js
```

## Sviluppo

```bash
python -m compileall custom_components/ha_thermo
ruff check custom_components
node --check custom_components/ha_thermo/www/*.js
python -m pytest -q
```

## Licenza

MIT
