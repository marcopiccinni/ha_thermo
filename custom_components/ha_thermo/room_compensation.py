"""Compensazione temperatura stanza (logica pura, testabile senza Home Assistant)."""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass

INVALID_STATES = frozenset({"unavailable", "unknown", ""})


def parse_sensor_temperature(state: str | float | None) -> float | None:
    """Legge una temperatura da stato sensore; ignora unavailable/unknown."""
    if state is None:
        return None
    text = str(state).strip().lower()
    if text in INVALID_STATES:
        return None
    try:
        return float(state)
    except (TypeError, ValueError):
        return None


def average_room_temperature(readings: Sequence[float | None | str]) -> float | None:
    """Media aritmetica dei valori validi; None se nessun campione."""
    valid: list[float] = []
    for item in readings:
        if isinstance(item, (int, float)):
            valid.append(float(item))
            continue
        parsed = parse_sensor_temperature(item)
        if parsed is not None:
            valid.append(parsed)
    if not valid:
        return None
    return round(sum(valid) / len(valid), 2)


def raw_compensation_delta(
    device_current: float | None, room_average: float | None
) -> float | None:
    """Delta grezzo: temperatura sensore dispositivo che comanda − media stanza."""
    if device_current is None or room_average is None:
        return None
    return round(device_current - room_average, 2)


@dataclass(frozen=True, slots=True)
class CompensatedSetpoint:
    """Risultato del calcolo setpoint fisico."""

    room_objective: float
    room_average: float | None
    device_current: float | None
    correction: float
    raw_delta: float | None
    physical_setpoint: float
    rounded_setpoint: float


def clamp_correction(delta: float, max_correction: float) -> float:
    """Limita la correzione al massimo configurabile (simmetrico)."""
    limit = abs(float(max_correction))
    return round(max(-limit, min(limit, float(delta))), 2)


def moving_average_delta(
    samples: Sequence[tuple[float, float]],
    now_ts: float,
    window_minutes: float,
) -> float | None:
    """Media mobile dei delta nella finestra temporale (timestamp monotono, secondi)."""
    if not samples:
        return None
    window_s = max(1.0, float(window_minutes)) * 60.0
    cutoff = now_ts - window_s
    in_window = [delta for ts, delta in samples if ts >= cutoff]
    if not in_window:
        in_window = [samples[-1][1]]
    return round(sum(in_window) / len(in_window), 2)


def round_to_step(value: float, step: float) -> float:
    """Arrotonda al passo del climate (es. target_temp_step o 0.5 °C)."""
    step = float(step) if step and step > 0 else 0.5
  # Evita errori float (es. 20.3/0.5 → 40.599… → 20.0 invece di 20.5).
    scaled = float(value) / step
    rounded = math.floor(scaled + 0.5) * step
    decimals = 1 if step < 1 else 0
    return round(rounded, decimals)


def clamp_setpoint(
    value: float, min_temp: float, max_temp: float
) -> float:
    """Mantiene il setpoint nei limiti dispositivo/zona."""
    lo = float(min_temp)
    hi = float(max_temp)
    if hi < lo:
        lo, hi = 5.0, 35.0
    return round(min(hi, max(lo, float(value))), 2)


def setpoint_unchanged(
    new_rounded: float, last_sent: float | None, step: float
) -> bool:
    """True se il valore arrotondato non cambierebbe il fisico."""
    if last_sent is None:
        return False
    tolerance = max(0.05, float(step) / 2.0)
    return abs(new_rounded - last_sent) < tolerance


def room_objective_from_external_physical(
    physical_setpoint: float,
    correction: float,
) -> float:
    """Ricava l'obiettivo stanza da un setpoint fisico esterno (correzione invariata)."""
    return round(float(physical_setpoint) - float(correction), 2)


def compute_compensated_setpoint(
    *,
    room_objective: float,
    device_current: float | None,
    room_average: float | None,
    smoothed_delta: float | None,
    max_correction: float,
    min_temp: float,
    max_temp: float,
    step: float,
) -> CompensatedSetpoint:
    """Calcola setpoint fisico = obiettivo + correzione (clamp + arrotondamento)."""
    raw = raw_compensation_delta(device_current, room_average)
    if smoothed_delta is not None:
        correction = clamp_correction(smoothed_delta, max_correction)
    elif raw is not None:
        correction = clamp_correction(raw, max_correction)
    else:
        correction = 0.0
    physical = float(room_objective) + correction
    physical = clamp_setpoint(physical, min_temp, max_temp)
    rounded = round_to_step(physical, step)
    rounded = clamp_setpoint(rounded, min_temp, max_temp)
    return CompensatedSetpoint(
        room_objective=round(float(room_objective), 2),
        room_average=room_average,
        device_current=device_current,
        correction=correction,
        raw_delta=raw,
        physical_setpoint=physical,
        rounded_setpoint=rounded,
    )