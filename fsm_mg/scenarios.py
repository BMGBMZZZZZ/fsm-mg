"""Scenario set: weather-year selection (TMY / P10 / P90) and stress windows. TODO (M5).

Wind, solar and load must come from the same weather year (same hourly series);
never splice extreme years of wind and solar independently. docs/step1-design.md §7.
"""


def select_weather_year(*_a, **_k):
    raise NotImplementedError


def apply_stress_window(*_a, **_k):
    raise NotImplementedError
