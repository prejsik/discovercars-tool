"""Isolated real-export bridge. Called only with a staged preview task."""

import json
import math
import sys
from datetime import date, datetime, timedelta
from pathlib import Path

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

import openpyxl
from tools.update_excel_rates import (
    apply_updates, get_duration_columns, load_config, parse_date_value,
)


class PreviewBlocked(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def guard(condition, code, message):
    if not condition:
        raise PreviewBlocked(code, message)


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")


def normalized(value):
    return value.isoformat() if isinstance(value, (date, datetime)) else value


def grid(path, config):
    """Read the export as tariff series, each with its pickup ranges and rate cells.

    A series is one row identity without its pickup dates; a booking end equal to the pickup end
    counts as "pickup end", because the engine moves it with the range.
    """
    workbook = openpyxl.load_workbook(path, read_only=True, data_only=False)
    try:
        guard(workbook.sheetnames == ["Sheet1"], "invalid_import", "Clean export must contain only Sheet1.")
        sheet = workbook["Sheet1"]
        columns = sorted(set(get_duration_columns(sheet, config).values()))
        guard(bool(columns), "invalid_import", "Export has no duration columns.")
        output = {}
        for row in sheet.iter_rows(min_row=5):
            pickup = parse_date_value(row[6].value)
            end = parse_date_value(row[7].value)
            guard(pickup is not None and end is not None and pickup <= end, "invalid_import", "Invalid exported pickup dates.")
            booking_end = "pickup end" if parse_date_value(row[5].value) == end else normalized(row[5].value)
            series = json.dumps([normalized(cell.value) for cell in row[:5]] + [booking_end], ensure_ascii=False)
            rates = []
            for column, band, low, high in columns:
                cell = row[column - 1]
                rate = cell.value
                guard(rate is None or (type(rate) in (int, float) and math.isfinite(rate) and rate >= 0),
                      "invalid_import", "Formula, nonnumeric or invalid exported rate encountered.")
                rates.append((low, high, band, rate, cell.coordinate))
            output.setdefault(series, []).append((pickup, end, row[0].value, row[3].value, rates))
        return output, sheet.max_row
    finally:
        workbook.close()


def positions(series_rows, boundaries):
    """Split ranges at the boundaries of both exports, so a merged range and its daily split compare day for day."""
    output = {}
    for series, rows in series_rows.items():
        cuts = boundaries[series]
        for pickup, end, group, zone, rates in rows:
            starts = [pickup, *(day for day in cuts if pickup < day <= end)]
            ends = [day - timedelta(days=1) for day in starts[1:]] + [end]
            for low_day, high_day in zip(starts, ends):
                for low, high, band, rate, coordinate in rates:
                    key = json.dumps([series, low_day.isoformat(), high_day.isoformat(), low, high], ensure_ascii=False)
                    guard(key not in output, "ambiguous_grid", "Overlapping tariff rows cannot be compared safely.")
                    output[key] = {"rate": rate, "cell": coordinate, "group": group, "zone": zone,
                                   "pickupDate": low_day.isoformat(), "pickupEndDate": high_day.isoformat(),
                                   "durationBand": band}
    return output


def aligned_rates(before_rows, after_rows):
    """Return both exports' rate cells keyed by the same pickup subranges."""
    boundaries = {}
    for series in before_rows.keys() | after_rows.keys():
        days = {day for rows in (before_rows.get(series, []), after_rows.get(series, []))
                for pickup, end, *_ in rows for day in (pickup, end + timedelta(days=1) if end < date.max else pickup)}
        boundaries[series] = sorted(days)
    return positions(before_rows, boundaries), positions(after_rows, boundaries)


def review_decisions(path, sheet_name):
    workbook = openpyxl.load_workbook(path, read_only=True, data_only=False)
    try:
        output = {}
        if sheet_name not in workbook.sheetnames:
            return output
        rows = workbook[sheet_name].iter_rows(values_only=True)
        headers = list(next(rows))
        for row in rows:
            record = dict(zip(headers, row))
            for coordinate in str(record.get("Komorki Excel") or "").split(", "):
                if coordinate:
                    output[coordinate] = {"status": record.get("Status"), "reason": record.get("Powod"),
                                          "controlNotes": record.get("Uwagi kontroli"),
                                          "observedTargetOutcome": record.get("Cel zmiany")}
        return output
    finally:
        workbook.close()


def export(task, label, directory):
    documents = task["current" if label == "before" else "proposed"]
    excel = dict(documents["excel"])
    excel.update({"baseline_manifest_file": task["artifacts"]["baselineManifest"],
                  "pricing_rules_file": str(directory / f"{label}-pricing.json"),
                  "location_registry_file": str(directory / "locations.json")})
    write_json(directory / f"{label}-pricing.json", documents["pricing"])
    write_json(directory / f"{label}-excel.json", excel)
    write_json(directory / f"{label}-recommendations.json", task[label])
    config = load_config(directory / f"{label}-excel.json")
    # Positions are compared per pickup range, so both sides keep the engine's ranges unmerged.
    # The preview publishes nothing; the daily run checks the import size.
    config.update({"compact_import_ranges": False, "max_import_bytes": None})
    report = directory / f"{label}-report.xlsx"
    imported = directory / f"{label}-import.xlsx"
    summary = apply_updates(Path(task["artifacts"]["baselineWorkbook"]), directory / f"{label}-recommendations.json",
                            report, config, None, False, import_output_path=imported)
    guard(all(item["status"] not in {"ERROR", "FAIL"} for item in summary["validation"]),
          "validation_failed", "Real export validation reported an error.")
    series_rows, rows = grid(imported, config)
    return {"changeCount": summary["change_count"], "changeStatistics": summary["change_statistics"],
            "activeRecommendationCount": sum(item.get("action") != "hold" for item in task[label]["decisions"]),
            "holdDecisionCount": sum(item.get("action") == "hold" for item in task[label]["decisions"]),
            "importRowCount": rows, "rateCellCount": sum(len(rates) for items in series_rows.values() for *_, rates in items),
            "skippedTargetCount": summary["skipped_target_count"],
            "validation": summary["validation"], "recommendationDateScope": summary["recommendation_date_scope"],
            "floorChangeCount": summary["mandatory_zone_floor_change_count"] + summary["mandatory_group_floor_change_count"],
            "cityCapConflictCount": summary["city_top1_airport_cap_conflict_count"]}, series_rows, review_decisions(report, config["recommendations_review_sheet"])


def run(task_path):
    task = json.loads(task_path.read_text(encoding="utf-8"))
    directory = task_path.parent
    write_json(directory / "locations.json", task["current"]["locations"])
    before, before_rows, before_reasons = export(task, "before", directory)
    after, after_rows, after_reasons = export(task, "after", directory)
    before_rates, after_rates = aligned_rates(before_rows, after_rows)
    changed = increased = decreased = added = removed = 0
    samples = []
    preserved = {"status": "baseline_preserved", "reason": "Silnik nie zmienil stawki w tej pozycji."}
    for key in sorted(before_rates.keys() | after_rates.keys()):
        left = before_rates.get(key)
        right = after_rates.get(key)
        if left is not None and right is not None and left["rate"] == right["rate"]:
            continue
        changed += 1
        if left is None:
            added += 1
        elif right is None:
            removed += 1
        elif left["rate"] is not None and right["rate"] is not None:
            increased += right["rate"] > left["rate"]
            decreased += right["rate"] < left["rate"]
        if len(samples) < 20:
            position = right or left
            samples.append({"position": {name: value for name, value in position.items() if name != "rate"},
                            "beforeCell": left["cell"] if left else None, "afterCell": right["cell"] if right else None,
                            "beforeRate": left["rate"] if left else None, "afterRate": right["rate"] if right else None,
                            "beforeDecision": before_reasons.get(left["cell"], preserved) if left else {"status": "absent"},
                            "afterDecision": after_reasons.get(right["cell"], preserved) if right else {"status": "absent"}})
    return {"before": before, "after": after, "impact": {"changedRateCells": changed,
            "increasedRateCells": increased, "decreasedRateCells": decreased, "addedRateCells": added,
            "removedRateCells": removed, "unchangedRateCells": len(before_rates.keys() & after_rates.keys()) - (changed - added - removed),
            "samples": samples, "samplesTruncated": changed > len(samples)},
            "limitations": ["Offline replay of recorded evidence, not a live ranking or revenue guarantee."]}


if __name__ == "__main__":
    try:
        result = run(Path(sys.argv[1]))
    except PreviewBlocked as error:
        result = {"error": {"code": error.code, "message": str(error)}}
    except Exception:
        result = {"error": {"code": "engine_failed", "message": "The real export engine rejected the evidence or configuration."}}
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))
