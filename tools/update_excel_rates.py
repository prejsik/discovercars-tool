#!/usr/bin/env python3
"""Update MM Cars Rental rate workbook from scraper pricing recommendations."""

from __future__ import annotations

import argparse
import calendar
import gc
import hashlib
import json
import math
import posixpath
import re
from array import array
from bisect import bisect_left, bisect_right
from collections import defaultdict
from copy import copy
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from functools import lru_cache
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from textwrap import wrap
from typing import Any, Iterator
from urllib.parse import urlsplit
from xml.etree import ElementTree
from zipfile import ZipFile
from zoneinfo import ZoneInfo

try:
    import openpyxl
    from openpyxl.cell.cell import Cell, ERROR_CODES, ILLEGAL_CHARACTERS_RE
    from openpyxl.comments import Comment
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.styles.cell_style import StyleArray
    from openpyxl.utils import get_column_letter
    from openpyxl.utils.cell import coordinate_to_tuple
except ImportError as exc:  # pragma: no cover - runtime environment guard
    raise SystemExit("Missing dependency: openpyxl. Install it with: pip install openpyxl") from exc

_ERROR_CODES = frozenset(ERROR_CODES)

try:
    from tools.excel_fast_io import (
        fast_load_workbook,
        fast_save_workbook,
        write_import_package_from_precomputed,
    )
except ImportError:
    from excel_fast_io import (  # type: ignore[no-redef]
        fast_load_workbook,
        fast_save_workbook,
        write_import_package_from_precomputed,
    )

_ARRAY_NEW = array.__new__
_CELL_NEW = Cell.__new__
_COL_LETTER_CACHE: dict[int, str] = {i: get_column_letter(i) for i in range(1, 200)}


def _col_letter(col: int) -> str:
    return _COL_LETTER_CACHE.get(col) or get_column_letter(col)


def _cell_value(cells: dict[tuple[int, int], Any], row: int, col: int) -> Any:
    cell = cells.get((row, col))
    return cell._value if cell is not None else None


def _fast_set_cell_value(cell: Cell, value: Any) -> None:
    """Assign value directly to an openpyxl Cell for common safe primitives; delegate others."""
    if value is None:
        cell._value = None
        cell.data_type = "n"
        return
    t = type(value)
    if t is int or t is float:
        cell._value = value
        cell.data_type = "n"
        return
    if t is str:
        if not value:
            cell._value = ""
            cell.data_type = "s"
            return
        if (
            len(value) <= 32767
            and value[0] != "="
            and value not in _ERROR_CODES
            and ILLEGAL_CHARACTERS_RE.search(value) is None
        ):
            cell._value = value
            cell.data_type = "s"
            return
    cell.value = value


def _set_cell_fill_hex(cell: Any, hex_color: str, fill_id_cache: dict[str, int], workbook: Any) -> None:
    fill_id = fill_id_cache.get(hex_color)
    if fill_id is None:
        fill_id = workbook._fills.add(PatternFill(fill_type="solid", fgColor=hex_color))
        fill_id_cache[hex_color] = fill_id
    if not cell._style:
        cell._style = StyleArray()
    cell._style.fillId = fill_id


# A full price list keeps over a million cells alive. By default Python rescans them all again and
# again while they are being created; collecting less often saves about a fifth of the time.
gc.set_threshold(200_000, 50, 100)


DEFAULT_CONFIG = {
    "worksheet": "Sheet1",
    "header_row": 4,
    "data_start_row": 5,
    "duration_min_row": 2,
    "duration_max_row": 3,
    "columns": {
        "group": 1,
        "zone": 4,
        "booking_end_date": 6,
        "pickup_start_date": 7,
        "pickup_end_date": 8,
        "rate_start": 9,
    },
    "location_zones": {},
    "apply_groups": ["CDMV", "CGAV", "CWAV", "CWMR", "EDAV", "EDMV"],
    "max_import_rows": None,
    "max_recommendation_duration_days": 20,
    "duration_band_evidence_max_days": {"8-20": 14},
    "broker_markup_learning": {"enabled": False},
    "excluded_groups": ["FVMD", "SWAV", "CFAV", "PDAH", "PDAV"],
    "omitted_group_zones": {"SZLO": ["FVMD"]},
    "protected_rate_periods": [],
    "excluded_group_highlights": {
        "SWAV": 150,
    },
    "group_rate_adjustments_pln_day": {
        "EDAV": 1,
        "EDMV": 1,
    },
    "group_price_parity": {
        "enabled": True,
        "base_groups": ["CDMV", "CGAV", "CWAV", "CWMR"],
        "premium_adjustments_pln_day": {
            "EDAV": 1,
            "EDMV": 1,
        },
    },
    "city_top1_airport_cap": {
        "enabled": True,
        "max_multiplier": 1.3,
        "recommendation_types": ["top1_gap", "force_top1_maintain", "force_top1_undercut"],
    },
    "normalize_pickup_end_to_start": True,
    "pickup_date_expansion": {
        "enabled": False,
        "start_date": "today",
        "end_date": "2027-01-31",
        "time_zone": "Europe/Warsaw",
    },
    "changed_positions_sheet": "Changed Positions",
    "recommendations_review_sheet": "Recommendations Review",
    "validation_sheet": "Validation",
    "pricing_rules_file": "pricing-rules.config.example.json",
    "minimum_rates": {
        "global_min_pln_day": 0,
        "scoped_overrides": [],
        "bands": [
            {"start_date": "2026-07-01", "end_date": "2026-08-30", "min_days": 1, "max_days": 7, "min_pln_day": 70},
            {"start_date": "2026-07-01", "end_date": "2026-08-30", "min_days": 8, "max_days": 20, "min_pln_day": 115},
            {"start_date": "2026-07-01", "end_date": "2026-08-30", "min_days": 21, "max_days": 35, "min_pln_day": 100},
        ],
    },
    "delta_color_scale": {
        "max_delta_pln_day": 30,
        "increase_light": "E2F0D9",
        "increase_dark": "00B050",
        "decrease_light": "F4CCCC",
        "decrease_dark": "C00000",
    },
    "delta_color_steps": {
        "thresholds_pln_day": [5, 10, 15, 20],
        "increase": ["E2F0D9", "C6E0B4", "A9D18E", "70AD47", "00B050"],
        "decrease": ["F4CCCC", "F8B4B4", "EA9999", "E06666", "C00000"],
    },
    "recommendation_colors": {
        "mandatory_zone_floor": "FCE4D6",
        "mandatory_group_floor": "FCE4D6",
        "top1_gap": "9DC3E6",
        "top3_small_decrease": "FFC7CE",
        "top1_undercut": "F4B183",
        "force_top1_maintain": "9DC3E6",
        "force_top1_undercut": "F4B183",
        "priority_top3": "FFC7CE",
    },
    "min_excel_change_pln_day": 0.01,
    "colors": {
        "increase": "C6EFCE",
        "decrease": "FFC7CE",
        "hold": "D9EAF7",
        "limited": "FCE4D6",
    },
}

LARGE_CHANGE_PLN_DAY = 40
CONFIRMED_BASELINE_STATUSES = {"confirmed_imported", "verified_live"}
MANDATORY_FLOOR_TYPES = {"mandatory_zone_floor", "mandatory_group_floor"}
# Keep the verifier's source-status aliases synchronized with verifyActiveRecommendationsDom.js.
VERIFIED_DOM_SOURCE_STATUSES = {
    "dom_confirmed", "api_dom_conflict_dom_used", "dom_fallback", "dom_only",
    "dom_recommendation_verified",
}
API_ONLY_CONSTRAINT_SOURCE_STATUSES = {
    "api_unverified", "dom_confirmed", "api_dom_conflict_dom_used", "dom_fallback", "dom_only",
}
CONFIRMED_DOM_VERIFICATION_STATUSES = {"confirmed", "confirmed_existing_dom"}
API_ONLY_ORIGINAL_RECOMMENDATION_TYPES = {
    "force_top1_maintain", "force_top1_undercut", "minimum_fallback",
}

PRICING_POLICY_PRECEDENCE = (
    "protected_dates", "class_allowlist", "required_evidence", "priority_top1",
    "scoped_floor", "zone_floor", "seasonal_floor", "city_airport_cap",
    "ranking_target", "premium_parity",
)


def load_json(path: Path) -> Any:
    with path.open("r", encoding="utf-8") as handle:
        return json.load(handle)


def get_pricing_rules(config: dict[str, Any]) -> dict[str, Any]:
    cached = config.get("_pricing_rules")
    if isinstance(cached, dict):
        return cached
    path = Path(str(config.get("pricing_rules_file") or "pricing-rules.config.example.json"))
    if not path.exists():
        return {
            "top1GapThresholdPlnDay": 10,
            "top1UndercutThresholdPlnDay": 10,
            "top3SmallDecreaseThresholdPlnDay": 10,
            "undercutBufferPlnDay": 1,
        }
    payload = load_json(path)
    return payload.get("pricing") or payload


def get_api_only_constraint_rental_days(config: dict[str, Any]) -> set[int]:
    pricing_rules = config.get("_pricing_rules")
    if not isinstance(pricing_rules, dict):
        pricing_rules = get_pricing_rules(config)
    if not isinstance(pricing_rules, dict):
        raise ValueError("Pricing rules must be a JSON object.")
    days = pricing_rules.get("apiOnlyConstraintRentalDays", [])
    allowed_days = {9, 11, 12}
    if (not isinstance(days, list)
            or any(type(day) is not int or day not in allowed_days for day in days)
            or len(days) != len(set(days))):
        raise ValueError("apiOnlyConstraintRentalDays must be a unique array of integer values from 9, 11 and 12.")
    return set(days)


def api_only_constraints_enabled(config: dict[str, Any], days: set[int]) -> bool:
    pricing_rules = config.get("_pricing_rules")
    if not isinstance(pricing_rules, dict):
        pricing_rules = get_pricing_rules(config)
    return bool(days) and pricing_rules.get("recommendedFallbackToMinimum") is True


def positive_finite_json_number(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        number = float(value)
    except OverflowError:
        return False
    return math.isfinite(number) and number > 0


def money_to_grosze(value: Any) -> int | None:
    number = parse_number(value)
    if number is None:
        return None
    try:
        cents = (Decimal(str(number)) * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP)
    except (InvalidOperation, ValueError):
        return None
    return int(cents)


def get_pricing_policy(config: dict[str, Any]) -> dict[str, Any]:
    policy = config.get("_pricing_policy")
    if policy is None:
        policy = get_pricing_rules(config).get("pricingPolicy") or {}
    precedence = policy.get("precedence", list(PRICING_POLICY_PRECEDENCE))
    conflict = policy.get("normalFloorCapConflict", "ignore_cap")
    # Reordering approved business rules needs a separate business decision.
    if precedence != list(PRICING_POLICY_PRECEDENCE) or conflict != "ignore_cap":
        raise ValueError("pricingPolicy must preserve the approved hierarchy and ignore the cap when it conflicts with a floor.")
    return {"precedence": precedence, "normalFloorCapConflict": conflict}


def priority_overrides_rule(target: dict[str, Any], group: Any, rule: str, config: dict[str, Any]) -> bool:
    precedence = get_pricing_policy(config)["precedence"]
    return priority_top1_applies(target, group, config) and precedence.index("priority_top1") < precedence.index(rule)


def merge_config(raw: dict[str, Any] | None) -> dict[str, Any]:
    raw = raw or {}
    for retired_rule in ("fixed_rate_groups", "mirrored_rate_groups", "competitor_evidence_sheet"):
        if raw.get(retired_rule):
            raise ValueError(f"{retired_rule} is no longer supported; use baseline rates and Recommendations Review.")
    merged = json.loads(json.dumps(DEFAULT_CONFIG))
    for key, value in raw.items():
        if isinstance(value, dict) and isinstance(merged.get(key), dict):
            merged[key].update(value)
        else:
            merged[key] = value
    return merged


def load_config(config_path: Path) -> dict[str, Any]:
    resolved_config_path = config_path.resolve()
    config = merge_config(load_json(resolved_config_path))
    config["_config_dir"] = str(resolved_config_path.parent)

    registry_file = str(config.get("location_registry_file") or "").strip()
    if not registry_file:
        return config

    registry_path = (resolved_config_path.parent / registry_file).resolve()
    registry = load_json(registry_path)
    if registry.get("schema_version") != 1 or not isinstance(registry.get("locations"), list):
        raise ValueError("Location registry must use schema_version 1 and contain a locations array.")

    location_zones: dict[str, list[str]] = {}
    locations_by_id: dict[str, str] = {}
    locations_by_city: dict[str, dict[str, list[dict[str, Any]]]] = defaultdict(lambda: defaultdict(list))
    zone_location_labels: dict[str, str] = {}
    zone_location_kinds: dict[str, str] = {}
    for location in registry["locations"]:
        location_id = str(location.get("id") or "").strip()
        label = str(location.get("scraper_label") or "").strip()
        city = normalize_key(location.get("city"))
        kind = normalize_key(location.get("kind"))
        zones = sorted({normalize_code(zone) for zone in location.get("zones", []) if normalize_code(zone)})
        if not location_id or not label or not city or kind not in {"airport", "city"} or not zones:
            raise ValueError(
                "Every registry location requires id, scraper_label, city, kind (airport/city), and at least one zone."
            )
        if location_id in locations_by_id or label in location_zones:
            raise ValueError(f"Duplicate location registry entry: {location_id or label}.")
        locations_by_id[location_id] = label
        location_zones[label] = zones
        if city and kind in {"airport", "city"}:
            locations_by_city[city][kind].append({"label": label, "zones": zones})
        for zone in zones:
            if zone in zone_location_labels and zone_location_labels[zone] != label:
                raise ValueError(f"Zone {zone} belongs to more than one registry location.")
            zone_location_labels[zone] = label
            zone_location_kinds[zone] = kind

    for alias, zones in (registry.get("aliases") or {}).items():
        normalized_zones = sorted({normalize_code(zone) for zone in zones if normalize_code(zone)})
        if not str(alias).strip() or not normalized_zones:
            raise ValueError("Every location alias requires a name and at least one zone.")
        location_zones[str(alias)] = normalized_zones

    daily_locations = []
    for location_id in (registry.get("profiles") or {}).get("daily", []):
        if location_id not in locations_by_id:
            raise ValueError(f"Daily location profile references unknown location id: {location_id}.")
        daily_locations.append(locations_by_id[location_id])

    zone_mirrors = {
        normalize_code(source): normalize_code(target)
        for source, target in (registry.get("zone_mirrors") or {}).items()
        if normalize_code(source) and normalize_code(target)
    }

    def canonical_zone(zone: str) -> str:
        current = normalize_code(zone)
        seen: set[str] = set()
        while current in zone_mirrors:
            if current in seen:
                raise ValueError(f"Cycle detected in zone_mirrors at {current}.")
            seen.add(current)
            current = zone_mirrors[current]
        return current

    for zone in zone_mirrors:
        canonical = canonical_zone(zone)
        if canonical not in zone_location_kinds:
            raise ValueError(f"Zone mirror {zone} references an unregistered location: {canonical}.")
        if zone in zone_location_kinds and zone_location_kinds[zone] != zone_location_kinds[canonical]:
            raise ValueError(f"Zone mirror {zone} has a conflicting registry kind.")
        zone_location_kinds[zone] = zone_location_kinds[canonical]

    city_zone_airport_zones: dict[str, list[str]] = {}
    for locations in locations_by_city.values():
        airport_zones = sorted({
            canonical_zone(zone)
            for location in locations.get("airport", [])
            for zone in location["zones"]
        })
        if not airport_zones:
            continue
        for location in locations.get("city", []):
            for zone in location["zones"]:
                city_zone_airport_zones[zone] = airport_zones

    config["location_zones"] = location_zones
    config["daily_locations"] = daily_locations
    config["zone_mirrors"] = zone_mirrors
    zone_seeds = {
        normalize_code(target): normalize_code(source)
        for target, source in (registry.get("zone_seeds") or {}).items()
    }
    for target, source in zone_seeds.items():
        if target not in zone_location_labels or source not in zone_location_labels or target == source or source in zone_seeds:
            raise ValueError(f"Invalid baseline zone seed: {target}/{source}.")
    config["zone_seeds"] = zone_seeds
    config["city_zone_airport_zones"] = city_zone_airport_zones
    config["zone_location_labels"] = zone_location_labels
    config["zone_location_kinds"] = zone_location_kinds
    config["location_registry_path"] = str(registry_path)
    return config


def load_baseline_confirmation(config: dict[str, Any], input_workbook_sha256: str) -> dict[str, Any]:
    manifest_file = str(config.get("baseline_manifest_file") or "").strip()
    legacy_expected_hash = str(config.get("baseline_workbook_sha256") or "").strip().lower()

    if manifest_file:
        config_dir = Path(str(config.get("_config_dir") or "."))
        manifest_path = (config_dir / manifest_file).resolve()
        if not manifest_path.exists():
            raise ValueError(f"Baseline manifest not found: {manifest_path}")
        manifest = load_json(manifest_path)
        status = str(manifest.get("status") or "").strip().lower()
        expected_hash = str(manifest.get("workbook_sha256") or "").strip().lower()
        if not expected_hash:
            raise ValueError("Baseline manifest does not contain workbook_sha256.")
        if input_workbook_sha256.lower() != expected_hash:
            raise ValueError(
                "Input workbook does not match the baseline manifest; no workbook changes were made. "
                f"Expected {expected_hash}, got {input_workbook_sha256}."
            )
        if status == "user_approved_baseline":
            if manifest.get("approved_by") != "user" or not manifest.get("approved_at"):
                raise ValueError("Baseline replacement requires explicit user approval.")
            return {
                "status": status, "confirmed": False, "recommendation_eligible": True,
                "calibration_eligible": False, "workbook_sha256": expected_hash,
                "approved_at": manifest["approved_at"], "approved_by": manifest["approved_by"],
                "manifest_path": str(manifest_path),
            }
        approved_extension = status == "user_approved_extension"
        approved_floor_correction = status == "user_approved_floor_correction"
        approved_rate_correction = status == "user_approved_rate_correction"
        approved_adjustment = approved_extension or approved_floor_correction or approved_rate_correction
        if approved_adjustment:
            source = manifest.get("source_baseline") or {}
            if (
                manifest.get("approved_by") != "user"
                or not manifest.get("approved_at")
                or not isinstance(source, dict)
                or source.get("status") not in (
                    {*CONFIRMED_BASELINE_STATUSES, "user_supplied"} if approved_rate_correction
                    else CONFIRMED_BASELINE_STATUSES
                )
                or not re.fullmatch(r"[0-9a-f]{64}", str(source.get("workbook_sha256") or ""))
            ):
                raise ValueError("Baseline adjustment requires explicit user approval and valid source provenance.")
            if approved_extension and (not isinstance(manifest.get("zone_additions"), dict)
                                       or not manifest["zone_additions"]):
                raise ValueError("Baseline extension requires explicit user approval and zone additions.")
            if approved_floor_correction:
                corrections = manifest.get("floor_corrections")
                if (not isinstance(corrections, dict) or not corrections
                    or any(zone not in (config.get("zone_location_labels") or {}) for zone in corrections)):
                    raise ValueError("Approved baseline floor correction requires registered zones and duration bands.")
                validate_mandatory_zone_floors(corrections)
            if approved_rate_correction:
                corrections = manifest.get("rate_corrections")
                if not isinstance(corrections, list) or not corrections:
                    raise ValueError("Approved rate correction requires explicit rate_corrections.")
                for correction in corrections:
                    if not isinstance(correction, dict):
                        raise ValueError("Rate correction must be an object.")
                    try:
                        start = date.fromisoformat(correction["start_date"])
                        end = date.fromisoformat(correction["end_date"])
                        rate = correction["rate_pln_day"]
                    except (KeyError, TypeError, ValueError) as exc:
                        raise ValueError("Rate correction requires valid pickup dates and rate.") from exc
                    if (not re.fullmatch(r"[A-Z0-9]{4}", str(correction.get("group") or ""))
                        or end < start or isinstance(rate, bool) or not isinstance(rate, (int, float))
                        or not math.isfinite(rate) or rate <= 0
                        or correction.get("all_duration_bands") is not True):
                        raise ValueError("Invalid group, dates, rate or duration scope in rate correction.")
        elif status not in CONFIRMED_BASELINE_STATUSES:
            raise ValueError(
                "Baseline workbook is not confirmed as imported. "
                f"Current status: {status or 'missing'}."
            )
        return {
            "status": status,
            "confirmed": not approved_adjustment,
            "recommendation_eligible": True,
            "calibration_eligible": not approved_adjustment,
            "workbook_sha256": expected_hash,
            "confirmed_at": manifest.get("confirmed_at"),
            "confirmed_by": manifest.get("confirmed_by"),
            "manifest_path": str(manifest_path),
            **({
                "approved_at": manifest["approved_at"],
                "approved_by": manifest["approved_by"],
                "source_baseline": manifest["source_baseline"],
                **({"zone_additions": manifest["zone_additions"]} if approved_extension
                   else {"rate_corrections": manifest["rate_corrections"]} if approved_rate_correction
                   else {"floor_corrections": manifest["floor_corrections"]}),
            } if approved_adjustment else {}),
        }

    if legacy_expected_hash and input_workbook_sha256.lower() != legacy_expected_hash:
        raise ValueError(
            "Input workbook does not match the confirmed baseline hash; no workbook changes were made. "
            f"Expected {legacy_expected_hash}, got {input_workbook_sha256}."
        )

    return {
        "status": "legacy_confirmed" if legacy_expected_hash else "legacy_unmanaged",
        "confirmed": bool(legacy_expected_hash),
        "calibration_eligible": True,
        "workbook_sha256": legacy_expected_hash or input_workbook_sha256,
        "confirmed_at": None,
        "confirmed_by": None,
        "manifest_path": None,
    }


def parse_date_value(value: Any) -> date | None:
    if value is None:
        return None
    t = type(value)
    if t is str:
        return parse_date_text(value)
    if t is date:
        return value
    if t is datetime:
        return value.date()
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    return parse_date_text(str(value))


# A workbook repeats a few hundred distinct dates across more than a million reads.
@lru_cache(maxsize=4096)
def parse_date_text(value: str) -> date | None:
    text = value.strip()
    if not text:
        return None
    if "T" in text:
        text = text.split("T", 1)[0]

    for fmt in ("%Y-%m-%d", "%d-%m-%y", "%d-%m-%Y"):
        try:
            return datetime.strptime(text, fmt).date()
        except ValueError:
            continue
    return None


def resolve_config_date(value: Any, time_zone: str) -> date:
    text = str(value or "today").strip().lower()
    if text == "today":
        return datetime.now(ZoneInfo(time_zone)).date()

    parsed = parse_date_value(value)
    if parsed is None:
        raise ValueError(f"Invalid pickup date expansion date: {value!r}")
    return parsed


def add_calendar_months(value: date, months: int) -> date:
    if months < 0:
        raise ValueError("pickup_date_expansion.months_ahead must not be negative.")
    month_index = value.month - 1 + months
    year = value.year + month_index // 12
    month = month_index % 12 + 1
    day = min(value.day, calendar.monthrange(year, month)[1])
    return date(year, month, day)


def iter_dates_inclusive(start_date: date, end_date: date) -> Iterator[date]:
    current = start_date
    while current <= end_date:
        yield current
        current += timedelta(days=1)


def format_pickup_date_like_template(value: date, template_value: Any) -> Any:
    if isinstance(template_value, datetime):
        return datetime.combine(value, template_value.time())
    if isinstance(template_value, date):
        return value
    return value.strftime("%d-%m-%y")


def parse_number(value: Any) -> float | None:
    if value is None:
        return None
    t = type(value)
    if t is int:
        return float(value)
    if t is float:
        return value if math.isfinite(value) else None
    if isinstance(value, (int, float)) and math.isfinite(float(value)):
        return float(value)
    text = str(value).strip().replace(" ", "").replace(",", ".")
    if not text:
        return None
    try:
        parsed = float(text)
    except ValueError:
        return None
    return parsed if math.isfinite(parsed) else None


def build_change_statistics(changes: list[dict[str, Any]]) -> dict[str, Any]:
    deltas = [parse_number(change.get("delta")) for change in changes]
    increases = [delta for delta in deltas if delta is not None and delta > 0]
    decreases = [delta for delta in deltas if delta is not None and delta < 0]
    return {
        "increase_count": len(increases),
        "decrease_count": len(decreases),
        "average_increase_pln_day": round(sum(increases) / len(increases), 2) if increases else None,
        "average_decrease_pln_day": round(sum(decreases) / len(decreases), 2) if decreases else None,
    }


def normalize_key(value: Any) -> str:
    return str(value or "").strip().lower()


def normalize_code(value: Any) -> str:
    if type(value) is str:
        return value.strip().upper()
    if value is None:
        return ""
    return str(value).strip().upper()


def get_duration_columns(ws: Any, config: dict[str, Any]) -> dict[int, tuple[int, str, int, int]]:
    min_row = int(config["duration_min_row"])
    max_row = int(config["duration_max_row"])
    rate_start = int(config["columns"]["rate_start"])
    duration_columns: dict[int, tuple[int, str]] = {}

    for col in range(rate_start, ws.max_column + 1):
        min_days = parse_number(ws.cell(min_row, col).value)
        max_days = parse_number(ws.cell(max_row, col).value)
        if min_days is None or max_days is None:
            continue

        left = int(min_days)
        right = int(max_days)
        label = str(left) if left == right else f"{left}-{right}"
        for duration in range(left, right + 1):
            duration_columns[duration] = (col, label, left, right)

    return duration_columns


def load_recommendation_items(path: Path) -> list[dict[str, Any]]:
    payload = load_json(path)
    if isinstance(payload, list):
        return payload
    if isinstance(payload, dict) and isinstance(payload.get("decisions"), list):
        return payload["decisions"]
    if isinstance(payload, dict) and isinstance(payload.get("recommendations"), list):
        return payload["recommendations"]
    raise ValueError("Recommendations file must be a list or an object with a 'decisions' or 'recommendations' list.")


def get_recommendation_scope_dates(recommendations: list[dict[str, Any]]) -> set[date]:
    dates: set[date] = set()
    for recommendation in recommendations:
        pickup_date = parse_date_value(
            recommendation.get("start_date") or recommendation.get("pickup_date")
        )
        if pickup_date is not None:
            dates.add(pickup_date)
    return dates


def build_change_date_scope(changes: list[dict[str, Any]]) -> dict[str, Any]:
    intervals = sorted((parse_date_value(change["pickup_date"]),
                        parse_date_value(change.get("pickup_end_date") or change["pickup_date"]))
                       for change in changes)
    merged: list[tuple[date, date]] = []
    for start, end in intervals:
        if merged and (start - merged[-1][1]).days <= 1:
            merged[-1] = (merged[-1][0], max(merged[-1][1], end))
        else:
            merged.append((start, end))
    return {
        "start_date": merged[0][0].isoformat() if merged else None,
        "end_date": merged[-1][1].isoformat() if merged else None,
        "date_count": sum((end - start).days + 1 for start, end in merged),
    }


def filter_recommendations_to_pickup_date_range(
    recommendations: list[dict[str, Any]],
    config: dict[str, Any],
    expansion_summary: dict[str, Any],
) -> tuple[list[dict[str, Any]], int]:
    if not expansion_summary.get("enabled"):
        return recommendations, 0

    settings = config.get("pickup_date_expansion") or {}
    source_ranges = expansion_summary.get("mode") == "source_ranges"
    start_date = parse_date_value(expansion_summary.get("pickup_cutoff_date")) if source_ranges else (
        parse_date_value(expansion_summary.get("start_date"))
        if settings.get("drop_rows_before_start_date")
        else None
    )
    end_date = (
        parse_date_value(expansion_summary.get("end_date"))
        if not source_ranges and settings.get("drop_rows_after_end_date")
        else None
    )
    filtered: list[dict[str, Any]] = []
    removed_count = 0
    for recommendation in recommendations:
        pickup_date = parse_date_value(
            recommendation.get("start_date") or recommendation.get("pickup_date")
        )
        if pickup_date is not None and (
            (start_date is not None and pickup_date < start_date)
            or (end_date is not None and pickup_date > end_date)
        ):
            removed_count += 1
            continue
        filtered.append(recommendation)
    return filtered, removed_count


def is_accepted_value(value: Any) -> bool:
    text = str(value or "").strip().lower()
    return text in {"1", "yes", "y", "true", "tak", "t", "x", "accepted", "accept"}


def get_acceptance_key(
    scenario_id: Any,
    location: Any,
    pickup_date: Any,
    duration_band: Any,
) -> tuple[str, str, str, str]:
    parsed_date = parse_date_value(pickup_date)
    return (
        normalize_key(scenario_id),
        normalize_key(location),
        parsed_date.isoformat() if parsed_date else normalize_key(pickup_date),
        normalize_key(duration_band),
    )


def load_acceptance_keys(path: Path, sheet_name: str) -> set[tuple[str, str, str, str]]:
    workbook = openpyxl.load_workbook(path, read_only=True, data_only=True)
    if sheet_name not in workbook.sheetnames:
        raise ValueError(f"Acceptance workbook does not contain sheet '{sheet_name}'.")

    ws = workbook[sheet_name]
    headers = {
        normalize_key(cell.value): index
        for index, cell in enumerate(ws[1], start=1)
        if cell.value not in (None, "")
    }

    def header_col(*names: str) -> int | None:
        for name in names:
            col = headers.get(normalize_key(name))
            if col:
                return col
        return None

    accept_col = header_col("Accept?", "Akceptacja?")
    if not accept_col:
        raise ValueError("Acceptance sheet must contain an 'Accept?' or 'Akceptacja?' column.")

    scenario_col = header_col("Scenario ID", "ID scenariusza")
    location_col = header_col("Location", "Lokalizacja")
    pickup_col = header_col("Pickup date", "Data odbioru")
    duration_col = header_col("Duration band", "Przedzial duration")

    accepted: set[tuple[str, str, str, str]] = set()
    for row in range(2, ws.max_row + 1):
        if not is_accepted_value(ws.cell(row, accept_col).value):
            continue
        accepted.add(
            get_acceptance_key(
                ws.cell(row, scenario_col).value if scenario_col else "",
                ws.cell(row, location_col).value if location_col else "",
                ws.cell(row, pickup_col).value if pickup_col else "",
                ws.cell(row, duration_col).value if duration_col else "",
            )
        )
    return accepted


def resolve_apply_groups(config: dict[str, Any], cli_groups: str | None) -> set[str]:
    raw_groups: Any = config.get("apply_groups")
    if isinstance(raw_groups, str):
        if raw_groups.strip().lower() == "all":
            raise ValueError("Set apply_groups to an explicit list; wildcard class permissions are not allowed.")
        values = [item.strip() for item in raw_groups.split(",")]
    else:
        values = [str(item).strip() for item in raw_groups or []]

    groups = {normalize_code(item) for item in values if str(item).strip()}
    if not groups:
        raise ValueError("Set apply_groups to a non-empty explicit list of car groups.")
    if cli_groups is None or cli_groups.strip().lower() == "all":
        return groups
    requested = {normalize_code(item) for item in cli_groups.split(",") if item.strip()}
    if not requested:
        raise ValueError("--groups must select at least one approved car group.")
    unauthorized = requested - groups
    if unauthorized:
        raise ValueError("--groups cannot authorize classes outside apply_groups: " + ", ".join(sorted(unauthorized)))
    return requested


def group_is_allowed(group: Any, allowed_groups: set[str]) -> bool:
    return normalize_code(group) in allowed_groups


def group_is_excluded(group: Any, config: dict[str, Any]) -> bool:
    cached = config.get("_excluded_groups_set")
    if cached is not None:
        return normalize_code(group) in cached
    excluded = {normalize_code(item) for item in config.get("excluded_groups", [])}
    return normalize_code(group) in excluded


def get_omitted_group_zones(config: dict[str, Any]) -> set[tuple[str, str]]:
    cached = config.get("_omitted_group_zones")
    if cached is not None:
        return cached
    return {
        (normalize_code(group), normalize_code(zone))
        for zone, groups in (config.get("omitted_group_zones") or {}).items()
        for group in groups
    }


def priority_top1_applies(target: dict[str, Any], group: Any, config: dict[str, Any]) -> bool:
    parsed_rules = config.get("_priority_top1_rules_parsed")
    if parsed_rules is not None:
        if not parsed_rules:
            return False
        rule_id = target.get("priority_rule_id")
        if rule_id is None:
            return False
        pickup = parse_date_value(target.get("target_date") or target.get("pickup_date"))
        if pickup is None:
            return False
        band = (target.get("duration_min_days"), target.get("duration_max_days"))
        zone = normalize_code(target.get("zone"))
        grp = normalize_code(group)
        for rid, zones, has_wild, groups_set, start_d, end_d, bands_set in parsed_rules:
            if (rule_id == rid
                    and (has_wild or zone in zones)
                    and grp in groups_set
                    and start_d <= pickup <= end_d
                    and band in bands_set):
                return True
        return False
    for rule in config.get("_priority_top1_rules", []):
        pickup = parse_date_value(target.get("target_date") or target.get("pickup_date"))
        band = [target.get("duration_min_days"), target.get("duration_max_days")]
        if (target.get("priority_rule_id") == rule["id"]
            and ("*" in rule["zones"] or normalize_code(target.get("zone")) in rule["zones"])
            and normalize_code(group) in rule["groups"]
            and pickup is not None
            and parse_date_value(rule["startDate"]) <= pickup <= parse_date_value(rule["endDate"])
            and band in rule["durationBands"]):
            return True
    return False


def get_protected_rate_periods(config: dict[str, Any]) -> list[tuple[date, date]]:
    cached = config.get("_protected_rate_periods")
    if cached is not None:
        return cached
    periods: list[tuple[date, date]] = []
    for item in config.get("protected_rate_periods") or []:
        settings = item if isinstance(item, dict) else {}
        start_date = parse_date_value(settings.get("start_date"))
        end_date = parse_date_value(settings.get("end_date"))
        if start_date is None or end_date is None or start_date > end_date:
            raise ValueError("Invalid protected_rate_periods configuration.")
        periods.append((start_date, end_date))
    return periods


def date_is_rate_protected(value: Any, periods: list[tuple[date, date]]) -> bool:
    parsed = value if isinstance(value, date) else parse_date_value(value)
    return parsed is not None and any(start_date <= parsed <= end_date for start_date, end_date in periods)


def get_excluded_group_highlight_threshold(group: Any, config: dict[str, Any]) -> float | None:
    cached = config.get("_excluded_group_highlights")
    if cached is not None:
        return cached.get(normalize_code(group))
    highlights = {
        normalize_code(key): parse_number(value)
        for key, value in (config.get("excluded_group_highlights") or {}).items()
    }
    return highlights.get(normalize_code(group))


def get_group_rate_adjustment(group: Any, config: dict[str, Any]) -> float:
    cached = config.get("_group_rate_adjustments")
    if cached is not None:
        return cached.get(normalize_code(group), 0.0)
    adjustments = {
        normalize_code(key): parse_number(value) or 0
        for key, value in (config.get("group_rate_adjustments_pln_day") or {}).items()
    }
    return float(adjustments.get(normalize_code(group), 0))


def get_group_price_parity(config: dict[str, Any]) -> tuple[list[str], dict[str, float]] | None:
    if "_group_price_parity" in config:
        return config["_group_price_parity"]
    parity = config.get("group_price_parity") or {}
    if parity.get("enabled") is False:
        return None

    base_groups = [normalize_code(item) for item in parity.get("base_groups", []) if normalize_code(item)]
    premium_adjustments = {
        normalize_code(key): float(parse_number(value) or 0)
        for key, value in (parity.get("premium_adjustments_pln_day") or {}).items()
        if normalize_code(key)
    }
    if not base_groups or not premium_adjustments:
        return None
    return base_groups, premium_adjustments


def get_city_top1_airport_cap(config: dict[str, Any]) -> tuple[float, set[str]] | None:
    if "_city_top1_airport_cap" in config:
        return config["_city_top1_airport_cap"]
    settings = config.get("city_top1_airport_cap") or {}
    if settings.get("enabled") is False:
        return None

    multiplier = parse_number(settings.get("max_multiplier")) or 1.3
    if multiplier < 1:
        raise ValueError("city_top1_airport_cap.max_multiplier must be at least 1.")
    recommendation_types = {
        str(item).strip()
        for item in settings.get("recommendation_types", [])
        if str(item).strip()
    }
    if not recommendation_types:
        return None
    return float(multiplier), recommendation_types


def target_matches_recommendation_types(target: dict[str, Any], recommendation_types: set[str]) -> bool:
    source_types = {
        str(item).strip()
        for item in target.get("source_recommendation_types", [])
        if str(item).strip()
    }
    direct_type = str(target.get("recommendation_type") or "").strip()
    if direct_type:
        source_types.add(direct_type)
    return bool(source_types & recommendation_types)


def mm_already_holds_top1(target: dict[str, Any]) -> bool:
    """Return True when every active scenario of the duration band keeps an existing MM Top1."""
    source_types = {str(item).strip() for item in target.get("source_recommendation_types", []) if str(item).strip()}
    source_types = source_types or {str(target.get("recommendation_type") or "").strip()}
    return parse_number(target.get("mm_rank")) == 1 and source_types <= {"top1_gap", "force_top1_maintain"}


def get_applied_city_cap(cap_info: dict[str, Any]) -> float:
    """Return the base rate the city may not exceed: the airport cap or the kept baseline, if higher."""
    return float(cap_info.get("kept_baseline_base_rate_pln_day") or cap_info["base_rate_cap_pln_day"])


def get_force_top1_base_offset(target: dict[str, Any], config: dict[str, Any]) -> float:
    if target.get("recommendation_type") not in {
        "force_top1_maintain", "force_top1_undercut", "minimum_fallback", "priority_top3",
    }:
        return 0
    parity = get_group_price_parity(config)
    if parity is None:
        return 0
    _base_groups, premium_adjustments = parity
    return max([0, *premium_adjustments.values()])


def calculate_target_base_rate(
    target: dict[str, Any],
    current_base_equivalent: float | None,
    config: dict[str, Any],
) -> tuple[float, float, float, str]:
    minimum_rate, minimum_reason = get_minimum_rate(target, config)
    suggested_rate = float(target["suggested_rate_pln_day"]) - get_force_top1_base_offset(target, config)
    base_rate = max(suggested_rate, minimum_rate)
    if (
        target.get("duration_band_required_coverage_complete", target.get("duration_band_coverage_complete")) is False
        and current_base_equivalent is not None
        and base_rate > current_base_equivalent
        and minimum_rate <= current_base_equivalent
    ):
        base_rate = current_base_equivalent
    return base_rate, suggested_rate, minimum_rate, minimum_reason


def calculate_effective_target_rate(
    target: dict[str, Any], group: Any, old_rate: float | None, config: dict[str, Any],
    family_minimum: float = 0, cap_info: dict[str, Any] | None = None,
    cap_ignored: bool = False,
) -> dict[str, Any]:
    group_adjustment = get_group_rate_adjustment(group, config)
    current_base_equivalent = None if old_rate is None else old_rate - group_adjustment
    base_rate, suggested_rate, minimum_rate, minimum_reason = calculate_target_base_rate(
        {**target, "group": group}, current_base_equivalent, config,
    )
    if family_minimum > minimum_rate:
        minimum_rate = family_minimum
        base_rate = max(base_rate, family_minimum)
        minimum_reason = "Minimum powiazanych klas parytetu ma pierwszenstwo."
    uncapped_base_rate = base_rate
    city_airport_cap_applied = False
    city_airport_max_rate = None
    airport_reference_rate = None
    if cap_info is not None:
        base_rate_cap = float(cap_info["base_rate_cap_pln_day"])
        applied_cap = get_applied_city_cap(cap_info)
        city_airport_max_rate = round(applied_cap + group_adjustment, 2)
        airport_reference_rate = (cap_info.get("airport_rates_by_group") or {}).get(normalize_code(group))
        if not cap_ignored and minimum_rate > base_rate_cap + 0.001:
            raise ValueError(
                "Unresolved city Top1 airport cap/floor conflict; no workbook changes were saved. "
                f"{normalize_code(group)}/{target['zone']}/{target['target_date'].isoformat()} "
                f"{target['duration_band']}: floor {format_rate_for_comment(minimum_rate)} > "
                f"cap {format_rate_for_comment(base_rate_cap)}."
            )
        if not cap_ignored and base_rate > applied_cap:
            base_rate = applied_cap
            city_airport_cap_applied = True
    return {
        "base_rate": base_rate,
        "suggested_rate": suggested_rate,
        "minimum_rate": minimum_rate,
        "minimum_reason": minimum_reason,
        "uncapped_base_rate": uncapped_base_rate,
        "group_adjustment": group_adjustment,
        "new_rate": base_rate + group_adjustment,
        "city_airport_cap_active": cap_info is not None and not cap_ignored,
        "city_airport_cap_applied": city_airport_cap_applied,
        "city_airport_max_rate": city_airport_max_rate,
        "airport_reference_rate": airport_reference_rate,
        "city_airport_cap_baseline_kept": bool(cap_info and cap_info.get("kept_baseline_base_rate_pln_day")) and not cap_ignored,
    }


def classify_actual_action(old_rate: float | None, new_rate: float, fallback_action: str) -> str:
    if old_rate is None:
        return fallback_action
    if new_rate > old_rate:
        return "increase"
    if new_rate < old_rate:
        return "decrease"
    return "hold"


def predict_site_rate(rate: float, item: dict[str, Any]) -> float:
    multiplier = parse_number(item.get("broker_markup_multiplier")) or 1
    amount = parse_number(item.get("broker_markup_amount_pln_day")) or 0
    return round(rate * multiplier + amount, 2)


def target_for_group(target: dict[str, Any], group: Any) -> dict[str, Any]:
    supplement = parse_number((target.get("broker_markup_group_supplements_pln_day") or {}).get(normalize_code(group))) or 0
    if not supplement:
        return target
    adjusted = {**target, "broker_markup_amount_pln_day": (parse_number(target.get("broker_markup_amount_pln_day")) or 0) + supplement}
    for key in ("suggested_rate_pln_day", "maximum_import_rate_pln_day", "constraint_import_rate_pln_day"):
        value = parse_number(target.get(key))
        if value is not None:
            adjusted[key] = value - supplement
    if target.get("constraint_items"):
        adjusted["constraint_items"] = [target_for_group(item, group) for item in target["constraint_items"]]
    return adjusted


def format_broker_markup(change: dict[str, Any]) -> str:
    amount = parse_number(change.get("broker_markup_amount_pln_day"))
    if amount is not None:
        return f"{format_rate_for_comment(amount)} PLN/doba (staly)"
    return format_percent_for_comment(parse_number(change.get("broker_markup_percent")))


def evaluate_target_constraints(target: dict[str, Any], new_rate: float) -> dict[str, Any]:
    constraints = target.get("constraint_items") or [target]
    evaluated: list[dict[str, Any]] = []
    for item in constraints:
        site_cap = parse_number(item.get("site_cap_rate_pln_day"))
        if site_cap is None:
            site_cap = parse_number(item.get("site_target_rate_pln_day"))
        predicted = predict_site_rate(new_rate, item)
        satisfied = site_cap is not None and predicted <= site_cap + 0.01
        evaluated.append({
            "duration_days": item.get("rental_days"),
            "action": item.get("action"),
            "site_cap_rate": site_cap,
            "predicted_site_rate": predicted,
            "satisfied": satisfied,
        })

    unmet = [item for item in evaluated if not item["satisfied"]]
    predicted_values = [float(item["predicted_site_rate"]) for item in evaluated]
    return {
        "target_achievable": not unmet,
        "unmet_constraint_count": len(unmet),
        "unmet_constraints": unmet,
        "predicted_site_rate_min": min(predicted_values) if predicted_values else None,
        "predicted_site_rate_max": max(predicted_values) if predicted_values else None,
    }


def format_rate_for_comment(value: float | None) -> str:
    if value is None:
        return "puste"
    if float(value).is_integer():
        return str(int(value))
    return f"{value:.2f}"


def format_delta_for_comment(value: float | None) -> str:
    formatted = format_rate_for_comment(value)
    if value is not None and value > 0:
        return f"+{formatted}"
    return formatted


def format_percent_for_comment(value: float | None) -> str:
    if value is None:
        return ""
    if float(value).is_integer():
        return f"{int(value)}%"
    return f"{value:.2f}%"


def clamp(value: float, minimum: float, maximum: float) -> float:
    return max(minimum, min(maximum, value))


def parse_hex_color(value: Any) -> tuple[int, int, int]:
    text = str(value or "").strip().replace("#", "")
    if len(text) == 8:
        text = text[-6:]
    if len(text) != 6:
        text = "FFFFFF"
    return int(text[0:2], 16), int(text[2:4], 16), int(text[4:6], 16)


def interpolate_color(light: Any, dark: Any, ratio: float) -> str:
    start = parse_hex_color(light)
    end = parse_hex_color(dark)
    ratio = clamp(ratio, 0, 1)
    return "".join(f"{round(start[index] + (end[index] - start[index]) * ratio):02X}" for index in range(3))


def _get_delta_fill_hex(change: dict[str, Any], config: dict[str, Any]) -> str:
    delta = parse_number(change.get("delta"))
    if delta is None or delta == 0:
        color = (config.get("colors") or {}).get("hold", "D9EAF7")
        return str(color).replace("#", "")

    steps = config.get("delta_color_steps") or {}
    palette = steps.get("increase" if delta > 0 else "decrease") or []
    thresholds = [parse_number(item) for item in (steps.get("thresholds_pln_day") or [])]
    thresholds = [item for item in thresholds if item is not None]
    if palette:
        color_index = 0
        abs_delta = abs(delta)
        for threshold in thresholds:
            if abs_delta > threshold:
                color_index += 1
        color = palette[min(color_index, len(palette) - 1)]
        return str(color).replace("#", "")

    scale = config.get("delta_color_scale") or {}
    max_delta = parse_number(scale.get("max_delta_pln_day")) or 30
    ratio = abs(delta) / max_delta
    if delta > 0:
        return interpolate_color(scale.get("increase_light", "E2F0D9"), scale.get("increase_dark", "00B050"), ratio)
    return interpolate_color(scale.get("decrease_light", "F4CCCC"), scale.get("decrease_dark", "C00000"), ratio)


def get_delta_fill(change: dict[str, Any], config: dict[str, Any]) -> PatternFill:
    return PatternFill(fill_type="solid", fgColor=_get_delta_fill_hex(change, config))


def _get_recommendation_fill_hex(change: dict[str, Any], config: dict[str, Any]) -> str | None:
    recommendation_type = change.get("recommendation_type")
    color = (config.get("recommendation_colors") or {}).get(recommendation_type)
    if not color:
        return None
    return str(color).replace("#", "")


def get_recommendation_fill(change: dict[str, Any], config: dict[str, Any]) -> PatternFill | None:
    hex_color = _get_recommendation_fill_hex(change, config)
    if not hex_color:
        return None
    return PatternFill(fill_type="solid", fgColor=hex_color)


def append_city_top1_airport_cap_reason(change: dict[str, Any], reason: str) -> str:
    if change.get("city_top1_airport_cap_ignored"):
        return f"{reason} {change['city_top1_airport_cap_ignored_reason']}".strip()
    if not change.get("city_top1_airport_cap_active"):
        return reason
    if change.get("city_top1_airport_cap_baseline_kept"):
        return (
            f"{reason} MM jest juz Top1, wiec limit miasta wzgledem lotniska nie obniza stawki bazowej "
            f"{format_rate_for_comment(parse_number(change.get('city_top1_airport_max_rate')))} PLN, "
            "a tylko zatrzymuje podwyzke ponad nia."
        ).strip()
    multiplier = parse_number(change.get("city_top1_airport_max_multiplier")) or 1.3
    airport_location = change.get("airport_reference_location") or change.get("airport_reference_zone") or "lotnisko"
    airport_rate = format_rate_for_comment(parse_number(change.get("airport_reference_rate")))
    maximum_rate = format_rate_for_comment(parse_number(change.get("city_top1_airport_max_rate")))
    cap_text = (
        f"Dla oddzialu miejskiego obowiazuje dodatkowo limit {format_percent_for_comment((multiplier - 1) * 100)} "
        f"powyzej stawki {airport_location}: {airport_rate} PLN, czyli maksymalnie {maximum_rate} PLN."
    )
    return f"{reason} {cap_text}".strip()


def has_confirmed_competitor_recommended_evidence(item: dict[str, Any]) -> bool:
    ranking = item.get("recommended_ranking")
    if not isinstance(ranking, dict):
        return False
    if (ranking.get("status") != "confirmed" or ranking.get("sort") != "Recommended"
            or ranking.get("transmission") != "automatic"):
        return False

    offer = ranking.get("top_offer")
    if not isinstance(offer, dict) or offer.get("transmission") != "automatic" or offer.get("currency") != "PLN":
        return False
    raw_provider = offer.get("provider_name")
    if not isinstance(raw_provider, str) or not raw_provider.strip():
        return False
    provider = re.sub(r"\s+", " ", raw_provider).strip()
    normalized_provider = re.sub(r"[^a-z0-9]+", " ", provider.lower())
    if "mm cars rental" in normalized_provider:
        return False
    raw_total_price = offer.get("total_price")
    if isinstance(raw_total_price, bool) or not isinstance(raw_total_price, (int, float)):
        return False
    total_price = parse_number(raw_total_price)
    if total_price is None or total_price <= 0:
        return False

    observed_at = ranking.get("observed_at")
    if not isinstance(observed_at, str) or "T" not in observed_at:
        return False
    try:
        observed = datetime.fromisoformat(observed_at.replace("Z", "+00:00"))
    except ValueError:
        return False
    if observed.tzinfo is None or observed.utcoffset() is None:
        return False
    age_seconds = (datetime.now(timezone.utc) - observed.astimezone(timezone.utc)).total_seconds()
    return 0 <= age_seconds <= 12 * 60 * 60


def is_api_only_constraint_item(item: dict[str, Any]) -> bool:
    return ("api_recommendation_type" in item
            or "api_requires_popularity_verification" in item
            or item.get("recommendation_type") == "api_constraint_only"
            or item.get("verification_scope") == "api_only_constraint"
            or item.get("data_quality_status") == "api_constraint_only"
            or item.get("data_quality_status") == "api_constraint_unavailable")


def has_fresh_timezone_timestamp(value: Any) -> bool:
    if not isinstance(value, str) or "T" not in value:
        return False
    try:
        observed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return False
    if observed.tzinfo is None or observed.utcoffset() is None:
        return False
    age_seconds = (datetime.now(timezone.utc) - observed.astimezone(timezone.utc)).total_seconds()
    return 0 <= age_seconds <= 12 * 60 * 60


def is_mm_cars_provider_name(value: Any) -> bool:
    return (isinstance(value, str) and bool(value.strip())
            and "mm cars rental" in re.sub(r"[^a-z0-9]+", " ", value.lower()).strip())


def is_competitor_provider_name(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip()) and not is_mm_cars_provider_name(value)


def is_valid_api_only_constraint_item(item: dict[str, Any], api_days: set[int]) -> bool:
    required_null_fields = (
        "suggested_rate_pln_day", "site_target_rate_pln_day", "predicted_site_rate_pln_day",
    )
    if (item.get("action") != "hold"
            or item.get("recommendation_type") != "api_constraint_only"
            or item.get("verification_scope") != "api_only_constraint"
            or item.get("data_quality_status") != "api_constraint_only"
            or type(item.get("rental_days")) is not int
            or item.get("rental_days") not in api_days
            or item.get("duration_band") != "8-20"
            or item.get("duration_min_days") != 8
            or item.get("duration_max_days") != 20
            or item.get("target_rank", object()) is not None
            or not all(key in item and item[key] is None for key in required_null_fields)
            or item.get("requires_popularity_verification") is not False
            or not isinstance(item.get("api_recommendation_type"), str)
            or not item["api_recommendation_type"].strip()
            or item["api_recommendation_type"] not in API_ONLY_ORIGINAL_RECOMMENDATION_TYPES
            or not isinstance(item.get("api_requires_popularity_verification"), bool)):
        return False
    if any(re.match(r"^dom_.*(?:verif|status|repric)", str(key), re.IGNORECASE) for key in item):
        return False
    if (not positive_finite_json_number(item.get("maximum_import_rate_pln_day"))
            or (item.get("site_cap_rate_pln_day") is not None
                and not positive_finite_json_number(item.get("site_cap_rate_pln_day")))
            or not isinstance(item.get("currency"), str)
            or item["currency"].strip().upper() != "PLN"
            or not isinstance(item.get("source_validation_status"), str)
            or item.get("source_validation_status") not in API_ONLY_CONSTRAINT_SOURCE_STATUSES
            or not has_fresh_timezone_timestamp(item.get("source_generated_at"))):
        return False
    source_run_id = item.get("source_run_id")
    if not isinstance(source_run_id, str) or not source_run_id.strip():
        return False
    location = item.get("location")
    if not isinstance(location, str) or not normalize_key(location):
        return False
    if (not is_mm_cars_provider_name(item.get("mm_provider"))
            or not is_competitor_provider_name(item.get("benchmark_provider"))
            or not positive_finite_json_number(item.get("mm_rate_pln_day"))
            or not positive_finite_json_number(item.get("benchmark_rate_pln_day"))):
        return False
    return True


def is_confirmed_api_selected_item(item: dict[str, Any]) -> bool:
    return (not is_api_only_constraint_item(item)
            and item.get("action") in {"increase", "decrease"}
            and item.get("data_quality_status") == "ok"
            and isinstance(item.get("source_validation_status"), str)
            and item.get("source_validation_status") in VERIFIED_DOM_SOURCE_STATUSES
            and isinstance(item.get("dom_verification_status"), str)
            and item.get("dom_verification_status") in CONFIRMED_DOM_VERIFICATION_STATUSES
            and item.get("dom_verification_reasons") == []
            and ("requires_popularity_verification" not in item
                 or item.get("requires_popularity_verification") is False
                 or item.get("requires_popularity_verification") is None)
            and isinstance(item.get("currency"), str)
            and item["currency"].strip().upper() == "PLN"
            and is_mm_cars_provider_name(item.get("mm_provider"))
            and is_competitor_provider_name(item.get("benchmark_provider"))
            and has_fresh_timezone_timestamp(item.get("source_generated_at"))
            and has_fresh_timezone_timestamp(item.get("dom_verified_at"))
            and positive_finite_json_number(item.get("maximum_import_rate_pln_day"))
            and (item.get("site_cap_rate_pln_day") is None
                 or positive_finite_json_number(item.get("site_cap_rate_pln_day")))
            and positive_finite_json_number(item.get("mm_rate_pln_day"))
            and positive_finite_json_number(item.get("benchmark_rate_pln_day"))
            and isinstance(item.get("source_run_id"), str)
            and bool(item["source_run_id"].strip()))


def get_api_bucket_required_days(config: dict[str, Any]) -> set[int]:
    """Return the 8-20 lengths every API-only constraint bucket must contain exactly once.

    Follows `duration_band_evidence_days["8-20"]` (the lengths the schedule collects, e.g. 8, 11, 14);
    without that setting it keeps the historical full 8-14 coverage.
    """
    days = get_band_evidence_days(config, {"duration_band": "8-20", "duration_min_days": 8, "duration_max_days": 20})
    return set(days) if days is not None else set(range(8, 15))


def validate_api_only_constraint_bucket(
    candidates: list[dict[str, Any]], api_days: set[int], enabled: bool,
    required_days: set[int] | frozenset[int] = frozenset(range(8, 15)),
) -> tuple[bool, str]:
    """Check one Excel cell's 8-20 evidence when API-only constraint references are enabled.

    Per location: each `required_days` length and every other collected 8-20 length appears exactly once,
    every non-reference record is a fresh confirmed DOM recommendation, and all share one source_run_id.
    Use `get_api_bucket_required_days(config)` for `required_days`.
    """
    api_items = [item for item in candidates if item.get("_api_only_constraint_reference")]
    has_enabled_duration_band = enabled and any(item.get("duration_band") == "8-20" for item in candidates)
    if not api_items and not has_enabled_duration_band:
        return True, ""
    if not enabled:
        return False, "API-only constraint references are not enabled by pricing policy."
    if any(not is_valid_api_only_constraint_item(item, api_days) for item in api_items):
        return False, "API-only constraint record is malformed, stale, or outside the enabled 8-20 policy."

    by_location: dict[tuple[str, date, int], list[dict[str, Any]]] = defaultdict(list)
    for item in candidates:
        location = item.get("location")
        if not isinstance(location, str) or not normalize_key(location):
            return False, "API-only evidence has no canonical location identity."
        by_location[(normalize_key(location), item["target_date"], int(item["rate_col"]))].append(item)

    required_text = ",".join(str(day) for day in sorted(required_days))
    for items in by_location.values():
        required_items = [item for item in items if type(item.get("rental_days")) is int]
        if len(required_items) != len(items):
            return False, "API-only evidence requires an integer rental duration for every record in the cell."
        days = [item["rental_days"] for item in required_items]
        if not required_days <= set(days) or len(days) != len(set(days)):
            return False, (f"API-only evidence requires exactly one record for each duration {required_text} "
                           "(and no duplicate 8-20 duration) in the same location/date/cell.")
        for item in required_items:
            if (not item.get("_api_only_constraint_reference")
                    and not is_confirmed_api_selected_item(item)):
                return False, "Every non-reference 8-20 duration requires fresh, confirmed DOM recommendations."
        run_ids = [item.get("source_run_id") for item in required_items]
        if (any(not isinstance(run_id, str) or not run_id.strip() for run_id in run_ids)
                or len(set(run_ids)) != 1):
            return False, "API-only references and selected DOM evidence must share one nonempty source_run_id."

    return True, ""


def get_recommendation_reason_pl(change: dict[str, Any]) -> str:
    recommendation_type = change.get("recommendation_type")
    benchmark_provider = change.get("benchmark_provider") or "konkurent"
    benchmark_rate = format_rate_for_comment(parse_number(change.get("benchmark_rate")))
    if recommendation_type == "top1_gap":
        reason = (
            "MM Cars Rental jest na 1 miejscu, a druga oferta jest drozsza o co najmniej "
            "10 PLN/dzien. Cel jest ustawiony 1 PLN ponizej top2: "
            f"{benchmark_provider} ({benchmark_rate} PLN)."
        )
    elif recommendation_type == "priority_top3":
        target_rank = int(parse_number(change.get("target_rank")) or 3)
        reason = f"Top1 nieosiagalne przy floor. Cel top{target_rank}, 1 PLN ponizej konkurenta {benchmark_provider} ({benchmark_rate} PLN), bez limitu obnizki 10 PLN."
    elif recommendation_type == "top3_small_decrease":
        target_rank = int(parse_number(change.get("target_rank")) or 3)
        reason = (
            "Male obnizenie ceny, ponizej 10 PLN/dzien, pozwala przeskoczyc "
            f"rywala z top{target_rank}: {benchmark_provider} ({benchmark_rate} PLN)."
        )
    elif recommendation_type == "top1_undercut":
        reason = (
            "MM Cars Rental jest na 2 miejscu i brakuje mniej niz 10 PLN/dzien, "
            "zeby zostac top1. Cel jest ustawiony 1 PLN ponizej "
            f"benchmarku {benchmark_provider} ({benchmark_rate} PLN)."
        )
    elif recommendation_type == "force_top1_maintain":
        reason = (
            "MM Cars Rental jest top1. Cel utrzymuje top1 przy cenie 1 PLN ponizej "
            f"top2: {benchmark_provider} ({benchmark_rate} PLN)."
        )
    elif recommendation_type == "force_top1_undercut":
        reason = (
            "MM Cars Rental nie jest top1. Cel jest ustawiony 1 PLN ponizej "
            f"aktualnego top1: {benchmark_provider} ({benchmark_rate} PLN)."
        )
    elif recommendation_type == "minimum_fallback":
        ranking = change.get("recommended_ranking") or {}
        top_offer = ranking.get("top_offer") or {}
        provider = str(top_offer.get("provider_name") or benchmark_provider)
        reason = (
            f"Fallback do minimum ceny: {provider} jest pierwszy w sortowaniu Recommended; "
            "stawka wynika z obowiazujacego minimum, bez celu rankingowego."
        )
    else:
        reason = str(change.get("reason") or "")
    return append_city_top1_airport_cap_reason(change, reason)


def get_recommendation_outcome_pl(change: dict[str, Any]) -> str:
    if change.get("recommendation_type") == "mandatory_zone_floor":
        return "zgodnosc z minimum lokalizacji; bez celu rankingowego."
    if change.get("recommendation_type") == "mandatory_group_floor":
        return "zgodnosc z minimum klasy; bez celu rankingowego."
    if change.get("target_achievable") is False:
        outcome = "cel rankingowy nie jest gwarantowany przy finalnej stawce; pozycja wymaga kontroli."
        return outcome
    recommendation_type = change.get("recommendation_type")
    if recommendation_type == "group_parity":
        outcome = "spojnosc stawek grup bazowych oraz korekta skonfigurowanych grup premium."
    elif recommendation_type == "minimum_fallback":
        outcome = "stawka ograniczona do obowiazujacego minimum ceny; bez celu rankingowego."
    elif recommendation_type == "top1_gap":
        outcome = "utrzymanie top1 przy cenie 1 PLN ponizej top2."
    elif recommendation_type in {"top3_small_decrease", "priority_top3"}:
        target_rank = int(parse_number(change.get("target_rank")) or 3)
        outcome = f"top{target_rank} przy cenie 1 PLN ponizej rywala z top{target_rank}."
    elif recommendation_type == "top1_undercut":
        outcome = "top1 przy cenie 1 PLN ponizej obecnego top1."
    elif recommendation_type in {"force_top1_maintain", "force_top1_undercut"}:
        outcome = "top1 przy cenie 1 PLN ponizej najblizszego benchmarku."
    else:
        outcome = ""
    if change.get("city_top1_airport_cap_active") and not change.get("city_top1_airport_cap_baseline_kept"):
        multiplier = parse_number(change.get("city_top1_airport_max_multiplier")) or 1.3
        suffix = (
            " Cena oddzialu miejskiego pozostaje nie wyzsza niz "
            f"{format_percent_for_comment(multiplier * 100)} odpowiadajacej stawki lotniskowej."
        )
        outcome = f"{outcome}{suffix}".strip()
    return outcome


def get_minimum_rate(target: dict[str, Any], config: dict[str, Any]) -> tuple[float, str]:
    duration_min = int(parse_number(target.get("duration_min_days")) or parse_number(target.get("rental_days")) or 0)
    duration_max = int(parse_number(target.get("duration_max_days")) or duration_min)
    mandatory_minimum, _ = get_mandatory_floor(target.get("zone"), target.get("group"), duration_min, duration_max, config,
                                               target.get("pickup_date") or target.get("start_date") or target.get("target_date"))
    if mandatory_minimum is not None:
        return mandatory_minimum, "Obowiazkowe minimum lokalizacji lub klasy w zatwierdzonym zakresie dat."
    if priority_overrides_rule(target, target.get("group"), "scoped_floor", config):
        rule = next(r for r in config["_priority_top1_rules"] if r["id"] == target["priority_rule_id"])
        return float(rule["minimumRatePlnDay"]), f"Priorytet top1: minimum {rule['minimumRatePlnDay']} PLN brutto/dzien."
    rules = config.get("minimum_rates") or {}
    zone = normalize_code(target.get("zone"))
    group = normalize_code(target.get("group"))
    scoped_rates = []
    for override in rules.get("scoped_overrides") or []:
        if (
            ("*" in override.get("zones", []) or zone in {normalize_code(item) for item in override.get("zones", [])})
            and group in {normalize_code(item) for item in override.get("groups", [])}
            and duration_min == override.get("min_days")
            and duration_max == override.get("max_days")
        ):
            rate = parse_number(override.get("min_pln_day"))
            if rate is None or not math.isfinite(rate) or rate < 0:
                raise ValueError(f"Invalid scoped minimum rate for {zone}/{group}.")
            scoped_rates.append(rate)
    if scoped_rates:
        minimum = max(scoped_rates)
        return minimum, f"Minimum dla {zone}/{group}, duration {duration_min}-{duration_max}: {format_rate_for_comment(minimum)} PLN brutto/dzien."
    overrides = {normalize_code(key): value for key, value in (rules.get("zone_overrides_pln_day") or {}).items()}
    if zone in overrides:
        minimum = parse_number(overrides[zone])
        if minimum is None or not math.isfinite(minimum) or minimum < 0:
            raise ValueError(f"Invalid minimum rate override for zone {zone}.")
        return minimum, f"Minimum dla strefy {zone}: {format_rate_for_comment(minimum)} PLN brutto/dzien."
    minimum = parse_number(rules.get("global_min_pln_day")) or 0
    reason = f"Minimum globalne: {format_rate_for_comment(minimum)} PLN brutto/dzien." if minimum else ""

    target_date = target.get("target_date")
    matching_bands: list[tuple[float, str]] = []
    for band in rules.get("bands") or []:
        band_start = parse_date_value(band.get("start_date"))
        band_end = parse_date_value(band.get("end_date"))
        band_min_days = int(parse_number(band.get("min_days")) or 0)
        band_max_days = int(parse_number(band.get("max_days")) or band_min_days)
        band_rate = parse_number(band.get("min_pln_day"))
        if (
            isinstance(target_date, date)
            and band_start is not None
            and band_end is not None
            and band_start <= target_date <= band_end
            and duration_min <= band_max_days
            and duration_max >= band_min_days
            and band_rate is not None
        ):
            matching_bands.append((band_rate, f"{band_start.isoformat()} - {band_end.isoformat()}, duration {band_min_days}-{band_max_days} dni"))

    if matching_bands:
        band_rate, band_label = max(matching_bands, key=lambda item: item[0])
        if band_rate > minimum:
            minimum = band_rate
            reason = f"Minimum dla {band_label}: {format_rate_for_comment(minimum)} PLN brutto/dzien."
        return minimum, reason

    duration = int(parse_number(target.get("rental_days")) or 0)
    duration_min = int(parse_number(target.get("duration_min_days")) or duration)
    long_duration_min_days = int(parse_number(rules.get("long_duration_min_days")) or 21)
    long_duration_min_rate = parse_number(rules.get("long_duration_min_pln_day"))
    if long_duration_min_rate is not None and duration >= long_duration_min_days and long_duration_min_rate > minimum:
        minimum = long_duration_min_rate
        reason = f"Minimum dla duration od {long_duration_min_days} dni: {format_rate_for_comment(minimum)} PLN brutto/dzien."

    target_date = target.get("target_date")
    season_start = parse_date_value(rules.get("season_start"))
    season_end = parse_date_value(rules.get("season_end"))
    season_column_min_days = int(parse_number(rules.get("season_duration_column_min_days")) or 8)
    season_min_rate = parse_number(rules.get("season_min_pln_day"))
    if (
        isinstance(target_date, date)
        and season_start is not None
        and season_end is not None
        and season_start <= target_date <= season_end
        and duration_min >= season_column_min_days
        and season_min_rate is not None
        and season_min_rate > minimum
    ):
        minimum = season_min_rate
        reason = (
            f"Minimum sezonowe {season_start.isoformat()} - {season_end.isoformat()} "
            f"dla kolumn od {season_column_min_days} dni: {format_rate_for_comment(minimum)} PLN brutto/dzien."
        )

    return minimum, reason


def get_location_type_floors(config: dict[str, Any]) -> dict[str, Any]:
    if "_location_type_floors" in config:
        return config["_location_type_floors"]
    rule = get_pricing_rules(config).get("locationTypeFloorsPlnDay", {})
    if rule == {}:
        return {}
    if not isinstance(rule, dict):
        raise ValueError("Invalid locationTypeFloorsPlnDay rule.")
    groups = rule.get("groups")
    low, high = (parse_number(rule.get(key)) for key in ("minDays", "maxDays"))
    rates = rule.get("minimumRatesByKind")
    if (not isinstance(groups, list) or not groups
        or any(not isinstance(group, str) or re.fullmatch(r"[A-Z0-9]{4}", group) is None for group in groups)
        or len(set(groups)) != len(groups)
        or any(type(rule.get(key)) not in {int, float} for key in ("minDays", "maxDays"))
        or low is None or high is None or not low.is_integer() or not high.is_integer()
        or not 1 <= low <= high <= 20 or not isinstance(rates, dict)
        or set(rates) != {"city", "airport"}
        or any(type(rate) not in {int, float} or not math.isfinite(rate) or rate <= 0 for rate in rates.values())):
        raise ValueError("Invalid locationTypeFloorsPlnDay groups, duration or minimumRatesByKind.")
    floors = {"groups": [normalize_code(group) for group in groups], "minDays": int(low), "maxDays": int(high),
              "minimumRatesByKind": {kind: float(rate) for kind, rate in rates.items()}}
    if "airportMinimumRate8To20PlnDay" in rule:
        airport_long_rate = rule["airportMinimumRate8To20PlnDay"]
        if (low != 1 or high != 20 or type(airport_long_rate) not in {int, float}
                or not math.isfinite(airport_long_rate) or airport_long_rate <= 0):
            raise ValueError("Invalid locationTypeFloorsPlnDay airport minimum for days 8-20.")
        floors["airportMinimumRate8To20PlnDay"] = float(airport_long_rate)
    return floors


def get_location_type_floor(
    zone: Any, group: Any, min_days: int, max_days: int, config: dict[str, Any], pickup_date: Any = None,
) -> float | None:
    rule = get_location_type_floors(config)
    group = normalize_code(group)
    allowed = config.get("_location_type_allowed_groups")
    if allowed is None:
        allowed = resolve_apply_groups(config, None)
    if (not rule or group not in rule["groups"] or group not in allowed or group_is_excluded(group, config)
        or not rule["minDays"] <= min_days <= max_days <= rule["maxDays"]
        or date_is_rate_protected(pickup_date, get_protected_rate_periods(config))):
        return None
    kind = (config.get("zone_location_kinds") or {}).get(normalize_code(zone))
    rate = rule["minimumRatesByKind"].get(kind)
    airport_long_rate = rule.get("airportMinimumRate8To20PlnDay")
    if kind == "airport" and airport_long_rate is not None and max_days >= 8:
        return airport_long_rate if min_days >= 8 else max(rate, airport_long_rate)
    return rate


def get_mandatory_zone_floors(config: dict[str, Any]) -> dict[str, list[dict[str, Any]]]:
    if "_mandatory_zone_floors" in config:
        return config["_mandatory_zone_floors"]
    floors = get_pricing_rules(config).get("mandatoryZoneFloorsPlnDay", {})
    return validate_mandatory_zone_floors(floors)


def validate_mandatory_zone_floors(floors: Any) -> dict[str, list[dict[str, Any]]]:
    return validate_mandatory_floors(floors, "mandatoryZoneFloorsPlnDay", require_all_days=True)


def get_mandatory_group_floors(config: dict[str, Any]) -> dict[str, list[dict[str, Any]]]:
    if "_mandatory_group_floors" in config:
        return config["_mandatory_group_floors"]
    return validate_mandatory_floors(get_pricing_rules(config).get("mandatoryGroupFloorsPlnDay", {}),
                                     "mandatoryGroupFloorsPlnDay", require_all_days=False)


def validate_mandatory_floors(
    floors: Any, rule_name: str, require_all_days: bool,
) -> dict[str, list[dict[str, Any]]]:
    if not isinstance(floors, dict):
        raise ValueError(f"{rule_name} must contain code-to-duration bands.")
    validated = {}
    for zone, bands in floors.items():
        normalized_zone = normalize_code(zone)
        if not normalized_zone or normalized_zone != zone or not isinstance(bands, list) or not bands:
            raise ValueError(f"Invalid {rule_name} code/bands.")
        covered_days: set[int] = set()
        normalized_bands = []
        for band in bands:
            if not isinstance(band, dict) or any(type(band.get(key)) not in {int, float}
                                                for key in ("minDays", "maxDays", "minimumRatePlnDay")):
                raise ValueError(f"Invalid {rule_name} band for {zone}.")
            low, high, rate = (parse_number(band.get(key)) for key in ("minDays", "maxDays", "minimumRatePlnDay"))
            if (low is None or high is None or rate is None or low < 1 or high < low
                or high > 35 or not low.is_integer() or not high.is_integer() or rate <= 0):
                raise ValueError(f"Invalid {rule_name} band for {zone}.")
            days = set(range(int(low), int(high) + 1))
            if covered_days & days:
                raise ValueError(f"Overlapping {rule_name} bands for {zone}.")
            covered_days.update(days)
            normalized_band = {"minDays": int(low), "maxDays": int(high), "minimumRatePlnDay": rate}
            if any(key in band for key in ("start_date", "end_date", "override_protected_dates")):
                start, end = parse_date_value(band.get("start_date")), parse_date_value(band.get("end_date"))
                override = band.get("override_protected_dates", False)
                if require_all_days or start is None or end is None or start > end or type(override) is not bool:
                    raise ValueError(f"Invalid {rule_name} date scope for {zone}.")
                normalized_band.update(start_date=start.isoformat(), end_date=end.isoformat(),
                                       override_protected_dates=override)
            normalized_bands.append(normalized_band)
        if require_all_days and covered_days != set(range(1, 36)):
            raise ValueError(f"{rule_name} must cover every duration 1-35 for {zone}.")
        validated[normalized_zone] = normalized_bands
    return validated


def get_mandatory_zone_floor(zone: Any, min_days: int, max_days: int, config: dict[str, Any]) -> float | None:
    bands = get_mandatory_zone_floors(config).get(normalize_code(zone), [])
    matches = [float(band["minimumRatePlnDay"]) for band in bands
               if min_days <= band["maxDays"] and max_days >= band["minDays"]]
    return max(matches) if matches else None


def get_mandatory_group_floor(
    group: Any, min_days: int, max_days: int, config: dict[str, Any], pickup_date: Any = None,
) -> float | None:
    floors = get_mandatory_group_floors(config)
    bands = floors.get(normalize_code(group), []) + floors.get("*", [])
    if not bands:
        return None
    pickup = parse_date_value(pickup_date)
    protected = date_is_rate_protected(pickup, get_protected_rate_periods(config))
    matches = [float(band["minimumRatePlnDay"]) for band in bands
               if min_days <= band["maxDays"] and max_days >= band["minDays"]
               and (not band.get("start_date") or pickup is not None
                    and band["start_date"] <= pickup.isoformat() <= band["end_date"])
               and (not protected or band.get("override_protected_dates") is True)]
    return max(matches) if matches else None


def get_mandatory_scoped_floors(config: dict[str, Any]) -> list[dict[str, Any]]:
    if "_mandatory_scoped_floors" in config:
        return config["_mandatory_scoped_floors"]
    pricing = get_pricing_rules(config)
    floors = pricing.get("mandatoryScopedFloorsPlnDay", [])
    name = "mandatoryScopedFloorsPlnDay"
    if not isinstance(floors, list):
        raise ValueError(f"{name} must be an array.")
    if not floors:
        return []
    groups = set(config.get("apply_groups", []) + config.get("excluded_groups", []))
    groups.update((pricing.get("locationTypeFloorsPlnDay") or {}).get("groups", []))
    groups.update((pricing.get("mandatoryGroupFloorsPlnDay") or {}).keys())
    for rule in pricing.get("priorityTop1Rules", []) + (config.get("minimum_rates") or {}).get("scoped_overrides", []):
        groups.update(rule.get("groups", []))
    groups.update((config.get("group_price_parity") or {}).get("base_groups", []))
    for field in ("group_rate_adjustments_pln_day", "excluded_group_highlights"):
        groups.update((config.get(field) or {}).keys())
    groups.update(((config.get("group_price_parity") or {}).get("premium_adjustments_pln_day") or {}).keys())
    for values in (config.get("omitted_group_zones") or {}).values():
        groups.update(values)
    groups = {group for group in groups if isinstance(group, str) and re.fullmatch(r"[A-Z0-9]{4}", group)}
    zones = {zone for values in (config.get("location_zones") or {}).values() for zone in values}
    keys = {"groups", "zones", "startDate", "endDate", "minDays", "maxDays", "minimumRatePlnDay", "overrideProtected"}
    bands = {(1, 1), (2, 2), (3, 4), (5, 7), (8, 20), (21, 35)}
    for rule in floors:
        if not isinstance(rule, dict) or set(rule) != keys:
            raise ValueError(f"Invalid {name} fields.")
        for field, known in (("groups", groups), ("zones", zones)):
            scope = rule[field]
            if (not isinstance(scope, list) or not scope
                or any(not isinstance(item, str) or item not in known for item in scope)
                or len(set(scope)) != len(scope)):
                raise ValueError(f"Invalid {name} known {field} scope.")
        start, end = (parse_date_value(rule[key]) for key in ("startDate", "endDate"))
        if (start is None or end is None or start > end
            or rule["startDate"] != start.isoformat() or rule["endDate"] != end.isoformat()
            or any(type(rule[key]) not in {int, float} for key in ("minDays", "maxDays", "minimumRatePlnDay"))
            or (rule["minDays"], rule["maxDays"]) not in bands
            or not math.isfinite(rule["minimumRatePlnDay"]) or rule["minimumRatePlnDay"] <= 0
            or type(rule["overrideProtected"]) is not bool):
            raise ValueError(f"Invalid {name} dates, band, minimum or protection.")
    periods = config.get("protected_rate_periods")
    if not isinstance(periods, list) or any(
        not isinstance(period, dict) or any(not isinstance(period.get(key), str)
            or parse_date_value(period[key]) is None or parse_date_value(period[key]).isoformat() != period[key]
            for key in ("start_date", "end_date")) for period in periods
    ):
        raise ValueError(f"{name} requires explicit valid protected_rate_periods.")
    get_protected_rate_periods(config)
    return floors


def get_mandatory_scoped_floor(
    zone: Any, group: Any, min_days: int, max_days: int, config: dict[str, Any], pickup_date: Any = None,
) -> float | None:
    floors = get_mandatory_scoped_floors(config)
    if not floors:
        return None
    pickup = parse_date_value(pickup_date)
    if pickup is None:
        raise ValueError("mandatoryScopedFloorsPlnDay requires a valid pickup date.")
    group, zone = normalize_code(group), normalize_code(zone)
    if (group, zone) in get_omitted_group_zones(config):
        return None
    protected = date_is_rate_protected(pickup, get_protected_rate_periods(config))
    matches = [float(rule["minimumRatePlnDay"]) for rule in floors
               if group in rule["groups"] and zone in rule["zones"]
               and min_days <= rule["maxDays"] and max_days >= rule["minDays"]
               and rule["startDate"] <= pickup.isoformat() <= rule["endDate"]
               and (not protected or rule["overrideProtected"] is True)]
    return max(matches) if matches else None


class FloorIndex:
    """O(1) mandatory floor evaluator keyed by (zone, group, low, high, date_regime)."""

    def __init__(self, config: dict[str, Any]):
        self.protected_periods = get_protected_rate_periods(config)
        self.omitted = get_omitted_group_zones(config)
        self.excluded = frozenset(normalize_code(item) for item in config.get("excluded_groups", []))
        self.location_floors = get_location_type_floors(config)
        self.allowed = (
            frozenset(config.get("_location_type_allowed_groups") or resolve_apply_groups(config, None))
            if self.location_floors
            else frozenset()
        )
        self.zone_kinds = config.get("zone_location_kinds") or {}
        self.parity = get_group_price_parity(config)
        self.parity_premiums = self.parity[1] if self.parity else {}

        self.zone_floors = get_mandatory_zone_floors(config)
        self.group_floors = get_mandatory_group_floors(config)
        self.scoped_floors = get_mandatory_scoped_floors(config)

        self.group_date_rules: list[tuple[date, date]] = []
        self.group_rules_by_group: dict[str, list[tuple[int, int, float, int | None, bool]]] = defaultdict(list)
        for grp, bands in self.group_floors.items():
            for band in bands:
                date_idx = None
                if band.get("start_date"):
                    date_idx = len(self.group_date_rules)
                    self.group_date_rules.append((
                        parse_date_value(band["start_date"]),
                        parse_date_value(band["end_date"]),
                    ))
                self.group_rules_by_group[grp].append((
                    band["minDays"],
                    band["maxDays"],
                    float(band["minimumRatePlnDay"]),
                    date_idx,
                    band.get("override_protected_dates") is True,
                ))

        self.scoped_date_rules: list[tuple[date, date]] = []
        self.scoped_by_gz: dict[tuple[str, str], list[tuple[int, int, float, int, bool]]] = defaultdict(list)
        for rule in self.scoped_floors:
            date_idx = len(self.scoped_date_rules)
            self.scoped_date_rules.append((
                parse_date_value(rule["startDate"]),
                parse_date_value(rule["endDate"]),
            ))
            entry = (
                rule["minDays"],
                rule["maxDays"],
                float(rule["minimumRatePlnDay"]),
                date_idx,
                rule["overrideProtected"] is True,
            )
            for g in rule["groups"]:
                for z in rule["zones"]:
                    self.scoped_by_gz[(g, z)].append(entry)

        self._date_regime_cache: dict[date | None, tuple[bool, int, int]] = {}
        self._zone_floor_cache: dict[tuple[str, int, int], float | None] = {}
        self._loc_floor_cache: dict[tuple[str, str, int, int, bool], float | None] = {}
        self._group_floor_cache: dict[tuple[str, int, int, bool, int], float | None] = {}
        self._scoped_floor_cache: dict[tuple[str, str, int, int, bool, int], float | None] = {}
        self._mand_floor_cache: dict[tuple[str, str, int, int, tuple[bool, int, int], bool], tuple[float | None, str]] = {}
        self._corr_floor_cache: dict[tuple[str, str, int, int, tuple[bool, int, int], bool], tuple[float | None, str]] = {}

    def date_regime(self, pickup: date | None) -> tuple[bool, int, int]:
        res = self._date_regime_cache.get(pickup)
        if res is not None:
            return res
        if pickup is None:
            res = (False, 0, 0)
        else:
            prot = any(start_d <= pickup <= end_d for start_d, end_d in self.protected_periods)
            gmask = 0
            for idx, (start_d, end_d) in enumerate(self.group_date_rules):
                if start_d <= pickup <= end_d:
                    gmask |= (1 << idx)
            smask = 0
            for idx, (start_d, end_d) in enumerate(self.scoped_date_rules):
                if start_d <= pickup <= end_d:
                    smask |= (1 << idx)
            res = (prot, gmask, smask)
        self._date_regime_cache[pickup] = res
        return res

    def zone_floor(self, zone: str, low: int, high: int) -> float | None:
        key = (zone, low, high)
        if key in self._zone_floor_cache:
            return self._zone_floor_cache[key]
        bands = self.zone_floors.get(zone)
        if not bands:
            self._zone_floor_cache[key] = None
            return None
        best = None
        for band in bands:
            if low <= band["maxDays"] and high >= band["minDays"]:
                val = float(band["minimumRatePlnDay"])
                if best is None or val > best:
                    best = val
        self._zone_floor_cache[key] = best
        return best

    def loc_floor(self, zone: str, group: str, low: int, high: int, prot: bool) -> float | None:
        key = (zone, group, low, high, prot)
        if key in self._loc_floor_cache:
            return self._loc_floor_cache[key]
        rule = self.location_floors
        if (
            not rule
            or prot
            or group not in rule["groups"]
            or group not in self.allowed
            or group in self.excluded
            or not rule["minDays"] <= low <= high <= rule["maxDays"]
        ):
            self._loc_floor_cache[key] = None
            return None
        kind = self.zone_kinds.get(zone)
        rate = rule["minimumRatesByKind"].get(kind)
        airport_long = rule.get("airportMinimumRate8To20PlnDay")
        if kind == "airport" and airport_long is not None and high >= 8:
            rate = airport_long if low >= 8 else max(rate, airport_long)
        self._loc_floor_cache[key] = rate
        return rate

    def group_floor(self, group: str, low: int, high: int, prot: bool, gmask: int, has_pickup: bool) -> float | None:
        key = (group, low, high, prot, gmask if has_pickup else -1)
        if key in self._group_floor_cache:
            return self._group_floor_cache[key]
        rules = self.group_rules_by_group.get(group)
        wild = self.group_rules_by_group.get("*")
        if not rules and not wild:
            self._group_floor_cache[key] = None
            return None
        best = None
        for seq in (rules, wild):
            if not seq:
                continue
            for rlow, rhigh, rate, date_idx, override in seq:
                if low <= rhigh and high >= rlow:
                    if date_idx is not None:
                        if not has_pickup or not (gmask & (1 << date_idx)):
                            continue
                    if prot and not override:
                        continue
                    if best is None or rate > best:
                        best = rate
        self._group_floor_cache[key] = best
        return best

    def scoped_floor(self, zone: str, group: str, low: int, high: int, prot: bool, smask: int) -> float | None:
        key = (zone, group, low, high, prot, smask)
        if key in self._scoped_floor_cache:
            return self._scoped_floor_cache[key]
        if (group, zone) in self.omitted:
            self._scoped_floor_cache[key] = None
            return None
        rules = self.scoped_by_gz.get((group, zone))
        if not rules:
            self._scoped_floor_cache[key] = None
            return None
        best = None
        for rlow, rhigh, rate, date_idx, override in rules:
            if low <= rhigh and high >= rlow and (smask & (1 << date_idx)) and (not prot or override):
                if best is None or rate > best:
                    best = rate
        self._scoped_floor_cache[key] = best
        return best

    def mandatory_floor(self, zone: str, group: str, low: int, high: int, pickup: date | None) -> tuple[float | None, str]:
        if self.scoped_floors and pickup is None:
            raise ValueError("mandatoryScopedFloorsPlnDay requires a valid pickup date.")
        reg = self.date_regime(pickup)
        has_pickup = pickup is not None
        key = (zone, group, low, high, reg, has_pickup)
        res = self._mand_floor_cache.get(key)
        if res is not None:
            return res
        prot, gmask, smask = reg
        scoped_min = self.scoped_floor(zone, group, low, high, prot, smask) if self.scoped_floors else None
        zf_raw = self.zone_floor(zone, low, high)
        zone_min = None if (zf_raw is not None and prot) else zf_raw
        loc_min = self.loc_floor(zone, group, low, high, prot)
        if loc_min is not None:
            zone_min = max(zone_min or 0, loc_min)
        grp_min = self.group_floor(group, low, high, prot, gmask, has_pickup)
        if scoped_min is not None:
            grp_min = max(grp_min or 0, scoped_min)
        if grp_min is not None and (zone_min is None or grp_min > zone_min):
            res = (grp_min, "mandatory_group_floor")
        else:
            res = (zone_min, "mandatory_zone_floor")
        self._mand_floor_cache[key] = res
        return res

    def correction_floor(self, zone: str, group: str, low: int, high: int, pickup: date | None) -> tuple[float | None, str]:
        if self.scoped_floors and pickup is None:
            raise ValueError("mandatoryScopedFloorsPlnDay requires a valid pickup date.")
        reg = self.date_regime(pickup)
        has_pickup = pickup is not None
        key = (zone, group, low, high, reg, has_pickup)
        res = self._corr_floor_cache.get(key)
        if res is not None:
            return res
        prot, gmask, smask = reg
        scoped_min = self.scoped_floor(zone, group, low, high, prot, smask) if self.scoped_floors else None
        zf_raw = self.zone_floor(zone, low, high)
        zone_min = None if (zf_raw is not None and prot) else zf_raw
        loc_min = self.loc_floor(zone, group, low, high, prot)
        if loc_min is not None:
            zone_min = max(zone_min or 0, loc_min)
        grp_raw = self.group_floor(group, low, high, prot, gmask, has_pickup)
        grp_min = grp_raw
        if scoped_min is not None:
            grp_min = max(grp_min or 0, scoped_min)
        if grp_min is not None and (zone_min is None or grp_min > zone_min):
            minimum, rec_type = grp_min, "mandatory_group_floor"
        else:
            minimum, rec_type = zone_min, "mandatory_zone_floor"
        if (
            loc_min is not None
            and (zf_raw or 0) < loc_min
            and (grp_raw or 0) < loc_min
        ):
            if self.parity:
                loc_corr = loc_min + max(0, self.parity_premiums.get(group, 0))
                if loc_corr > minimum:
                    minimum, rec_type = loc_corr, "mandatory_zone_floor"
        res = (minimum, rec_type)
        self._corr_floor_cache[key] = res
        return res


def get_mandatory_floor(
    zone: Any, group: Any, min_days: int, max_days: int, config: dict[str, Any], pickup_date: Any = None,
) -> tuple[float | None, str]:
    fi = config.get("_floor_index")
    if fi is not None:
        return fi.mandatory_floor(
            normalize_code(zone),
            normalize_code(group),
            min_days,
            max_days,
            parse_date_value(pickup_date) if pickup_date is not None else None,
        )
    scoped_minimum = get_mandatory_scoped_floor(zone, group, min_days, max_days, config, pickup_date)
    zone_minimum = get_mandatory_zone_floor(zone, min_days, max_days, config)
    if zone_minimum is not None and date_is_rate_protected(parse_date_value(pickup_date), get_protected_rate_periods(config)):
        zone_minimum = None
    location_minimum = get_location_type_floor(zone, group, min_days, max_days, config, pickup_date)
    if location_minimum is not None:
        zone_minimum = max(zone_minimum or 0, location_minimum)
    group_minimum = get_mandatory_group_floor(group, min_days, max_days, config, pickup_date)
    if scoped_minimum is not None:
        group_minimum = max(group_minimum or 0, scoped_minimum)
    if group_minimum is not None and (zone_minimum is None or group_minimum > zone_minimum):
        return group_minimum, "mandatory_group_floor"
    return zone_minimum, "mandatory_zone_floor"


def get_mandatory_correction_floor(
    zone: Any, group: Any, min_days: int, max_days: int, config: dict[str, Any], pickup_date: Any = None,
) -> tuple[float | None, str]:
    fi = config.get("_floor_index")
    if fi is not None:
        return fi.correction_floor(
            normalize_code(zone),
            normalize_code(group),
            min_days,
            max_days,
            parse_date_value(pickup_date) if pickup_date is not None else None,
        )
    minimum, recommendation_type = get_mandatory_floor(zone, group, min_days, max_days, config, pickup_date)
    location_minimum = get_location_type_floor(zone, group, min_days, max_days, config, pickup_date)
    # Reserve premium +1 for the new floor only; existing SZLO/holiday corrections are unchanged.
    if (location_minimum is not None
        and (get_mandatory_zone_floor(zone, min_days, max_days, config) or 0) < location_minimum
        and (get_mandatory_group_floor(group, min_days, max_days, config, pickup_date) or 0) < location_minimum):
        parity = get_group_price_parity(config)
        if parity:
            location_correction = location_minimum + max(0, parity[1].get(normalize_code(group), 0))
            if location_correction > minimum:
                minimum, recommendation_type = location_correction, "mandatory_zone_floor"
    return minimum, recommendation_type


def is_mandatory_floor_change(change: dict[str, Any], config: dict[str, Any]) -> bool:
    if change.get("recommendation_type") not in MANDATORY_FLOOR_TYPES:
        return False
    minimum, recommendation_type = get_mandatory_correction_floor(change.get("zone"), change.get("group"),
        int(change.get("duration_min_days") or 0), int(change.get("duration_max_days") or 0), config, change.get("pickup_date"))
    old_rate, new_rate = parse_number(change.get("old_rate")), parse_number(change.get("new_rate"))
    return (change.get("recommendation_type") == recommendation_type
            and minimum is not None and old_rate is not None and new_rate is not None
            and old_rate < minimum and new_rate == minimum and change.get("action") == "increase")


def enforce_mandatory_floors(
    ws: Any, config: dict[str, Any], duration_columns: dict[int, tuple[int, str, int, int]],
    dry_run: bool, existing_changes: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    fi = config.get("_floor_index")
    if fi is None:
        fi = FloorIndex(config)
    floors = fi.zone_floors
    group_floors = fi.group_floors
    location_floors = fi.location_floors
    scoped_by_gz = fi.scoped_by_gz
    columns = config["columns"]
    group_col = int(columns["group"])
    zone_col = int(columns["zone"])
    pickup_start_col = int(columns["pickup_start_date"])
    pickup_end_col = int(columns["pickup_end_date"])
    bands_by_col = {col: (label, low, high) for col, label, low, high in duration_columns.values()}
    duration_col_set = set(duration_columns)
    virtual_rates = {change["cell"]: change["new_rate"] for change in existing_changes}
    changes = []
    fixed_zones = set(config.get("fixed_import_zones", []))
    zone_labels = config.get("zone_location_labels") or {}
    cells = ws._cells
    workbook = ws.parent
    fill_id_cache: dict[str, int] = {}
    has_wild_group = "*" in group_floors
    loc_min_d = location_floors["minDays"] if location_floors else 0
    loc_max_d = location_floors["maxDays"] if location_floors else 0
    req_days_cache: dict[tuple[str, str, bool, bool, int], bool] = {}

    for row in range(int(config["data_start_row"]), ws.max_row + 1):
        c_z = cells.get((row, zone_col))
        zone = normalize_code(c_z._value if c_z is not None else None)
        if zone in fixed_zones:
            continue
        c_g = cells.get((row, group_col))
        group = normalize_code(c_g._value if c_g is not None else None)
        c_p = cells.get((row, pickup_start_col))
        pickup = parse_date_value(c_p._value if c_p is not None else None)
        gz_scoped = scoped_by_gz.get((group, zone))
        if gz_scoped and pickup is None:
            raise ValueError(f"Missing pickup date for mandatoryScopedFloorsPlnDay: row {row}.")
        prot, _gmask, smask = fi.date_regime(pickup)
        has_scoped = False
        if gz_scoped:
            for _lo, _hi, _r, didx, ovr in gz_scoped:
                if (smask & (1 << didx)) and (ovr or not prot):
                    has_scoped = True
                    break
        has_loc = bool(location_floors and fi.loc_floor(zone, group, loc_min_d, loc_max_d, False) is not None)
        if zone not in floors and group not in group_floors and not has_wild_group and not has_loc and not has_scoped:
            continue
        req_key = (zone, group, has_loc, prot, smask if has_scoped else 0)
        if req_key not in req_days_cache:
            required_days: set[int] = set()
            for band in floors.get(zone, ()):
                required_days.update(range(band["minDays"], band["maxDays"] + 1))
            for band in group_floors.get(group, ()):
                required_days.update(range(band["minDays"], band["maxDays"] + 1))
            if has_wild_group:
                for band in group_floors["*"]:
                    required_days.update(range(band["minDays"], band["maxDays"] + 1))
            if has_scoped and gz_scoped:
                for lo, hi, _r, didx, ovr in gz_scoped:
                    if (smask & (1 << didx)) and (ovr or not prot):
                        required_days.update(range(lo, hi + 1))
            if has_loc:
                required_days.update(range(loc_min_d, loc_max_d + 1))
            missing_duration_days = sorted(required_days - duration_col_set)
            if missing_duration_days:
                raise ValueError(f"Missing Excel duration columns for mandatory floor {group}/{zone}: {missing_duration_days}.")
            req_days_cache[req_key] = True
        if not group or pickup is None:
            raise ValueError(f"Missing group or pickup date for mandatory zone floor: row {row}.")
        for col, (label, low, high) in bands_by_col.items():
            minimum, recommendation_type = fi.correction_floor(zone, group, low, high, pickup)
            if minimum is None:
                continue
            cell = cells.get((row, col))
            if cell is None:
                cell = ws.cell(row, col)
            raw_val = cell._value
            coord = None
            if virtual_rates:
                coord = f"{_col_letter(col)}{row}"
                old_rate = parse_number(virtual_rates.get(coord, raw_val))
            else:
                old_rate = (
                    float(raw_val)
                    if (type(raw_val) is int or (type(raw_val) is float and math.isfinite(raw_val)))
                    else parse_number(raw_val)
                )
            if old_rate is None:
                raise ValueError(f"Invalid existing rate for mandatory zone floor: {zone}/{cell.coordinate}.")
            if old_rate >= minimum:
                continue
            if coord is None:
                coord = f"{_col_letter(col)}{row}"
            if coord in virtual_rates:
                raise ValueError(f"Final recommendation below mandatory zone floor: {zone}/{coord}.")
            c_pe = cells.get((row, pickup_end_col))
            pickup_end = parse_date_value(c_pe._value if c_pe is not None else None) or pickup
            change = {
                "action": "increase", "recommendation_action": "increase",
                "recommendation_type": recommendation_type, "target_rank": "",
                "reason": ("Podniesienie stawki ponizej obowiazkowego minimum "
                           + ("klasy" if recommendation_type == "mandatory_group_floor" else "lokalizacji")
                           + "; bez celu rankingowego."),
                "location": zone_labels.get(zone, zone),
                "zone": zone, "group": group, "pickup_date": pickup.isoformat(),
                "pickup_end_date": pickup_end.isoformat(),
                "duration_band": label, "duration_min_days": low, "duration_max_days": high,
                "cell": coord, "old_rate": old_rate, "new_rate": minimum,
                "delta": round(minimum - old_rate, 2), "minimum_rate_pln_day": minimum,
                "minimum_reason": "Obowiazkowe minimum lokalizacji lub klasy w zatwierdzonym zakresie dat.",
                "source_decision_count": 0,
            }
            changes.append(change)
            if not dry_run:
                _fast_set_cell_value(cell, int(minimum) if minimum.is_integer() else minimum)
                _set_cell_fill_hex(cell, _get_delta_fill_hex(change, config), fill_id_cache, workbook)
                cell.comment = build_rate_comment(change)
    return changes


def format_for_changed_positions(value: str) -> str:
    return (
        str(value or "")
        .replace(" PLN brutto/dzien", " PLN")
        .replace(" brutto/dzien", "")
        .replace("/dzien", "")
    )


def build_rate_comment(change: dict[str, Any]) -> Comment:
    lines = [
        f"Poprzednia stawka: {format_rate_for_comment(change.get('old_rate'))} PLN",
        f"Nowa stawka: {format_rate_for_comment(change.get('new_rate'))} PLN",
        f"Zmiana: {format_delta_for_comment(change.get('delta'))} PLN",
    ]
    site_target = parse_number(change.get("site_target_rate"))
    predicted_site_rate = parse_number(change.get("predicted_site_rate"))
    if site_target is not None:
        lines.append(f"Cel na stronie: {format_rate_for_comment(site_target)} PLN")
    if predicted_site_rate is not None:
        lines.append(f"Prognoza na stronie: {format_rate_for_comment(predicted_site_rate)} PLN")
    if format_broker_markup(change):
        lines.append(f"Przyjety narzut brokera: {format_broker_markup(change)}")
    if change.get("city_top1_airport_cap_active") and not change.get("city_top1_airport_cap_baseline_kept"):
        multiplier = parse_number(change.get("city_top1_airport_max_multiplier")) or 1.3
        lines.append(
            "Limit oddzialu miejskiego: "
            f"max {format_percent_for_comment(multiplier * 100)} ceny lotniskowej "
            f"({format_rate_for_comment(parse_number(change.get('city_top1_airport_max_rate')))} PLN)"
        )
    if change.get("target_achievable") is False:
        lines.append("Cel rankingowy: wymaga kontroli")
    if change.get("recommendation_type") == "minimum_fallback":
        lines.append(f"Rekomendacja: {get_recommendation_label_pl(change)}.")
        lines.append(f"Powod rekomendacji: {format_for_changed_positions(get_recommendation_reason_pl(change))}")
        lines.append(f"Wynik: {get_recommendation_outcome_pl(change)}")
    return Comment("\n".join(lines), "Codex")


def unique_display_values(changes: list[dict[str, Any]], field: str) -> list[tuple[Any, str]]:
    output: list[tuple[Any, str]] = []
    seen: set[str] = set()
    for change in get_display_changes_for_changed_positions(changes):
        raw_value = change.get(field)
        display_value = f"{format_rate_for_comment(raw_value)} PLN"
        if display_value in seen:
            continue
        seen.add(display_value)
        output.append((raw_value, display_value))
    return output


def unique_delta_values(changes: list[dict[str, Any]]) -> list[str]:
    output: list[str] = []
    seen: set[str] = set()
    for change in get_display_changes_for_changed_positions(changes):
        display_value = f"{format_delta_for_comment(change.get('delta'))} PLN"
        if display_value in seen:
            continue
        seen.add(display_value)
        output.append(display_value)
    return output


def format_grouped_rates(changes: list[dict[str, Any]], field: str) -> str:
    return "; ".join(display_value for _, display_value in unique_display_values(changes, field))


def format_grouped_deltas(changes: list[dict[str, Any]]) -> str:
    return "; ".join(unique_delta_values(changes))


def get_display_changes_for_changed_positions(changes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    base_changes = [
        change
        for change in changes
        if not parse_number(change.get("group_adjustment_pln_day"))
    ]
    return base_changes or changes


def get_direction_note(change: dict[str, Any]) -> str:
    """Explain why the Excel rate moves the other way than the price on the site; empty when they agree."""
    delta = parse_number(change.get("delta")) or 0
    wanted = change.get("recommendation_action")
    if wanted == "increase" and delta < 0:
        return "cel na stronie jest wyzszy od odczytanej ceny MM, ale stawka w Excelu maleje; o zmianie decyduje Delta"
    if wanted == "decrease" and delta > 0:
        return "cel na stronie jest nizszy od odczytanej ceny MM, ale stawka w Excelu rosnie; o zmianie decyduje Delta"
    return ""


def build_change_explanation(changes: list[dict[str, Any]]) -> str:
    change = changes[0]
    lines = [
        f"Poprzednia stawka: {format_grouped_rates(changes, 'old_rate')}",
        f"Nowa stawka: {format_grouped_rates(changes, 'new_rate')}",
        f"Zmiana: {format_grouped_deltas(changes)}",
        f"Powod rekomendacji: {format_for_changed_positions(get_recommendation_reason_pl(change))}",
    ]
    outcome = get_recommendation_outcome_pl(change)
    if outcome:
        lines.append(f"Co pozwoli osiagnac: {outcome}")
    direction_note = get_direction_note(change)
    if direction_note:
        lines.append(f"Uwaga: {direction_note.replace('Delta', 'linia Zmiana')}.")
    benchmark_provider = change.get("benchmark_provider")
    benchmark_rate = parse_number(change.get("benchmark_rate"))
    if benchmark_provider or benchmark_rate is not None:
        lines.append(
            f"Benchmark: {benchmark_provider or 'n/a'} "
            f"{format_rate_for_comment(benchmark_rate)} PLN"
        )
    site_target = parse_number(change.get("site_target_rate"))
    predicted_site_rate = parse_number(change.get("predicted_site_rate"))
    broker_markup_percent = parse_number(change.get("broker_markup_percent"))
    if site_target is not None:
        lines.append(f"Cel na stronie DiscoverCars: {format_rate_for_comment(site_target)} PLN")
    if predicted_site_rate is not None or broker_markup_percent is not None:
        lines.append(
            "Przyjety model brokera: "
            f"narzut {format_broker_markup(change) or 'n/a'}, "
            f"prognoza na stronie {format_rate_for_comment(predicted_site_rate)} PLN."
        )
    return "\n".join(lines)


def get_changed_positions_group_key(change: dict[str, Any]) -> tuple[Any, ...]:
    return (
        change.get("recommendation_type"),
        change.get("recommendation_action"),
        change.get("location"),
        change.get("zone"),
        change.get("pickup_date"),
        change.get("pickup_end_date") or change.get("pickup_date"),
        change.get("duration_band"),
        change.get("benchmark_provider"),
        change.get("benchmark_rate"),
        change.get("minimum_reason"),
        change.get("target_achievable"),
        change.get("airport_reference_zone"),
        change.get("city_top1_airport_max_rate"),
    )


def group_changes_for_changed_positions(changes: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    grouped: dict[tuple[Any, ...], list[dict[str, Any]]] = {}
    for change in changes:
        grouped.setdefault(get_changed_positions_group_key(change), []).append(change)
    return list(grouped.values())


def get_strongest_delta_change(changes: list[dict[str, Any]]) -> dict[str, Any]:
    display_changes = get_display_changes_for_changed_positions(changes)
    return max(display_changes, key=lambda change: abs(parse_number(change.get("delta")) or 0))


def get_grouped_rate_summary(changes: list[dict[str, Any]]) -> Any:
    values = unique_display_values(changes, "new_rate")
    if len(values) == 1:
        new_rate = values[0][0]
        return int(new_rate) if isinstance(new_rate, float) and float(new_rate).is_integer() else new_rate
    return "\n".join(display_value for _, display_value in values)


def get_grouped_groups(changes: list[dict[str, Any]]) -> str:
    groups: list[str] = []
    seen: set[str] = set()
    for change in changes:
        group = normalize_code(change.get("group"))
        if not group or group in seen:
            continue
        seen.add(group)
        groups.append(group)
    return ", ".join(groups)


def describe_location_floor_rates(location_floors: dict[str, Any]) -> str:
    rates = location_floors["minimumRatesByKind"]
    city = format_rate_for_comment(rates["city"])
    airport = format_rate_for_comment(rates["airport"])
    if "airportMinimumRate8To20PlnDay" in location_floors:
        airport_long = format_rate_for_comment(location_floors["airportMinimumRate8To20PlnDay"])
        return f"miasto {city} PLN, lotnisko 1-7 dni: {airport} PLN, 8-20 dni: {airport_long} PLN"
    return f"miasto {city} PLN, lotnisko {airport} PLN"


def get_floor_legend_text(config: dict[str, Any]) -> str:
    rules = config.get("minimum_rates") or {}
    parts: list[str] = []
    location_floors = get_location_type_floors(config)
    if location_floors:
        parts.append(
            "Obowiazkowe minimum wedlug typu lokalizacji z rejestru (takze zone_mirrors), bezterminowo: "
            f"{describe_location_floor_rates(location_floors)}; "
            f"duration {location_floors['minDays']}-{location_floors['maxDays']}; klasy "
            + ", ".join(location_floors["groups"])
            + ". Tylko klasy dopuszczone i niewykluczone, poza chronionymi datami. "
            "Nowe minimum zastepuje zwykle minima scoped, priorytetowe i sezonowe w tym zakresie; wyzsze minima obowiazkowe pozostaja. "
            "Podnosimy tylko nizsze stawki, takze przy hold i braku danych, poza zakresem scrapera, bez celu rankingowego. "
            "Korekta nowego minimum zachowuje premium +1 PLN; nie obniza wyzszych stawek ani nie zmienia bazowego pliku"
        )
    for group, bands in get_mandatory_group_floors(config).items():
        if group == "*":
            overrides = {bool(band.get("override_protected_dates")) for band in bands}
            parts.append("Obowiazkowe minimum dla wszystkich klas i lokalizacji: " + ", ".join(
                (f"{band['start_date']}-{band['end_date']} (daty wlacznie)" if band.get("start_date") else "bezterminowo")
                + f", najem {band['minDays']}-{band['maxDays']} dni: "
                f"{format_rate_for_comment(band['minimumRatePlnDay'])} PLN/dobe"
                + (" (takze chronione daty)" if len(overrides) > 1 and band.get("override_protected_dates") else "")
                for band in bands)
                + (". Takze klasy wykluczone i chronione daty; " if overrides == {True}
                   else ". Takze klasy wykluczone; pozostale chronione daty bez zmian; " if True in overrides
                   else ". Takze klasy wykluczone; chronione daty bez zmian; ")
                + "podnosimy tylko nizsze stawki. "
                "Wyzsze stawki i wyzsze aktywne minima pozostaja bez zmian.")
            continue
        amounts = ", ".join(f"{band['minDays']}-{band['maxDays']}: {format_rate_for_comment(band['minimumRatePlnDay'])} PLN"
                            + (f" (pickup {band['start_date']}-{band['end_date']}, daty wlacznie)" if band.get("start_date") else "")
                            + ("; wyjatek od ochrony dat" if band.get("override_protected_dates") else "")
                            for band in bands)
        scope = "w podanym okresie" if any(band.get("start_date") for band in bands) else "bezterminowo"
        protection = ("Minima obowiazuja takze w chronionych datach tylko w podanym okresie. "
                      if any(band.get("override_protected_dates") for band in bands)
                      else "Chronione daty pozostaja bez zmian. ")
        parts.append(f"Obowiazkowe minimum klasy {group}, {scope} we wszystkich istniejacych lokalizacjach: {amounts}. "
                     "Podnosimy tylko stawki ponizej minimum, bez danych ze scrapera i poza jego zakresem. "
                     + protection + "Wyzsze stawki pozostaja bez zmian; klasa nadal nie podlega rekomendacjom konkurencyjnym. "
                     "Jesli minimum lokalizacji jest wyzsze, obowiazuje wyzsze minimum")
    for zone, bands in get_mandatory_zone_floors(config).items():
        amounts = ", ".join(f"{band['minDays']}-{band['maxDays']}: {format_rate_for_comment(band['minimumRatePlnDay'])} PLN"
                            for band in bands)
        parts.append(f"Obowiazkowe minimum {zone}, bezterminowo dla wszystkich klas poza chronionymi datami: {amounts}. "
                     "Podnosimy tylko stawki ponizej minimum, takze w klasach wykluczonych; chronione daty zachowuja stawki bazowe, "
                     "bez wymagania ceny ze scrapera i poza jego zakresem; wyzsze ceny nie sa obnizane przez te korekte")
    for rule in get_mandatory_scoped_floors(config):
        parts.append("Obowiazkowe minimum wybranych klas " + ", ".join(rule["groups"])
                     + "; strefy " + ", ".join(rule["zones"])
                     + f"; pickup {rule['startDate']}-{rule['endDate']} wlacznie; duration {rule['minDays']}-{rule['maxDays']}: "
                     + f"{format_rate_for_comment(rule['minimumRatePlnDay'])} PLN/dobe. "
                     + ("Jawny wyjatek od ochrony dat. " if rule["overrideProtected"] else "Chronione daty bez zmian. ")
                     + "Takze klasy wykluczone; tylko podnoszenie nizszych stawek. Wyzsze minima pozostaja; bez rozszerzania zakresu ani celu rankingowego.")
    global_min = parse_number(rules.get("global_min_pln_day"))
    if location_floors:
        parts.append("Ponizsze zwykle minima obowiazuja tylko poza zakresem nowego minimum typu lokalizacji; nie zastepuja reguly miasto/lotnisko")
    if global_min is not None:
        if global_min > 0:
            parts.append(f"globalnie {format_rate_for_comment(global_min)} PLN")

    bands = rules.get("bands") or []
    for band in bands:
        start_date = band.get("start_date")
        end_date = band.get("end_date")
        min_days = int(parse_number(band.get("min_days")) or 0)
        max_days = int(parse_number(band.get("max_days")) or min_days)
        min_rate = parse_number(band.get("min_pln_day"))
        if start_date and end_date and min_days and max_days and min_rate is not None:
            parts.append(
                f"{start_date}-{end_date}, duration {min_days}-{max_days}: {format_rate_for_comment(min_rate)} PLN"
            )

    zone_overrides = rules.get("zone_overrides_pln_day") or {}
    if zone_overrides:
        parts.append(("Zwykle wyjatki strefowe (poza nowym minimum typu lokalizacji): " if location_floors
                      else "Wyjatki strefowe zastepuja pozostale minima: ") + ", ".join(
            f"{normalize_code(zone)}: {format_rate_for_comment(parse_number(rate))} PLN"
            for zone, rate in zone_overrides.items()
        ))

    for override in rules.get("scoped_overrides") or []:
        parts.append(
            ("Zwykly wyjatek scoped (podrzedny wobec minimum typu lokalizacji): strefy " if location_floors
             else "Wyjatek nadrzedny: strefy ") + ("wszystkie" if "*" in override["zones"] else ", ".join(override["zones"]))
            + "; klasy " + ", ".join(override["groups"])
            + f"; duration {override['min_days']}-{override['max_days']}: {format_rate_for_comment(override['min_pln_day'])} PLN"
            + " (nie znosi wykluczen klas ani ochrony dat)"
        )

    if bands:
        return "Floor cenowy chroni przed rekomendacja i zmiana ponizej: " + "; ".join(parts) + "."

    long_days = int(parse_number(rules.get("long_duration_min_days")) or 0)
    long_rate = parse_number(rules.get("long_duration_min_pln_day"))
    if long_days and long_rate is not None:
        parts.append(f"od {long_days} dni {format_rate_for_comment(long_rate)} PLN")

    season_start = rules.get("season_start")
    season_end = rules.get("season_end")
    season_days = int(parse_number(rules.get("season_duration_column_min_days")) or 0)
    season_rate = parse_number(rules.get("season_min_pln_day"))
    if season_start and season_end and season_days and season_rate is not None:
        parts.append(
            f"{season_start}-{season_end} od {season_days} dni {format_rate_for_comment(season_rate)} PLN"
        )

    if not parts:
        return "Brak aktywnych regul floor cenowego."
    return "Floor cenowy chroni przed rekomendacja i zmiana ponizej: " + "; ".join(parts) + "."


def format_group_list(groups: list[str]) -> str:
    return ", ".join(groups) if groups else "brak"


def get_group_rules_legend_text(config: dict[str, Any]) -> str:
    parity = config.get("group_price_parity") or {}
    base_groups = [normalize_code(item) for item in parity.get("base_groups", []) if normalize_code(item)]
    premium_adjustments = {
        normalize_code(group): parse_number(adjustment) or 0
        for group, adjustment in (parity.get("premium_adjustments_pln_day") or {}).items()
        if normalize_code(group)
    }
    premium_text = ", ".join(
        f"{group}=baza+{format_rate_for_comment(adjustment)} PLN"
        for group, adjustment in premium_adjustments.items()
    )
    excluded_groups = [normalize_code(item) for item in config.get("excluded_groups", []) if normalize_code(item)]
    protected_periods = get_protected_rate_periods(config)
    protected_rule = (
        " Istniejace stawki pozostaja bez zmian dla pickup start date: "
        + "; ".join(f"{start_date.isoformat()}-{end_date.isoformat()}" for start_date, end_date in protected_periods)
        + " (daty wlacznie), poza jawnym wyjatkiem minimum klasy opisanym w legendzie Floor cenowy."
        if protected_periods
        else ""
    )
    max_duration = int(parse_number(config.get("max_recommendation_duration_days")) or 0)
    duration_rule = (
        f" Rekomendacje i zmiany stawek tylko dla duration 1-{max_duration} dni; "
        f"od {max_duration + 1} dni bez rekomendacji i bez zmian."
        if max_duration > 0
        else ""
    )
    evidence_days = config.get("duration_band_evidence_days") or {}
    for band, days in evidence_days.items():
        duration_rule += f" Kolumna {band} dni jest zmieniana na podstawie scenariuszy " + ", ".join(str(day) for day in days) + " dni; zmiana obejmuje caly przedzial, a pozostale duration nie sa weryfikowane. Brak danych dla ktoregokolwiek z nich blokuje zmiany tej kolumny, rowniez parytet."
    for band, evidence_max in (config.get("duration_band_evidence_max_days") or {}).items():
        if band in evidence_days:
            continue
        duration_rule += f" Kolumna {band} dni jest zmieniana na podstawie scenariuszy do {evidence_max} dni; zmiana obejmuje caly przedzial, a pozostale duration nie sa weryfikowane. Brak danych w wymaganym zakresie blokuje zmiany tej kolumny, rowniez parytet."
    mandatory_rule = (
        " Wyjatek: obowiazkowe minimum strefowe podnosi kazda klase i kazdy przedzial duration, "
        "z wylaczeniem chronionych dat. Szczegoly w legendzie Floor cenowy."
        if get_mandatory_zone_floors(config) else ""
    )
    if get_mandatory_group_floors(config):
        mandatory_rule += (" Wyjatek od wykluczenia klas i blokady dlugich duration: obowiazkowe minimum klasy "
                           "podnosi tylko stawki ponizej wskazanego progu i przedzialu, we wszystkich lokalizacjach, "
                           "poza chronionymi datami, chyba ze jawnie zatwierdzono wyjatek dla klasy i okresu. Szczegoly w legendzie Floor cenowy.")
    if get_location_type_floors(config):
        mandatory_rule += (" Minimum typu lokalizacji dotyczy tylko wskazanych dopuszczonych, niewykluczonych klas "
                           "i duration; nie wymaga danych rynkowych. Chronione daty i wyzsze minima obowiazkowe pozostaja nadrzedne.")
    omitted = sorted(f"{group}/{zone}" for group, zone in get_omitted_group_zones(config))
    omitted_rule = (
        " Nie eksportujemy dla zadnej daty ani duration: " + ", ".join(omitted) + "."
        if omitted else ""
    )
    mirror_rule = "".join(
        f" Cena bazowa {normalize_code(group)} jest zawsze przejmowana z {normalize_code(source)}, poza chronionymi datami."
        for group, source in (config.get("baseline_rate_sources") or {}).items()
    )
    return (
        f"Zmiany dozwolone tylko dla klas: {format_group_list(sorted(resolve_apply_groups(config, None)))}. "
        f"Zmiana stawek: {format_group_list(base_groups)} maja taka sama cene bazowa; "
        f"{premium_text or 'brak grup premium'}.{mirror_rule} "
        f"Bez zmian z rekomendacji konkurencyjnych: {format_group_list(excluded_groups)}."
        " Klasy bez reguly zachowuja stawki bazowe i sa wskazane w arkuszu Validation."
        f"{duration_rule}"
        f"{protected_rule}"
        f"{mandatory_rule}"
        f"{omitted_rule}"
    )


def get_excluded_group_highlight_legend_text(config: dict[str, Any]) -> str:
    highlights = config.get("excluded_group_highlights") or {}
    parts = [
        f"{normalize_code(group)} < {format_rate_for_comment(parse_number(threshold))} PLN/dzien"
        for group, threshold in sorted(highlights.items())
        if parse_number(threshold) is not None
    ]
    if not parts:
        return "Wykluczone klasy nie sa zmieniane z rekomendacji konkurencyjnych; wyjatkiem sa obowiazkowe minima. Brak dodatkowych progow podswietlenia."
    return (
        "Poza korekta do obowiazkowego minimum lokalizacji lub klasy wykluczone klasy nie sa zmieniane; moga byc podswietlone kontrolnie: "
        + "; ".join(parts)
        + "."
    )


def get_city_top1_airport_cap_legend_text(config: dict[str, Any]) -> str:
    cap_rule = get_city_top1_airport_cap(config)
    if cap_rule is None:
        return "Limit ceny oddzialu miejskiego wzgledem lotniska jest wylaczony."
    multiplier, _ = cap_rule
    return (
        "Przy rekomendacji utrzymania top1 stawka oddzialu miejskiego dla tej samej daty, "
        "grupy i przedzialu duration moze wynosic maksymalnie "
        f"{format_percent_for_comment(multiplier * 100)} stawki odpowiadajacego lotniska. "
        "Gdy MM juz jest Top1, limit zatrzymuje podwyzke, ale nie obniza stawki bazowej. "
        "Aktywny priorytet Top1 jest nadrzedny i zastepuje ten limit. "
        "Lotniska nie sa ograniczane ta regula. Jesli limit jest nizszy od floor, pomijamy limit "
        "dla dotknietych klas i ich powiazanych klas parytetu w tej lokalizacji, dacie i przedziale duration. "
        "Rekomendacja rynkowa pozostaje aktywna z zachowaniem minimum, ochrony dat i kontroli danych. "
        "Pominiecie limitu jest opisane w rekomendacjach i nie oznacza zablokowania zmiany."
    )


def get_pricing_hierarchy_legend_text(config: dict[str, Any]) -> str:
    labels = {
        "protected_dates": "ochrona dat (stawki bazowe bez zmian)",
        "class_allowlist": "lista dopuszczonych klas (pozostale zamrozone)",
        "required_evidence": "poprawne dane w wymaganym zakresie duration",
        "priority_top1": "aktywny priorytet Top1 z wlasnym floor, nadrzedny wobec zwyklych minimow i limitu miasta",
        "scoped_floor": "floor dla strefy/klasy/przedzialu duration",
        "zone_floor": "floor strefowy",
        "seasonal_floor": "pozostale minima sezonowe/globalne",
        "city_airport_cap": "limit miasto/lotnisko poza priorytetem",
        "ranking_target": "cel rankingowy w powyzszych granicach",
        "premium_parity": "parytet bazowych klas i premium +1 PLN (rezerwa uwzgledniona przed capem)",
    }
    mandatory = ("Ochrona dat ma pierwszenstwo poza jawnym wyjatkiem minimum klasy i okresu z legendy Floor cenowy. Poza chronionymi datami: "
                 "obowiazkowe minimum strefowe dla wszystkich klas i przedzialow; "
                 "tylko podniesienie stawek ponizej minimum, bez celu rankingowego. "
                 if get_mandatory_zone_floors(config) else "")
    if get_mandatory_group_floors(config):
        mandatory += ("Obowiazkowe minimum klasy dziala we wszystkich lokalizacjach tylko we wskazanych przedzialach, "
                      "takze dla wykluczonych klas; chronione daty pozostaja bez zmian poza jawnym wyjatkiem klasy i okresu. Przy zbiegu z minimum lokalizacji "
                      "stosujemy wyzsze minimum. Tylko podniesienie, bez celu rankingowego. ")
    if get_location_type_floors(config):
        mandatory += ("Obowiazkowe minimum typu lokalizacji zastepuje zwykle minima, takze priorytetowe, "
                      "tylko dla wskazanych dopuszczonych i niewykluczonych klas oraz duration, poza chronionymi datami. "
                      "Nie wygasa z priorytetem Top1; wyzsze minima obowiazkowe pozostaja nadrzedne. ")
    if get_pricing_rules(config).get("recommendedFallbackToMinimum"):
        mandatory += ("Cel rynkowy: Top1 cenowo w automatach; gdy niemozliwy, tylko w pierwszych 20 dniach "
                      "kalendarzowych zakresu scrapera sprawdzamy Najpopularniejsze. MM pierwsze: zachowaj baze; "
                      "potwierdzony konkurent pierwszy: minimum bez gwarancji rankingu. Poza 20 dniami lub przy "
                      "braku potwierdzenia zachowaj baze, jesli Top1 cenowo jest niemozliwe. ")
    api_days = get_api_only_constraint_rental_days(config)
    required_days = get_api_bucket_required_days(config)
    if api_days and api_only_constraints_enabled(config, api_days) and api_days & required_days:
        api_text = ",".join(str(day) for day in sorted(api_days & required_days))
        full_days = ",".join(str(day) for day in sorted(required_days - api_days))
        mandatory += (
            f"Dla {api_text} dni tylko ograniczenia z API; pelne potwierdzenia {full_days}. "
            "Odczyt API nie wyznacza sam stawke; przy nizszym limicie/braku potwierdzenia zachowaj baze "
            "(poza niezaleznymi minimami obowiazkowymi). "
        )
    return mandatory + "Hierarchia pozostalych zmian od nadrzednej: " + " > ".join(
        labels[rule] for rule in get_pricing_policy(config)["precedence"]
    ) + ". Konflikt floor/cap: pomin sprzeczny limit miasta, zachowaj minimum i realizuj rekomendacje."


def get_band_evidence_days(config: dict[str, Any], band: dict[str, Any]) -> list[int] | None:
    """Return the measured durations a band change requires, or None to use the evidence-limit rule.

    `duration_band_evidence_days` lists, per Excel column, the rental lengths the scraper collects
    (e.g. {"8-20": [8, 11, 14]}); every listed length must have data, other lengths are not required.
    """
    days = (config.get("duration_band_evidence_days") or {}).get(band["duration_band"])
    if days is None:
        return None
    low, high = int(band["duration_min_days"]), int(band["duration_max_days"])
    if (not isinstance(days, list) or not days
            or any(not isinstance(day, int) or isinstance(day, bool) or not low <= day <= high for day in days)
            or len(set(days)) != len(days)):
        raise ValueError(f"Invalid evidence durations for band {band['duration_band']}.")
    return sorted(days)


def get_required_missing_duration_days(change: dict[str, Any]) -> list[int]:
    if "required_missing_duration_days" in change:
        return change["required_missing_duration_days"]
    if change.get("duration_band_required_coverage_complete", change.get("duration_band_coverage_complete")) is False:
        return change.get("missing_duration_days", [])
    return []


def get_ranking_limit_reason(
    target: dict[str, Any], base_rate: float, suggested_rate: float,
    minimum_rate: float, group_adjustment: float, config: dict[str, Any],
) -> str:
    constraints = target.get("constraint_items") or [target]
    if any(item.get("data_quality_status") not in {None, "", "ok"}
           and not (item.get("_api_only_constraint_reference")
                    and item.get("_api_only_constraint_validated"))
           for item in constraints):
        return ""
    if not evaluate_target_constraints(target, suggested_rate)["target_achievable"]:
        return ""
    if priority_top1_applies(target, target.get("group"), config) and int(target.get("target_rank") or 1) > 1:
        return f"floor/premium: cel top{target['target_rank']}"
    if evaluate_target_constraints(target, base_rate + group_adjustment)["target_achievable"]:
        return ""
    if base_rate > max(suggested_rate, minimum_rate) + 0.01:
        return ""
    limits = []
    if minimum_rate > suggested_rate:
        limits.append("floor")
    if group_adjustment > 0:
        limits.append("premium")
    return "/".join(limits)


def build_review_notes(changes: list[dict[str, Any]]) -> str:
    if all(change.get("recommendation_type") == "mandatory_zone_floor" for change in changes):
        return "Obowiazkowa korekta do minimum lokalizacji, bez celu rankingowego; nie wymaga danych konkurencji."
    if all(change.get("recommendation_type") in MANDATORY_FLOOR_TYPES for change in changes):
        return "Obowiazkowa korekta do minimum klasy lub lokalizacji, bez celu rankingowego; nie wymaga danych konkurencji."
    notes: list[str] = []
    strongest = get_strongest_delta_change(changes)
    strongest_delta = abs(parse_number(strongest.get("delta")) or 0)
    if strongest_delta >= LARGE_CHANGE_PLN_DAY:
        notes.append(f"duza zmiana >= {LARGE_CHANGE_PLN_DAY} PLN")

    if any(change.get("minimum_reason") for change in changes):
        notes.append("ochrona floor cenowego")
    if any(change.get("city_top1_airport_cap_applied") for change in changes):
        multiplier = parse_number(changes[0].get("city_top1_airport_max_multiplier")) or 1.3
        notes.append(f"limit oddzialu miejskiego do {format_percent_for_comment(multiplier * 100)} stawki lotniskowej")
    if any(change.get("city_top1_airport_cap_ignored") for change in changes):
        notes.append("pominieto limit miasta wzgledem lotniska: obowiazujace minimum ma pierwszenstwo")
    if any(parse_number(change.get("group_adjustment_pln_day")) for change in changes):
        notes.append("korekta grup premium")
    if any(parse_number(change.get("broker_markup_amount_pln_day")) is not None or parse_number(change.get("broker_markup_multiplier")) not in (None, 1) for change in changes):
        notes.append("uwzgledniono szacowany narzut brokera")
    notes.extend(sorted({get_direction_note(change) for change in changes} - {""}))
    if any(parse_number(change.get("benchmark_rate")) is None for change in changes):
        notes.append("brak ceny benchmarku")
    if any(parse_number(change.get("mm_rate")) is None for change in changes):
        notes.append("brak ceny MM")
    limits = sorted({change["ranking_limit_reason"] for change in changes if change.get("ranking_limit_reason")})
    if limits:
        notes.append("oczekiwane ograniczenie rankingu przez " + ", ".join(limits) + "; nie jest bledem danych")
    if any(change.get("target_achievable") is False and not change.get("ranking_limit_reason") for change in changes):
        notes.append("finalna stawka nie gwarantuje celu rankingowego")
    if any(change.get("aggregation_conflict") for change in changes):
        notes.append("sprzeczne kierunki w jednym przedziale duration")
    max_decisions = max((int(change.get("source_decision_count") or 0) for change in changes), default=0)
    if max_decisions > 1:
        notes.append(f"scalono {max_decisions} scenariuszy duration")
    if any(get_required_missing_duration_days(change) for change in changes):
        missing = sorted({
            int(duration)
            for change in changes
            for duration in get_required_missing_duration_days(change)
        })
        notes.append("brak wymaganych danych dla duration: " + ",".join(str(item) for item in missing))

    return "; ".join(notes) if notes else "OK"


def get_review_status(changes: list[dict[str, Any]]) -> str:
    if all(change.get("recommendation_type") in MANDATORY_FLOOR_TYPES for change in changes):
        return "Gotowe z uwaga"
    strongest = get_strongest_delta_change(changes)
    strongest_delta = abs(parse_number(strongest.get("delta")) or 0)
    critical = (
        strongest_delta >= 40
        or any(change.get("action") != change.get("recommendation_action") for change in changes)
        or any(parse_number(change.get("benchmark_rate")) is None for change in changes)
        or any(parse_number(change.get("mm_rate")) is None for change in changes)
        or any(change.get("target_achievable") is False and not change.get("ranking_limit_reason") for change in changes)
        or any(change.get("aggregation_conflict") for change in changes)
    )
    if critical:
        return "Sprawdz"
    if any(get_required_missing_duration_days(change) for change in changes):
        return "Gotowe z uwaga"
    if any(change.get("minimum_reason") or change.get("ranking_limit_reason") for change in changes) or any(
        parse_number(change.get("group_adjustment_pln_day")) for change in changes
    ):
        return "Gotowe z uwaga"
    return "Gotowe"


def get_recommendation_label_pl(change: dict[str, Any]) -> str:
    recommendation_type = change.get("recommendation_type")
    if recommendation_type == "mandatory_zone_floor":
        return "Obowiazkowe minimum strefowe"
    if recommendation_type == "mandatory_group_floor":
        return "Obowiazkowe minimum klasy"
    if recommendation_type == "minimum_fallback":
        return "Fallback do minimum ceny"
    if recommendation_type == "priority_top3":
        return f"Priorytet top{int(parse_number(change.get('target_rank')) or 3)} przy floor"
    if recommendation_type == "group_parity":
        return "Ujednolicenie grup"
    if recommendation_type == "top1_gap":
        return "Top1 gap"
    if recommendation_type == "top3_small_decrease":
        target_rank = int(parse_number(change.get("target_rank")) or 3)
        return f"Male obnizenie do top{target_rank}"
    if recommendation_type == "top1_undercut":
        return "Przebicie top1"
    if recommendation_type == "force_top1_maintain":
        return "Utrzymanie top1"
    if recommendation_type == "force_top1_undercut":
        return "Przebicie top1"
    return str(recommendation_type or "")


def copy_cell(source_cell: Any, target_cell: Any) -> None:
    target_cell.value = source_cell.value
    if source_cell.has_style:
        target_cell._style = copy(source_cell._style)
    if source_cell.hyperlink:
        target_cell._hyperlink = copy(source_cell.hyperlink)


def write_changed_positions_sheet(
    workbook: Any,
    source_ws: Any,
    config: dict[str, Any],
    changes: list[dict[str, Any]],
) -> None:
    sheet_name = str(config.get("changed_positions_sheet") or "").strip()
    if not sheet_name:
        return
    if sheet_name == source_ws.title:
        raise ValueError("changed_positions_sheet must be different from the import worksheet name.")

    if sheet_name in workbook.sheetnames:
        del workbook[sheet_name]

    header_row = int(config["header_row"])
    pricing_rules = get_pricing_rules(config)
    top1_gap = format_rate_for_comment(parse_number(pricing_rules.get("top1GapThresholdPlnDay")) or 10)
    undercut_limit = format_rate_for_comment(parse_number(pricing_rules.get("top1UndercutThresholdPlnDay")) or 10)
    top3_limit = format_rate_for_comment(parse_number(pricing_rules.get("top3SmallDecreaseThresholdPlnDay")) or 10)
    undercut_buffer = format_rate_for_comment(parse_number(pricing_rules.get("undercutBufferPlnDay")) or 1)
    if pricing_rules.get("forceTop1"):
        recommendation_legend_items = [
            ("9DC3E6", "Utrzymanie top1", f"Gdy MM Cars Rental jest top1, stawka jest ustawiana {undercut_buffer} PLN/dzien ponizej top2."),
            ("F4B183", "Przebicie top1", f"Gdy MM Cars Rental nie jest top1, stawka jest ustawiana {undercut_buffer} PLN/dzien ponizej aktualnego top1, niezaleznie od obecnej pozycji."),
        ]
    else:
        recommendation_legend_items = [
            ("9DC3E6", "Top1 gap", f"MM Cars Rental jest top1, a jego cena jest co najmniej {top1_gap} PLN/dzien nizsza niz top2; rekomendacja podnosi cene do {undercut_buffer} PLN ponizej top2."),
            ("FFC7CE", "Male obnizenie top3", f"Obnizka ponizej {top3_limit} PLN/dzien pozwala przeskoczyc wyzej ustawionego rywala z top3 ofert; cel to {undercut_buffer} PLN ponizej tej oferty."),
            ("F4B183", "Przebicie top1", f"MM Cars Rental jest top2 i brakuje mniej niz {undercut_limit} PLN/dzien, zeby zostac top1; rekomendacja ustawia cene {undercut_buffer} PLN ponizej obecnego top1."),
        ]
    for rule in pricing_rules.get("priorityTop1Rules", []):
        location_floors = get_location_type_floors(config)
        floor_text = f"{rule['minimumRatePlnDay']} PLN"
        if (location_floors and set(rule["groups"]) <= set(location_floors["groups"])
            and all(location_floors["minDays"] <= low <= high <= location_floors["maxDays"]
                    for low, high in rule["durationBands"])):
            floor_text = describe_location_floor_rates(location_floors)
        color, label, description = recommendation_legend_items[-1]
        recommendation_legend_items[-1] = (color, label, description + " Priorytet top1 - automaty: " +
            f"{rule['startDate']}-{rule['endDate']} wlacznie; strefy {'wszystkie lokalizacje' if '*' in rule['zones'] else ', '.join(rule['zones'])}; "
            f"klasy {', '.join(rule['groups'])}; duration "
            + ', '.join(f"{lo}-{hi}" for lo, hi in rule['durationBands'])
            + f" dni. Cel: 1 PLN ponizej konkurencji, bez progu obnizki 10 PLN; floor {floor_text}. "
            + "Gdy floor blokuje top1, wybierane jest najwyzsze osiagalne top2/top3 bez limitu obnizki 10 PLN. Gdy brak celu w top3, stawka bazowa zostaje, poza obowiazkowa korekta minimum strefowego. Priorytet zastepuje limit miasto/lotnisko 130%, ale nie obowiazkowe minimum strefowe. Kontrola danych i ochrona dat pozostaja aktywne dla rekomendacji rynkowych.")
    legend_items = [
        *recommendation_legend_items,
        ("D9EAD3", "Hierarchia i scalanie", get_pricing_hierarchy_legend_text(config) + " Jedna komorka Sheet1 obsluguje caly przedzial duration. Stawka jest wyliczana raz z wszystkich wymaganych scenariuszy w przedziale i respektuje najbardziej restrykcyjny limit."),
        ("FFF2CC", "Kontrola celu", "Po zastosowaniu finalnej stawki narzedzie ponownie przelicza prognoze na stronie. Oczekiwane ograniczenie rankingu przez floor/premium to uwaga, nie blad danych. Pozostale nieosiagalne cele wymagaja kontroli. Zadnego nieosiagalnego celu nie opisujemy jako gwarantowane top1/top2/top3."),
        ("D9EAF7", "Grupy zmieniane", get_group_rules_legend_text(config)),
        ("FCE4D6", "Grupy tylko kontrolne", get_excluded_group_highlight_legend_text(config)),
        ("FCE4D6", "Floor cenowy", get_floor_legend_text(config)),
    ]
    if config.get("city_zone_airport_zones"):
        legend_items.append(("DDEBF7", "Limit miasto vs lotnisko", get_city_top1_airport_cap_legend_text(config)))
    if any(change.get("broker_markup_model") == "fixed_amount" for change in changes):
        legend_items.append(("D9EAF7", "Staly narzut brokera",
            "Prognoza na stronie = stawka importowa + zatwierdzony narzut PLN/doba dla lokalizacji i duration. "
            "CFAV jak CDMV; FVMD/PDAH/PDAV/SWAV: dodatkowe 10 PLN/doba, bez znoszenia wykluczen klas. "
            "Narzut jest zalozeniem ostroznym, nie gwarancja prowizji. Bez automatycznych pomiarow i kalibracji; zmiana tylko na polecenie uzytkownika."))
    legend_items.append(("FFFFFF", "Kolory w Sheet1", "Zielony oznacza podwyzke, czerwony obnizke; im mocniejszy kolor, tym wieksza zmiana PLN/dzien. Komentarze sa tylko w kolumnie O tego arkusza."))
    legend_rows = len(legend_items) + 2
    header_start_row = legend_rows + 1
    changed_groups = group_changes_for_changed_positions(changes)
    comment_col = 15
    source_col_count = comment_col - 1
    target_ws = workbook.create_sheet(sheet_name, workbook.index(source_ws) + 1)

    for col in range(1, comment_col + 1):
        letter = get_column_letter(col)
        source_width = source_ws.column_dimensions[letter].width
        if source_width:
            target_ws.column_dimensions[letter].width = source_width
    target_ws.column_dimensions["A"].width = 22
    target_ws.column_dimensions["B"].width = 70
    target_ws.column_dimensions[get_column_letter(comment_col)].width = 80

    target_ws["A1"] = "Legenda"
    bold_font_id = workbook._fonts.add(Font(bold=True))
    wrap_top_align_id = workbook._alignments.add(Alignment(wrap_text=True, vertical="top"))
    fill_id_cache: dict[str, int] = {}

    def get_fill_id(hex_color: str) -> int:
        fid = fill_id_cache.get(hex_color)
        if fid is None:
            fid = workbook._fills.add(PatternFill(fill_type="solid", fgColor=hex_color))
            fill_id_cache[hex_color] = fid
        return fid

    target_ws["A1"]._style = StyleArray()
    target_ws["A1"]._style.fontId = bold_font_id
    for row, (color, label, description) in enumerate(legend_items, start=2):
        c1 = target_ws.cell(row, 1)
        c1.value = label
        c1._style = StyleArray()
        c1._style.fillId = get_fill_id(color)
        c1._style.fontId = bold_font_id
        c2 = target_ws.cell(row, 2)
        c2.value = description
        c2._style = StyleArray()
        c2._style.alignmentId = wrap_top_align_id
        line_count = sum(max(1, len(wrap(line, width=65))) for line in description.splitlines())
        target_ws.row_dimensions[row].height = min(409, 15 * line_count + 6)

    for row in range(1, header_row + 1):
        target_row = header_start_row + row - 1
        src_rdim = source_ws.row_dimensions.get(row)
        if src_rdim is not None and src_rdim.height is not None:
            target_ws.row_dimensions[target_row].height = src_rdim.height
        for col in range(1, source_col_count + 1):
            copy_cell(source_ws.cell(row, col), target_ws.cell(target_row, col))

    target_header_row = header_start_row + header_row - 1
    data_start_row = target_header_row + 1
    target_ws.cell(target_header_row, comment_col).value = "Komentarz zmiany"

    src_cells = source_ws._cells
    dst_cells = target_ws._cells
    src_rdims = source_ws.row_dimensions
    dst_rdims = target_ws.row_dimensions
    cell_new = _CELL_NEW
    array_new = _ARRAY_NEW

    for index, grouped_changes in enumerate(changed_groups, start=data_start_row):
        change = grouped_changes[0]
        source_row, changed_rate_col = coordinate_to_tuple(change["cell"])
        src_rdim = src_rdims.get(source_row)
        if src_rdim is not None and src_rdim.height is not None:
            dst_rdims[index].height = src_rdim.height
        rec_hex = _get_recommendation_fill_hex(change, config)
        rec_fill_id = get_fill_id(rec_hex) if rec_hex else None
        delta_fill_id = get_fill_id(_get_delta_fill_hex(get_strongest_delta_change(grouped_changes), config))

        for col in range(1, source_col_count + 1):
            src = src_cells.get((source_row, col))
            dst = cell_new(Cell)
            dst.parent = target_ws
            dst.row = index
            dst.column = col
            dst._comment = None
            if src is not None:
                src_hl = src._hyperlink if type(src) is Cell else getattr(src, "hyperlink", None)
                dst._hyperlink = copy(src_hl) if src_hl else None
            else:
                dst._hyperlink = None
            if src is not None and src.has_style:
                st = array_new(StyleArray, "i", src._style)
            else:
                st = StyleArray()
            if rec_fill_id is not None:
                st.fillId = rec_fill_id
            if col == 1:
                _fast_set_cell_value(dst, ", ".join(item["group"] for item in grouped_changes))
                st.alignmentId = wrap_top_align_id
            elif col == changed_rate_col:
                _fast_set_cell_value(dst, get_grouped_rate_summary(grouped_changes))
                st.fillId = delta_fill_id
                st.alignmentId = wrap_top_align_id
            elif src is not None:
                dst._value = src._value
                dst.data_type = src.data_type
            else:
                dst._value = None
                dst.data_type = "n"
            dst._style = st
            dst_cells[(index, col)] = dst

        explanation = build_change_explanation(grouped_changes)
        comment_cell = cell_new(Cell)
        comment_cell.parent = target_ws
        comment_cell.row = index
        comment_cell.column = comment_col
        comment_cell._hyperlink = None
        comment_cell._comment = None
        _fast_set_cell_value(comment_cell, explanation)
        comment_cell.comment = Comment(explanation, "Codex")
        c_style = StyleArray()
        c_style.alignmentId = wrap_top_align_id
        if rec_fill_id is not None:
            c_style.fillId = rec_fill_id
        comment_cell._style = c_style
        dst_cells[(index, comment_col)] = comment_cell

    target_ws._current_row = target_ws.max_row


def create_replaced_sheet(workbook: Any, sheet_name: str, index: int | None = None) -> Any:
    if sheet_name in workbook.sheetnames:
        del workbook[sheet_name]
    if index is None:
        return workbook.create_sheet(sheet_name)
    return workbook.create_sheet(sheet_name, index)


def write_table_sheet(
    workbook: Any,
    sheet_name: str,
    index: int | None,
    headers: list[str],
    rows: list[list[Any]],
    widths: dict[str, int] | None = None,
) -> Any:
    ws = create_replaced_sheet(workbook, sheet_name, index)
    header_style = StyleArray()
    header_style.fillId = workbook._fills.add(PatternFill(fill_type="solid", fgColor="1F4E78"))
    header_style.fontId = workbook._fonts.add(Font(bold=True, color="FFFFFF"))
    wrap_top_align_id = workbook._alignments.add(Alignment(wrap_text=True, vertical="top"))
    header_style.alignmentId = wrap_top_align_id
    body_style = StyleArray()
    body_style.alignmentId = wrap_top_align_id
    widths = widths or {}
    ws_cells = ws._cells
    cell_new = _CELL_NEW
    array_new = _ARRAY_NEW

    for col, header in enumerate(headers, start=1):
        cell = cell_new(Cell)
        cell.parent = ws
        cell.row = 1
        cell.column = col
        cell._hyperlink = None
        cell._comment = None
        _fast_set_cell_value(cell, header)
        cell._style = array_new(StyleArray, "i", header_style)
        ws_cells[(1, col)] = cell
        letter = _col_letter(col)
        ws.column_dimensions[letter].width = widths.get(header, min(max(len(header) + 4, 12), 36))

    for row_index, row_values in enumerate(rows, start=2):
        for col, value in enumerate(row_values, start=1):
            cell = cell_new(Cell)
            cell.parent = ws
            cell.row = row_index
            cell.column = col
            cell._hyperlink = None
            cell._comment = None
            _fast_set_cell_value(cell, value)
            cell._style = array_new(StyleArray, "i", body_style)
            ws_cells[(row_index, col)] = cell

    if rows:
        ws.auto_filter.ref = f"A1:{_col_letter(len(headers))}{len(rows) + 1}"
    ws._current_row = ws.max_row
    return ws


def write_recommendations_review_sheet(
    workbook: Any,
    source_ws: Any,
    config: dict[str, Any],
    changes: list[dict[str, Any]],
) -> None:
    sheet_name = str(config.get("recommendations_review_sheet") or "").strip()
    if not sheet_name:
        return

    headers = [
        "Akceptacja?",
        "Status",
        "Uwagi kontroli",
        "Lokalizacja",
        "Strefa",
        "Grupy",
        "Data odbioru",
        "Przedzial duration",
        "Poprzednia stawka",
        "Nowa stawka",
        "Delta",
        "Cel na stronie",
        "Prognoza na stronie",
        "Narzut brokera",
        "Typ rekomendacji",
        "Cel zmiany",
        "Benchmark",
        "Cena benchmarku",
        "Cena MM",
        "Top1",
        "Top2",
        "Top3",
        "Powod",
        "ID scenariusza",
        "Komorki Excel",
        "Koniec okresu odbioru",
    ]
    rows: list[list[Any]] = []
    for grouped_changes in group_changes_for_changed_positions(changes):
        change = grouped_changes[0]
        notes = build_review_notes(grouped_changes)
        status = get_review_status(grouped_changes)
        rows.append([
            "",
            status,
            notes,
            change.get("location", ""),
            change.get("zone", ""),
            get_grouped_groups(grouped_changes),
            change.get("pickup_date", ""),
            change.get("duration_band", ""),
            format_grouped_rates(grouped_changes, "old_rate"),
            format_grouped_rates(grouped_changes, "new_rate"),
            format_grouped_deltas(grouped_changes),
            parse_number(change.get("site_target_rate")),
            parse_number(change.get("predicted_site_rate")),
            format_broker_markup(change),
            get_recommendation_label_pl(change),
            get_recommendation_outcome_pl(change),
            change.get("benchmark_provider", ""),
            parse_number(change.get("benchmark_rate")),
            parse_number(change.get("mm_rate")),
            format_provider_rate(change.get("top1_provider"), change.get("top1_rate")),
            format_provider_rate(change.get("top2_provider"), change.get("top2_rate")),
            format_provider_rate(change.get("top3_provider"), change.get("top3_rate")),
            format_for_changed_positions(get_recommendation_reason_pl(change)),
            change.get("scenario_id", ""),
            ", ".join(item.get("cell", "") for item in grouped_changes),
            change.get("pickup_end_date") or change.get("pickup_date", ""),
        ])

    widths = {
        "Akceptacja?": 12,
        "Uwagi kontroli": 34,
        "Grupy": 34,
        "Cel na stronie": 18,
        "Prognoza na stronie": 20,
        "Narzut brokera": 16,
        "Powod": 76,
        "Komorki Excel": 26,
        "Koniec okresu odbioru": 22,
        "Top1": 30,
        "Top2": 30,
        "Top3": 30,
    }
    ws = write_table_sheet(workbook, sheet_name, workbook.index(source_ws) + 2, headers, rows, widths)
    status_fills = {
        "Gotowe": workbook._fills.add(PatternFill(fill_type="solid", fgColor="C6EFCE")),
        "Gotowe z uwaga": workbook._fills.add(PatternFill(fill_type="solid", fgColor="FCE4D6")),
        "Sprawdz": workbook._fills.add(PatternFill(fill_type="solid", fgColor="FFC7CE")),
    }
    ws_cells = ws._cells
    for row in range(2, ws.max_row + 1):
        cell = ws_cells.get((row, 2))
        if cell is not None:
            fill_id = status_fills.get(cell._value)
            if fill_id is not None:
                cell._style.fillId = fill_id


def format_provider_rate(provider: Any, rate: Any) -> str:
    provider_text = str(provider or "").strip()
    rate_number = parse_number(rate)
    if provider_text and rate_number is not None:
        return f"{provider_text} ({format_rate_for_comment(rate_number)} PLN)"
    if provider_text:
        return provider_text
    if rate_number is not None:
        return f"{format_rate_for_comment(rate_number)} PLN"
    return ""




def first_items(values: list[str], limit: int = 8) -> str:
    if not values:
        return ""
    text = "; ".join(values[:limit])
    if len(values) > limit:
        text += f"; +{len(values) - limit} more"
    return text


def get_validation_status(issue_count: int, warning: bool = False) -> str:
    if issue_count == 0:
        return "OK"
    return "WARNING" if warning else "FAIL"


def build_validation_rows(
    ws: Any,
    config: dict[str, Any],
    duration_columns: dict[int, tuple[int, str, int, int]],
    changes: list[dict[str, Any]],
    skipped_targets: list[dict[str, Any]],
    dry_run: bool = False,
) -> list[list[Any]]:
    fi = config.get("_floor_index")
    if fi is None:
        fi = FloorIndex(config)
    columns = config["columns"]
    data_start_row = int(config["data_start_row"])
    group_col = int(columns["group"])
    zone_col = int(columns["zone"])
    booking_end_col = int(columns.get("booking_end_date", 0) or 0)
    pickup_start_col = int(columns["pickup_start_date"])
    pickup_end_col = int(columns["pickup_end_date"])
    rate_cols = sorted({value[0] for value in duration_columns.values()})
    col_letters = {col: _col_letter(col) for col in rate_cols}
    excluded_groups = fi.excluded
    fixed_zones = set(config.get("fixed_import_zones", []))
    approved_groups = config.get("_location_type_allowed_groups") or resolve_apply_groups(config, None)
    unknown_groups: set[str] = set()
    bands_by_col = {col: (low, high) for col, _label, low, high in duration_columns.values()}
    virtual_rates = {change["cell"]: change["new_rate"] for change in changes
                     if change.get("cell") and "new_rate" in change} if dry_run else {}
    mandatory_floor_violations: list[str] = []
    mandatory_group_floor_violations: list[str] = []
    location_type_floor_violations: list[str] = []
    protected_periods = fi.protected_periods
    protected_changes = [
        f"{change.get('group')}/{change.get('zone')}/{change.get('pickup_date')}"
        for change in changes
        if date_is_rate_protected(parse_date_value(change.get("pickup_date")), protected_periods)
        and not is_mandatory_floor_change(change, config)
    ]

    data_rows = 0
    booking_mismatch: list[str] = []
    pickup_mismatch: list[str] = []
    missing_rates: list[str] = []
    duplicates: list[str] = []
    seen_keys: set[tuple[str, str, date]] = set()
    duplicate_keys: set[tuple[str, str, date]] = set()
    source_ranges = (config.get("pickup_date_expansion") or {}).get("mode") == "source_ranges"
    cells = ws._cells
    has_scoped = bool(fi.scoped_floors)

    for row in range(data_start_row, ws.max_row + 1):
        c_g = cells.get((row, group_col))
        c_z = cells.get((row, zone_col))
        c_ps = cells.get((row, pickup_start_col))
        c_pe = cells.get((row, pickup_end_col))
        group = normalize_code(c_g._value if c_g is not None else None)
        zone = normalize_code(c_z._value if c_z is not None else None)
        pickup_start = parse_date_value(c_ps._value if c_ps is not None else None)
        pickup_end = parse_date_value(c_pe._value if c_pe is not None else None)
        if not group and not zone and pickup_start is None:
            continue
        data_rows += 1
        if group and group not in approved_groups and group not in excluded_groups:
            unknown_groups.add(group)

        if booking_end_col:
            c_be = cells.get((row, booking_end_col))
            booking_end = parse_date_value(c_be._value if c_be is not None else None)
            if booking_end != pickup_end:
                booking_mismatch.append(f"row {row}: {group}/{zone}")

        if (source_ranges and (pickup_start is None or pickup_end is None or pickup_start > pickup_end)
            or not source_ranges and pickup_start != pickup_end):
            pickup_mismatch.append(f"row {row}: {group}/{zone}")

        if group and zone and pickup_start is not None:
            key = (group, zone, pickup_start)
            if key in seen_keys and key not in duplicate_keys:
                duplicate_keys.add(key)
                duplicates.append(f"{group}/{zone}/{pickup_start.isoformat()}")
            seen_keys.add(key)

        is_fixed = zone in fixed_zones
        prot, gmask, smask = fi.date_regime(pickup_start) if not is_fixed else (False, 0, 0)
        has_pickup = pickup_start is not None

        for col in rate_cols:
            c_r = cells.get((row, col))
            raw_v = c_r._value if c_r is not None else None
            value = (
                float(raw_v)
                if (type(raw_v) is int or (type(raw_v) is float and math.isfinite(raw_v)))
                else parse_number(raw_v)
            )
            if value is None:
                missing_rates.append(f"row {row} {col_letters[col]}")
            if is_fixed:
                continue
            low, high = bands_by_col[col]
            if virtual_rates:
                coord = f"{col_letters[col]}{row}"
                final_rate = parse_number(virtual_rates.get(coord, value))
            else:
                final_rate = value
            minimum = fi.zone_floor(zone, low, high)
            if minimum is not None and not prot and (final_rate is None or final_rate < minimum):
                mandatory_floor_violations.append(f"row {row} {group}/{zone}/{col_letters[col]}")
            group_minimum = fi.group_floor(group, low, high, prot, gmask, has_pickup)
            if has_scoped:
                if not has_pickup:
                    raise ValueError("mandatoryScopedFloorsPlnDay requires a valid pickup date.")
                scoped_minimum = fi.scoped_floor(zone, group, low, high, prot, smask)
                if scoped_minimum is not None:
                    group_minimum = max(group_minimum or 0, scoped_minimum)
            if group_minimum is not None and (final_rate is None or final_rate < group_minimum):
                mandatory_group_floor_violations.append(f"row {row} {group}/{zone}/{col_letters[col]}")
            location_minimum = fi.loc_floor(zone, group, low, high, prot)
            if location_minimum is not None:
                correction_minimum, _ = fi.correction_floor(zone, group, low, high, pickup_start)
                if final_rate is None or final_rate < correction_minimum:
                    location_type_floor_violations.append(f"row {row} {group}/{zone}/{col_letters[col]}")

    excluded_changed = [
        f"{change.get('group')}/{change.get('zone')}/{change.get('pickup_date')}"
        for change in changes
        if normalize_code(change.get("group")) in excluded_groups
        and not priority_top1_applies(change, change.get("group"), config)
        and not is_mandatory_floor_change(change, config)
    ]
    unauthorized_changed = [
        f"{change.get('group')}/{change.get('zone')}/{change.get('pickup_date')}"
        for change in changes
        if normalize_code(change.get("group")) not in approved_groups
        and not is_mandatory_floor_change(change, config)
    ]
    missing_benchmark = sorted({
        str(change.get("scenario_id") or change.get("cell"))
        for change in changes
        if change.get("recommendation_type") != "group_parity"
        and not is_mandatory_floor_change(change, config)
        and parse_number(change.get("benchmark_rate")) is None
    })
    below_floor_changes: list[str] = []
    city_airport_cap_violations: list[str] = []
    for change in changes:
        minimum_rate = parse_number(change.get("minimum_rate_pln_day"))
        new_rate = parse_number(change.get("new_rate"))
        if minimum_rate is not None and new_rate is not None and new_rate < minimum_rate:
            below_floor_changes.append(
                f"{change.get('group')}/{change.get('zone')}/{change.get('pickup_date')} "
                f"{change.get('duration_band')}: {format_rate_for_comment(new_rate)} < "
                f"{format_rate_for_comment(minimum_rate)}"
            )
        maximum_city_rate = parse_number(change.get("city_top1_airport_max_rate"))
        if (
            change.get("city_top1_airport_cap_active")
            and maximum_city_rate is not None
            and new_rate is not None
            and new_rate > maximum_city_rate + 0.001
        ):
            city_airport_cap_violations.append(
                f"{change.get('group')}/{change.get('zone')}/{change.get('pickup_date')} "
                f"{change.get('duration_band')}: {format_rate_for_comment(new_rate)} > "
                f"{format_rate_for_comment(maximum_city_rate)}"
            )

    unachievable_targets = sorted({
        f"{change.get('group')}/{change.get('zone')}/{change.get('pickup_date')} {change.get('duration_band')}"
        for change in changes
        if change.get("target_achievable") is False
        and not change.get("ranking_limit_reason")
    })
    aggregation_conflicts = sorted({
        f"{change.get('zone')}/{change.get('pickup_date')} {change.get('duration_band')}"
        for change in changes
        if change.get("aggregation_conflict")
    })
    incomplete_duration_coverage = sorted({
        f"{change.get('zone')}/{change.get('pickup_date')} {change.get('duration_band')}: "
        + ",".join(str(item) for item in get_required_missing_duration_days(change))
        for change in changes
        if get_required_missing_duration_days(change)
    })

    return [
        ["Wiersze danych w Sheet1", "INFO", data_rows, ""],
        ["Zmienione komorki stawek", "INFO", len(changes), ""],
        ["Zmienione stawki w chronionych datach", get_validation_status(len(protected_changes)), len(protected_changes), first_items(protected_changes)],
        ["Klasy bez reguly - stawki zachowane", get_validation_status(len(unknown_groups), warning=True), len(unknown_groups), first_items(sorted(unknown_groups))],
        ["Zmienione klasy spoza listy dopuszczonej", get_validation_status(len(unauthorized_changed)), len(unauthorized_changed), first_items(unauthorized_changed)],
        ["Pominiete rekomendacje", get_validation_status(len(skipped_targets), warning=True), len(skipped_targets), first_items([str(item.get("skip_reason", "")) for item in skipped_targets])],
        ["Booking end date = Pickup end date", get_validation_status(len(booking_mismatch)), len(booking_mismatch), first_items(booking_mismatch)],
        ["Poprawne przedzialy Pickup start/end date" if (config.get("pickup_date_expansion") or {}).get("mode") == "source_ranges"
         else "Pickup end date = Pickup start date", get_validation_status(len(pickup_mismatch)), len(pickup_mismatch), first_items(pickup_mismatch)],
        ["Duplikaty Group + Zone + Pickup date", get_validation_status(len(duplicates), warning=True), len(duplicates), first_items(duplicates)],
        ["Puste stawki w kolumnach duration", get_validation_status(len(missing_rates)), len(missing_rates), first_items(missing_rates)],
        ["Zmienione stawki ponizej floor cenowego", get_validation_status(len(below_floor_changes)), len(below_floor_changes), first_items(below_floor_changes)],
        ["Stawki ponizej obowiazkowego minimum strefowego", get_validation_status(len(mandatory_floor_violations)), len(mandatory_floor_violations), first_items(mandatory_floor_violations)],
        ["Stawki ponizej obowiazkowego minimum klasy", get_validation_status(len(mandatory_group_floor_violations)), len(mandatory_group_floor_violations), first_items(mandatory_group_floor_violations)],
        ["Stawki ponizej obowiazkowego minimum typu lokalizacji", get_validation_status(len(location_type_floor_violations)), len(location_type_floor_violations), first_items(location_type_floor_violations)],
        ["Stawki miejskie powyzej 130% ceny lotniskowej", get_validation_status(len(city_airport_cap_violations)), len(city_airport_cap_violations), first_items(city_airport_cap_violations)],
        ["Cele rankingowe nieosiagalne po finalnej stawce", get_validation_status(len(unachievable_targets), warning=True), len(unachievable_targets), first_items(unachievable_targets)],
        ["Sprzeczne rekomendacje w przedziale duration", get_validation_status(len(aggregation_conflicts), warning=True), len(aggregation_conflicts), first_items(aggregation_conflicts)],
        ["Niepelne pokrycie przedzialu duration", get_validation_status(len(incomplete_duration_coverage), warning=True), len(incomplete_duration_coverage), first_items(incomplete_duration_coverage)],
        ["Zmienione grupy wykluczone", get_validation_status(len(excluded_changed)), len(excluded_changed), first_items(excluded_changed)],
        ["Zmienione rekomendacje bez ceny benchmarku", get_validation_status(len(missing_benchmark), warning=True), len(missing_benchmark), first_items(missing_benchmark)],
    ]


def write_validation_sheet(
    workbook: Any,
    source_ws: Any,
    config: dict[str, Any],
    rows: list[list[Any]],
) -> None:
    sheet_name = str(config.get("validation_sheet") or "").strip()
    if not sheet_name:
        return
    headers = ["Kontrola", "Status", "Liczba problemow", "Szczegoly"]
    widths = {"Kontrola": 48, "Status": 14, "Liczba problemow": 18, "Szczegoly": 90}
    ws = write_table_sheet(workbook, sheet_name, workbook.index(source_ws) + 3, headers, rows, widths)
    status_fills = {
        "OK": workbook._fills.add(PatternFill(fill_type="solid", fgColor="C6EFCE")),
        "WARNING": workbook._fills.add(PatternFill(fill_type="solid", fgColor="FCE4D6")),
        "FAIL": workbook._fills.add(PatternFill(fill_type="solid", fgColor="FFC7CE")),
    }
    ws_cells = ws._cells
    for row in range(2, ws.max_row + 1):
        status_cell = ws_cells.get((row, 2))
        if status_cell is not None:
            fill_id = status_fills.get(status_cell._value)
            if fill_id is not None:
                status_cell._style.fillId = fill_id


def average(values: list[float]) -> float | None:
    if not values:
        return None
    return sum(values) / len(values)


def build_broker_markup_observations(
    changes: list[dict[str, Any]],
    config: dict[str, Any],
    baseline_confirmation: dict[str, Any] | None = None,
) -> dict[str, Any]:
    settings = config.get("broker_markup_learning") or {}
    if baseline_confirmation and not baseline_confirmation.get("calibration_eligible"):
        return {
            "enabled": False,
            "count": 0,
            "reason": "baseline_not_confirmed",
            "observations": [],
        }
    if settings.get("enabled") is False:
        return {
            "enabled": False,
            "count": 0,
            "observations": [],
        }

    min_multiplier = parse_number(settings.get("min_multiplier")) or 1
    max_multiplier = parse_number(settings.get("max_multiplier")) or 1.25
    observations_by_key: dict[tuple[Any, ...], dict[str, Any]] = {}
    ambiguous_observation_keys: set[tuple[Any, ...]] = set()

    for change in changes:
        old_rate = parse_number(change.get("old_rate"))
        mm_rate = parse_number(change.get("mm_rate"))
        if old_rate is None or old_rate <= 0 or mm_rate is None or mm_rate <= 0:
            continue
        if parse_number(change.get("group_adjustment_pln_day")):
            continue

        multiplier = mm_rate / old_rate
        if multiplier < min_multiplier or multiplier > max_multiplier:
            continue

        observation = {
            "location": change.get("location", ""),
            "zone": change.get("zone", ""),
            "group": change.get("group", ""),
            "pickup_date": change.get("pickup_date", ""),
            "duration_days": change.get("duration_days"),
            "duration_band": change.get("duration_band"),
            "old_import_rate_pln_day": old_rate,
            "live_mm_rate_pln_day": mm_rate,
            "observed_multiplier": round(multiplier, 6),
            "observed_markup_percent": round((multiplier - 1) * 100, 2),
        }
        dedupe_key = (
            normalize_key(observation["location"]),
            observation["pickup_date"],
            observation["duration_days"],
        )
        if dedupe_key in ambiguous_observation_keys:
            continue
        existing = observations_by_key.get(dedupe_key)
        if existing and abs(float(existing["observed_multiplier"]) - multiplier) > 0.02:
            observations_by_key.pop(dedupe_key, None)
            ambiguous_observation_keys.add(dedupe_key)
            continue
        observations_by_key.setdefault(dedupe_key, observation)

    observations = list(observations_by_key.values())

    by_location: dict[str, list[float]] = defaultdict(list)
    by_duration: dict[str, list[float]] = defaultdict(list)
    by_location_duration: dict[str, dict[str, list[float]]] = defaultdict(lambda: defaultdict(list))
    for observation in observations:
        multiplier = float(observation["observed_multiplier"])
        location = str(observation.get("location") or "").strip()
        duration = str(observation.get("duration_days") or "").strip()
        if location:
            by_location[location].append(multiplier)
        if duration:
            by_duration[duration].append(multiplier)
        if location and duration:
            by_location_duration[location][duration].append(multiplier)

    def summarize(values: list[float]) -> dict[str, Any]:
        result = average(values)
        robust_result = median(values) if values else None
        return {
            "count": len(values),
            "average_multiplier": round(result, 6) if result is not None else None,
            "average_markup_percent": round((result - 1) * 100, 2) if result is not None else None,
            "median_multiplier": round(robust_result, 6) if robust_result is not None else None,
            "median_markup_percent": round((robust_result - 1) * 100, 2) if robust_result is not None else None,
        }

    all_values = [float(item["observed_multiplier"]) for item in observations]
    return {
        "enabled": True,
        "count": len(observations),
        "ambiguous_observation_count": len(ambiguous_observation_keys),
        **summarize(all_values),
        "by_location": {
            location: summarize(values)
            for location, values in sorted(by_location.items())
        },
        "by_duration": {
            duration: summarize(values)
            for duration, values in sorted(by_duration.items(), key=lambda item: int(item[0]) if item[0].isdigit() else 0)
        },
        "by_location_duration": {
            location: {
                duration: summarize(values)
                for duration, values in sorted(durations.items(), key=lambda item: int(item[0]) if item[0].isdigit() else 0)
            }
            for location, durations in sorted(by_location_duration.items())
        },
        "observations": observations[:100],
    }


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def build_targets(
    recommendations: list[dict[str, Any]],
    duration_columns: dict[int, tuple[int, str, int, int]],
    config: dict[str, Any],
) -> tuple[dict[str, dict[date, list[dict[str, Any]]]], list[dict[str, Any]]]:
    location_zones = {
        normalize_key(location): [normalize_code(zone) for zone in zones]
        for location, zones in (config.get("location_zones") or {}).items()
    }
    targets: dict[str, dict[date, list[dict[str, Any]]]] = defaultdict(lambda: defaultdict(list))
    candidates_by_cell: dict[tuple[str, date, int], list[dict[str, Any]]] = defaultdict(list)
    skipped: list[dict[str, Any]] = []
    protected_periods = get_protected_rate_periods(config)
    fixed_zones = set(config.get("fixed_import_zones", []))
    api_days = config.get("_api_only_constraint_rental_days")
    if not isinstance(api_days, set):
        api_days = get_api_only_constraint_rental_days(config)
    api_constraints_enabled = api_only_constraints_enabled(config, api_days)
    api_required_days = get_api_bucket_required_days(config)
    unpriced_cells: set[tuple[str, date, int]] = set()

    for item in recommendations:
        action = item.get("action")
        if action not in {"increase", "decrease", "hold"}:
            continue

        suggested_rate = parse_number(item.get("suggested_rate_pln_day"))
        maximum_rate = parse_number(item.get("maximum_import_rate_pln_day"))
        if maximum_rate is None and action in {"increase", "decrease"}:
            maximum_rate = suggested_rate
        rental_days = parse_number(item.get("rental_days"))
        target_date = parse_date_value(item.get("start_date") or item.get("pickup_date"))
        location = normalize_key(item.get("location"))
        zones = location_zones.get(location, [])

        if rental_days is None or target_date is None or not zones or (action in {"increase", "decrease"} and suggested_rate is None):
            if action in {"increase", "decrease"}:
                skipped.append({**item, "skip_reason": "Missing suggested rate, rental days, start date, or location zone mapping."})
                # An active scenario without a price (e.g. a pending DOM repair) must not let the rest of its cell change.
                unpriced_column = duration_columns.get(int(rental_days)) if rental_days is not None else None
                if unpriced_column and target_date is not None:
                    unpriced_cells.update((zone, target_date, unpriced_column[0]) for zone in zones)
            continue

        if date_is_rate_protected(target_date, protected_periods):
            if action in {"increase", "decrease"}:
                skipped.append({
                    **item,
                    "skip_reason": f"Pickup start date {target_date.isoformat()} is protected; the existing rate was preserved.",
                })
            continue

        duration = int(rental_days)
        max_duration = int(parse_number(config.get("max_recommendation_duration_days")) or 0)
        if max_duration > 0 and duration > max_duration:
            if action in {"increase", "decrease"}:
                skipped.append({
                    **item,
                    "skip_reason": f"Maximum recommendation duration is {max_duration} days; {duration} days was ignored.",
                })
            continue
        duration_column = duration_columns.get(duration)
        if not duration_column:
            skipped.append({**item, "skip_reason": f"No Excel duration column for {duration} days."})
            continue

        col, duration_band, duration_min_days, duration_max_days = duration_column
        for zone in zones:
            if zone in fixed_zones:
                continue
            site_cap_rate = parse_number(item.get("site_cap_rate_pln_day"))
            if site_cap_rate is None and maximum_rate is not None:
                site_cap_rate = predict_site_rate(maximum_rate, item)
            candidates_by_cell[(zone, target_date, col)].append({
                **item,
                "_api_only_constraint_reference": is_api_only_constraint_item(item),
                "_api_only_constraint_validated": False,
                "zone": zone,
                "target_date": target_date,
                "rate_col": col,
                "duration_band": duration_band,
                "duration_min_days": duration_min_days,
                "duration_max_days": duration_max_days,
                "suggested_rate_pln_day": suggested_rate,
                "constraint_import_rate_pln_day": maximum_rate,
                "site_cap_rate_pln_day": site_cap_rate,
            })

    for (zone, target_date, _col), candidates in candidates_by_cell.items():
        active = [item for item in candidates if item.get("action") in {"increase", "decrease"}]
        if not active:
            continue
        if (zone, target_date, _col) in unpriced_cells:
            skipped.append({
                **active[0],
                "skip_reason": "Duration-band update blocked because another active scenario in this cell has no price.",
            })
            continue

        api_bucket_valid, api_bucket_error = validate_api_only_constraint_bucket(
            candidates, api_days, api_constraints_enabled, api_required_days,
        )
        if not api_bucket_valid:
            skipped.append({
                **active[0],
                "skip_reason": f"Duration-band update blocked: {api_bucket_error}",
            })
            continue
        for item in candidates:
            if item.get("_api_only_constraint_reference"):
                item["_api_only_constraint_validated"] = True

        invalid_fallback_evidence = [
            item for item in candidates
            if not item.get("_api_only_constraint_reference")
            and item.get("recommendation_type") == "minimum_fallback"
            and not has_confirmed_competitor_recommended_evidence(item)
        ]
        if invalid_fallback_evidence:
            skipped.append({
                **active[0],
                "skip_reason": (
                    "Duration-band update blocked because minimum fallback lacks fresh, confirmed "
                    "automatic Recommended evidence with a PLN competitor first."
                ),
            })
            continue

        invalid_constraints = [
            item for item in candidates
            if (item.get("data_quality_status") not in {None, "", "ok"}
                and not (item.get("_api_only_constraint_reference")
                         and item.get("_api_only_constraint_validated")))
            or parse_number(item.get("constraint_import_rate_pln_day")) is None
        ]
        if invalid_constraints:
            skipped.append({
                **active[0],
                "skip_reason": (
                    "Duration-band update blocked because at least one covered scenario has missing or invalid constraint data: "
                    + ", ".join(
                        f"{item.get('rental_days')}d/{item.get('data_quality_status') or 'missing cap'}"
                        for item in invalid_constraints[:8]
                    )
                ),
            })
            continue

        market_candidates = [item for item in candidates if not item.get("_api_only_constraint_reference")]
        controlling = min(market_candidates, key=lambda item: float(item["constraint_import_rate_pln_day"]))
        representative = min(active, key=lambda item: float(item["suggested_rate_pln_day"]))
        aggregate_rate = float(controlling["constraint_import_rate_pln_day"])
        source_actions = sorted({str(item.get("action")) for item in active})
        source_types = sorted({str(item.get("recommendation_type") or "") for item in active if item.get("recommendation_type")})
        source_locations = sorted({str(item.get("location") or "") for item in candidates if item.get("location")})
        covered_duration_days = sorted({int(parse_number(item.get("rental_days")) or 0) for item in candidates})
        expected_duration_days = list(range(int(representative["duration_min_days"]), int(representative["duration_max_days"]) + 1))
        missing_duration_days = [duration for duration in expected_duration_days if duration not in covered_duration_days]
        evidence_days = get_band_evidence_days(config, representative)
        if evidence_days is not None:
            required_missing_days = [duration for duration in evidence_days if duration not in covered_duration_days]
        else:
            evidence_max = parse_number((config.get("duration_band_evidence_max_days") or {}).get(representative["duration_band"], representative["duration_max_days"]))
            if (
                evidence_max is None
                or not math.isfinite(evidence_max)
                or not evidence_max.is_integer()
                or not representative["duration_min_days"] <= evidence_max <= representative["duration_max_days"]
            ):
                raise ValueError(f"Invalid evidence duration limit for band {representative['duration_band']}.")
            required_missing_days = [duration for duration in missing_duration_days if duration <= evidence_max]
        if required_missing_days:
            block_band = (evidence_days is not None
                          or representative["duration_band"] in (config.get("duration_band_evidence_max_days") or {}))
            skipped.append({
                **representative,
                "skip_reason": (
                    f"Duration band {representative['duration_band']} lacks scenarios for "
                    + ",".join(str(item) for item in required_missing_days)
                    + ("; the entire band remains unchanged." if block_band else "; increases are capped at the current workbook rate.")
                ),
            })
            if block_band:
                continue
        ranked_band = representative.get("priority_rule_id") or get_pricing_rules(config).get("bestAvailableRank") is True
        priority_rank = max((int(item.get("target_rank") or 1) for item in active), default=1) if ranked_band else None
        has_minimum_fallback = "minimum_fallback" in source_types
        if has_minimum_fallback:
            aggregated_recommendation_type = "minimum_fallback"
            aggregated_target_rank = None
        elif priority_rank:
            aggregated_recommendation_type = (
                "priority_top3" if priority_rank > 1 else representative.get("recommendation_type")
            )
            aggregated_target_rank = priority_rank
        else:
            aggregated_recommendation_type = representative.get("recommendation_type")
            aggregated_target_rank = representative.get("target_rank")
        fallback_evidence = next(
            (item.get("recommended_ranking") for item in candidates
             if not item.get("_api_only_constraint_reference")
             and item.get("recommendation_type") == "minimum_fallback"),
            None,
        )
        targets[zone][target_date].append({
            **representative,
            "target_rank": aggregated_target_rank,
            "recommendation_type": aggregated_recommendation_type,
            **({"recommended_ranking": fallback_evidence} if has_minimum_fallback else {}),
            "suggested_rate_pln_day": aggregate_rate,
            "site_cap_rate_pln_day": controlling.get("site_cap_rate_pln_day"),
            "broker_markup_multiplier": controlling.get("broker_markup_multiplier"),
            "broker_markup_percent": controlling.get("broker_markup_percent"),
            "broker_markup_source": controlling.get("broker_markup_source", ""),
            "broker_markup_model": controlling.get("broker_markup_model"),
            "broker_markup_amount_pln_day": controlling.get("broker_markup_amount_pln_day"),
            "broker_markup_group_supplements_pln_day": controlling.get("broker_markup_group_supplements_pln_day", {}),
            "constraint_items": candidates,
            "source_decision_count": len(candidates),
            "source_active_count": len(active),
            "source_actions": source_actions,
            "source_recommendation_types": source_types,
            "source_locations": source_locations,
            "controlling_duration_days": controlling.get("rental_days"),
            "aggregation_conflict": len(source_actions) > 1,
            "covered_duration_days": covered_duration_days,
            "missing_duration_days": missing_duration_days,
            "required_missing_duration_days": required_missing_days,
            "duration_band_coverage_complete": not missing_duration_days,
            "duration_band_required_coverage_complete": not required_missing_days,
        })

    return targets, skipped


def get_target_acceptance_key(target: dict[str, Any]) -> tuple[str, str, str, str]:
    return get_acceptance_key(
        target.get("scenario_id", ""),
        target.get("location", ""),
        target.get("target_date"),
        target.get("duration_band", ""),
    )


def target_has_inline_acceptance(target: dict[str, Any]) -> bool:
    return is_accepted_value(target.get("accepted"))


def filter_targets_by_acceptance(
    targets: dict[str, dict[date, list[dict[str, Any]]]],
    accepted_keys: set[tuple[str, str, str, str]],
) -> tuple[dict[str, dict[date, list[dict[str, Any]]]], int, int]:
    filtered: dict[str, dict[date, list[dict[str, Any]]]] = defaultdict(lambda: defaultdict(list))
    accepted_count = 0
    filtered_count = 0

    for zone, targets_by_date in targets.items():
        for target_date, row_targets in targets_by_date.items():
            for target in row_targets:
                if target_has_inline_acceptance(target) or get_target_acceptance_key(target) in accepted_keys:
                    filtered[zone][target_date].append(target)
                    accepted_count += 1
                else:
                    filtered_count += 1

    return filtered, accepted_count, filtered_count


def build_group_price_parity_scope(
    targets: dict[str, dict[date, list[dict[str, Any]]]],
) -> set[tuple[str, date, int]]:
    scope: set[tuple[str, date, int]] = set()
    for zone, targets_by_date in targets.items():
        normalized_zone = normalize_code(zone)
        for target_date, row_targets in targets_by_date.items():
            for target in row_targets:
                rate_col = target.get("rate_col")
                if isinstance(target_date, date) and isinstance(rate_col, int):
                    scope.add((normalized_zone, target_date, rate_col))
    return scope


def build_parity_minimum_rates(ws: Any, targets: dict, config: dict[str, Any],
                               allowed_groups: set[str]) -> dict[tuple[str, date, int], float]:
    parity = get_group_price_parity(config)
    groups = (set(parity[0]) | set(parity[1])) & allowed_groups if parity else set()
    columns = config["columns"]
    group_col = int(columns["group"])
    zone_col = int(columns["zone"])
    pickup_col = int(columns["pickup_start_date"])
    periods = get_protected_rate_periods(config)
    cells = ws._cells
    minima: dict[tuple[str, date, int], float] = {}
    for row in range(int(config["data_start_row"]), ws.max_row + 1):
        group = normalize_code(_cell_value(cells, row, group_col))
        if group not in groups:
            continue
        zone = normalize_code(_cell_value(cells, row, zone_col))
        zone_targets = targets.get(zone)
        if not zone_targets:
            continue
        pickup = parse_date_value(_cell_value(cells, row, pickup_col))
        if date_is_rate_protected(pickup, periods):
            continue
        for original in zone_targets.get(pickup, ()):
            target = target_for_group(original, group)
            priority = priority_top1_applies(target, group, config)
            if (target.get("priority_rule_id") and not priority) or (group_is_excluded(group, config) and not priority):
                continue
            key = (zone, pickup, int(target["rate_col"]))
            rate = parse_number(_cell_value(cells, row, key[2]))
            base = None if rate is None else rate - get_group_rate_adjustment(group, config)
            _, _, minimum, _ = calculate_target_base_rate({**target, "group": group}, base, config)
            minima[key] = max(minima.get(key, 0), minimum)
    return minima


def find_evidence_blocked_targets(
    ws: Any,
    targets: dict[str, dict[date, list[dict[str, Any]]]],
    config: dict[str, Any],
    allowed_groups: set[str],
    city_top1_airport_caps: dict[tuple[str, date, int], dict[str, Any]],
    ignored_cap_cells: set[tuple[str, date, int, str]],
    parity_minimum_rates: dict[tuple[str, date, int], float],
) -> dict[tuple[str, date, int], str]:
    """Find duration bands whose market rates fail API or DOM evidence checks."""
    evidence_targets = {
        (normalize_code(zone), target_date, int(target["rate_col"])): target
        for zone, by_date in targets.items()
        for target_date, row_targets in by_date.items()
        for target in row_targets
        if any(item.get("_api_only_constraint_validated") or item.get("unconfirmed_cheaper_api_competitor") is True
               for item in target.get("constraint_items", []))
    }
    if not evidence_targets:
        return {}

    evidence_targets_by_zone_date: dict[
        tuple[str, date], list[tuple[tuple[str, date, int], dict[str, Any]]]
    ] = defaultdict(list)
    for key, target in evidence_targets.items():
        evidence_targets_by_zone_date[(key[0], key[1])].append((key, target))
    proposed_rates: dict[str, float] = {}
    direct_groups_by_cell: dict[tuple[str, date, int], dict[str, str]] = defaultdict(dict)
    rows_by_target: dict[tuple[str, date, int], dict[str, int]] = defaultdict(dict)
    columns = config["columns"]
    group_col = int(columns["group"])
    zone_col = int(columns["zone"])
    pickup_col = int(columns["pickup_start_date"])
    data_start_row = int(config["data_start_row"])
    min_change = float(config.get("min_excel_change_pln_day", 0.01))
    parity = get_group_price_parity(config)
    base_groups, premium_adjustments = parity if parity else ([], {})
    base_groups = [group for group in base_groups if group_is_allowed(group, allowed_groups)]
    premium_adjustments = {group: adjustment for group, adjustment in premium_adjustments.items()
                           if group_is_allowed(group, allowed_groups)}
    parity_groups = set(base_groups) | set(premium_adjustments)
    cells = ws._cells

    for row in range(data_start_row, ws.max_row + 1):
        zone = normalize_code(_cell_value(cells, row, zone_col))
        if not zone:
            continue
        pickup_date = parse_date_value(_cell_value(cells, row, pickup_col))
        if pickup_date is None:
            continue
        zd_targets = evidence_targets_by_zone_date.get((zone, pickup_date))
        if not zd_targets:
            continue
        group = normalize_code(_cell_value(cells, row, group_col))
        for key, original_target in zd_targets:
            rows_by_target[key][group] = row
            if not group_is_allowed(group, allowed_groups):
                continue
            target = target_for_group(original_target, group)
            priority = priority_top1_applies(target, group, config)
            if ((target.get("priority_rule_id") and not priority)
                    or (group_is_excluded(group, config) and not priority)):
                continue

            rate_col = key[2]
            coord = f"{_col_letter(rate_col)}{row}"
            old_rate = parse_number(_cell_value(cells, row, rate_col))
            family_minimum = parity_minimum_rates.get(key, 0) if group in parity_groups else 0
            cap_info = city_top1_airport_caps.get(key)
            cap_ignored = (*key, group) in ignored_cap_cells
            rate_details = calculate_effective_target_rate(
                target, group, old_rate, config, family_minimum, cap_info, cap_ignored,
            )
            proposed_rate = rate_details["new_rate"]
            if old_rate is not None and abs(proposed_rate - old_rate) < min_change:
                proposed_rate = old_rate
            proposed_rates[coord] = proposed_rate
            direct_groups_by_cell[key][coord] = group

    final_rates = dict(proposed_rates)
    for key, rows in rows_by_target.items():
        base_rate = None
        col_let = _col_letter(key[2])
        for group in base_groups:
            row = rows.get(group)
            if row is None:
                continue
            coord = f"{col_let}{row}"
            base_rate = parse_number(final_rates.get(coord, _cell_value(cells, row, key[2])))
            if base_rate is not None:
                break
        if base_rate is None:
            continue
        parity_rates = {group: base_rate for group in base_groups}
        parity_rates.update({group: base_rate + adjustment
                             for group, adjustment in premium_adjustments.items()})
        for group, parity_rate in parity_rates.items():
            row = rows.get(group)
            if row is None:
                continue
            coord = f"{col_let}{row}"
            old_rate = parse_number(final_rates.get(coord, _cell_value(cells, row, key[2])))
            if old_rate is None or abs(parity_rate - old_rate) >= min_change:
                final_rates[coord] = parity_rate

    blocked: dict[tuple[str, date, int], str] = {}
    for key, original_target in evidence_targets.items():
        disputed = any(item.get("unconfirmed_cheaper_api_competitor") is True
                       for item in original_target.get("constraint_items", []))
        if disputed:
            col_let = _col_letter(key[2])
            for row in rows_by_target[key].values():
                coord = f"{col_let}{row}"
                old_rate = money_to_grosze(_cell_value(cells, row, key[2]))
                new_rate = money_to_grosze(final_rates.get(coord))
                if old_rate is not None and new_rate is not None and new_rate - old_rate >= LARGE_CHANGE_PLN_DAY * 100:
                    blocked[key] = (
                        f"{key[0]}/{key[1]} {original_target['duration_band']}: "
                        f"wstrzymano podwyzke o co najmniej {LARGE_CHANGE_PLN_DAY} PLN/doba. "
                        "Brak tanszego konkurenta z API i potwierdzenia pelnej listy ofert."
                    )
                    break
            if key in blocked:
                continue
        for coordinate, group in direct_groups_by_cell.get(key, {}).items():
            group_target = target_for_group(original_target, group)
            api_caps = [money_to_grosze(item.get("constraint_import_rate_pln_day"))
                        for item in group_target.get("constraint_items", [])
                        if item.get("_api_only_constraint_validated")]
            rate = parse_number(final_rates.get(coordinate))
            if rate is None:
                continue
            zone = key[0]
            duration_min = int(parse_number(original_target.get("duration_min_days")) or 0)
            duration_max = int(parse_number(original_target.get("duration_max_days")) or 0)
            mandatory_floor, _ = get_mandatory_correction_floor(
                zone, group, duration_min, duration_max, config, key[1],
            )
            if mandatory_floor is not None:
                rate = max(rate, mandatory_floor)
            rate_grosze = money_to_grosze(rate)
            if any(cap is not None and rate_grosze > cap for cap in api_caps):
                blocked[key] = (
                    "Duration-band market update blocked because the final import rate after parity and "
                    "mandatory floors exceeds an API-only cap; independent mandatory floors remain active."
                )
                break
    return blocked


def build_city_top1_airport_rate_caps(
    ws: Any,
    config: dict[str, Any],
    targets: dict[str, dict[date, list[dict[str, Any]]]],
    allowed_groups: set[str] | None = None,
    *, blocked_airport_targets: set[tuple[str, date, int]] | None = None,
    project_airport_updates: bool = True,
    baseline_base_rates: dict[tuple[str, date, int], float] | None = None,
) -> tuple[dict[tuple[str, date, int], dict[str, Any]], list[dict[str, Any]]]:
    """Build city caps from airport rates.

    Where MM already holds Top1 the cap only limits increases, so it never drops below
    the baseline city rate. Pass the same `baseline_base_rates` dict to the call before and
    after the rates are written: the first call fills it, the second one reads it.
    """
    cap_rule = get_city_top1_airport_cap(config)
    baseline_base_rates = {} if baseline_base_rates is None else baseline_base_rates
    city_zone_airport_zones = {
        normalize_code(city_zone): [normalize_code(zone) for zone in airport_zones if normalize_code(zone)]
        for city_zone, airport_zones in (config.get("city_zone_airport_zones") or {}).items()
        if normalize_code(city_zone)
    }
    if cap_rule is None or not city_zone_airport_zones:
        return {}, []

    multiplier, recommendation_types = cap_rule
    allowed_groups = resolve_apply_groups(config, None) if allowed_groups is None else allowed_groups
    columns = config["columns"]
    data_start_row = int(config["data_start_row"])
    group_col = int(columns["group"])
    zone_col = int(columns["zone"])
    pickup_col = int(columns["pickup_start_date"])
    cells = ws._cells
    rows_by_zone_date: dict[tuple[str, date], dict[str, int]] = defaultdict(dict)
    for row in range(data_start_row, ws.max_row + 1):
        group = normalize_code(_cell_value(cells, row, group_col))
        zone = normalize_code(_cell_value(cells, row, zone_col))
        pickup_date = parse_date_value(_cell_value(cells, row, pickup_col))
        if group and zone and pickup_date is not None:
            rows_by_zone_date[(zone, pickup_date)][group] = row

    targets_by_cell: dict[tuple[str, date, int], dict[str, Any]] = {}
    for zone, targets_by_date in targets.items():
        normalized_zone = normalize_code(zone)
        for target_date, row_targets in targets_by_date.items():
            for target in row_targets:
                rate_col = target.get("rate_col")
                if isinstance(target_date, date) and isinstance(rate_col, int):
                    targets_by_cell[(normalized_zone, target_date, rate_col)] = target

    parity = get_group_price_parity(config)
    tracked_groups = set(parity[0]) | set(parity[1]) if parity else set()
    zone_labels = {
        normalize_code(zone): str(label)
        for zone, label in (config.get("zone_location_labels") or {}).items()
        if normalize_code(zone)
    }
    caps: dict[tuple[str, date, int], dict[str, Any]] = {}
    missing_references: list[dict[str, Any]] = []

    for city_zone, targets_by_date in targets.items():
        normalized_city_zone = normalize_code(city_zone)
        airport_zones = city_zone_airport_zones.get(normalized_city_zone, [])
        if not airport_zones:
            continue
        for target_date, row_targets in targets_by_date.items():
            for city_target in row_targets:
                if any(priority_overrides_rule(city_target, group, "city_airport_cap", config)
                       for group in resolve_apply_groups(config, None)):
                    continue
                rate_col = city_target.get("rate_col")
                if not isinstance(rate_col, int) or not target_matches_recommendation_types(city_target, recommendation_types):
                    continue

                airport_options: list[dict[str, Any]] = []
                for airport_zone in airport_zones:
                    airport_rows = rows_by_zone_date.get((airport_zone, target_date), {})
                    if not airport_rows:
                        continue
                    candidate_groups = tracked_groups or {
                        group for group in airport_rows if not group_is_excluded(group, config)
                    }
                    airport_key = (airport_zone, target_date, rate_col)
                    airport_target = (targets_by_cell.get(airport_key) if project_airport_updates
                                      and airport_key not in (blocked_airport_targets or set()) else None)
                    projected_rates: dict[str, float] = {}

                    if airport_target is not None:
                        reference_group = next(
                            (
                                group
                                for group in (parity[0] if parity else sorted(candidate_groups))
                                if group in airport_rows
                            ),
                            None,
                        )
                        if reference_group is not None:
                            reference_adjustment = get_group_rate_adjustment(reference_group, config)
                            current_rate = parse_number(_cell_value(cells, airport_rows[reference_group], rate_col))
                            current_base = None if current_rate is None else current_rate - reference_adjustment
                            projected_base, _, _, _ = calculate_target_base_rate({**airport_target, "group": reference_group}, current_base, config)
                            family_minimum = max((get_minimum_rate(
                                {**target_for_group(airport_target, group), "group": group}, config)[0]
                                for group in candidate_groups & allowed_groups
                                if group in airport_rows and not group_is_excluded(group, config)), default=0) if parity else 0
                            projected_base = max(projected_base, family_minimum)
                            for group in candidate_groups:
                                if group in airport_rows:
                                    projected_rates[group] = projected_base + get_group_rate_adjustment(group, config)
                    else:
                        for group in candidate_groups:
                            row = airport_rows.get(group)
                            rate = parse_number(_cell_value(cells, row, rate_col)) if row is not None else None
                            if rate is not None:
                                minimum, _ = get_mandatory_correction_floor(
                                    airport_zone, group, city_target["duration_min_days"],
                                    city_target["duration_max_days"], config, target_date)
                                projected_rates[group] = max(rate, minimum or 0) if project_airport_updates else rate

                    base_cap_candidates = [
                        rate * multiplier - get_group_rate_adjustment(group, config)
                        for group, rate in projected_rates.items()
                    ]
                    if not base_cap_candidates:
                        continue
                    airport_options.append({
                        "airport_zone": airport_zone,
                        "airport_location": zone_labels.get(airport_zone, airport_zone),
                        "airport_rates_by_group": projected_rates,
                        "base_rate_cap_pln_day": math.floor((min(base_cap_candidates) + 1e-9) * 100) / 100,
                        "max_multiplier": multiplier,
                    })

                if airport_options:
                    cap_key = (normalized_city_zone, target_date, rate_col)
                    cap = min(airport_options, key=lambda item: float(item["base_rate_cap_pln_day"]))
                    if project_airport_updates:
                        city_rows = rows_by_zone_date.get((normalized_city_zone, target_date), {})
                        reference_group = next((group for group in (parity[0] if parity else sorted(allowed_groups))
                                                if group in city_rows and group_is_allowed(group, allowed_groups)), None)
                        baseline = (parse_number(_cell_value(cells, city_rows[reference_group], rate_col))
                                    if reference_group is not None else None)
                        if baseline is not None:
                            baseline_base_rates[cap_key] = baseline - get_group_rate_adjustment(reference_group, config)
                    baseline = baseline_base_rates.get(cap_key)
                    if (baseline is not None and baseline > cap["base_rate_cap_pln_day"]
                            and mm_already_holds_top1(city_target)):
                        cap = {**cap, "kept_baseline_base_rate_pln_day": baseline}
                    caps[cap_key] = cap
                else:
                    missing_references.append({
                        "city_zone": normalized_city_zone,
                        "pickup_date": target_date.isoformat(),
                        "rate_col": rate_col,
                        "duration_band": city_target.get("duration_band", ""),
                        "airport_zones": airport_zones,
                    })

    return caps, missing_references


def find_city_top1_airport_cap_violations(
    ws: Any,
    config: dict[str, Any],
    caps: dict[tuple[str, date, int], dict[str, Any]],
    allowed_groups: set[str] | None = None,
    ignored_cap_cells: set[tuple[str, date, int, str]] | None = None,
    details: list[dict[str, Any]] | None = None,
    preserved_rates: dict[str, float] | None = None,
    preserved_details: list[dict[str, Any]] | None = None,
) -> list[str]:
    if not caps:
        return []
    columns = config["columns"]
    data_start_row = int(config["data_start_row"])
    group_col = int(columns["group"])
    zone_col = int(columns["zone"])
    pickup_col = int(columns["pickup_start_date"])
    allowed_groups = resolve_apply_groups(config, None) if allowed_groups is None else allowed_groups
    caps_by_zone_date: dict[tuple[str, date], list[tuple[int, dict[str, Any]]]] = defaultdict(list)
    for (zone, pickup_date, rate_col), cap_info in caps.items():
        caps_by_zone_date[(zone, pickup_date)].append((rate_col, cap_info))
    cells = ws._cells
    violations: list[str] = []
    for row in range(data_start_row, ws.max_row + 1):
        zone = normalize_code(_cell_value(cells, row, zone_col))
        if not zone:
            continue
        pickup_date = parse_date_value(_cell_value(cells, row, pickup_col))
        if pickup_date is None:
            continue
        zd_caps = caps_by_zone_date.get((zone, pickup_date))
        if not zd_caps:
            continue
        group = normalize_code(_cell_value(cells, row, group_col))
        if not group_is_allowed(group, allowed_groups) or group_is_excluded(group, config):
            continue
        for rate_col, cap_info in zd_caps:
            if ignored_cap_cells and (zone, pickup_date, rate_col, group) in ignored_cap_cells:
                continue
            rate = parse_number(_cell_value(cells, row, rate_col))
            maximum_rate = get_applied_city_cap(cap_info) + get_group_rate_adjustment(group, config)
            if rate is not None and rate > maximum_rate + 0.001:
                col_let = _col_letter(rate_col)
                coordinate = f"{col_let}{row}"
                if preserved_rates and preserved_rates.get(coordinate) == rate:
                    if preserved_details is not None:
                        preserved_details.append({
                            "group": group, "zone": zone, "pickup_date": pickup_date.isoformat(),
                            "cell": coordinate, "rate": rate, "limit": maximum_rate,
                            "reason": "Market update skipped; original baseline rate preserved without changes.",
                        })
                    continue
                violations.append(
                    f"{group}/{zone}/{pickup_date.isoformat()} {col_let}: "
                    f"{format_rate_for_comment(rate)} > {format_rate_for_comment(maximum_rate)}"
                )
                if details is not None:
                    details.append({
                        "group": group, "zone": zone, "pickupDate": pickup_date.isoformat(),
                        "column": col_let, "cell": coordinate,
                        "rate": rate, "limit": maximum_rate,
                        "location": (config.get("zone_location_labels") or {}).get(zone, zone),
                        "airportZone": cap_info.get("airport_zone"),
                        "airportRate": (cap_info.get("airport_rates_by_group") or {}).get(group),
                        "multiplier": cap_info.get("max_multiplier"),
                    })
    return violations


def snapshot_row(ws: Any, row: int, max_col: int) -> dict[str, Any]:
    row_dimension = ws.row_dimensions[row]
    cells = [ws.cell(row, col) for col in range(1, max_col + 1)]
    return {
        "height": row_dimension.height,
        "hidden": row_dimension.hidden,
        "outline_level": row_dimension.outlineLevel,
        "cells": [
            {
                "value": cell.value,
                "style": copy(cell._style) if cell.has_style else None,
                "hyperlink": copy(cell.hyperlink) if cell.hyperlink else None,
            }
            for cell in cells
        ],
    }


def write_row_snapshot(ws: Any, row: int, snapshot: dict[str, Any]) -> None:
    ws.row_dimensions[row].height = snapshot.get("height")
    ws.row_dimensions[row].hidden = bool(snapshot.get("hidden"))
    ws.row_dimensions[row].outlineLevel = int(snapshot.get("outline_level") or 0)
    for col, cell_snapshot in enumerate(snapshot["cells"], start=1):
        cell = ws.cell(row, col)
        cell.value = cell_snapshot["value"]
        if cell_snapshot["style"] is not None:
            cell._style = copy(cell_snapshot["style"])
        if cell_snapshot["hyperlink"]:
            cell._hyperlink = copy(cell_snapshot["hyperlink"])




def seed_missing_zones(ws: Any, config: dict[str, Any]) -> dict[str, Any]:
    """Seed an absent zone once; never overwrite an existing zone or mirror its rates."""
    zone_seeds = config.get("zone_seeds") or {}
    if not zone_seeds:
        return {"seeded_row_count": 0, "seeded_zones": {}, "unavailable_sources": {}}
    zone_col = int(config["columns"]["zone"])
    last_source_row = ws.max_row
    max_col = ws.max_column
    cells = ws._cells
    rows_by_zone: dict[str, list[int]] = defaultdict(list)
    for row in range(int(config["data_start_row"]), last_source_row + 1):
        rows_by_zone[normalize_code(_cell_value(cells, row, zone_col))].append(row)
    pending: list[tuple[str, dict[str, Any]]] = []
    seeded_zones: dict[str, str] = {}
    unavailable_sources: dict[str, str] = {}
    for target, source in zone_seeds.items():
        if target in rows_by_zone:
            continue
        if not rows_by_zone.get(source):
            unavailable_sources[target] = source
            continue
        for row in rows_by_zone[source]:
            pending.append((target, snapshot_row(ws, row, max_col)))
        seeded_zones[target] = source
    for row, (target, snapshot) in enumerate(pending, start=last_source_row + 1):
        write_row_snapshot(ws, row, snapshot)
        ws.cell(row, zone_col).value = target
    return {"seeded_row_count": len(pending), "seeded_zones": seeded_zones, "unavailable_sources": unavailable_sources}


def remove_omitted_group_zone_rows(ws: Any, config: dict[str, Any]) -> dict[str, Any]:
    omitted = get_omitted_group_zones(config)
    if not omitted:
        return {"removed_row_count": 0}
    group_col, zone_col = int(config["columns"]["group"]), int(config["columns"]["zone"])
    data_start = int(config["data_start_row"])
    cells = ws._cells
    removed = [
        row for row in range(data_start, ws.max_row + 1)
        if (normalize_code(_cell_value(cells, row, group_col)),
            normalize_code(_cell_value(cells, row, zone_col))) in omitted
    ]
    if not removed:
        return {"removed_row_count": 0}
    first_removed = removed[0]
    removed_set = set(removed)
    new_cells: dict[tuple[int, int], Any] = {}
    for (r, c), cell in cells.items():
        if r < first_removed:
            new_cells[(r, c)] = cell
        elif r not in removed_set:
            target = r - bisect_left(removed, r)
            cell.row = target
            new_cells[(target, c)] = cell
    ws._cells = new_cells
    ws._current_row = ws.max_row
    dimensions = {
        row: copy(dimension) for row, dimension in ws.row_dimensions.items()
        if row >= first_removed and row not in removed_set
    }
    for row in list(ws.row_dimensions):
        if row >= first_removed:
            del ws.row_dimensions[row]
    for row, dimension in dimensions.items():
        target = row - bisect_left(removed, row)
        dimension.index = target
        ws.row_dimensions[target] = dimension
    return {"removed_row_count": len(removed)}


def preserve_pickup_date_ranges(ws: Any, config: dict[str, Any], recommendation_dates: set[date]) -> dict[str, Any]:
    """Keep tariff ranges compact and optionally trim pickup dates before the export day."""
    settings = config.get("pickup_date_expansion") or {}
    cutoff = (resolve_config_date(settings.get("start_date", "today"), settings.get("time_zone") or "Europe/Warsaw")
              if settings.get("drop_rows_before_start_date") else None)
    fixed_zones = set(config.get("fixed_import_zones", []))
    if cutoff is not None:
        recommendation_dates = {day for day in recommendation_dates if day >= cutoff}
    boundaries = set(recommendation_dates)
    boundaries.update(day + timedelta(days=1) for day in recommendation_dates if day < date.max)
    periods = list(get_protected_rate_periods(config))
    periods += [(parse_date_value(band["start_date"]), parse_date_value(band["end_date"]))
                for bands in get_mandatory_group_floors(config).values() for band in bands if band.get("start_date")]
    periods += [(parse_date_value(rule["startDate"]), parse_date_value(rule["endDate"]))
                for rule in get_mandatory_scoped_floors(config)]
    for start, end in periods:
        boundaries.add(start)
        if end < date.max:
            boundaries.add(end + timedelta(days=1))
    ordered_boundaries = sorted(boundaries)
    columns = config["columns"]
    group_col = int(columns["group"])
    zone_col = int(columns["zone"])
    start_col = int(columns["pickup_start_date"])
    end_col = int(columns["pickup_end_date"])
    booking_start_col = int(columns.get("booking_start_date") or 0)
    data_start = int(config["data_start_row"])
    max_row = ws.max_row
    cells = ws._cells
    br = bisect_right

    # Pre-validate and plan every row before mutating Sheet1 so errors leave Sheet1 untouched.
    planned_rows: list[tuple[int, list[date], list[date]]] = []
    pairs: set[tuple[str, str]] = set()
    source_count = 0
    expired_count = 0
    for row in range(data_start, max_row + 1):
        group = normalize_code(_cell_value(cells, row, group_col))
        zone = normalize_code(_cell_value(cells, row, zone_col))
        start = parse_date_value(_cell_value(cells, row, start_col))
        end = parse_date_value(_cell_value(cells, row, end_col))
        if not group and not zone and start is None:
            continue
        if not group or not zone or start is None or end is None or start > end:
            raise ValueError(f"Invalid source pickup range in row {row}; Sheet1 was not modified.")
        source_count += 1
        if cutoff is not None:
            if end < cutoff:
                expired_count += 1
                continue
            if start < cutoff:
                start = cutoff
        pairs.add((group, zone))
        cuts = ([] if zone in fixed_zones else
                ordered_boundaries[br(ordered_boundaries, start):br(ordered_boundaries, end)])
        starts = [start, *cuts]
        ends = [day - timedelta(days=1) for day in cuts] + [end]
        planned_rows.append((row, starts, ends))

    if not planned_rows:
        raise ValueError("No valid source pickup ranges; Sheet1 was not modified.")

    # Index existing cells by row once; keep header rows (< data_start) untouched.
    rows_cells: dict[int, list[Any]] = defaultdict(list)
    new_cells: dict[tuple[int, int], Any] = {}
    for (r, c), cell in cells.items():
        if r < data_start:
            new_cells[(r, c)] = cell
        else:
            rows_cells[r].append(cell)

    row_dims = ws.row_dimensions
    orig_rdims: dict[int, tuple[Any, bool, int]] = {}
    for r in list(row_dims):
        if r >= data_start:
            rd = row_dims[r]
            if rd.height is not None or rd.hidden or rd.outlineLevel:
                orig_rdims[r] = (rd.height, bool(rd.hidden), int(rd.outlineLevel or 0))
            del row_dims[r]

    out_row = data_start
    out_count = 0
    min_start = date.max
    max_end = date.min
    preserved_out_of_range = 0
    cell_new = _CELL_NEW
    array_new = _ARRAY_NEW

    for src_row, starts, ends in planned_rows:
        rc = rows_cells.get(src_row, ())
        c_st = cells.get((src_row, start_col))
        c_en = cells.get((src_row, end_col))
        start_tmpl = c_st._value if c_st is not None else None
        end_tmpl = c_en._value if c_en is not None else None
        booking_shifted_val = None
        if booking_start_col and cutoff is not None:
            # A past booking start moves to the export day; a future one stays as the baseline has it.
            c_bs = cells.get((src_row, booking_start_col))
            booking_tmpl = c_bs._value if c_bs is not None else None
            booking_start = parse_date_value(booking_tmpl)
            if booking_start is not None and booking_start < cutoff:
                booking_shifted_val = format_pickup_date_like_template(cutoff, booking_tmpl)
        rdim_info = orig_rdims.get(src_row)

        for seg_idx, (low, high) in enumerate(zip(starts, ends)):
            if low < min_start:
                min_start = low
            if high > max_end:
                max_end = high
            if low != high or low not in recommendation_dates:
                preserved_out_of_range += 1

            if seg_idx == 0:
                for cell in rc:
                    cell.row = out_row
                    if type(cell) is Cell and cell._comment is not None:
                        cell.comment = None
                    new_cells[(out_row, cell.column)] = cell
            else:
                for src_cell in rc:
                    nc = cell_new(Cell)
                    nc.parent = ws
                    nc.row = out_row
                    nc.column = src_cell.column
                    nc._value = src_cell._value
                    nc.data_type = src_cell.data_type
                    nc._comment = None
                    nc._style = array_new(StyleArray, "i", src_cell._style) if src_cell.has_style else None
                    src_hl = src_cell._hyperlink if type(src_cell) is Cell else getattr(src_cell, "hyperlink", None)
                    nc._hyperlink = copy(src_hl) if src_hl else None
                    new_cells[(out_row, src_cell.column)] = nc

            new_start_val = format_pickup_date_like_template(low, start_tmpl)
            c_s = new_cells.get((out_row, start_col))
            if c_s is None:
                c_s = Cell(ws, row=out_row, column=start_col)
                new_cells[(out_row, start_col)] = c_s
                c_s.value = new_start_val
            elif c_s._value != new_start_val or type(c_s._value) is not type(new_start_val):
                _fast_set_cell_value(c_s, new_start_val)

            new_end_val = format_pickup_date_like_template(high, end_tmpl)
            c_e = new_cells.get((out_row, end_col))
            if c_e is None:
                c_e = Cell(ws, row=out_row, column=end_col)
                new_cells[(out_row, end_col)] = c_e
                c_e.value = new_end_val
            elif c_e._value != new_end_val or type(c_e._value) is not type(new_end_val):
                _fast_set_cell_value(c_e, new_end_val)

            if booking_shifted_val is not None:
                c_b = new_cells.get((out_row, booking_start_col))
                if c_b is None:
                    c_b = Cell(ws, row=out_row, column=booking_start_col)
                    new_cells[(out_row, booking_start_col)] = c_b
                    c_b.value = booking_shifted_val
                elif c_b._value != booking_shifted_val or type(c_b._value) is not type(booking_shifted_val):
                    _fast_set_cell_value(c_b, booking_shifted_val)

            if rdim_info is not None:
                rd = row_dims[out_row]
                rd.height = rdim_info[0]
                rd.hidden = rdim_info[1]
                rd.outlineLevel = rdim_info[2]
            out_row += 1
            out_count += 1

    ws._cells = new_cells
    ws._current_row = ws.max_row
    if ws.auto_filter.ref:
        ws.auto_filter.ref = re.sub(r"\d+$", str(ws.max_row), ws.auto_filter.ref)
    return {
        "enabled": True, "mode": "source_ranges",
        "pickup_cutoff_date": cutoff.isoformat() if cutoff is not None else None,
        "start_date": min_start.isoformat(),
        "end_date": max_end.isoformat(),
        "source_row_count": source_count, "expanded_row_count": out_count, "output_row_count": out_count,
        "split_row_count": out_count - source_count + expired_count,
        "preserved_out_of_range_row_count": preserved_out_of_range,
        "dropped_before_start_row_count": expired_count, "dropped_after_end_row_count": 0, "appended_horizon_row_count": 0,
        "source_groups": sorted({group for group, _ in pairs}),
        "expanded_groups": sorted({group for group, _ in pairs}),
        "source_group_zones": sorted(f"{group}/{zone}" for group, zone in pairs),
    }


def mirror_baseline_group_rates(
    ws: Any,
    config: dict[str, Any],
    duration_columns: dict[int, tuple[int, str, int, int]],
) -> dict[str, Any]:
    """Start selected classes from another class's baseline rates, so both classes also match where the market changes nothing."""
    sources = {normalize_code(group): normalize_code(source)
               for group, source in (config.get("baseline_rate_sources") or {}).items()}
    summary: dict[str, Any] = {"groups": sources, "mirrored_cell_count": 0, "unmatched_rows": []}
    if not sources:
        return summary
    columns = config["columns"]
    group_col = int(columns["group"])
    zone_col = int(columns["zone"])
    start_col = int(columns["pickup_start_date"])
    end_col = int(columns["pickup_end_date"])
    fixed_zones = set(config.get("fixed_import_zones", []))
    protected_periods = get_protected_rate_periods(config)
    rate_cols = sorted({value[0] for value in duration_columns.values()})
    source_groups = set(sources.values())
    tracked_groups = set(sources) | source_groups
    cells = ws._cells
    source_rows: dict[tuple[str, str, date, date], int] = {}
    target_rows: list[tuple[int, str, tuple[str, str, date, date]]] = []
    for row in range(int(config["data_start_row"]), ws.max_row + 1):
        group = normalize_code(_cell_value(cells, row, group_col))
        if group not in tracked_groups:
            continue
        zone = normalize_code(_cell_value(cells, row, zone_col))
        start = parse_date_value(_cell_value(cells, row, start_col))
        end = parse_date_value(_cell_value(cells, row, end_col)) or start
        if start is None:
            continue
        if group in source_groups:
            source_rows[(group, zone, start, end)] = row
        if (group in sources and zone not in fixed_zones
                and not any(start <= last and first <= end for first, last in protected_periods)):
            target_rows.append((row, group, (sources[group], zone, start, end)))
    for row, group, key in target_rows:
        source_row = source_rows.get(key)
        if source_row is None:
            summary["unmatched_rows"].append(f"{group}/{key[1]}/{key[2].isoformat()}")
            continue
        for col in rate_cols:
            rate = _cell_value(cells, source_row, col)
            dst = cells.get((row, col))
            dst_val = dst._value if dst is not None else None
            if dst_val != rate:
                if dst is None:
                    ws.cell(row, col).value = rate
                else:
                    _fast_set_cell_value(dst, rate)
                summary["mirrored_cell_count"] += 1
    return summary


def expand_pickup_date_rows(ws: Any, config: dict[str, Any], recommendation_dates: set[date] | None = None) -> dict[str, Any]:
    settings = config.get("pickup_date_expansion") or {}
    if not settings.get("enabled"):
        return {"enabled": False, "source_row_count": 0, "expanded_row_count": 0}
    if settings.get("mode") == "source_ranges":
        return preserve_pickup_date_ranges(ws, config, recommendation_dates or set())
    if settings.get("mode") not in (None, "window"):
        raise ValueError("Unknown pickup_date_expansion.mode; Sheet1 was not modified.")

    time_zone = str(settings.get("time_zone") or "Europe/Warsaw")
    start_date = resolve_config_date(settings.get("start_date", "today"), time_zone)
    if settings.get("rolling_days") is not None:
        rolling_days = settings["rolling_days"]
        if type(rolling_days) is not int or rolling_days <= 0:
            raise ValueError("pickup_date_expansion.rolling_days must be a positive integer.")
        end_date = start_date + timedelta(days=rolling_days - 1)
    elif settings.get("months_ahead") is not None:
        end_date = add_calendar_months(start_date, int(settings["months_ahead"]))
    else:
        end_date = resolve_config_date(settings.get("end_date", "2027-01-31"), time_zone)
    if start_date > end_date:
        raise ValueError(
            f"Pickup date expansion start {start_date.isoformat()} is after end {end_date.isoformat()}; Sheet1 was not modified."
        )
    columns = config["columns"]
    data_start_row = int(config["data_start_row"])
    group_col = int(columns["group"])
    zone_col = int(columns["zone"])
    pickup_start_col = int(columns["pickup_start_date"])
    pickup_end_col = int(columns["pickup_end_date"])
    max_col = ws.max_column
    source_rows: list[tuple[dict[str, Any], date, date, str, str]] = []
    row_segments: list[tuple[str, Any]] = []
    template_rows_by_group_zone: dict[tuple[str, str], dict[str, Any]] = {}
    template_dates_by_group_zone: dict[tuple[str, str], date] = {}
    included_group_zones: set[tuple[str, str]] = set()
    preserved_out_of_range_row_count = 0
    dropped_before_start_row_count = 0
    dropped_after_end_row_count = 0
    drop_rows_before_start_date = bool(settings.get("drop_rows_before_start_date"))
    drop_rows_after_end_date = bool(settings.get("drop_rows_after_end_date"))

    for row in range(data_start_row, ws.max_row + 1):
        group = ws.cell(row, group_col).value
        zone = ws.cell(row, zone_col).value
        normalized_group = normalize_code(group)
        normalized_zone = normalize_code(zone)
        pickup_start = parse_date_value(ws.cell(row, pickup_start_col).value)
        pickup_end = parse_date_value(ws.cell(row, pickup_end_col).value) or pickup_start
        if not group and not zone and pickup_start is None:
            continue
        if not group or not zone or pickup_start is None:
            continue
        if pickup_end is None or pickup_end < pickup_start:
            pickup_end = pickup_start

        row_snapshot = snapshot_row(ws, row, max_col)
        group_zone_key = (normalized_group, normalized_zone)
        if pickup_start >= template_dates_by_group_zone.get(group_zone_key, date.min):
            template_rows_by_group_zone[group_zone_key] = row_snapshot
            template_dates_by_group_zone[group_zone_key] = pickup_start

        if pickup_start < start_date and drop_rows_before_start_date:
            dropped_before_start_row_count += 1
            continue
        if pickup_start > end_date and drop_rows_after_end_date:
            dropped_after_end_row_count += 1
            continue
        if pickup_end < start_date or pickup_start > end_date:
            row_segments.append(("preserve", row_snapshot))
            preserved_out_of_range_row_count += 1
            continue

        clipped_start = max(pickup_start, start_date)
        clipped_end = min(pickup_end, end_date)
        if clipped_start > clipped_end:
            continue
        source_row = (row_snapshot, clipped_start, clipped_end, normalized_group, normalized_zone)
        source_rows.append(source_row)
        row_segments.append(("expand", source_row))
        included_group_zones.add(group_zone_key)

    restored_group_zones: list[str] = []
    for (group, zone), row_snapshot in sorted(template_rows_by_group_zone.items()):
        if (group, zone) in included_group_zones:
            continue
        source_row = (row_snapshot, start_date, end_date, group, zone)
        source_rows.append(source_row)
        row_segments.append(("expand", source_row))
        included_group_zones.add((group, zone))
        restored_group_zones.append(f"{group}/{zone}")

    expanded_rows: list[tuple[dict[str, Any], date, str, str]] = []
    output_rows: list[tuple[dict[str, Any], date | None]] = []
    expanded_groups: set[str] = set()
    expanded_group_zones: set[tuple[str, str]] = set()
    for segment_type, segment in row_segments:
        if segment_type == "preserve":
            output_rows.append((segment, None))
            continue

        row_snapshot, clipped_start, clipped_end, group, zone = segment
        expanded_groups.add(group)
        expanded_group_zones.add((group, zone))
        for pickup_date in iter_dates_inclusive(clipped_start, clipped_end):
            expanded_rows.append((row_snapshot, pickup_date, group, zone))
            output_rows.append((row_snapshot, pickup_date))

    appended_horizon_rows: list[tuple[date, str, str, dict[str, Any]]] = []
    latest_source_date = max(template_dates_by_group_zone.values())
    if start_date <= latest_source_date < end_date:
        append_start_date = latest_source_date + timedelta(days=1)
        for group_zone_key in sorted(template_rows_by_group_zone):
            if template_dates_by_group_zone[group_zone_key] != latest_source_date:
                continue
            group, zone = group_zone_key
            row_snapshot = template_rows_by_group_zone[group_zone_key]
            for pickup_date in iter_dates_inclusive(append_start_date, end_date):
                appended_horizon_rows.append((pickup_date, group, zone, row_snapshot))

    for pickup_date, group, zone, row_snapshot in appended_horizon_rows:
        expanded_rows.append((row_snapshot, pickup_date, group, zone))
        output_rows.append((row_snapshot, pickup_date))

    if not template_rows_by_group_zone:
        raise ValueError("Pickup date expansion found no valid Group + Zone source rows; Sheet1 was not modified.")
    if not expanded_rows:
        raise ValueError("Pickup date expansion produced no rows; Sheet1 was not modified.")

    if ws.max_row >= data_start_row:
        ws.delete_rows(data_start_row, ws.max_row - data_start_row + 1)

    for row_index, (row_snapshot, pickup_date) in enumerate(output_rows, start=data_start_row):
        write_row_snapshot(ws, row_index, row_snapshot)
        if pickup_date is None:
            continue
        start_template = row_snapshot["cells"][pickup_start_col - 1]["value"]
        end_template = row_snapshot["cells"][pickup_end_col - 1]["value"]
        ws.cell(row_index, pickup_start_col).value = format_pickup_date_like_template(pickup_date, start_template)
        ws.cell(row_index, pickup_end_col).value = format_pickup_date_like_template(pickup_date, end_template)

    return {
        "enabled": True,
        "start_date": start_date.isoformat(),
        "end_date": end_date.isoformat(),
        "source_row_count": len(source_rows),
        "expanded_row_count": len(expanded_rows),
        "preserved_out_of_range_row_count": preserved_out_of_range_row_count,
        "dropped_before_start_row_count": dropped_before_start_row_count,
        "dropped_after_end_row_count": dropped_after_end_row_count,
        "output_row_count": len(output_rows),
        "source_groups": sorted({group for group, _zone in template_rows_by_group_zone}),
        "expanded_groups": sorted(expanded_groups),
        "missing_source_groups_after_expansion": sorted(
            {group for group, _zone in template_rows_by_group_zone} - expanded_groups
        ),
        "source_group_zones": sorted(f"{group}/{zone}" for group, zone in template_rows_by_group_zone),
        "missing_source_group_zones_after_expansion": sorted(
            f"{group}/{zone}"
            for group, zone in set(template_rows_by_group_zone) - expanded_group_zones
        ),
        "restored_group_zone_count": len(restored_group_zones),
        "restored_group_zones": restored_group_zones[:50],
        "appended_horizon_row_count": len(appended_horizon_rows),
    }





def maybe_normalize_pickup_end_date(ws: Any, row: int, columns: dict[str, Any], dry_run: bool) -> bool:
    start_cell = ws.cell(row, int(columns["pickup_start_date"]))
    end_cell = ws.cell(row, int(columns["pickup_end_date"]))
    if start_cell.value in (None, ""):
        return False
    if end_cell.value == start_cell.value:
        return False

    start_date = parse_date_value(start_cell.value)
    end_date = parse_date_value(end_cell.value)
    if start_date is not None and end_date == start_date and str(end_cell.value) == str(start_cell.value):
        return False

    if not dry_run:
        end_cell.value = start_cell.value
        end_cell.number_format = start_cell.number_format
    return True


def maybe_sync_booking_end_to_pickup_end(ws: Any, row: int, columns: dict[str, Any], dry_run: bool) -> bool:
    booking_end_col = columns.get("booking_end_date")
    pickup_end_col = columns.get("pickup_end_date")
    if not booking_end_col or not pickup_end_col:
        return False

    booking_end_cell = ws.cell(row, int(booking_end_col))
    pickup_end_cell = ws.cell(row, int(pickup_end_col))
    if pickup_end_cell.value in (None, ""):
        return False
    if booking_end_cell.value == pickup_end_cell.value:
        return False

    if not dry_run:
        booking_end_cell.value = pickup_end_cell.value
        booking_end_cell.number_format = pickup_end_cell.number_format
    return True


def get_import_row_limit(config: dict[str, Any]) -> int | None:
    if config.get("max_import_rows") is None:
        return None
    configured_max = int(config["max_import_rows"])
    if configured_max <= 0:
        raise ValueError("max_import_rows must be a positive integer.")
    return configured_max


def validate_import_row_limit(ws: Any, config: dict[str, Any]) -> int | None:
    max_rows = get_import_row_limit(config)
    if max_rows is not None and ws.max_row > max_rows:
        raise ValueError(
            f"Import workbook row limit exceeded: Sheet1 has {ws.max_row} rows, "
            f"but the configured maximum is {max_rows}. No Excel files were saved."
        )
    return max_rows


def clear_frozen_panes(workbook: Any) -> None:
    for sheet in workbook.worksheets:
        for view in sheet.views.sheetView:
            if view.pane is not None and view.pane.state in {"frozen", "frozenSplit"}:
                view.pane = None
                view.selection = [openpyxl.worksheet.views.Selection()]


def validate_workbook_relationships(path: Path) -> None:
    with ZipFile(path) as archive:
        names = set(archive.namelist())
        for name in sorted(names):
            if not name.endswith(".rels"):
                continue
            base_dir = posixpath.dirname(posixpath.dirname(name))
            for relationship in ElementTree.fromstring(archive.read(name)):
                if relationship.get("TargetMode") == "External":
                    continue
                target = urlsplit(relationship.get("Target", "")).path
                resolved = (posixpath.normpath(target.lstrip("/")) if target.startswith("/") else
                            posixpath.normpath(posixpath.join(base_dir, target)))
                if not target or resolved not in names:
                    raise ValueError(
                        f"Invalid XLSX package {path.name}: {name} references missing part {resolved}."
                    )


def compact_pickup_ranges(ws: Any, config: dict[str, Any]) -> dict[str, int]:
    """Merge tariff rows that differ only by adjacent pickup dates into one pickup range.

    Every day keeps the same rates, so the import means the same to DiscoverCars, only with fewer rows.
    Use it on the import sheet only: the review workbook keeps one row per changed date for its comments.
    A booking end equal to the pickup end moves with the merged range; any other booking end must match.
    """
    columns = config["columns"]
    start_col, end_col = int(columns["pickup_start_date"]), int(columns["pickup_end_date"])
    booking_col = int(columns.get("booking_end_date") or 0)
    data_start = int(config["data_start_row"])
    last_row, max_col = ws.max_row, ws.max_column
    date_columns = {start_col, end_col, booking_col}
    non_date_cols = [col for col in range(1, max_col + 1) if col not in date_columns]
    cells = ws._cells
    runs: dict[tuple[Any, ...], list[list[Any]]] = defaultdict(list)
    for row in range(data_start, last_row + 1):
        start_val = _cell_value(cells, row, start_col)
        end_val = _cell_value(cells, row, end_col)
        start, end = parse_date_value(start_val), parse_date_value(end_val)
        if start is None or end is None or start > end:
            runs[("row", row)].append([row, start, end, False])
            continue
        booking = _cell_value(cells, row, booking_col) if booking_col else None
        moves_booking = bool(booking_col) and parse_date_value(booking) == end
        key = (tuple(_cell_value(cells, row, col) for col in non_date_cols),
               moves_booking, None if moves_booking else booking)
        runs[key].append([row, start, end, moves_booking])
    merged: list[list[Any]] = []
    for entries in runs.values():
        entries.sort(key=lambda entry: (entry[1] is None, entry[1] or date.min, entry[0]))
        current = None
        for entry in entries:
            if current is not None and entry[1] is not None and current[2] + timedelta(days=1) == entry[1]:
                current[2] = entry[2]
                continue
            current = list(entry)
            merged.append(current)
    source_count = last_row - data_start + 1 if last_row >= data_start else 0
    if len(merged) == source_count:
        return {"source_row_count": source_count, "output_row_count": source_count}
    merged.sort(key=lambda entry: entry[0])

    # Index existing cells by row once; keep header rows (< data_start) untouched.
    rows_cells: dict[int, list[Any]] = defaultdict(list)
    new_cells: dict[tuple[int, int], Any] = {}
    for (r, c), cell in cells.items():
        if r < data_start:
            new_cells[(r, c)] = cell
        else:
            rows_cells[r].append(cell)

    row_dims = ws.row_dimensions
    orig_rdims: dict[int, tuple[Any, bool, int]] = {}
    for r in list(row_dims):
        if r >= data_start:
            rd = row_dims[r]
            if rd.height is not None or rd.hidden or rd.outlineLevel:
                orig_rdims[r] = (rd.height, bool(rd.hidden), int(rd.outlineLevel or 0))
            del row_dims[r]

    for out_row, (src_row, start, end, moves_booking) in enumerate(merged, data_start):
        rc = rows_cells.get(src_row, ())
        for cell in rc:
            cell.row = out_row
            new_cells[(out_row, cell.column)] = cell
        rdim_info = orig_rdims.get(src_row)
        if rdim_info is not None:
            rd = row_dims[out_row]
            rd.height = rdim_info[0]
            rd.hidden = rdim_info[1]
            rd.outlineLevel = rdim_info[2]
        if start is None:
            continue
        targets = [(start_col, start), (end_col, end)] + ([(booking_col, end)] if moves_booking else [])
        for column, day in targets:
            cell = new_cells.get((out_row, column))
            if cell is None:
                cell = Cell(ws, row=out_row, column=column)
                new_cells[(out_row, column)] = cell
                cell.value = format_pickup_date_like_template(day, None)
            else:
                new_val = format_pickup_date_like_template(day, cell._value)
                if cell._value != new_val or type(cell._value) is not type(new_val):
                    _fast_set_cell_value(cell, new_val)

    ws._cells = new_cells
    ws._current_row = ws.max_row
    if ws.auto_filter.ref:
        ws.auto_filter.ref = re.sub(r"\d+$", str(ws.max_row), ws.auto_filter.ref)
    return {"source_row_count": source_count, "output_row_count": len(merged)}


def save_import_ready_workbook(
    workbook: Any,
    sheet_name: str,
    output_path: Path,
    max_bytes: int | None = None,
    config: dict[str, Any] | None = None,
    *,
    _precomputed: dict[str, Any] | None = None,
) -> dict[str, int] | None:
    """Publish the one-sheet import only after it passes size and package checks.

    With `compact_import_ranges` in `config`, adjacent days with identical rates are merged first.
    Returns the row counts of that merge, or None without it.
    """
    for sheet in list(workbook.worksheets):
        if sheet.title != sheet_name:
            workbook.remove(sheet)
    compact = bool(config and config.get("compact_import_ranges"))
    sheet_has_frozen = any(
        view.pane is not None and view.pane.state in {"frozen", "frozenSplit"}
        for view in workbook[sheet_name].views.sheetView
    )
    can_reuse = (
        _precomputed is not None
        and not compact
        and not sheet_has_frozen
        and not _precomputed.get("has_frozen_panes")
        and _precomputed.get("sheet_title") == sheet_name
        and "clean_sheet_bytes" in _precomputed
    )
    if not can_reuse:
        for cell in workbook[sheet_name]._cells.values():
            if type(cell) is Cell:
                if cell._comment is not None:
                    cell.comment = None
            elif getattr(cell, "comment", None) is not None:
                cell.comment = None
    # Saving recommendations leaves this VML reference in memory after comments are removed.
    workbook[sheet_name].legacy_drawing = None
    compaction = compact_pickup_ranges(workbook[sheet_name], config) if compact else None
    output_path.parent.mkdir(parents=True, exist_ok=True)
    clear_frozen_panes(workbook)
    with TemporaryDirectory(dir=output_path.parent, prefix=".excel-import-") as temporary:
        staged = Path(temporary) / output_path.name
        if can_reuse:
            write_import_package_from_precomputed(workbook, staged, _precomputed)
        else:
            fast_save_workbook(workbook, staged)
        size = staged.stat().st_size
        if max_bytes is not None and size > max_bytes:
            raise ValueError(f"Import workbook is {size} bytes, exceeding the limit of {max_bytes} bytes.")
        validate_workbook_relationships(staged)
        staged.replace(output_path)
    return compaction


def enforce_group_price_parity(
    ws: Any,
    config: dict[str, Any],
    duration_columns: dict[int, tuple[int, str, int, int]],
    dry_run: bool,
    scope: set[tuple[str, date, int]] | None = None,
    allowed_groups: set[str] | None = None,
    simulated_rates: dict[str, float] | None = None,
) -> list[dict[str, Any]]:
    parity = get_group_price_parity(config)
    if parity is None:
        return []

    base_groups, premium_adjustments = parity
    allowed_groups = resolve_apply_groups(config, None) if allowed_groups is None else allowed_groups
    base_groups = [group for group in base_groups if group_is_allowed(group, allowed_groups)]
    premium_adjustments = {group: adjustment for group, adjustment in premium_adjustments.items() if group_is_allowed(group, allowed_groups)}
    tracked_groups = set(base_groups) | set(premium_adjustments)
    columns = config["columns"]
    data_start_row = int(config["data_start_row"])
    group_col = int(columns["group"])
    zone_col = int(columns["zone"])
    pickup_col = int(columns["pickup_start_date"])
    rate_cols = sorted({value[0] for value in duration_columns.values()})
    duration_band_by_col = {
        value[0]: (value[1], value[2], value[3])
        for value in duration_columns.values()
    }
    protected_periods = get_protected_rate_periods(config)
    min_change = float(config.get("min_excel_change_pln_day", 0.01))
    cells = ws._cells
    workbook = ws.parent
    fill_id_cache: dict[str, int] = {}
    rows_by_key: dict[tuple[str, date], dict[str, int]] = defaultdict(dict)

    for row in range(data_start_row, ws.max_row + 1):
        group = normalize_code(_cell_value(cells, row, group_col))
        if group not in tracked_groups:
            continue
        zone = normalize_code(_cell_value(cells, row, zone_col))
        pickup_start = parse_date_value(_cell_value(cells, row, pickup_col))
        if not zone or pickup_start is None:
            continue
        rows_by_key[(zone, pickup_start)][group] = row

    changes: list[dict[str, Any]] = []
    for (zone, pickup_start), groups in rows_by_key.items():
        if date_is_rate_protected(pickup_start, protected_periods):
            continue
        for col in rate_cols:
            if scope is not None and (zone, pickup_start, col) not in scope:
                continue
            col_let = _col_letter(col)
            base_rate = None
            for group in base_groups:
                row = groups.get(group)
                if row is None:
                    continue
                coord = f"{col_let}{row}"
                base_rate = parse_number((simulated_rates or {}).get(coord, _cell_value(cells, row, col)))
                if base_rate is not None:
                    break
            if base_rate is None:
                continue

            target_rates = {group: base_rate for group in base_groups}
            target_rates.update({
                group: base_rate + adjustment
                for group, adjustment in premium_adjustments.items()
            })

            for group, target_rate in target_rates.items():
                row = groups.get(group)
                if row is None:
                    continue
                coord = f"{col_let}{row}"
                old_rate = parse_number((simulated_rates or {}).get(coord, _cell_value(cells, row, col)))
                if old_rate is not None and abs(target_rate - old_rate) < min_change:
                    continue

                duration_band, duration_min_days, duration_max_days = duration_band_by_col[col]
                change = {
                    "action": classify_actual_action(old_rate, target_rate, "increase"),
                    "recommendation_action": "parity",
                    "recommendation_type": "group_parity",
                    "target_rank": "",
                    "reason": "Ujednolicenie stawek grup bazowych oraz korekta skonfigurowanych grup premium.",
                    "location": "",
                    "zone": zone,
                    "group": group,
                    "pickup_date": pickup_start.isoformat(),
                    "duration_days": None,
                    "duration_band": duration_band,
                    "duration_min_days": duration_min_days,
                    "duration_max_days": duration_max_days,
                    "cell": coord,
                    "old_rate": old_rate,
                    "new_rate": target_rate,
                    "delta": None if old_rate is None else round(target_rate - old_rate, 2),
                    "minimum_rate_pln_day": 0,
                    "minimum_reason": "",
                    "group_adjustment_pln_day": premium_adjustments.get(group, 0),
                    "target_achievable": True,
                    "source_decision_count": 0,
                }
                changes.append(change)
                if dry_run:
                    if simulated_rates is not None:
                        simulated_rates[coord] = target_rate
                    continue

                cell = cells.get((row, col))
                if cell is None:
                    cell = ws.cell(row, col)
                _fast_set_cell_value(cell, int(target_rate) if float(target_rate).is_integer() else round(target_rate, 2))
                _set_cell_fill_hex(cell, _get_delta_fill_hex(change, config), fill_id_cache, workbook)
                cell.comment = build_rate_comment(change)

    return changes


def highlight_excluded_group_rates(
    ws: Any,
    row: int,
    config: dict[str, Any],
    duration_columns: dict[int, tuple[int, str, int, int]],
    dry_run: bool,
    scoped_rate_cols: set[int] | None = None,
) -> int:
    group = ws.cell(row, int(config["columns"]["group"])).value
    threshold = get_excluded_group_highlight_threshold(group, config)
    if threshold is None:
        return 0

    fill = PatternFill(fill_type="solid", fgColor=str((config.get("colors") or {}).get("limited", "FCE4D6")))
    highlighted = 0
    for col in sorted({value[0] for value in duration_columns.values()}):
        if scoped_rate_cols is not None and col not in scoped_rate_cols:
            continue
        rate = parse_number(ws.cell(row, col).value)
        if rate is None or rate >= threshold:
            continue
        highlighted += 1
        if not dry_run:
            ws.cell(row, col).fill = copy(fill)
    return highlighted


def apply_updates(
    workbook_path: Path,
    recommendations_path: Path,
    output_path: Path | None,
    config: dict[str, Any],
    cli_groups: str | None,
    dry_run: bool,
    accepted_only: bool = False,
    acceptance_workbook_path: Path | None = None,
    import_output_path: Path | None = None,
) -> dict[str, Any]:
    input_workbook_sha256 = sha256_file(workbook_path)
    pricing_rules = get_pricing_rules(config)
    api_only_constraint_days = get_api_only_constraint_rental_days({**config, "_pricing_rules": pricing_rules})
    priority_rules_raw = pricing_rules.get("priorityTop1Rules", [])
    priority_rules_parsed = [
        (
            rule["id"],
            frozenset(rule["zones"]),
            "*" in rule["zones"],
            frozenset(rule["groups"]),
            parse_date_value(rule["startDate"]),
            parse_date_value(rule["endDate"]),
            frozenset(tuple(band) for band in rule["durationBands"]),
        )
        for rule in priority_rules_raw
    ]
    config = {
        **config,
        "_pricing_rules": pricing_rules,
        "_api_only_constraint_rental_days": api_only_constraint_days,
        "_priority_top1_rules": priority_rules_raw,
        "_priority_top1_rules_parsed": priority_rules_parsed,
        "_pricing_policy": get_pricing_policy(config),
        "_protected_rate_periods": get_protected_rate_periods(config),
        "_omitted_group_zones": get_omitted_group_zones(config),
        "_excluded_groups_set": frozenset(normalize_code(item) for item in config.get("excluded_groups", [])),
        "_group_price_parity": get_group_price_parity(config),
        "_group_rate_adjustments": {
            normalize_code(key): float(parse_number(value) or 0)
            for key, value in (config.get("group_rate_adjustments_pln_day") or {}).items()
        },
        "_excluded_group_highlights": {
            normalize_code(key): parse_number(value)
            for key, value in (config.get("excluded_group_highlights") or {}).items()
        },
        "_city_top1_airport_cap": get_city_top1_airport_cap(config),
        "_mandatory_zone_floors": get_mandatory_zone_floors(config),
        "_mandatory_group_floors": get_mandatory_group_floors(config),
        "_mandatory_scoped_floors": get_mandatory_scoped_floors(config),
        "_location_type_floors": get_location_type_floors(config),
        "_location_type_allowed_groups": resolve_apply_groups(config, None),
    }
    config["_floor_index"] = FloorIndex(config)
    baseline_confirmation = load_baseline_confirmation(config, input_workbook_sha256)
    allowed_groups = resolve_apply_groups(config, cli_groups)
    recommendations = load_recommendation_items(recommendations_path)

    workbook = fast_load_workbook(
        workbook_path,
        sheet_name=config.get("worksheet") or None,
        data_start_row=int(config.get("data_start_row") or 5),
    )
    sheet_name = config.get("worksheet") or workbook.sheetnames[0]
    if sheet_name not in workbook.sheetnames:
        raise ValueError(f"Worksheet '{sheet_name}' not found. Available sheets: {', '.join(workbook.sheetnames)}")
    ws = workbook[sheet_name]

    zone_seed_summary = seed_missing_zones(ws, config)
    omitted_group_zone_summary = remove_omitted_group_zone_rows(ws, config)
    expansion_summary = expand_pickup_date_rows(ws, config, get_recommendation_scope_dates(recommendations))
    recommendations, recommendation_out_of_pickup_range_count = filter_recommendations_to_pickup_date_range(
        recommendations,
        config,
        expansion_summary,
    )
    recommendation_scope_dates = get_recommendation_scope_dates(recommendations)
    duration_columns = get_duration_columns(ws, config)
    baseline_mirror_summary = mirror_baseline_group_rates(ws, config, duration_columns)
    targets, skipped_targets = build_targets(recommendations, duration_columns, config)
    accepted_target_count = 0
    filtered_unaccepted_target_count = 0
    if accepted_only:
        accepted_keys = (
            load_acceptance_keys(
                acceptance_workbook_path,
                str(config.get("recommendations_review_sheet") or "Recommendations Review"),
            )
            if acceptance_workbook_path
            else set()
        )
        targets, accepted_target_count, filtered_unaccepted_target_count = filter_targets_by_acceptance(targets, accepted_keys)
    parity_minimum_rates = build_parity_minimum_rates(ws, targets, config, allowed_groups)
    airport_zones = {normalize_code(zone) for zones in (config.get("city_zone_airport_zones") or {}).values()
                     for zone in zones}
    airport_targets = {zone: dates for zone, dates in targets.items() if normalize_code(zone) in airport_zones}
    # Airport decisions do not depend on city caps. Resolve their evidence vetoes
    # first so a rejected airport price never becomes the city's reference.
    blocked_airport_targets = find_evidence_blocked_targets(
        ws, airport_targets, config, allowed_groups, {}, set(), parity_minimum_rates,
    )
    city_baseline_rates: dict[tuple[str, date, int], float] = {}
    city_top1_airport_caps, missing_airport_references = build_city_top1_airport_rate_caps(
        ws, config, targets, allowed_groups, blocked_airport_targets=set(blocked_airport_targets),
        baseline_base_rates=city_baseline_rates,
    )
    if missing_airport_references:
        details = "; ".join(
            f"{item['city_zone']}/{item['pickup_date']} {item['duration_band']} -> "
            + ",".join(item["airport_zones"])
            for item in missing_airport_references[:8]
        )
        raise ValueError(
            "Missing airport rate required by city Top1 cap; no workbook changes were saved. "
            + details
        )
    group_price_parity_scope = build_group_price_parity_scope(targets)
    columns = config["columns"]
    data_start_row = int(config["data_start_row"])
    min_change = float(config.get("min_excel_change_pln_day", 0.01))
    changes: list[dict[str, Any]] = []
    normalized_pickup_end_count = 0
    synced_booking_end_count = 0
    group_price_parity_changes: list[dict[str, Any]] = []
    excluded_group_highlight_count = 0
    city_top1_airport_cap_applied_count = 0
    protected_periods = get_protected_rate_periods(config)

    # Resolve caps for the whole parity family before writing individual class rates.
    ignored_city_caps: dict[tuple[str, date, int], dict[str, Any]] = {}
    ignored_cap_cells: set[tuple[str, date, int, str]] = set()
    parity = get_group_price_parity(config)
    parity_groups = (set(parity[0]) | set(parity[1])) & allowed_groups if parity else set()
    group_col = int(columns["group"])
    zone_col = int(columns["zone"])
    pickup_start_col = int(columns["pickup_start_date"])
    pickup_end_col = int(columns["pickup_end_date"])
    booking_end_col = int(columns.get("booking_end_date") or 0)
    cells = ws._cells
    fill_id_cache: dict[str, int] = {}

    if city_top1_airport_caps:
        for row in range(data_start_row, ws.max_row + 1):
            zone = normalize_code(_cell_value(cells, row, zone_col))
            zone_targets = targets.get(zone)
            if not zone_targets:
                continue
            pickup_date = parse_date_value(_cell_value(cells, row, pickup_start_col))
            if date_is_rate_protected(pickup_date, protected_periods):
                continue
            row_targets = zone_targets.get(pickup_date)
            if not row_targets:
                continue
            group = normalize_code(_cell_value(cells, row, group_col))
            if not group_is_allowed(group, allowed_groups):
                continue
            for original_target in row_targets:
                key = (zone, pickup_date, int(original_target["rate_col"]))
                cap_info = city_top1_airport_caps.get(key)
                if cap_info is None:
                    continue
                target = target_for_group(original_target, group)
                priority = priority_top1_applies(target, group, config)
                if (target.get("priority_rule_id") and not priority) or (group_is_excluded(group, config) and not priority):
                    continue
                old_rate = parse_number(_cell_value(cells, row, key[2]))
                adjustment = get_group_rate_adjustment(group, config)
                current_base = None if old_rate is None else old_rate - adjustment
                _, _, minimum_rate, _ = calculate_target_base_rate({**target, "group": group}, current_base, config)
                base_cap = float(cap_info["base_rate_cap_pln_day"])
                if minimum_rate <= base_cap + 0.001:
                    continue
                affected_groups = parity_groups if group in parity_groups else {group}
                ignored_cap_cells.update((*key, affected_group) for affected_group in affected_groups)
                ignored = ignored_city_caps.setdefault(key, {
                    "zone": zone,
                    "location": target.get("location", zone),
                    "pickup_date": pickup_date.isoformat(),
                    "duration_band": target["duration_band"],
                    "groups": [],
                    "reason": (
                        f"{group}/{zone}/{pickup_date.isoformat()} duration {target['duration_band']}: "
                        f"floor {format_rate_for_comment(minimum_rate + adjustment)} PLN/doba > "
                        f"limit miasta wzgledem lotniska {format_rate_for_comment(base_cap + adjustment)} PLN/doba. "
                        "Pominieto limit miasta wzgledem lotniska; obowiazujace minimum ma pierwszenstwo. "
                        "Rekomendacja pozostaje aktywna z zachowaniem minimum."
                    ),
                })
                ignored["groups"] = sorted(set(ignored["groups"]) | affected_groups)

    evidence_blocked_targets = find_evidence_blocked_targets(
        ws, targets, config, allowed_groups, city_top1_airport_caps,
        ignored_cap_cells, parity_minimum_rates,
    )
    for key, reason in evidence_blocked_targets.items():
        target = next(
            target
            for target in targets[key[0]][key[1]]
            if int(target["rate_col"]) == key[2]
        )
        skipped_targets.append({**target, "skip_reason": reason})
    group_price_parity_scope.difference_update(evidence_blocked_targets)

    do_normalize_pickup_end = config.get("normalize_pickup_end_to_start", True) and expansion_summary.get("mode") != "source_ranges"
    preserved_city_cap_rates: dict[str, float] = {}
    for row in range(data_start_row, ws.max_row + 1):
        if do_normalize_pickup_end:
            ps_val = _cell_value(cells, row, pickup_start_col)
            pe_val = _cell_value(cells, row, pickup_end_col)
            if ps_val not in (None, "") and pe_val != ps_val:
                if maybe_normalize_pickup_end_date(ws, row, columns, dry_run):
                    normalized_pickup_end_count += 1
        if booking_end_col:
            pe_val = _cell_value(cells, row, pickup_end_col)
            be_val = _cell_value(cells, row, booking_end_col)
            if pe_val not in (None, "") and be_val != pe_val:
                if maybe_sync_booking_end_to_pickup_end(ws, row, columns, dry_run):
                    synced_booking_end_count += 1

        zone = normalize_code(_cell_value(cells, row, zone_col))
        zone_targets = targets.get(zone)
        if not zone_targets:
            continue

        pickup_start = parse_date_value(_cell_value(cells, row, pickup_start_col))
        if date_is_rate_protected(pickup_start, protected_periods):
            continue
        row_targets = zone_targets.get(pickup_start)
        if not row_targets:
            continue

        group = _cell_value(cells, row, group_col)
        if group_is_excluded(group, config) and not any(priority_top1_applies(t, group, config) for t in row_targets):
            excluded_group_highlight_count += highlight_excluded_group_rates(
                ws,
                row,
                config,
                duration_columns,
                dry_run,
                scoped_rate_cols={int(target["rate_col"]) for target in row_targets},
            )
            continue

        if not group_is_allowed(group, allowed_groups):
            continue

        norm_group = normalize_code(group)
        for target in row_targets:
            rate_col = int(target["rate_col"])
            cap_key = (zone, pickup_start, rate_col)
            if cap_key in evidence_blocked_targets:
                if cap_key in city_top1_airport_caps:
                    rate = parse_number(_cell_value(cells, row, rate_col))
                    if rate is not None:
                        preserved_city_cap_rates[f"{_col_letter(rate_col)}{row}"] = rate
                continue
            target = target_for_group(target, group)
            priority = priority_top1_applies(target, group, config)
            if target.get("priority_rule_id") and not priority:
                continue
            if group_is_excluded(group, config) and not priority:
                continue
            cap_ignored = (*cap_key, norm_group) in ignored_cap_cells
            cell = cells.get((row, rate_col))
            if cell is None:
                cell = ws.cell(row, rate_col)
            old_rate = parse_number(cell._value)
            family_minimum = parity_minimum_rates.get(cap_key, 0) if norm_group in parity_groups else 0
            cap_info = city_top1_airport_caps.get((zone, target["target_date"], rate_col))
            rate_details = calculate_effective_target_rate(
                target, group, old_rate, config, family_minimum, cap_info, cap_ignored,
            )
            base_rate = rate_details["base_rate"]
            suggested_rate = rate_details["suggested_rate"]
            minimum_rate = rate_details["minimum_rate"]
            minimum_reason = rate_details["minimum_reason"]
            uncapped_base_rate = rate_details["uncapped_base_rate"]
            group_adjustment = rate_details["group_adjustment"]
            new_rate = rate_details["new_rate"]
            city_airport_cap_active = rate_details["city_airport_cap_active"]
            city_airport_cap_applied = rate_details["city_airport_cap_applied"]
            city_airport_max_rate = rate_details["city_airport_max_rate"]
            airport_reference_rate = rate_details["airport_reference_rate"]
            if city_airport_cap_applied:
                city_top1_airport_cap_applied_count += 1
            if old_rate is not None and abs(new_rate - old_rate) < min_change:
                continue

            actual_action = classify_actual_action(old_rate, new_rate, str(target["action"]))
            constraint_evaluation = evaluate_target_constraints(target, new_rate)
            broker_markup_multiplier = parse_number(target.get("broker_markup_multiplier")) or 1
            predicted_site_rate = predict_site_rate(new_rate, target)
            coord = f"{_col_letter(rate_col)}{row}"
            change = {
                "priority_rule_id": target.get("priority_rule_id"),
                "action": actual_action,
                "recommendation_action": target["action"],
                "recommendation_type": target.get("recommendation_type", ""),
                **({"recommended_ranking": target.get("recommended_ranking")}
                   if target.get("recommended_ranking") else {}),
                "target_rank": target.get("target_rank", ""),
                "reason": target.get("reason", ""),
                "location": target.get("location", ""),
                "zone": zone,
                "group": norm_group,
                "pickup_date": target["target_date"].isoformat(),
                "duration_days": target.get("rental_days"),
                "duration_band": target["duration_band"],
                "duration_min_days": target.get("duration_min_days"),
                "duration_max_days": target.get("duration_max_days"),
                "cell": coord,
                "old_rate": old_rate,
                "new_rate": new_rate,
                "delta": None if old_rate is None else round(new_rate - old_rate, 2),
                "suggested_rate_before_minimum": suggested_rate,
                "suggested_rate_before_airport_cap": uncapped_base_rate + group_adjustment,
                "site_target_rate": target.get("site_cap_rate_pln_day") or target.get("site_target_rate_pln_day"),
                "predicted_site_rate": predicted_site_rate,
                "broker_markup_multiplier": broker_markup_multiplier,
                "broker_markup_percent": target.get("broker_markup_percent"),
                "broker_markup_source": target.get("broker_markup_source", ""),
                "broker_markup_model": target.get("broker_markup_model"),
                "broker_markup_amount_pln_day": target.get("broker_markup_amount_pln_day"),
                "minimum_rate_pln_day": minimum_rate,
                "minimum_reason": minimum_reason if base_rate > suggested_rate else "",
                "ranking_limit_reason": get_ranking_limit_reason(
                    {**target, "group": group}, base_rate, suggested_rate,
                    minimum_rate, group_adjustment, config,
                ),
                "group_adjustment_pln_day": group_adjustment,
                "city_top1_airport_cap_active": city_airport_cap_active,
                "city_top1_airport_cap_applied": city_airport_cap_applied,
                "city_top1_airport_cap_baseline_kept": rate_details["city_airport_cap_baseline_kept"],
                "city_top1_airport_cap_conflict": False,
                "city_top1_airport_cap_ignored": cap_ignored,
                "city_top1_airport_cap_ignored_reason": ignored_city_caps[cap_key]["reason"] if cap_ignored else "",
                "city_top1_airport_max_multiplier": cap_info.get("max_multiplier") if cap_info else None,
                "city_top1_airport_max_rate": city_airport_max_rate,
                "airport_reference_zone": cap_info.get("airport_zone", "") if cap_info else "",
                "airport_reference_location": cap_info.get("airport_location", "") if cap_info else "",
                "airport_reference_rate": airport_reference_rate,
                "currency": target.get("currency", ""),
                "mm_rank": target.get("mm_rank", ""),
                "mm_provider": target.get("mm_provider", ""),
                "mm_rate": target.get("mm_rate_pln_day"),
                "top1_provider": target.get("top1_provider", ""),
                "top1_rate": target.get("top1_rate_pln_day"),
                "top2_provider": target.get("top2_provider", ""),
                "top2_rate": target.get("top2_rate_pln_day"),
                "top3_provider": target.get("top3_provider", ""),
                "top3_rate": target.get("top3_rate_pln_day"),
                "benchmark_provider": target.get("benchmark_provider", ""),
                "benchmark_rate": target.get("benchmark_rate_pln_day"),
                "dropoff_date": target.get("dropoff_date", ""),
                "source_generated_at": target.get("source_generated_at", ""),
                "scenario_id": target.get("scenario_id", ""),
                "source_decision_count": target.get("source_decision_count", 1),
                "source_active_count": target.get("source_active_count", 1),
                "source_actions": target.get("source_actions", []),
                "source_recommendation_types": target.get("source_recommendation_types", []),
                "source_locations": target.get("source_locations", []),
                "controlling_duration_days": target.get("controlling_duration_days"),
                "aggregation_conflict": bool(target.get("aggregation_conflict")),
                "covered_duration_days": target.get("covered_duration_days", []),
                "missing_duration_days": target.get("missing_duration_days", []),
                "required_missing_duration_days": target.get("required_missing_duration_days", []),
                "duration_band_coverage_complete": target.get("duration_band_coverage_complete", True),
                "duration_band_required_coverage_complete": target.get("duration_band_required_coverage_complete", True),
                **constraint_evaluation,
            }

            if not dry_run:
                _fast_set_cell_value(cell, int(new_rate) if float(new_rate).is_integer() else round(new_rate, 2))
                _set_cell_fill_hex(cell, _get_delta_fill_hex(change, config), fill_id_cache, workbook)
                cell.comment = build_rate_comment(change)

            changes.append(change)

    group_price_parity_changes = enforce_group_price_parity(
        ws,
        config,
        duration_columns,
        dry_run,
        scope=group_price_parity_scope,
        allowed_groups=allowed_groups,
        simulated_rates={change["cell"]: change["new_rate"] for change in changes} if dry_run else None,
    )
    changes.extend(group_price_parity_changes)
    mandatory_floor_changes = enforce_mandatory_floors(ws, config, duration_columns, dry_run, changes)
    changes.extend(mandatory_floor_changes)
    mandatory_zone_floor_changes = [change for change in mandatory_floor_changes if change["recommendation_type"] == "mandatory_zone_floor"]
    mandatory_group_floor_changes = [change for change in mandatory_floor_changes if change["recommendation_type"] == "mandatory_group_floor"]
    mandatory_zone_floor_date_scope = build_change_date_scope(mandatory_zone_floor_changes)
    mandatory_group_floor_date_scope = build_change_date_scope(mandatory_group_floor_changes)
    changes_outside_recommendation_scope = sorted({
        str(change.get("pickup_date") or "")
        for change in changes
        if parse_date_value(change.get("pickup_date")) not in recommendation_scope_dates
        and not is_mandatory_floor_change(change, config)
    })
    if changes_outside_recommendation_scope:
        raise ValueError(
            "Excel changes fall outside the recommendation date scope; no Excel files were saved. "
            + "; ".join(changes_outside_recommendation_scope[:8])
        )
    validation_rows = build_validation_rows(
        ws,
        config,
        duration_columns,
        changes,
        skipped_targets,
        dry_run=dry_run,
    )

    for group, source in baseline_mirror_summary["groups"].items():
        unmatched = [item for item in baseline_mirror_summary["unmatched_rows"] if item.startswith(f"{group}/")]
        validation_rows.append([
            f"Cena bazowa {group} przejeta z {source} (wiersze bez odpowiednika)",
            get_validation_status(len(unmatched), warning=True), len(unmatched), first_items(unmatched),
        ])

    disputed_increases = [reason for reason in evidence_blocked_targets.values()
                          if "Brak tanszego konkurenta z API" in reason]
    if disputed_increases:
        validation_rows.append([
            "Wstrzymane duze podwyzki Top1 po rozbieznosci API i strony",
            "WARNING", len(disputed_increases), first_items(disputed_increases),
        ])

    cap_diagnostics: list[dict[str, Any]] = []
    preserved_city_cap_positions: list[dict[str, Any]] = []
    if not dry_run:
        city_top1_airport_caps, _ = build_city_top1_airport_rate_caps(
            ws, config, targets, allowed_groups, project_airport_updates=False,
            baseline_base_rates=city_baseline_rates,
        )
    city_top1_airport_cap_violations = (
        [] if dry_run else find_city_top1_airport_cap_violations(
            ws, config,
            city_top1_airport_caps, allowed_groups, ignored_cap_cells, details=cap_diagnostics,
            preserved_rates=preserved_city_cap_rates, preserved_details=preserved_city_cap_positions,
        )
    )
    if preserved_city_cap_positions:
        validation_rows.append([
            "Zachowane stawki bazowe powyzej limitu miasto/lotnisko w pominietych przedzialach",
            "INFO", len(preserved_city_cap_positions),
            first_items([f"{item['group']}/{item['zone']}/{item['pickup_date']} {item['cell']}: "
                         "rekomendacja pominieta, stawka bazowa bez zmian"
                         for item in preserved_city_cap_positions]),
        ])
    if city_top1_airport_cap_violations:
        last_changes = {change["cell"]: change for change in changes if change.get("cell")}
        for item in cap_diagnostics:
            change = last_changes.get(item.pop("cell"))
            kind = change.get("recommendation_type") if change else None
            item["rateOrigin"] = ("baseline" if change is None else "group_parity" if kind == "group_parity"
                                  else "mandatory_floor" if is_mandatory_floor_change(change, config) else "market")
        raise WorkbookValidationError(
            "Final rates violate the city Top1 airport cap after group parity; no workbook changes were saved. "
            + "; ".join(city_top1_airport_cap_violations[:8]),
            {"code": "city_airport_cap", "total": len(cap_diagnostics), "positions": cap_diagnostics[:1000]},
            input_workbook_sha256, baseline_confirmation,
        )

    import_compaction = None
    if not dry_run:
        if output_path is None:
            raise ValueError("Output path is required unless --dry-run is used.")
        validate_import_row_limit(ws, config)
        write_changed_positions_sheet(workbook, ws, config, changes)
        write_recommendations_review_sheet(workbook, ws, config, changes)
        write_validation_sheet(
            workbook,
            ws,
            config,
            validation_rows,
        )
        output_path.parent.mkdir(parents=True, exist_ok=True)
        clear_frozen_panes(workbook)
        precomputed_import = fast_save_workbook(
            workbook,
            output_path,
            capture_clean_sheet=sheet_name if import_output_path is not None else None,
        )
        validate_workbook_relationships(output_path)
        if import_output_path is not None:
            import_compaction = save_import_ready_workbook(
                workbook,
                sheet_name,
                import_output_path,
                config.get("max_import_bytes"),
                config,
                _precomputed=precomputed_import if precomputed_import and "clean_sheet_bytes" in precomputed_import else None,
            )

    return {
        "workbook": str(workbook_path),
        "input_workbook_sha256": input_workbook_sha256,
        "baseline_confirmation": baseline_confirmation,
        "output": str(output_path) if output_path else None,
        "import_output": str(import_output_path) if import_output_path else None,
        "max_import_rows": get_import_row_limit(config),
        "import_row_count": ws.max_row,
        "import_compaction": import_compaction,
        "recommendation_date_scope": {
            "start_date": min(recommendation_scope_dates).isoformat() if recommendation_scope_dates else None,
            "end_date": max(recommendation_scope_dates).isoformat() if recommendation_scope_dates else None,
            "date_count": len(recommendation_scope_dates),
        },
        "mandatory_zone_floor_change_count": len(mandatory_zone_floor_changes),
        "mandatory_zone_floor_zones": sorted({change["zone"] for change in mandatory_zone_floor_changes}),
        "mandatory_zone_floor_date_scope": mandatory_zone_floor_date_scope,
        "mandatory_group_floor_change_count": len(mandatory_group_floor_changes),
        "mandatory_group_floor_groups": sorted({change["group"] for change in mandatory_group_floor_changes}),
        "mandatory_group_floor_date_scope": mandatory_group_floor_date_scope,
        "recommendation_out_of_pickup_range_count": recommendation_out_of_pickup_range_count,
        "dry_run": dry_run,
        "change_count": len(changes),
        "change_statistics": build_change_statistics(changes),
        "group_price_parity_change_count": len(group_price_parity_changes),
        "group_price_parity_scope_count": len(group_price_parity_scope),
        "city_top1_airport_cap_scope_count": len(city_top1_airport_caps),
        "city_top1_airport_cap_applied_count": city_top1_airport_cap_applied_count,
        "city_top1_airport_cap_violation_count": len(city_top1_airport_cap_violations),
        "city_top1_airport_cap_preserved_count": len(preserved_city_cap_positions),
        "city_top1_airport_cap_preserved_positions": preserved_city_cap_positions[:1000],
        "city_top1_airport_cap_conflict_count": 0,
        "city_top1_airport_cap_conflicts": [],
        "city_top1_airport_cap_ignored_count": len(ignored_city_caps),
        "city_top1_airport_cap_ignored_scopes": list(ignored_city_caps.values()),
        "excluded_group_highlight_count": excluded_group_highlight_count,
        "normalized_pickup_end_count": normalized_pickup_end_count,
        "synced_booking_end_count": synced_booking_end_count,
        "pickup_date_expansion": expansion_summary,
        "zone_seeding": zone_seed_summary,
        "baseline_rate_mirroring": {**baseline_mirror_summary,
                                    "unmatched_rows": baseline_mirror_summary["unmatched_rows"][:100]},
        "omitted_group_zone_rows": omitted_group_zone_summary,
        "skipped_target_count": len(skipped_targets),
        "accepted_only": accepted_only,
        "accepted_target_count": accepted_target_count,
        "filtered_unaccepted_target_count": filtered_unaccepted_target_count,
        "validation": [
            {
                "check": row[0],
                "status": row[1],
                "issue_count": row[2],
                "details": row[3],
            }
            for row in validation_rows
        ],
        "broker_markup_observations": build_broker_markup_observations(
            changes,
            config,
            baseline_confirmation,
        ),
        "changes": changes[:100],
    }


class WorkbookValidationError(ValueError):
    def __init__(self, message: str, diagnostics: dict[str, Any], workbook_sha256: str, baseline: dict[str, Any]):
        super().__init__(message)
        self.diagnostic_report = {"diagnostics": diagnostics, "input_workbook_sha256": workbook_sha256,
                                  "baseline_confirmation": baseline}


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Update rental-rate Excel workbook from pricing recommendations.")
    parser.add_argument("--workbook", required=True, help="Input .xlsx workbook path.")
    parser.add_argument("--recommendations", required=True, help="pricing-recommendations.json path.")
    parser.add_argument("--config", required=True, help="Excel rate update config JSON path.")
    parser.add_argument("--output", help="Output .xlsx path.")
    parser.add_argument("--import-output", help="Optional clean import .xlsx path containing only Sheet1.")
    parser.add_argument("--diagnostics-output", help="Optional structured failure diagnostic JSON; does not change price validation.")
    parser.add_argument("--groups", help="Comma-separated approved car groups, or 'all' for the configured apply_groups list. Cannot expand class permissions.")
    parser.add_argument("--accepted-only", action="store_true", help="Apply only recommendations marked as accepted.")
    parser.add_argument("--acceptance-workbook", help="Workbook containing a Recommendations Review sheet with Akceptacja?/Accept? decisions.")
    parser.add_argument("--dry-run", action="store_true", help="Calculate matching changes without saving an .xlsx file.")
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    config = load_config(Path(args.config))
    try:
        summary = apply_updates(
            workbook_path=Path(args.workbook),
            recommendations_path=Path(args.recommendations),
            output_path=Path(args.output) if args.output else None,
            config=config,
            cli_groups=args.groups,
            dry_run=args.dry_run,
            accepted_only=args.accepted_only,
            acceptance_workbook_path=Path(args.acceptance_workbook) if args.acceptance_workbook else None,
            import_output_path=Path(args.import_output) if args.import_output else None,
        )
    except WorkbookValidationError as exc:
        if args.diagnostics_output:
            target = Path(args.diagnostics_output)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(json.dumps(exc.diagnostic_report, ensure_ascii=False, default=str), encoding="utf-8")
        raise
    print(json.dumps(summary, ensure_ascii=False, indent=2, default=str))


if __name__ == "__main__":
    main()
