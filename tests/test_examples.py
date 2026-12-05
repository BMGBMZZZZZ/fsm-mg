"""Every example under examples/ must close the power balance (|ΣP| < 1e-6 MW) and the
BESS stored-energy ledger (< 1e-6 MWh), and its A curves must lie inside the feasible region B."""
from pathlib import Path

import pytest

from fsm_mg.config import load_case
from fsm_mg.engine import run
from fsm_mg.feasibility import check_run
from fsm_mg.io import read_profiles

ROOT = Path(__file__).resolve().parents[1]
CASES = sorted((ROOT / "examples").glob("*/case.json"))


@pytest.mark.parametrize("path", CASES, ids=[p.parent.name for p in CASES])
def test_example_closes(path):
    case = load_case(path)
    res = run(case, read_profiles(case.base_dir / case.profiles))
    s = res.summary()
    assert s["max_balance_error_mw"] < 1e-6
    assert abs(s["bess_energy_residual_mwh"]) < 1e-6
    assert s["hours"] == pytest.approx(case.horizon.hours)
    assert check_run(case, res.rows).violations == []
