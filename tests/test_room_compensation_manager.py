"""Integrazione manager: scritture proprie vs esterne con compensazione."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

pytest.importorskip("homeassistant")

from homeassistant.core import Context, HomeAssistant, State

from custom_components.ha_thermo.const import (
    CONF_ZONES,
    CONTROL_MODE_AUTO,
    CONTROL_MODE_MANUAL,
)
from custom_components.ha_thermo.manager import ThermoManager
from custom_components.ha_thermo.models import RoomCompensationConfig, Zone


def _zone() -> Zone:
    return Zone(
        id="z1",
        name="Sala",
        climate_entity="climate.sala",
        min_temp=5.0,
        max_temp=30.0,
        default_temp=20.0,
    )


@pytest.fixture
async def manager(hass: HomeAssistant) -> ThermoManager:
    hass.states.async_set(
        "sensor.stanza",
        "18.0",
        {},
    )
    hass.states.async_set(
        "climate.sala",
        "heat",
        {
            "temperature": 20.0,
            "current_temperature": 21.0,
            "hvac_mode": "heat",
            "target_temp_step": 0.5,
            "min_temp": 5,
            "max_temp": 30,
        },
    )
    entry = MagicMock()
    entry.entry_id = "test-entry"
    entry.options = {CONF_ZONES: [_zone().to_dict()]}
    mgr = ThermoManager(hass, entry)
    await mgr.async_setup()
    mgr.room_compensation["z1"] = RoomCompensationConfig(
        enabled=True,
        sensors=["sensor.stanza"],
        max_correction=2.0,
        window_minutes=15,
        update_interval_minutes=1,
    )
    mgr.coordinator = MagicMock()
    mgr.coordinator.async_request_refresh = MagicMock()
    return mgr


@pytest.mark.asyncio
async def test_auto_compensation_writes_offset_setpoint(
    manager: ThermoManager,
) -> None:
    manager.control_modes["z1"] = CONTROL_MODE_AUTO
    manager._set_temperature = AsyncMock()
    from homeassistant.util import dt as dt_util

    await manager._apply_zone(manager.zones["z1"], dt_util.now())
    manager._set_temperature.assert_awaited()
    args = manager._set_temperature.await_args.args
    # obiettivo profilo ~20 + correzione +2 (21 climate - 18 stanza)
    assert args[1] == 22.0


@pytest.mark.asyncio
async def test_own_write_not_manual_override(
    manager: ThermoManager, hass: HomeAssistant
) -> None:
    manager.control_modes["z1"] = CONTROL_MODE_AUTO
    manager._last_sent_setpoint["z1"] = 22.0
    old = hass.states.get("climate.sala")
    new = State(
        "climate.sala",
        "heat",
        {
            "temperature": 22.0,
            "current_temperature": 21.0,
            "hvac_mode": "heat",
        },
        context=Context(parent_id=manager._service_context_id),
    )
    event = SimpleNamespace(
        data={"entity_id": "climate.sala", "old_state": old, "new_state": new}
    )
    manager._handle_state_change(event)
    assert manager.control_mode("z1") == CONTROL_MODE_AUTO


@pytest.mark.asyncio
async def test_manual_compensation_slider_sets_room_objective(
    manager: ThermoManager,
) -> None:
    manager._set_temperature = AsyncMock()
    await manager.async_set_temperature(["climate.sala"], 20.0)
    assert manager.is_manual_mode("z1")
    assert manager._room_objectives["z1"] == 20.0
    manager._set_temperature.assert_awaited()


@pytest.mark.asyncio
async def test_disable_compensation_persists_and_clears_state(
    manager: ThermoManager,
) -> None:
    manager._set_temperature = AsyncMock()
    await manager.async_set_room_compensation(
        "z1",
        {
            "enabled": False,
            "sensors": [],
        },
    )
    assert manager.room_compensation_config("z1").enabled is False
    assert "z1" not in manager._comp_state
    stored = await manager._store.async_load()
    assert stored is not None
    assert stored["room_compensation"]["z1"]["enabled"] is False


@pytest.mark.asyncio
async def test_external_in_manual_updates_room_objective_not_mode(
    manager: ThermoManager, hass: HomeAssistant
) -> None:
    manager.control_modes["z1"] = CONTROL_MODE_MANUAL
    manager._room_objectives["z1"] = 20.0
    manager._comp_state["z1"] = {"correction": 2.0}
    old = hass.states.get("climate.sala")
    new = State(
        "climate.sala",
        "heat",
        {
            "temperature": 23.0,
            "current_temperature": 21.0,
            "hvac_mode": "heat",
        },
        context=Context(parent_id="physical-panel"),
    )
    hass.states.async_set(
        "climate.sala",
        "heat",
        {
            "temperature": 23.0,
            "current_temperature": 21.0,
            "hvac_mode": "heat",
        },
    )
    event = SimpleNamespace(
        data={"entity_id": "climate.sala", "old_state": old, "new_state": new}
    )
    manager._handle_state_change(event)
    assert manager.is_manual_mode("z1")
    assert manager._room_objectives["z1"] == 21.0