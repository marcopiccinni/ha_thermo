"""Core manager for HA Thermo - Simplified version."""

from __future__ import annotations

import logging
import uuid
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import STATE_UNAVAILABLE, STATE_UNKNOWN
from homeassistant.core import Context, HomeAssistant, callback
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.event import async_track_state_change_event
from homeassistant.helpers.storage import Store
from homeassistant.util import dt as dt_util

from .bypass import (
    active_bypass,
    remaining_seconds,
    resolve_end,
)
from .const import (
    ATTR_BYPASS,
    ATTR_PROFILE_ID,
    ATTR_PROFILE_NAME,
    ATTR_SOURCE,
    ATTR_TARGET,
    ATTR_ZONE_ID,
    ATTR_ZONES,
    CONF_ZONES,
    CONTROL_MODE_AUTO,
    CONTROL_MODE_MANUAL,
    DAYS,
    DEFAULT_PROFILE_IDS,
    DEFAULT_REASSERT_INTERVAL,
    DEFAULT_SCAN_INTERVAL,
    DOMAIN,
    EVENT_BYPASS_ENDED,
    EVENT_BYPASS_STARTED,
    EVENT_MANUAL_OVERRIDE,
    EVENT_PROFILE_CHANGED,
    EVENT_PROFILES_CHANGED,
    EVENT_TARGET_CHANGED,
    EVENT_ZONE_SCHEDULE_CHANGED,
    PROFILE_AUTO,
    STORAGE_KEY,
    STORAGE_VERSION,
    VERSION,
    entity_unique_id,
)
from .models import Bypass, Profile, RoomCompensationConfig, Zone, slugify
from .profile_dedup import apply_profile_merge
from .profile_migration import migrate_profiles_list
from .room_compensation import (
    CompensatedSetpoint,
    average_room_temperature,
    compute_compensated_setpoint,
    moving_average_delta,
    parse_sensor_temperature,
    raw_compensation_delta,
    room_objective_from_external_physical,
    setpoint_unchanged,
)

_LOGGER = logging.getLogger(__name__)

if TYPE_CHECKING:
    from .coordinator import ThermoCoordinator


class ThermoManager:
    """Main manager for HA Thermo integration."""

    def __init__(self, hass: HomeAssistant, entry: ConfigEntry) -> None:
        self.hass = hass
        self.entry = entry
        self.enabled = True
        self.settings: dict[str, Any] = {}
        self.zones: dict[str, Zone] = {}
        self.profiles: dict[str, Profile] = {}
        self.bypasses: dict[str, Bypass] = {}
        self.active_profiles: dict[str, str] = {}
        self.weekly_profiles: dict[str, dict[str, str]] = {}
        self.control_modes: dict[str, str] = {}
        self.disabled_zones: set[str] = set()
        self.effective_targets: dict[str, float | None] = {}
        self._desired: dict[str, float] = {}
        self._last_apply: dict[str, datetime] = {}
        self._ignore_until: dict[str, datetime] = {}
        self._applied_mode: dict[str, str] = {}
        self._store = Store(hass, STORAGE_VERSION, f"{STORAGE_KEY}.{entry.entry_id}")
        self._entry_id = entry.entry_id
        self._last_profile_merge: dict[str, str] = {}
        self.coordinator: ThermoCoordinator | None = None
        self._paused_hvac: dict[str, str] = {}
        self._unsub_trackers: list[Any] = []
        self._last_sent_setpoint: dict[str, float] = {}
        self._service_context_id = f"{DOMAIN}.{entry.entry_id}"
        self.room_compensation: dict[str, RoomCompensationConfig] = {}
        self._room_objectives: dict[str, float] = {}
        self._comp_delta_samples: dict[str, list[tuple[float, float]]] = {}
        self._last_comp_apply: dict[str, datetime] = {}
        self._comp_state: dict[str, dict[str, Any]] = {}

    async def async_setup(self) -> None:
        """Initialize the manager."""
        raw = await self._store.async_load() or {}
        self._restore(raw)
        self._sync_zones()
        self._migrate_storage_schema(raw)
        self._last_profile_merge = apply_profile_merge(
            self.profiles,
            self.weekly_profiles,
            self.active_profiles,
        )
        self._save()
        self._refresh_state_listeners()

    def _restore(self, raw: dict[str, Any]) -> None:
        """Restore state from storage."""
        self.enabled = bool(raw.get("enabled", True))
        self.disabled_zones = {str(z) for z in raw.get("disabled_zones") or []}
        self.settings = {
            "reassert_interval": raw.get("reassert_interval", DEFAULT_REASSERT_INTERVAL),
            "scan_interval": raw.get("scan_interval", DEFAULT_SCAN_INTERVAL),
        }

        if int(raw.get("schema_version", 1)) >= 2:
            profiles: dict[str, Profile] = {}
            for item in raw.get("profiles") or []:
                if not isinstance(item, dict):
                    continue
                try:
                    profile = Profile.from_dict(item)
                    profiles[profile.id] = profile
                except (TypeError, ValueError):
                    _LOGGER.warning("Ignoring invalid profile: %s", item)
            self.profiles = profiles or self._create_defaults()
        else:
            self.profiles = migrate_profiles_list(raw.get("profiles") or []) or self._create_defaults()

        self.weekly_profiles = {}
        for zone_id, schedule in (raw.get("weekly_profiles") or {}).items():
            if not isinstance(schedule, dict):
                continue
            normalized: dict[str, str] = {}
            for day, profile_id in schedule.items():
                day_key = str(day)
                if day_key not in DAYS:
                    continue
                pid = str(profile_id)
                if pid in self.profiles:
                    normalized[day_key] = pid
            if normalized:
                self.weekly_profiles[str(zone_id)] = normalized

        self.active_profiles = {
            str(zone): str(profile)
            for zone, profile in (raw.get("active_profiles") or {}).items()
        }
        self.control_modes = {}
        for zone_id, mode in (raw.get("control_modes") or {}).items():
            mode_key = str(mode)
            if mode_key in (CONTROL_MODE_AUTO, CONTROL_MODE_MANUAL):
                self.control_modes[str(zone_id)] = mode_key
        for zone_id in (raw.get("pinned_profiles") or {}):
            self.control_modes.setdefault(str(zone_id), CONTROL_MODE_MANUAL)
        self._paused_hvac = {
            str(zone_id): str(mode)
            for zone_id, mode in (raw.get("paused_hvac_modes") or {}).items()
            if mode
        }
        bypasses: dict[str, Bypass] = {}
        for item in raw.get("bypasses") or []:
            if not isinstance(item, dict):
                continue
            try:
                bypass = Bypass.from_dict(item)
                bypasses[bypass.id] = bypass
            except (TypeError, ValueError):
                _LOGGER.warning("Ignoring invalid bypass: %s", item)
        self.bypasses = bypasses

        zones: dict[str, Zone] = {}
        for item in (raw.get("zones") or []):
            if not isinstance(item, dict):
                continue
            try:
                zone = Zone.from_dict(item)
                zones[zone.id] = zone
            except (TypeError, ValueError):
                _LOGGER.warning("Ignoring invalid zone: %s", item)
        self.zones = zones

        self.room_compensation = {}
        for zone_id, item in (raw.get("room_compensation") or {}).items():
            if str(zone_id) in self.zones and isinstance(item, dict):
                self.room_compensation[str(zone_id)] = RoomCompensationConfig.from_dict(
                    item
                )
        for zone_id in self.zones:
            self.room_compensation.setdefault(zone_id, RoomCompensationConfig())

        self._room_objectives = {
            str(zone_id): round(float(temp), 2)
            for zone_id, temp in (raw.get("room_objectives") or {}).items()
            if str(zone_id) in self.zones
        }

    def _create_defaults(self) -> dict[str, Profile]:
        """Create default profiles."""
        profiles = {}
        defaults = {
            "comfort": ("Comfort", 20.0, "mdi:home-thermometer"),
            "eco": ("Eco", 19.0, "mdi:leaf"),
            "night": ("Notte", 18.0, "mdi:weather-night"),
            "away": ("Fuori casa", 17.0, "mdi:home-export"),
            "summer": ("Estate", 26.0, "mdi:sun-thermometer"),
        }
        for pid, (name, temp, icon) in defaults.items():
            profiles[pid] = Profile(
                id=pid,
                name=name,
                icon=icon,
                hvac_mode="heat",
                hourly=[float(temp)] * 24,
            )
        return profiles

    def _sync_zones(self) -> None:
        """Sync zones with config entry options."""
        options = dict(self.entry.options)
        zone_configs = options.get(CONF_ZONES, [])
        current: dict[str, Zone] = {}
        for cfg in zone_configs:
            zone = Zone.from_dict(cfg)
            current[zone.id] = zone
        for zone_id in list(self.zones):
            if zone_id not in current:
                self.zones.pop(zone_id, None)
                self.active_profiles.pop(zone_id, None)
                self.weekly_profiles.pop(zone_id, None)
                self.control_modes.pop(zone_id, None)
                self.disabled_zones.discard(zone_id)
                self._paused_hvac.pop(zone_id, None)
                self.room_compensation.pop(zone_id, None)
                self._room_objectives.pop(zone_id, None)
                self._comp_delta_samples.pop(zone_id, None)
                self._comp_state.pop(zone_id, None)
        for zone_id, zone in current.items():
            if zone_id not in self.zones:
                self.zones[zone_id] = zone
                self._ensure_weekly_schedule(zone_id)
                self.control_modes.setdefault(zone_id, CONTROL_MODE_AUTO)
        for zone_id in self.zones:
            self.control_modes.setdefault(zone_id, CONTROL_MODE_AUTO)
            self.room_compensation.setdefault(zone_id, RoomCompensationConfig())
        self.zones = current

    def _storage_payload(self) -> dict[str, Any]:
        """Build the integration storage document."""
        return {
            "schema_version": 4,
            "enabled": self.enabled,
            "disabled_zones": sorted(self.disabled_zones),
            "reassert_interval": self.settings["reassert_interval"],
            "scan_interval": self.settings["scan_interval"],
            "profiles": [p.to_dict() for p in self.profiles.values()],
            "bypasses": [b.to_dict() for b in self.bypasses.values()],
            "weekly_profiles": {
                zone_id: dict(schedule)
                for zone_id, schedule in self.weekly_profiles.items()
            },
            "active_profiles": dict(self.active_profiles),
            "control_modes": dict(self.control_modes),
            "paused_hvac_modes": dict(self._paused_hvac),
            "room_compensation": {
                zone_id: cfg.to_dict()
                for zone_id, cfg in self.room_compensation.items()
            },
            "room_objectives": dict(self._room_objectives),
        }

    def _save(self) -> None:
        """Persist state to storage (debounced)."""
        payload = self._storage_payload()
        self._store.async_delay_save(lambda: payload, 2.0)

    async def async_persist_now(self) -> None:
        """Write storage immediately (profile pin and user-driven state)."""
        await self._store.async_save(self._storage_payload())

    def _expire(self, now: datetime) -> bool:
        """Expire timed items."""
        changed = False
        for bypass_id, bypass in list(self.bypasses.items()):
            if bypass.until <= now:
                self.bypasses.pop(bypass_id, None)
                changed = True
                self._fire(
                    EVENT_BYPASS_ENDED,
                    {ATTR_BYPASS: bypass.to_dict(), ATTR_ZONES: bypass.zones},
                )
        return changed

    def _resolve_profile(self, zone_id: str, now: datetime) -> str | None:
        """Resolve the active profile for a zone (weekly schedule only)."""
        scheduled = self._scheduled_profile_id(zone_id, now)
        if scheduled in self.profiles:
            return scheduled
        return self._default_profile_id()

    async def async_tick(self) -> None:
        """Periodic tick to resolve and apply targets."""
        now = dt_util.now()
        self._expire(now)
        for zone_id in self.zones:
            zone = self.zones[zone_id]
            resolved = self._resolve_profile(zone_id, now)
            if resolved and self.active_profiles.get(zone_id) != resolved:
                self.active_profiles[zone_id] = resolved
                self._applied_mode.pop(zone_id, None)
                profile = self.profiles.get(resolved)
                self._fire(
                    EVENT_PROFILE_CHANGED,
                    {
                        ATTR_ZONE_ID: zone_id,
                        ATTR_PROFILE_ID: resolved,
                        ATTR_PROFILE_NAME: profile.name if profile else resolved,
                    },
                )
            await self._apply_zone(zone, now)
        self._save()

    async def _apply_zone(self, zone: Zone, now: datetime) -> None:
        """Apply target to a single zone."""
        if zone.id in self.disabled_zones or self._physical_is_off(zone):
            return
        comp_cfg = self.room_compensation_config(zone.id)
        if self.is_manual_mode(zone.id):
            if not comp_cfg.enabled:
                return
            objective = self._room_objective(zone, now)
            if objective is None:
                return
            previous = self.effective_targets.get(zone.id)
            self.effective_targets[zone.id] = objective
            if previous is None or abs(previous - objective) >= 0.05:
                self._fire(
                    EVENT_TARGET_CHANGED,
                    {
                        ATTR_ZONE_ID: zone.id,
                        ATTR_TARGET: objective,
                        ATTR_SOURCE: "manual",
                    },
                )
            await self._apply_compensated_setpoint(zone, objective, now)
            return
        target, source = self._effective_target(zone, now)
        if target is not None:
            target = zone.clamp(target)
        previous = self.effective_targets.get(zone.id)
        self.effective_targets[zone.id] = target
        if target is not None and (previous is None or abs(previous - target) >= 0.05):
            self._fire(
                EVENT_TARGET_CHANGED,
                {ATTR_ZONE_ID: zone.id, ATTR_TARGET: target, ATTR_SOURCE: source},
            )
        if target is None or source == "disabled":
            self._desired.pop(zone.id, None)
            return
        if comp_cfg.enabled:
            await self._apply_compensated_setpoint(zone, target, now)
        else:
            self._comp_state.pop(zone.id, None)
            desired = self._desired.get(zone.id)
            actual = self._climate_target(zone)
            needs_apply = desired is None or abs(desired - target) >= 0.05
            reassert = self.settings["reassert_interval"]
            last_apply = self._last_apply.get(zone.id)
            if (
                not needs_apply
                and reassert > 0
                and (
                    last_apply is None
                    or now - last_apply >= timedelta(minutes=reassert)
                )
                and (actual is None or abs(actual - target) > 0.4)
            ):
                needs_apply = True
            if needs_apply:
                await self._set_temperature(zone, target, now)
        profile = self.profiles.get(self.active_profiles.get(zone.id))
        mode = profile.hvac_mode if profile else None
        if mode and self._applied_mode.get(zone.id) != mode:
            await self._set_hvac_mode(zone, mode)
            self._applied_mode[zone.id] = mode

    def _effective_target(
        self, zone: Zone, now: datetime
    ) -> tuple[float | None, str]:
        """Calculate effective target with precedence."""
        if not self.enabled or zone.id in self.disabled_zones:
            return self._climate_target(zone), "disabled"
        bypass = active_bypass(self.bypasses.values(), zone.id, now)
        if bypass is not None:
            base = self._base_target(zone, now)
            return bypass.resolve(base), "bypass"
        target = self._base_target(zone, now)
        return target, "profile"

    def _base_target(self, zone: Zone, now: datetime) -> float:
        """Get base target from active profile."""
        profile_id = self._resolve_profile(zone.id, now)
        profile = self.profiles.get(profile_id) if profile_id else None
        if profile is not None:
            return profile.target_at(now.hour, zone.default_temp)
        climate_target = self._climate_target(zone)
        if climate_target is not None:
            return climate_target
        return zone.default_temp

    def _climate_target(self, zone: Zone) -> float | None:
        """Read current target from climate entity."""
        state = self.hass.states.get(zone.climate_entity)
        if state is None or state.state in {STATE_UNAVAILABLE, STATE_UNKNOWN}:
            return None
        if self._physical_is_off(zone):
            return None
        for key in ("temperature", "target_temp_high", "target_temp_low"):
            value = state.attributes.get(key)
            if value is not None:
                try:
                    return float(value)
                except (TypeError, ValueError):
                    continue
        return None

    def physical_setpoint(self, zone_id: str) -> float | None:
        """Setpoint read from the physical climate entity."""
        zone = self.zones.get(zone_id)
        return self._climate_target(zone) if zone else None

    def room_compensation_config(self, zone_id: str) -> RoomCompensationConfig:
        """Impostazioni compensazione per termostato."""
        return self.room_compensation.get(zone_id, RoomCompensationConfig())

    def compensation_snapshot(self, zone_id: str) -> dict[str, Any]:
        """Stato compensazione esposto alla card (obiettivo, media, correzione)."""
        return dict(self._comp_state.get(zone_id) or {})

    def compensation_display(self, zone_id: str) -> dict[str, Any]:
        """Snapshot compensazione per sensori/card (struttura stabile)."""
        zone = self.zones.get(zone_id)
        if zone is None:
            return {"active": False}
        return self._compensation_display(zone)

    def _compensation_display(self, zone: Zone) -> dict[str, Any]:
        """Snapshot stabile per UI: struttura fissa se compensazione attiva."""
        cfg = self.room_compensation_config(zone.id)
        if not cfg.enabled:
            return {"active": False}
        snap = self.compensation_snapshot(zone.id)
        room_target = snap.get("room_target")
        if room_target is None:
            room_target = self.effective_targets.get(zone.id)
        if room_target is None:
            room_target = self._room_objectives.get(zone.id)
        return {
            "active": True,
            "room_target": room_target,
            "room_temperature": snap.get("room_temperature"),
            "correction": snap.get("correction", 0.0),
            "raw_delta": snap.get("raw_delta"),
            "physical_setpoint": snap.get("physical_setpoint"),
            "device_current": snap.get("device_current"),
        }

    def _climate_current(self, zone: Zone) -> float | None:
        state = self.hass.states.get(zone.climate_entity)
        if state is None or state.state in {STATE_UNAVAILABLE, STATE_UNKNOWN, "off"}:
            return None
        value = state.attributes.get("current_temperature")
        if value is None:
            return self.current_temperature(zone)
        try:
            return float(value)
        except (TypeError, ValueError):
            return None

    def _climate_temp_step(self, zone: Zone) -> float:
        state = self.hass.states.get(zone.climate_entity)
        if state is None:
            return 0.5
        for key in ("target_temp_step", "precision"):
            raw = state.attributes.get(key)
            if raw is not None:
                try:
                    step = float(raw)
                    if step > 0:
                        return step
                except (TypeError, ValueError):
                    continue
        return 0.5

    def _climate_temp_limits(self, zone: Zone) -> tuple[float, float]:
        state = self.hass.states.get(zone.climate_entity)
        min_t, max_t = zone.min_temp, zone.max_temp
        if state is not None:
            for key, bound in (("min_temp", "min"), ("max_temp", "max")):
                raw = state.attributes.get(key)
                if raw is None:
                    continue
                try:
                    val = float(raw)
                    if bound == "min":
                        min_t = max(min_t, val)
                    else:
                        max_t = min(max_t, val)
                except (TypeError, ValueError):
                    continue
        return min_t, max_t

    def _average_room_sensors(self, zone_id: str) -> float | None:
        cfg = self.room_compensation_config(zone_id)
        if not cfg.sensors:
            return None
        readings: list[float | None] = []
        for entity_id in cfg.sensors:
            state = self.hass.states.get(entity_id)
            if state is None:
                readings.append(None)
            else:
                readings.append(parse_sensor_temperature(state.state))
        return average_room_temperature(readings)

    def _record_compensation_sample(
        self, zone_id: str, now: datetime, raw_delta: float | None
    ) -> float | None:
        if raw_delta is None:
            return None
        cfg = self.room_compensation_config(zone_id)
        samples = self._comp_delta_samples.setdefault(zone_id, [])
        ts = now.timestamp()
        samples.append((ts, raw_delta))
        window_s = cfg.window_minutes * 60
        cutoff = ts - window_s * 2
        self._comp_delta_samples[zone_id] = [
            (t, d) for t, d in samples if t >= cutoff
        ]
        return moving_average_delta(
            self._comp_delta_samples[zone_id], ts, cfg.window_minutes
        )

    def _room_objective(self, zone: Zone, now: datetime) -> float | None:
        if self.is_manual_mode(zone.id):
            stored = self._room_objectives.get(zone.id)
            if stored is not None:
                return stored
            physical = self._climate_target(zone)
            if physical is None:
                return None
            comp = self.compensation_snapshot(zone.id)
            correction = comp.get("correction", 0.0)
            return room_objective_from_external_physical(physical, correction)
        target, _source = self._effective_target(zone, now)
        return target

    def _compute_compensated(
        self, zone: Zone, room_objective: float, now: datetime
    ) -> CompensatedSetpoint | None:
        cfg = self.room_compensation_config(zone.id)
        device_current = self._climate_current(zone)
        room_avg = self._average_room_sensors(zone.id)
        raw = raw_compensation_delta(device_current, room_avg)
        smoothed = self._record_compensation_sample(zone.id, now, raw)
        min_t, max_t = self._climate_temp_limits(zone)
        step = self._climate_temp_step(zone)
        if room_avg is None or raw is None:
            smoothed = None
        return compute_compensated_setpoint(
            room_objective=room_objective,
            device_current=device_current,
            room_average=room_avg,
            smoothed_delta=smoothed,
            max_correction=cfg.max_correction,
            min_temp=min_t,
            max_temp=max_t,
            step=step,
        )

    async def _apply_compensated_setpoint(
        self,
        zone: Zone,
        room_objective: float,
        now: datetime,
        *,
        force: bool = False,
    ) -> float | None:
        """Scrive il setpoint fisico compensato; ritorna l'obiettivo stanza."""
        cfg = self.room_compensation_config(zone.id)
        if not cfg.enabled:
            target = zone.clamp(room_objective)
            await self._set_temperature(zone, target, now)
            return target
        result = self._compute_compensated(zone, room_objective, now)
        if result is None:
            return None
        self._comp_state[zone.id] = {
            "enabled": True,
            "room_target": result.room_objective,
            "room_temperature": result.room_average,
            "device_current": result.device_current,
            "correction": result.correction,
            "raw_delta": result.raw_delta,
            "physical_setpoint": result.rounded_setpoint,
        }
        last = self._last_comp_apply.get(zone.id)
        interval = timedelta(minutes=cfg.update_interval_minutes)
        step = self._climate_temp_step(zone)
        unchanged = setpoint_unchanged(
            result.rounded_setpoint, self._last_sent_setpoint.get(zone.id), step
        )
        if (
            not force
            and unchanged
            and last is not None
            and now - last < interval
        ):
            return result.room_objective
        await self._set_temperature(zone, result.rounded_setpoint, now)
        self._last_comp_apply[zone.id] = now
        return result.room_objective

    def _physical_is_off(self, zone: Zone) -> bool:
        state = self.hass.states.get(zone.climate_entity)
        if state is None:
            return True
        mode = state.attributes.get("hvac_mode", state.state)
        return mode == "off" or state.state == "off"

    def _physical_hvac_mode(self, zone: Zone) -> str | None:
        state = self.hass.states.get(zone.climate_entity)
        if state is None:
            return None
        return str(state.attributes.get("hvac_mode", state.state))

    def _refresh_state_listeners(self) -> None:
        for unsub in self._unsub_trackers:
            unsub()
        self._unsub_trackers.clear()
        entities: list[str] = []
        for zone in self.zones.values():
            entities.append(zone.climate_entity)
            if zone.temperature_sensor:
                entities.append(zone.temperature_sensor)
            entities.extend(self.room_compensation_config(zone.id).sensors)
        if not entities:
            return
        self._unsub_trackers.append(
            async_track_state_change_event(self.hass, entities, self._handle_state_change)
        )

    async def _set_temperature(
        self, zone: Zone, target: float, now: datetime
    ) -> None:
        """Set temperature on climate entity."""
        state = self.hass.states.get(zone.climate_entity)
        if state is None or state.state in {STATE_UNAVAILABLE, STATE_UNKNOWN}:
            return
        self._desired[zone.id] = target
        self._last_apply[zone.id] = now
        self._ignore_until[zone.id] = now + timedelta(seconds=10)
        self._last_sent_setpoint[zone.id] = target
        try:
            await self.hass.services.async_call(
                "climate",
                "set_temperature",
                {"entity_id": zone.climate_entity, "temperature": target},
                blocking=False,
                context=Context(parent_id=self._service_context_id),
            )
        except Exception:
            _LOGGER.exception("Could not set temperature on %s", zone.climate_entity)

    async def _set_hvac_mode(self, zone: Zone, mode: str) -> None:
        """Set HVAC mode on climate entity."""
        state = self.hass.states.get(zone.climate_entity)
        if state is None or state.state in {STATE_UNAVAILABLE, STATE_UNKNOWN}:
            return
        try:
            await self.hass.services.async_call(
                "climate",
                "set_hvac_mode",
                {"entity_id": zone.climate_entity, "hvac_mode": mode},
                blocking=False,
            )
        except Exception:
            _LOGGER.exception("Could not set hvac mode on %s", zone.climate_entity)

    @callback
    def _handle_state_change(self, event: Any) -> None:
        """Sync auto scheduling with physical thermostat changes."""
        entity_id = event.data.get("entity_id")
        new_state = event.data.get("new_state")
        old_state = event.data.get("old_state")
        if entity_id is None:
            return
        zone = self._zone_for_climate(entity_id)
        if zone is None:
            for z in self.zones.values():
                if z.temperature_sensor == entity_id:
                    zone = z
                    break
        if zone is None:
            for z in self.zones.values():
                if entity_id in self.room_compensation_config(z.id).sensors:
                    zone = z
                    break
        if zone is None:
            return
        if new_state is None:
            self._notify()
            return
        if entity_id == zone.climate_entity:
            self._sync_power_from_physical(zone, old_state, new_state)
        if entity_id != zone.climate_entity:
            if self.room_compensation_config(zone.id).enabled:
                now = dt_util.now()
                self.hass.async_create_task(self._apply_zone(zone, now))
            else:
                self._notify()
            return
        if new_state.state in {STATE_UNAVAILABLE, STATE_UNKNOWN}:
            self._notify()
            return
        if self._physical_is_off(zone):
            self._notify()
            return
        now = dt_util.now()
        if not self.enabled or zone.id in self.disabled_zones:
            self._notify()
            return
        if active_bypass(self.bypasses.values(), zone.id, now) is not None:
            self._notify()
            return
        new_temp = new_state.attributes.get("temperature")
        old_temp = old_state.attributes.get("temperature") if old_state else None
        if new_temp is None:
            self._notify()
            return
        try:
            new_temp = float(new_temp)
            old_temp = float(old_temp) if old_temp is not None else new_temp
        except (TypeError, ValueError):
            self._notify()
            return
        if old_temp is not None and abs(new_temp - old_temp) < 0.5:
            self._notify()
            return
        if self._is_own_setpoint_echo(zone.id, new_temp, new_state):
            self._notify()
            return
        comp = self.room_compensation_config(zone.id)
        if self.is_manual_mode(zone.id):
            if comp.enabled:
                snap = self.compensation_snapshot(zone.id)
                correction = float(snap.get("correction", 0.0))
                self._room_objectives[zone.id] = room_objective_from_external_physical(
                    new_temp, correction
                )
                self.effective_targets[zone.id] = self._room_objectives[zone.id]
                self._save()
            self._notify()
            return
        self.control_modes[zone.id] = CONTROL_MODE_MANUAL
        self._last_sent_setpoint.pop(zone.id, None)
        if comp.enabled:
            snap = self.compensation_snapshot(zone.id)
            correction = float(snap.get("correction", 0.0))
            self._room_objectives[zone.id] = room_objective_from_external_physical(
                new_temp, correction
            )
            self.effective_targets[zone.id] = self._room_objectives[zone.id]
        self._fire(
            EVENT_MANUAL_OVERRIDE,
            {
                ATTR_ZONE_ID: zone.id,
                ATTR_TARGET: new_temp,
                "reason": "external_setpoint",
            },
        )
        self._save()
        self._notify()

    def _is_own_setpoint_echo(
        self, zone_id: str, new_temp: float, new_state: Any
    ) -> bool:
        """Ignore state updates caused by HA Thermo set_temperature."""
        context = getattr(new_state, "context", None)
        if context is not None and context.parent_id == self._service_context_id:
            self._last_sent_setpoint.pop(zone_id, None)
            return True
        ignore_until = self._ignore_until.get(zone_id)
        if ignore_until is not None and dt_util.now() < ignore_until:
            return True
        sent = self._last_sent_setpoint.get(zone_id)
        if sent is not None and abs(new_temp - sent) < 0.5:
            self._last_sent_setpoint.pop(zone_id, None)
            return True
        return False

    def _sync_power_from_physical(self, zone: Zone, old_state: Any, new_state: Any) -> None:
        """When the physical device is powered off, pause HA Thermo scheduling."""
        old_mode = (
            (old_state.attributes.get("hvac_mode") or old_state.state) if old_state else None
        )
        new_mode = new_state.attributes.get("hvac_mode", new_state.state)
        turned_off = new_mode == "off" or new_state.state == "off"
        turned_on = not turned_off and (old_mode == "off" or (old_state and old_state.state == "off"))
        if turned_off and zone.id not in self.disabled_zones:
            if old_mode and old_mode not in ("off", STATE_UNKNOWN, STATE_UNAVAILABLE):
                self._paused_hvac[zone.id] = str(old_mode)
            self.disabled_zones.add(zone.id)
            self._save()
        elif turned_on and zone.id in self.disabled_zones:
            self.disabled_zones.discard(zone.id)
            self._save()

    def _zone_for_climate(self, entity_id: str) -> Zone | None:
        """Find zone by climate entity."""
        for zone in self.zones.values():
            if zone.climate_entity == entity_id:
                return zone
        return None

    def _default_profile_id(self) -> str | None:
        """Get default profile ID."""
        if "comfort" in self.profiles:
            return "comfort"
        return next(iter(self.profiles), None)

    def _fire(self, event_type: str, data: dict[str, Any]) -> None:
        """Fire an event."""
        self.hass.bus.async_fire(event_type, data)

    def _notify(self) -> None:
        """Refresh entities and subscribers after state-changing actions."""
        self._fire_profiles_changed()
        if self.coordinator is not None:
            self.coordinator.async_request_refresh()

    def _fire_profiles_changed(self) -> None:
        self._fire(EVENT_PROFILES_CHANGED, {})

    def _default_week_schedule(self, zone_id: str) -> dict[str, str]:
        fallback = self._default_profile_id() or "comfort"
        return {day: fallback for day in DAYS}

    def _ensure_weekly_schedule(self, zone_id: str) -> None:
        if zone_id in self.weekly_profiles:
            return
        fallback = self.active_profiles.get(zone_id) or self._default_profile_id() or "comfort"
        self.weekly_profiles[zone_id] = {day: fallback for day in DAYS}

    def _scheduled_profile_id(self, zone_id: str, moment: datetime) -> str | None:
        self._ensure_weekly_schedule(zone_id)
        schedule = self.weekly_profiles.get(zone_id, {})
        day = _day_key(moment)
        profile_id = schedule.get(day) or schedule.get("mon")
        if profile_id in self.profiles:
            return str(profile_id)
        return self._default_profile_id()

    def _migrate_storage_schema(self, raw: dict[str, Any]) -> None:
        """Migrate pre-0.3.5 storage (profiles + per-zone assignment)."""
        fallback = self._default_profile_id() or "comfort"
        schema = int(raw.get("schema_version", 1))
        if schema < 2 or not self.weekly_profiles:
            for zone_id in self.zones:
                self._ensure_weekly_schedule(zone_id)
                schedule = self.weekly_profiles[zone_id]
                single = self.active_profiles.get(zone_id)
                if single and single in self.profiles:
                    for day in DAYS:
                        schedule[day] = str(single)

            legacy = raw.get("weekly_schedules") or {}
            if isinstance(legacy, dict):
                for zone_id, by_day in legacy.items():
                    if not isinstance(by_day, dict) or str(zone_id) not in self.zones:
                        continue
                    schedule = self.weekly_profiles.setdefault(
                        str(zone_id), self._default_week_schedule(str(zone_id))
                    )
                    for day in DAYS:
                        pid = by_day.get(day)
                        if pid and str(pid) in self.profiles:
                            schedule[day] = str(pid)
                    for day in DAYS:
                        schedule.setdefault(day, fallback)

            if schema < 2:
                _LOGGER.info(
                    "Migrated HA Thermo storage to schema 2 (hourly profiles + weekly map)"
                )

        for zone_id in self.zones:
            self._ensure_weekly_schedule(zone_id)
        schema = int(raw.get("schema_version", 1))
        if schema < 3 or raw.get("pinned_profiles"):
            for zone_id in self.zones:
                self.control_modes.setdefault(zone_id, CONTROL_MODE_AUTO)
            for zone_id in (raw.get("pinned_profiles") or {}):
                if str(zone_id) in self.zones:
                    self.control_modes[str(zone_id)] = CONTROL_MODE_MANUAL
            if schema < 3:
                _LOGGER.info(
                    "Migrated HA Thermo storage to schema 3 "
                    "(modalità auto/manuale, pin profilo rimossi)"
                )

        schema = int(raw.get("schema_version", 1))
        if schema < 4:
            for zone_id in self.zones:
                self.room_compensation.setdefault(zone_id, RoomCompensationConfig())
            if schema < 4:
                _LOGGER.info(
                    "Migrated HA Thermo storage to schema 4 (compensazione stanza)"
                )

    async def async_set_room_compensation(
        self,
        zone_id: str,
        config: dict[str, Any],
    ) -> dict[str, Any]:
        """Aggiorna compensazione stanza (sincronizzata dall'editor card)."""
        if zone_id not in self.zones:
            raise ValueError("unknown_zone")
        current = self.room_compensation_config(zone_id)
        merged = RoomCompensationConfig.from_dict({**current.to_dict(), **config})
        self.room_compensation[zone_id] = merged
        if not merged.enabled:
            self._comp_state.pop(zone_id, None)
            self._comp_delta_samples.pop(zone_id, None)
            self._last_comp_apply.pop(zone_id, None)
        await self.async_persist_now()
        self._refresh_state_listeners()
        self._notify()
        now = dt_util.now()
        zone = self.zones[zone_id]
        await self._apply_zone(zone, now)
        if not merged.enabled:
            objective = self._room_objective(zone, now)
            if objective is not None:
                await self._set_temperature(zone, zone.clamp(objective), now)
        return merged.to_dict()

    async def async_ensure_zone_for_climate(self, entity_id: str) -> Zone:
        """Register a physical climate entity with HA Thermo on first use."""
        climate = str(entity_id or "").strip()
        if not climate.startswith("climate."):
            raise ValueError("invalid_climate_entity")
        existing = self._zone_for_climate(climate)
        if existing is not None:
            return existing
        state = self.hass.states.get(climate)
        if state is None:
            raise ValueError("unknown_climate_entity")
        name = state.name or climate
        zone = Zone(
            id=uuid.uuid4().hex[:12],
            name=name,
            climate_entity=climate,
        )
        self.zones[zone.id] = zone
        self._ensure_weekly_schedule(zone.id)
        options = dict(self.entry.options)
        zone_list = list(options.get(CONF_ZONES, []))
        zone_list.append(zone.to_dict())
        options[CONF_ZONES] = zone_list
        self.hass.config_entries.async_update_entry(self.entry, options=options)
        self._sync_zones()
        self._save()
        self._refresh_state_listeners()
        self._notify()
        return self.zones[zone.id]

    async def async_resolve_zone_id(self, value: str) -> str:
        """Resolve internal zone id from zone id or climate entity id."""
        zone_key = str(value or "").strip()
        if not zone_key:
            raise ValueError("unknown_zone")
        if zone_key in self.zones:
            return zone_key
        matched = self._zone_for_climate(zone_key)
        if matched is not None:
            return matched.id
        if zone_key.startswith("climate."):
            return (await self.async_ensure_zone_for_climate(zone_key)).id
        raise ValueError("unknown_zone")

    async def async_resolve_zone_ids(self, values: list[str] | None) -> list[str]:
        """Resolve zone ids; auto-link physical thermostats on first use."""
        if not values:
            if not self.zones:
                raise ValueError("no_zones_configured")
            return list(self.zones.keys())
        resolved: list[str] = []
        for value in values:
            resolved.append(await self.async_resolve_zone_id(str(value)))
        return list(dict.fromkeys(resolved))

    async def async_set_zone_weekly(
        self, zone_id: str, schedule: dict[str, str]
    ) -> dict[str, str]:
        """Assign shared profiles per weekday for one thermostat zone."""
        if zone_id not in self.zones:
            raise ValueError("unknown_zone")
        normalized: dict[str, str] = {}
        for day, profile_id in schedule.items():
            day_key = str(day)
            if day_key not in DAYS:
                continue
            pid = str(profile_id or "").strip()
            if not pid:
                continue
            if pid not in self.profiles:
                raise ValueError("unknown_profile")
            normalized[day_key] = pid
        if not normalized:
            raise ValueError("schedule_empty")
        current = self.weekly_profiles.get(zone_id, self._default_week_schedule(zone_id))
        current.update(normalized)
        for day in DAYS:
            if day not in current or current[day] not in self.profiles:
                current[day] = self._default_profile_id() or "comfort"
        self.weekly_profiles[zone_id] = current
        now = dt_util.now()
        resolved = self._resolve_profile(zone_id, now)
        if resolved:
            self.active_profiles[zone_id] = resolved
        self._save()
        self._fire(EVENT_ZONE_SCHEDULE_CHANGED, {ATTR_ZONE_ID: zone_id})
        self._fire_profiles_changed()
        return dict(self.weekly_profiles[zone_id])

    async def async_set_control_mode(
        self,
        mode: str,
        thermostats: list[str] | None = None,
    ) -> None:
        """Switch between automatic (weekly profile) and manual (physical setpoint) control."""
        mode_key = str(mode or "").strip().lower()
        if mode_key not in (CONTROL_MODE_AUTO, CONTROL_MODE_MANUAL):
            raise ValueError("invalid_control_mode")
        zone_ids = await self.async_resolve_zone_ids(thermostats)
        now = dt_util.now()
        for zone_id in zone_ids:
            self.control_modes[zone_id] = mode_key
            if mode_key == CONTROL_MODE_AUTO:
                resolved = self._resolve_profile(zone_id, now)
                if resolved:
                    self.active_profiles[zone_id] = resolved
            else:
                self._applied_mode.pop(zone_id, None)
                zone = self.zones[zone_id]
                objective = self._room_objective(zone, now)
                if objective is not None:
                    self._room_objectives[zone_id] = round(objective, 2)
        await self.async_persist_now()
        self._notify()
        for zone_id in zone_ids:
            if mode_key == CONTROL_MODE_AUTO:
                await self._apply_zone(self.zones[zone_id], now)

    async def async_set_profile(
        self,
        profile_id: str,
        thermostats: list[str] | None = None,
        duration: Any = None,
    ) -> None:
        """Deprecated: only __auto__ switches back to automatic control."""
        if profile_id != PROFILE_AUTO:
            raise ValueError("set_profile_deprecated")
        await self.async_set_control_mode(CONTROL_MODE_AUTO, thermostats)

    async def async_start_bypass(
        self,
        thermostats: list[str] | None = None,
        temperature: float | None = None,
        offset: float | None = None,
        duration: Any = None,
        until: Any = None,
        source: str = "service",
    ) -> Bypass:
        """Start a timed bypass."""
        zone_ids = await self.async_resolve_zone_ids(thermostats)
        if temperature is not None and offset is not None:
            raise ValueError("bypass_value_ambiguous")
        now = dt_util.now()
        end = resolve_end(duration, until, now, default_minutes=60)
        created: list[Bypass] = []
        if temperature is None and offset is None:
            for zone_id in zone_ids:
                base = self._base_target(self.zones[zone_id], now)
                bypass = Bypass(
                    id=uuid.uuid4().hex,
                    zones=[zone_id],
                    until=end,
                    created=now,
                    temperature=base,
                    source=source,
                )
                bypass.validate()
                created.append(bypass)
        else:
            bypass = Bypass(
                id=uuid.uuid4().hex,
                zones=[] if len(zone_ids) == len(self.zones) else zone_ids,
                until=end,
                created=now,
                temperature=temperature,
                offset=offset,
                source=source,
            )
            bypass.validate()
            created.append(bypass)
        for bypass in created:
            self.bypasses[bypass.id] = bypass
        for bypass in created:
            self._fire(
                EVENT_BYPASS_STARTED,
                {ATTR_BYPASS: bypass.to_dict(), ATTR_ZONES: bypass.zones},
            )
        self._save()
        self._notify()
        return created[0]

    async def async_stop_bypass(self, thermostats: list[str] | None = None) -> None:
        """Stop bypasses for thermostats."""
        zone_ids = set(await self.async_resolve_zone_ids(thermostats))
        to_remove = [
            bid
            for bid, bypass in self.bypasses.items()
            if not bypass.zones or zone_ids.intersection(bypass.zones)
        ]
        for bid in to_remove:
            bypass = self.bypasses.pop(bid)
            self._fire(
                EVENT_BYPASS_ENDED,
                {ATTR_BYPASS: bypass.to_dict(), ATTR_ZONES: bypass.zones},
            )
        self._save()
        self._notify()

    async def async_set_temperature(
        self,
        thermostats: list[str] | None = None,
        temperature: float | None = None,
        duration: Any = None,
    ) -> None:
        """Write setpoint to the physical climate (enters manual control)."""
        del duration
        zone_ids = await self.async_resolve_zone_ids(thermostats)
        if temperature is None:
            raise ValueError("temperature_required")
        now = dt_util.now()
        temp = float(temperature)
        for zone_id in zone_ids:
            zone = self.zones[zone_id]
            self.control_modes[zone_id] = CONTROL_MODE_MANUAL
            clamped = zone.clamp(temp)
            self._room_objectives[zone_id] = clamped
            self.effective_targets[zone_id] = clamped
            await self._apply_compensated_setpoint(zone, clamped, now, force=True)
        await self.async_persist_now()
        self._notify()

    async def async_set_power(
        self, enabled: bool, thermostats: list[str] | None = None
    ) -> None:
        """Turn the physical thermostat off/on and pause/resume automatic control."""
        zone_ids = await self.async_resolve_zone_ids(thermostats)
        for zone_id in zone_ids:
            zone = self.zones[zone_id]
            if not enabled:
                mode = self._physical_hvac_mode(zone)
                if mode and mode not in ("off", STATE_UNAVAILABLE, STATE_UNKNOWN):
                    self._paused_hvac[zone_id] = mode
                await self._set_hvac_mode(zone, "off")
                self.disabled_zones.add(zone_id)
            else:
                self.disabled_zones.discard(zone_id)
                restore = self._paused_hvac.pop(zone_id, None) or "heat"
                await self._set_hvac_mode(zone, restore)
        await self.async_persist_now()
        self._notify()

    async def async_set_physical_hvac_mode(self, zone: Zone, mode: str) -> None:
        """Set HVAC mode on the physical entity only (no auto pause)."""
        await self._set_hvac_mode(zone, mode)
        self._notify()

    async def async_enable(
        self, enabled: bool, thermostats: list[str] | None = None
    ) -> None:
        """Enable or disable control."""
        if thermostats:
            zone_ids = await self.async_resolve_zone_ids(thermostats)
            if enabled:
                self.disabled_zones.difference_update(zone_ids)
            else:
                self.disabled_zones.update(zone_ids)
        else:
            self.enabled = enabled
        self._save()
        self._notify()

    async def async_create_profile(self, profile_dict: dict[str, Any]) -> Profile:
        """Create a new profile."""
        profile = Profile.from_dict(profile_dict)
        if profile.id in self.profiles:
            raise ValueError("profile_exists")
        profile.ensure_hourly()
        profile.validate()
        self.profiles[profile.id] = profile
        self._save()
        self._fire_profiles_changed()
        return profile

    async def async_update_profile(self, profile_dict: dict[str, Any]) -> Profile:
        """Update an existing profile."""
        profile = Profile.from_dict(profile_dict)
        if profile.id not in self.profiles:
            raise ValueError("unknown_profile")
        profile.ensure_hourly()
        profile.validate()
        self.profiles[profile.id] = profile
        self._save()
        self._fire_profiles_changed()
        return profile

    async def async_delete_profile(self, profile_id: str) -> dict[str, Any]:
        """Delete a profile, reassigning zones that were using it."""
        if profile_id not in self.profiles:
            raise ValueError("unknown_profile")
        if profile_id in DEFAULT_PROFILE_IDS:
            raise ValueError("profile_default_protected")
        if len(self.profiles) <= 1:
            raise ValueError("profile_last_one")
        fallback = self._default_profile_id()
        if fallback == profile_id:
            fallback = next(
                (pid for pid in self.profiles if pid != profile_id),
                None,
            )
        if not fallback:
            raise ValueError("profile_last_one")
        affected: list[str] = []
        self.profiles.pop(profile_id)
        for zone_id, schedule in self.weekly_profiles.items():
            changed = False
            for day in DAYS:
                if schedule.get(day) == profile_id:
                    schedule[day] = fallback
                    changed = True
            if changed and zone_id not in affected:
                affected.append(zone_id)
        for zone_id in self.zones:
            if self.active_profiles.get(zone_id) == profile_id:
                self.active_profiles[zone_id] = fallback
                self._applied_mode.pop(zone_id, None)
                if zone_id not in affected:
                    affected.append(zone_id)
        self._save()
        self._fire_profiles_changed()
        return {
            "deleted": profile_id,
            "fallback_profile": fallback,
            "affected_zones": affected,
        }

    async def async_clone_profile(
        self, source_id: str, name: str, thermostats: list[str] | None = None
    ) -> Profile:
        """Clone a profile."""
        import uuid
        source = self.profiles.get(source_id)
        if source is None:
            raise ValueError("unknown_profile")
        new_id = slugify(name) or f"{source_id}_clone_{uuid.uuid4().hex[:6]}"
        if new_id in self.profiles:
            new_id = f"{new_id}_{uuid.uuid4().hex[:6]}"
        import copy
        new_profile = copy.deepcopy(source)
        new_profile.id = new_id
        new_profile.name = name
        _ = thermostats
        new_profile.ensure_hourly()
        new_profile.validate()
        self.profiles[new_id] = new_profile
        self._save()
        self._fire_profiles_changed()
        return new_profile

    async def async_reload(self) -> None:
        """Reload profiles and activators."""
        self._save()
        self._notify()

    def _resolve_zone_ids(self, values: list[str] | None) -> list[str]:
        """Resolve zone IDs from input."""
        if not values:
            if not self.zones:
                raise ValueError("no_zones_configured")
            return list(self.zones.keys())
        resolved: list[str] = []
        for value in values:
            zone_id = str(value)
            if zone_id in self.zones:
                resolved.append(zone_id)
                continue
            zone = self._zone_for_climate(zone_id)
            if zone is None:
                raise ValueError("unknown_zone")
            resolved.append(zone.id)
        return list(dict.fromkeys(resolved))

    async def async_update_zone(
        self,
        zone_id: str,
        name: str | None = None,
        climate_entity: str | None = None,
        temperature_sensor: str | None = None,
        min_temp: float | None = None,
        max_temp: float | None = None,
        default_temp: float | None = None,
    ) -> None:
        """Update zone settings."""
        if zone_id not in self.zones:
            raise ValueError("unknown_zone")
        zone = self.zones[zone_id]
        if name is not None:
            zone.name = name
        if climate_entity is not None:
            zone.climate_entity = climate_entity
        if temperature_sensor is not None:
            zone.temperature_sensor = temperature_sensor
        if min_temp is not None:
            zone.min_temp = min_temp
        if max_temp is not None:
            zone.max_temp = max_temp
        if default_temp is not None:
            zone.default_temp = default_temp
        options = dict(self.entry.options)
        zone_list = options.get(CONF_ZONES, [])
        updated = False
        for i, cfg in enumerate(zone_list):
            if cfg.get("id") == zone_id:
                zone_list[i] = zone.to_dict()
                updated = True
                break
        if updated:
            options[CONF_ZONES] = zone_list
            self.hass.config_entries.async_update_entry(self.entry, options=options)
        self._save()
        self._notify()

    def current_temperature(self, zone: Zone) -> float | None:
        """Read current temperature from sensor or climate."""
        if zone.temperature_sensor:
            state = self.hass.states.get(zone.temperature_sensor)
            if state and state.state not in {STATE_UNAVAILABLE, STATE_UNKNOWN}:
                try:
                    return float(state.state)
                except (TypeError, ValueError):
                    pass
        state = self.hass.states.get(zone.climate_entity)
        if state and state.state not in {STATE_UNAVAILABLE, STATE_UNKNOWN, "off"}:
            value = state.attributes.get("current_temperature")
            if value is not None:
                try:
                    return float(value)
                except (TypeError, ValueError):
                    pass
        return None

    def target_temperature(self, zone_id: str) -> float | None:
        """Get effective target."""
        return self.effective_targets.get(zone_id)

    def active_profile_id(self, zone_id: str) -> str | None:
        """Get active profile ID (from weekly schedule in auto mode)."""
        return self.active_profiles.get(zone_id)

    def active_profile_name(self, zone_id: str) -> str | None:
        """Get active profile name."""
        profile_id = self.active_profile_id(zone_id)
        profile = self.profiles.get(profile_id)
        return profile.name if profile else None

    def control_mode(self, zone_id: str) -> str:
        """Automatic (weekly profile) or manual (physical setpoint)."""
        return self.control_modes.get(zone_id, CONTROL_MODE_AUTO)

    def is_manual_mode(self, zone_id: str) -> bool:
        return self.control_mode(zone_id) == CONTROL_MODE_MANUAL

    def profile_source(self, zone_id: str) -> str:
        """Describe how the active profile is chosen."""
        if self.is_manual_mode(zone_id):
            return "manual"
        if self.bypass_for_zone(zone_id) is not None:
            return "bypass"
        return "automatic"

    def weekly_profile_today(self, zone_id: str) -> str | None:
        """Active assigned profile name (kept for entity attribute compatibility)."""
        return self.active_profile_name(zone_id)

    def bypass_for_zone(self, zone_id: str) -> Bypass | None:
        """Get active bypass for zone."""
        return active_bypass(self.bypasses.values(), zone_id, dt_util.now())

    def bypass_remaining(self, zone_id: str) -> float | None:
        """Get remaining bypass seconds."""
        bypass = self.bypass_for_zone(zone_id)
        if bypass is None:
            return None
        return remaining_seconds(bypass, dt_util.now())

    def is_override_active(self, zone_id: str) -> bool:
        """Legacy override flag (removed; always false)."""
        return False

    def is_zone_enabled(self, zone_id: str) -> bool:
        """Check if zone is enabled."""
        return self.enabled and zone_id not in self.disabled_zones

    @property
    def zone_order(self) -> list[str]:
        """Get zone order."""
        return list(self.zones.keys())

    async def async_get_config(self) -> dict[str, Any]:
        """Get full config snapshot."""
        from homeassistant.util import dt as dt_util
        now = dt_util.now()
        return {
            "version": VERSION,
            "entry_id": self._entry_id,
            "enabled": self.enabled,
            "disabled_zones": sorted(self.disabled_zones),
            "settings": {
                "reassert_interval": self.settings["reassert_interval"],
                "scan_interval": self.settings["scan_interval"],
            },
            "zones": [self._zone_snapshot(zone, now) for zone in self.zones.values()],
            "profiles": [profile.to_dict() for profile in self.profiles.values()],
            "activators": [],
            "bypasses": [
                {**bypass.to_dict(), "remaining": remaining_seconds(bypass, now)}
                for bypass in self.bypasses.values()
                if bypass.until > now
            ],
            "weekly_profiles": {
                zone_id: dict(schedule)
                for zone_id, schedule in self.weekly_profiles.items()
            },
            "active_profiles": dict(self.active_profiles),
            "control_modes": dict(self.control_modes),
            "hub": {
                "entity_ids": {
                    key: self._entity_id(domain, "hub", key)
                    for key, domain in _ENTITY_DOMAINS.items()
                },
                "enabled": self.enabled,
                "bypass_active": any(
                    bypass.until > now for bypass in self.bypasses.values()
                ),
            },
        }

    def _zone_snapshot(
        self, zone: Zone, now: datetime
    ) -> dict[str, Any]:
        """Get zone snapshot."""
        return {
            "id": zone.id,
            "name": zone.name,
            "climate_entity": zone.climate_entity,
            "temperature_sensor": zone.temperature_sensor,
            "min_temp": zone.min_temp,
            "max_temp": zone.max_temp,
            "default_temp": zone.default_temp,
            "current_temperature": self.current_temperature(zone),
            "target_temperature": self.physical_setpoint(zone.id)
            or self.target_temperature(zone.id),
            "active_profile": self.active_profile_id(zone.id),
            "active_profile_name": self.active_profile_name(zone.id),
            "control_mode": self.control_mode(zone.id),
            "manual": self.is_manual_mode(zone.id),
            "bypass_active": self.bypass_for_zone(zone.id) is not None,
            "bypass_remaining": self.bypass_remaining(zone.id),
            "override_active": self.is_override_active(zone.id),
            "enabled": self.is_zone_enabled(zone.id),
            "room_compensation": self.room_compensation_config(zone.id).to_dict(),
            "compensation": self._compensation_display(zone),
            "room_target": self.effective_targets.get(zone.id)
            or self._room_objectives.get(zone.id),
            "next_change": _iso(self.next_change_for(zone.id)),
            "forecast": self.target_forecast(zone),
            "entity_ids": {
                key: self._entity_id(domain, zone.id, key)
                for key, domain in _ENTITY_DOMAINS.items()
            },
        }

    def _entity_id(self, domain: str, zone_id: str, key: str) -> str | None:
        """Resolve entity ID from registry."""
        unique = entity_unique_id(self._entry_id, zone_id, key)
        ent_reg = er.async_get(self.hass)
        entity = ent_reg.async_get_entity_id(domain, DOMAIN, unique)
        return entity

    def next_change_for(self, zone_id: str) -> datetime | None:
        """Get next scheduled change (simplified: next hour boundary)."""
        now = dt_util.now()
        return now.replace(minute=0, second=0, microsecond=0) + timedelta(hours=1)

    def target_forecast(self, zone: Zone, now: datetime | None = None) -> list[float]:
        """Get 24h forecast."""
        from homeassistant.util import dt as dt_util
        now = now or dt_util.now()
        if not self.enabled or zone.id in self.disabled_zones:
            current = self._climate_target(zone)
            return [current if current is not None else zone.default_temp] * 24
        start = now.replace(hour=0, minute=0, second=0, microsecond=0)
        out: list[float] = []
        for hour in range(24):
            moment = start + timedelta(hours=hour)
            profile_id = self._resolve_profile(zone.id, moment)
            profile = self.profiles.get(profile_id) if profile_id else None
            if profile:
                out.append(round(profile.target_at(moment.hour, zone.default_temp), 2))
            else:
                climate = self._climate_target(zone)
                out.append(climate if climate is not None else zone.default_temp)
        return out


def _parse_datetime(value: Any) -> datetime | None:
    """Parse ISO datetime string."""
    if value is None or value == "":
        return None
    if isinstance(value, datetime):
        return value
    text = str(value).strip().replace("Z", "+00:00")
    try:
        return datetime.fromisoformat(text)
    except ValueError:
        return None


def _iso(value: Any) -> str | None:
    """Convert to ISO string."""
    return value.isoformat() if isinstance(value, datetime) else None


def _day_key(moment: datetime) -> str:
    """Get day key."""
    days = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]
    return days[moment.weekday()]


_ENTITY_DOMAINS = {
    "current_temperature": "sensor",
    "target_temperature": "sensor",
    "next_change": "sensor",
    "bypass_remaining": "sensor",
    "bypass_active": "binary_sensor",
    "override_active": "binary_sensor",
    "enabled": "switch",
}


def zones_from_options(options: dict[str, Any]) -> list[Zone]:
    """Create Zone objects from config entry options."""
    zones: list[Zone] = []
    for cfg in options.get("zones", []):
        try:
            zone = Zone.from_dict(cfg)
            zones.append(zone)
        except (TypeError, ValueError):
            _LOGGER.warning("Ignoring invalid zone config: %s", cfg)
    return zones
