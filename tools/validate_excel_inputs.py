"""Validate current production inputs separately from immutable unit fixtures."""
import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from tools import update_excel_rates as engine

# Rate package of the director-approved baseline, named in cell A1 of the worksheet.
BASELINE_PACKAGE = "INCLUSIVE FP"


def check_rate_package(workbook_path: Path, worksheet: str = "Sheet1") -> str:
    """Return the A1 package title; raise ValueError when the workbook is another package (e.g. POA)."""
    book = engine.openpyxl.load_workbook(workbook_path, read_only=True)
    try:
        title = str(book[worksheet]["A1"].value or "").strip()
    finally:
        book.close()
    # A1 reads "Rental rates for packages: INCLUSIVE FP"; the name after the colon must match exactly.
    if title.rsplit(":", 1)[-1].strip().upper() != BASELINE_PACKAGE:
        raise ValueError(f"Baseline is not the {BASELINE_PACKAGE} rate package (A1: {title or '(empty)'})")
    return title


def check_band_evidence_days(config: dict, workbook_path: Path) -> None:
    """Fail before collection, not hours later in the Excel step, when `duration_band_evidence_days`
    names a band that is not a workbook column or lists lengths outside it."""
    evidence = config.get("duration_band_evidence_days") or {}
    if not isinstance(evidence, dict):
        raise ValueError("duration_band_evidence_days must be an object keyed by workbook band, e.g. \"8-20\".")
    book = engine.openpyxl.load_workbook(workbook_path, read_only=True)
    try:
        columns = engine.get_duration_columns(book[config.get("worksheet") or "Sheet1"], config)
    finally:
        book.close()
    bands = {label: (low, high) for _col, label, low, high in columns.values()}
    for band in evidence:
        if band not in bands:
            raise ValueError(f"duration_band_evidence_days band {band} is not a workbook column ({', '.join(bands)}).")
        engine.get_band_evidence_days(config, {"duration_band": band, "duration_min_days": bands[band][0],
                                               "duration_max_days": bands[band][1]})
    engine.get_api_bucket_required_days(config)


def validate_inputs(config_path: Path, workbook_path: Path) -> dict:
    config_path = config_path.resolve()
    config = engine.load_config(config_path)
    for field in ("pricing_rules_file", "baseline_manifest_file"):
        path = Path(config.get(field) or "")
        if not path.is_absolute():
            path = config_path.parent / path
        if not path.is_file():
            raise FileNotFoundError(f"Missing production {field}: {path}")
        config[field] = str(path)
    if not config.get("location_zones"):
        raise ValueError("Production validation requires the complete location registry")
    engine.get_pricing_policy(config)
    engine.resolve_apply_groups(config, None)
    engine.get_protected_rate_periods(config)
    engine.get_mandatory_zone_floors(config)
    engine.get_mandatory_group_floors(config)
    scoped = engine.get_mandatory_scoped_floors(config)
    engine.get_location_type_floors(config)
    engine.get_api_only_constraint_rental_days(config)
    package = check_rate_package(workbook_path, config.get("worksheet") or "Sheet1")
    check_band_evidence_days(config, workbook_path)
    digest = engine.sha256_file(workbook_path)
    confirmation = engine.load_baseline_confirmation(config, digest)
    return {"status": "ok", "scoped_rule_count": len(scoped),
            "registered_zone_count": len({zone for values in config["location_zones"].values() for zone in values}),
            "baseline_sha256": digest, "baseline_status": confirmation["status"], "rate_package": package}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=ROOT / "excel-rate-update.config.example.json")
    parser.add_argument("--workbook", type=Path, default=ROOT / "input/mm-cars-rental-rates-inclusive-fp.xlsx")
    args = parser.parse_args()
    print(json.dumps(validate_inputs(args.config, args.workbook)))


if __name__ == "__main__":
    main()
