# Changelog

## 0.4.16

- **Fix editor Lovelace (HA 202.6.12)**: niente figli nel costruttore dell'editor (`connectedCallback` aggancia `_root` anche se `setConfig` arriva prima della connessione); l'editor visuale non cade più nel YAML con `setConfig is not a function`.
- **Picker sensori temperatura**: `ha-selector` con filtro `sensor` + `device_class: temperature` (fallback `ha-entities-picker`); preload tramite `loadCardHelpers` senza attendere `updateComplete` su editor staccati; fix `value-changed` che non azzera più la selezione sul backend.
- **Fix compensazione dall'editor**: sincronizzazione backend prima di `config-changed` su flag e sensori; migrazione `room_sensors` testuali da card 0.4.14.
- **Sensori target**: attributi `room_compensation_enabled` / `compensation` sul sensore temperatura target della zona per verifica in Developer Tools.
- **E2E**: `scripts/ha-e2e/e2e_ui_storage.mjs`, `e2e_picker_ui.mjs`; login flow per istanze già onboardate; ~18 sensori demo in `configuration.yaml`.

## 0.4.15

- **Fix compensazione non disattivabile**: l'editor non usa più `integrazione OR YAML` per `enabled`; la fonte di verità è il backend. Disattivando dall'editor si salva `enabled: false`, si aggiorna il YAML e si riscrivono subito l'obiettivo puro sul climate (stato compensazione azzerato).
- **Fix flicker card**: pannello compensazione visibile in modo stabile quando `room_compensation.enabled` è true (altezza minima, valori `--` finché non arrivano dati); aggiornamento incrementale del pannello su `state_changed` senza dipendere da snapshot intermittenti.
- **Editor sensori**: selettore entità `ha-entities-picker` (domain `sensor`, `device_class` temperatura) al posto della textarea; caricamento lazy del componente frontend HA.

## 0.4.14

- **Compensazione temperatura stanza** (opzionale, default disattiva): il setpoint inviato al `climate` fisico che comanda la caldaia/condizionatore è `obiettivo + (T_sensore_dispositivo − media_sensori_stanza)`, con media mobile, limite ±2 °C (configurabile), arrotondamento al passo del climate e nessuna riscrittura se il valore arrotondato non cambia.
- **Editor card**: attivazione, elenco sensori, correzione massima, finestra media e intervallo aggiornamento; salvataggio in storage integrazione (schema 4) via WebSocket `thermostat/compensation/set` (il YAML della card resta allineato per portabilità).
- **Card**: con compensazione attiva mostra obiettivo stanza, media stanza, correzione e setpoint inviato; **Impostata** resta la temperatura sul climate fisico.
- **Modalità**: in **Manuale** lo slider imposta l’obiettivo stanza; modifica esterna sul dispositivo aggiorna l’obiettivo (correzione invariata). In **Automatico** un setpoint esterno passa ancora a Manuale; le scritture di HA Thermo non attivano l’override.
- Test: `tests/test_room_compensation.py`, `tests/test_room_compensation_manager.py`.

## 0.4.13

- Rimosso `manual_hold` e override temporaneo: in **Automatico**, un setpoint esterno passa subito a **Manuale** (valore conservato); si torna Automatico solo da utente/card.
- Ignorati gli `state_changed` dovuti ai propri `set_temperature` (context `parent_id` + ultimo valore inviato).

## 0.4.12

- **Modello semplificato**: **Automatico** = profilo del giorno/ora dalla pianificazione settimanale (editor Lovelace); **Manuale** = solo setpoint fisico (`set_temperature`), senza profilo; **Off** invariato (v0.4.11).
- Rimossi pin profilo, menu profilo sulla card, entità `select` profilo e WebSocket `set_profile` (sostituito da `thermostat/mode`). Migrazione storage schema 3: pin legacy → modalità Manuale.
- Card: grafico, temperature, slider solo in Manuale, Automatico/Manuale, On/Off.
- Servizio `ha_thermo.set_profile` accetta solo `__auto__` (torna Automatico); gli altri id profilo restituiscono errore.
- Test: `tests/test_control_mode.py`.

## 0.4.11

- **On/Off**: comando sul `climate` fisico (`set_hvac_mode: off` / ripristino modalità salvata) e sospensione controllo automatico (`disabled_zones` + `paused_hvac_modes` in storage). Il tick non riscrive più modalità/temperatura quando il termostato è spento. WebSocket `thermostat/power`.
- **Temperature card**: attuale (sensore stanza o `current_temperature` del climate) e impostata (`temperature` del climate) sempre visibili; slider in Manuale invia `set_temperature` al fisico. Listener `state_changed` su climate e sensore stanza.
- **Sync esterna**: modifiche al setpoint dal fisico o da HA creano override temporaneo per `manual_hold` minuti in Automatico; in Manuale (profilo pin) l’override resta finché non si cambia di nuovo.
- **Entità `climate.*` dell’integrazione**: specchio del termostato collegato (`climate_entity` in attributi).
- Rimosso il bundle `ha-thermo-profile-editor.js`.

## 0.4.10

- **Fix selezione profilo**: `async_set_profile` salva subito lo storage (`async_persist_now`), aggiorna il coordinator e l’entità `select`; `_notify` non era un no-op. Il pin manuale resta dopo refresh/riavvio.
- **Card**: rimosso l’editor a barre 24h duplicato (`ha-thermo-profile-editor`); un solo menu **Profilo** che applica al cambio (niente Salva). Bundle `?v=0.4.10`.
- **Test**: regressione pin/storage/tick in `tests/test_set_profile.py`.

## 0.4.9

- **Card**: editor **curva 24h** sulla vista card (`show_profile_chart`); `manage-profiles=false` (niente crea/elimina, solo modifica orari e salva).
- **Editor card**: griglia settimana usa il termostato scelto nel dropdown del form, con collegamento automatico `thermostat/ensure` se manca l’associazione; ricarico integrazione al cambio termostato.
- Bundle card `?v=0.4.9`.

## 0.4.8

- **Editor card**: la pianificazione settimanale (lun–dom) è nell’**integrazione**, non nel YAML della card. Salvataggio immediato via WebSocket con collegamento automatico del termostato `climate.*`; dopo ogni giorno modificato viene emesso `config-changed` così il pulsante **Salva** dell’editor Lovelace si abilita; feedback visivo in editor.
- **Editor card**: rimossa gestione curve profili (resta in Impostazioni integrazione → Profili).
- **Card**: menu a tendina **Profilo** (Automatico + profili) per il termostato selezionato; opzione editor `show_profile_picker`. Editor **curva 24h** sulla card (`show_profile_chart`, senza crea/elimina profili). Entità `select.<termostato>_profile` (es. `select.heatpump_profile`) per automazioni.
- **Fix integrazione**: `entry.runtime_data` impostato prima del caricamento piattaforme (select/sensor funzionanti su HA recenti).
- Bundle card `?v=0.4.8`.

## 0.4.7

- **Fix profili (opzioni integrazione)**: i form «Nuovo profilo» / «Duplica» / «Rinomina» usavano step id (`profile_name_new`, ecc.) senza handler `async_step_*` corrispondenti: l’invio del nome falliva. Aggiunti i delegati; accettato anche il valore legacy `__new__` nel selettore.
- **WebSocket**: handler `profile/create`, `update`, `clone` e `profiles/import` corretti (async); `clone` valida il profilo.
- **Test**: regressione options flow (nuovo, duplica, rinomina) con `pytest-homeassistant-custom-component`.

## 0.4.6

- **Servizi**: campo **`thermostats`** (selector entità `climate`, multiplo) al posto di `zones` in `services.yaml`, schemi Python, WebSocket card e traduzioni **Termostati/Thermostats**. `zones` resta accettato come alias deprecato con warning in log.
- **Documentazione**: README e testi utente aggiornati (termostato al posto di zona dove visibile). Bundle card `?v=0.4.6`.

## 0.4.5

- **Termostato fisico (non più «zona»)**: nell’editor Lovelace delle card il menu **Termostato** elenca tutte le entità `climate` di Home Assistant (non più le zone interne vuote). La card salva `climate_entity` e collega automaticamente il termostato all’integrazione al primo uso (`thermostat/ensure`).
- **Migrazione**: le card con `zone` (id interno o già `climate.*`) vengono convertite al termostato fisico associato; profili settimanali, auto/manuale, on/off e setpoint restano legati al termostato scelto.
- **Backend**: WebSocket `zone/weekly/set` accetta `climate_entity`; `set_profile` / `set_temperature` risolvono e registrano termostati `climate.*` on demand.

## 0.4.4

- **CI**: fix hassfest (chiave traduzione `new_profile` al posto di `__new__`); ruff pulito (import, websocket Profile, lint varie). Workflow Validate verde.

## 0.4.3

- **Assi adattivi (fix)**: scelta del **passo temporale più fine** che entra in larghezza (15m–24h); più tick X su card larghe; asse Y con passi 0,5/1/2/5 °C in base all’altezza plot; test `scripts/verify_chart_ticks.mjs`.

## 0.4.2

- **Fix altezza infinita**: grafici con altezza fissa/configurabile (`chart_height` 180 / 260 px); `ResizeObserver` solo sulla larghezza; niente loop SVG→contenitore; flex `min-height:0` in vista sezioni.

## 0.4.1

- **Opzioni integrazione – Profili**: menu iniziale tradotto; elenco a **tendina** con riepilogo curva; sottomenu Modifica orari / Duplica / Rinomina / Elimina; ore in **4 sezioni** (`data_entry_flow.section`: Notte, Mattina, Pomeriggio, Sera); messaggio di successo al ritorno elenco; editor card invariato.

## 0.4.0

- **Profili duplicati**: migrazione/avvio unisce profili con curva 24h identica e copie migrazione `Eco (Gio)` / `eco_gio` nel profilo base (`eco`); ripunta `weekly_profiles` e rimuove le copie (schema storage **3**).
- **Editor profili**: sezione **Profili** nell’editor Lovelace delle card (grafico a barre 00–23, drag 0.5°, selezione ore, salva via WebSocket `profile/*`); menu opzioni integrazione senza elenco radio `profile_action`.
- **Cache card**: bundle `ha-thermo-profile-editor.js` e `?v=0.4.0` su tutti gli import.

## 0.3.12

- **Grafici responsive**: SVG ridisegnato alla **larghezza/altezza reale** del contenitore (`ResizeObserver`), senza `preserveAspectRatio: none`; tick **X** adattivi (1–12 h, ~80px etichetta) e **Y** (1° o 0.5°); margini per evitare tagli su °C e date; `getGridOptions` / `getLayoutOptions` per la vista sezioni.

## 0.3.11

- **Card controllo**: rimossa l’icona **ingranaggio** (`mdi:cog`) e l’apertura **more-info** dal climate in intestazione (la card grafico non aveva l’icona).

## 0.3.10

- **Grafici recorder (fix)**: storico sul **climate fisico** della zona (`zone.climate_entity`); merge degli attributi parziali (come History HA) così i cambi solo su `current_temperature` / `temperature` generano scalini; `significant_changes_only: false`; intestazione card con valori live dal dispositivo (non profilo integrazione). Fix backend `current_temperature` su attributo climate.
- **Legenda**: solo nome serie e colore (niente valori numerici né checkbox; niente toggle).
- **Configurazione**: tutto nell’**editor Lovelace** (zona/climate, serie grafico, sensori, intervallo, colori, **settimana Lun–Dom** con salvataggio `zone/weekly/set`); nessuna matita custom in card.

## 0.3.9

- **Grafici allineati allo storico HA**: mini grafico card controllo e **HA Thermo Grafico** usano il **recorder** (`history_during_period` con attributi completi, `significant_changes_only: false`), non più la curva profilo 0–23h.
- **Linee a gradino** (attuale blu, destinataria gialla), senza punti; asse X temporale (tick 6h, etichette data a mezzanotte); griglia Y ogni **1 °C** con margine ±1°; legenda con valore corrente e toggle serie; tooltip al passaggio.
- **Predefiniti**: **48h** grafico card, **24h** mini; overlay profilo **spento** di default (tratteggio opzionale). Selezione sensori ambiente invariata.

## 0.3.8

- **Card controllo – layout**: prima temperatura (slider solo in **Manuale**; in **Automatico** ambiente e setpoint in sola lettura), sotto **Automatico / Manuale** e pulsante **On/Off** sul climate (`turn_on` / `turn_off` o `hvac_mode`).
- **Settimana**: griglia giorni nascosta di default; si apre dall’icona **matita** (`mdi:pencil`) in intestazione; etichetta ridotta a «Settimana» (niente hint impostazioni).
- **Icone** intestazione: matita (pianificazione) e ingranaggio (more-info climate).

## 0.3.7

- **Card grafico**: storico reale dal **recorder** di Home Assistant (`history/history_during_period` con attributi), non più parsing errato di `state` sul climate (modalità HVAC → serie vuota) né risposta history indicizzata con `[0]`.
- **Setpoint a gradino** da attributi `temperature` / `target_temp_low`–`high`; **ambiente** da `current_temperature` o da **sensori `sensor.*` configurabili** (uno o più, virgola nell’editor).
- **Profilo di oggi** opzionale in tratteggio; asse Y con padding automatico; intervalli **6h / 12h / 24h / 48h / 7d**; tooltip; aggiornamento live su `state_changed` e eventi integrazione.
- **Editor visuale**: termostato/zona, sensori ambiente, intervallo, colori, overlay profilo.

## 0.3.6

- **Card controllo semplificata**: rimossi pulsanti *Bypass 60 min* e *Disattiva controllo* (servizi, entità `switch`/`binary_sensor` bypass e `ha_thermo.start_bypass` restano disponibili per automazioni).
- **Slider temperatura**: usa `set_temperature` invece del bypass temporaneo.
- **Profili globali**: gestione (crea/modifica/duplica/elimina, griglia oraria 00–23) spostata nel **flusso opzioni** dell'integrazione (Impostazioni → Dispositivi e servizi → HA Thermo → Configura → Profili condivisi). Aggiornamenti live su tutte le card.
- **Card**: restano collegamento termostato, auto/manuale, controllo temperatura e selezione profilo per giorno della settimana.

## 0.3.5

- **Profili = sola curva 24h condivisa** (`hourly[0..23]`): niente più curve per zona/giorno dentro il profilo.
- **Pianificazione per termostato**: ogni giorno (Lun–Dom) sceglie quale profilo condiviso usare (`weekly_profiles`), API `ha_thermo/zone/weekly/set`.
- **Editor profili** nella card: griglia oraria 00–23, crea/modifica/duplica/elimina; sincronizzazione live via `ha_thermo_profiles_changed` / `ha_thermo_zone_schedule_changed`.
- **Migrazione storage schema 2**: profili legacy → orari (Lun rappresentativo; se i giorni differivano si creano profili aggiuntivi `Nome (Gio)` ecc.); assegnazioni 0.3.4 → tutti i giorni; 0.3.3 `weekly_schedules` → mappa settimanale.
- **Eliminazione profilo**: giorni/zone che lo usavano → **Comfort** (invariato).

## 0.3.4

- **Rimossa** la pianificazione “un profilo per giorno per termostato” introdotta in 0.3.3 (`weekly_schedules`, API `weekly/set` e relativa UI).
- **Gestione profili condivisi** dalla card: crea, modifica, duplica ed elimina profili globali (storage integrazione); aggiornamenti visibili subito su tutte le card tramite evento `ha_thermo_profiles_changed` e `get_config`.
- **Modalità automatica / manuale**: in automatico il profilo scelto viene **assegnato** (`profile/assign`); in manuale si **blocca** l’override (`set_profile`).
- **Eliminazione profili**: i profili predefiniti (Comfort, Eco, …) non sono eliminabili; per i profili custom i termostati che li usavano passano al profilo di fallback (di default Comfort).

## 0.3.3

- **Fix critico Lovelace**: corretti i percorsi dei bundle in `CARD_FILES` (erano `www/...` rispetto alla cartella `www`, quindi i file non venivano serviti su `/ha_thermo/…` e le risorse andavano in 404).
- **Registrazione frontend (HA 2026.x)**: nuovo modulo `frontend.py` con `async_register_static_paths` / fallback legacy, attesa caricamento risorse Lovelace, aggiornamento cache-bust `?v=` e fallback YAML tramite `add_extra_js_url`.
- **Card picker**: aggiunta registrazione `window.customCards` per `ha-thermo-card` e `ha-thermo-graph-card` (nome, descrizione, anteprima, editor).
- **Card controllo**: pianificazione settimanale per giorno (modalità automatica), distinzione manuale/automatico, fix slider ±0.5°C.
- **Backend**: API WebSocket `ha_thermo/weekly/set` e persistenza `weekly_schedules`.

## 0.3.0

Riscrittura completa per semplificare l'integrazione.

- **Profili condivisi**: un unico repository di profili accessibile da tutte le card termostato.
- **Import/Export profili**: scarica e carica i profili come file JSON compatto.
- **Card termostato semplificata**: mostra temperatura attuale, target, slider manuale, selezione profilo, bypass e enable.
- **Card grafico con storico HA**: usa le API `recorder/history` di Home Assistant per mostrare lo storico di temperatura attuale e target (configurabile: ore, min/max).
- **Niente pianificazione settimanale complessa**: ogni card gestisce il proprio termostato in modo indipendente.
- **Bypass temporanei**: durata fissa o custom, con temperatura assoluta o offset.
- **Override manuale**: rileva i cambi dal termostato e applica un hold temporaneo.
- **Automazioni**: usa `ha_thermo.set_temperature` per override illimitati, oppure `ha_thermo.enable` per disattivare/riattivare il controllo.
- **Rimossa manager card**: configurazione zone dalle opzioni dell'integrazione, gestione profili dalla card singola.

## 0.2.9

Fix: i campi di testo non perdono più il focus ad ogni lettera; corretti i campi attivatore (giorni/zone/priorità/orari).

## 0.2.8

Grafico con scala adattiva e forecast 24h.

## 0.2.7

Fix: clona profilo usa source_id/name.

## 0.2.6

Fix: pulsanti Crea/Modifica profilo funzionanti.
