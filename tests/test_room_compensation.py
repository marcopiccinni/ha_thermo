"""Test logica compensazione temperatura stanza."""

from __future__ import annotations

from custom_components.ha_thermo.room_compensation import (
    average_room_temperature,
    clamp_correction,
    clamp_setpoint,
    compute_compensated_setpoint,
    moving_average_delta,
    parse_sensor_temperature,
    room_objective_from_external_physical,
    round_to_step,
    setpoint_unchanged,
)


def test_average_ignores_missing() -> None:
    assert average_room_temperature([20.0, None, 22.0]) == 21.0
    assert average_room_temperature([None, ""]) is None


def test_parse_sensor_temperature() -> None:
    assert parse_sensor_temperature("20.5") == 20.5
    assert parse_sensor_temperature("unavailable") is None
    assert parse_sensor_temperature("unknown") is None


def test_clamp_correction_default_two() -> None:
    assert clamp_correction(3.5, 2.0) == 2.0
    assert clamp_correction(-4.0, 2.0) == -2.0
    assert clamp_correction(1.2, 2.0) == 1.2


def test_moving_average_window() -> None:
    now = 1000.0
    samples = [(now - 120, 2.0), (now - 60, 4.0), (now, 6.0)]
    assert moving_average_delta(samples, now, 15) == 4.0


def test_round_and_clamp_setpoint() -> None:
    assert round_to_step(20.3, 0.5) == 20.5
    assert round_to_step(20.2, 0.5) == 20.0
    assert clamp_setpoint(40.0, 5.0, 35.0) == 35.0


def test_compute_winter_example() -> None:
    """Stanza più fredda del sensore climate: alza il setpoint inviato."""
    result = compute_compensated_setpoint(
        room_objective=20.0,
        device_current=21.0,
        room_average=18.0,
        smoothed_delta=3.0,
        max_correction=2.0,
        min_temp=5.0,
        max_temp=30.0,
        step=0.5,
    )
    assert result.correction == 2.0
    assert result.rounded_setpoint == 22.0


def test_compute_summer_example() -> None:
    """Stanza più calda: abbassa il setpoint inviato."""
    result = compute_compensated_setpoint(
        room_objective=26.0,
        device_current=24.0,
        room_average=28.0,
        smoothed_delta=-4.0,
        max_correction=2.0,
        min_temp=5.0,
        max_temp=35.0,
        step=0.5,
    )
    assert result.correction == -2.0
    assert result.rounded_setpoint == 24.0


def test_no_valid_sensors_no_correction() -> None:
    result = compute_compensated_setpoint(
        room_objective=20.0,
        device_current=21.0,
        room_average=None,
        smoothed_delta=None,
        max_correction=2.0,
        min_temp=5.0,
        max_temp=30.0,
        step=0.5,
    )
    assert result.correction == 0.0
    assert result.rounded_setpoint == 20.0


def test_setpoint_unchanged_respects_step() -> None:
    assert setpoint_unchanged(20.5, 20.5, 0.5) is True
    assert setpoint_unchanged(21.0, 20.5, 0.5) is False


def test_external_manual_objective() -> None:
    assert room_objective_from_external_physical(23.0, 1.5) == 21.5