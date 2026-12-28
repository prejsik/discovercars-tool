"""Isolated real-export bridge. Called only with a staged preview task."""

from bisect import bisect_right
import json
import math
import os
import pickle
import signal
import sys
import threading
from datetime import date, datetime, timedelta
from pathlib import Path

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

import openpyxl
from openpyxl.utils import get_column_letter
import tools.update_excel_rates as uer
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


def _cell_value(value):
    return None if value == "" else value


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


def grid_from_ws(sheet, config):
    """Read tariff series directly from an in-memory Sheet1 without saving/re-parsing XLSX."""
    guard(sheet.title == "Sheet1", "invalid_import", "Clean export must contain only Sheet1.")
    columns = sorted(set(get_duration_columns(sheet, config).values()))
    guard(bool(columns), "invalid_import", "Export has no duration columns.")
    column_specs = [(column - 1, low, high, band, get_column_letter(column)) for column, band, low, high in columns]
    output = {}
    max_row = sheet.max_row
    for row_index, row in enumerate(sheet.iter_rows(min_row=5, values_only=True), start=5):
        pickup = parse_date_value(row[6])
        end = parse_date_value(row[7])
        guard(pickup is not None and end is not None and pickup <= end, "invalid_import", "Invalid exported pickup dates.")
        booking_end = "pickup end" if parse_date_value(row[5]) == end else normalized(_cell_value(row[5]))
        group = _cell_value(row[0])
        zone = _cell_value(row[3])
        series = (
            normalized(group),
            normalized(_cell_value(row[1])),
            normalized(_cell_value(row[2])),
            normalized(zone),
            normalized(_cell_value(row[4])),
            booking_end,
        )
        rates = []
        for col_index, low, high, band, col_letter in column_specs:
            rate = _cell_value(row[col_index])
            guard(rate is None or (type(rate) in (int, float) and math.isfinite(rate) and rate >= 0),
                  "invalid_import", "Formula, nonnumeric or invalid exported rate encountered.")
            rates.append((low, high, band, rate, f"{col_letter}{row_index}"))
        output.setdefault(series, []).append((pickup, end, group, zone, rates))
    return output, max_row


def positions(series_rows, boundaries):
    """Split ranges at the boundaries of both exports, so a merged range and its daily split compare day for day."""
    output = {}
    for series, rows in series_rows.items():
        cuts = boundaries[series]
        for pickup, end, group, zone, rates in rows:
            lo = bisect_right(cuts, pickup)
            hi = bisect_right(cuts, end)
            if lo == hi:
                day_ranges = ((pickup, end),)
            else:
                inner = cuts[lo:hi]
                starts = [pickup, *inner]
                ends = [day - timedelta(days=1) for day in inner] + [end]
                day_ranges = zip(starts, ends)
            for low_day, high_day in day_ranges:
                low_iso = low_day.isoformat()
                high_iso = high_day.isoformat()
                for low, high, band, rate, coordinate in rates:
                    key = json.dumps([series, low_iso, high_iso, low, high], ensure_ascii=False)
                    guard(key not in output, "ambiguous_grid", "Overlapping tariff rows cannot be compared safely.")
                    output[key] = {"rate": rate, "cell": coordinate, "group": group, "zone": zone,
                                   "pickupDate": low_iso, "pickupEndDate": high_iso,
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


def _fast_positions(series_rows, boundaries):
    output = {}
    for series, rows in series_rows.items():
        cuts = boundaries[series]
        for pickup, end, group, zone, rates in rows:
            lo = bisect_right(cuts, pickup)
            hi = bisect_right(cuts, end)
            if lo == hi:
                for low, high, band, rate, coordinate in rates:
                    key = (series, pickup, end, low, high)
                    guard(key not in output, "ambiguous_grid", "Overlapping tariff rows cannot be compared safely.")
                    output[key] = (rate, coordinate, group, zone, band)
            else:
                inner = cuts[lo:hi]
                starts = [pickup, *inner]
                ends = [day - timedelta(days=1) for day in inner] + [end]
                for low_day, high_day in zip(starts, ends):
                    for low, high, band, rate, coordinate in rates:
                        key = (series, low_day, high_day, low, high)
                        guard(key not in output, "ambiguous_grid", "Overlapping tariff rows cannot be compared safely.")
                        output[key] = (rate, coordinate, group, zone, band)
    return output


def _fast_aligned_diff(before_rows, after_rows, before_reasons, after_reasons):
    boundaries = {}
    for series in before_rows.keys() | after_rows.keys():
        days = {day for rows in (before_rows.get(series, []), after_rows.get(series, []))
                for pickup, end, *_ in rows for day in (pickup, end + timedelta(days=1) if end < date.max else pickup)}
        boundaries[series] = sorted(days)
    before_rates = _fast_positions(before_rows, boundaries)
    after_rates = _fast_positions(after_rows, boundaries)
    changed = increased = decreased = added = removed = unchanged = 0
    changed_items = []
    for key, left in before_rates.items():
        right = after_rates.get(key)
        if right is not None and left[0] == right[0]:
            unchanged += 1
            continue
        changed += 1
        if right is None:
            removed += 1
        elif left[0] is not None and right[0] is not None:
            increased += right[0] > left[0]
            decreased += right[0] < left[0]
        changed_items.append((key, left, right))
    for key, right in after_rates.items():
        if key not in before_rates:
            changed += 1
            added += 1
            changed_items.append((key, None, right))

    def sample_sort_key(entry):
        (series, low_day, high_day, low, high), _, _ = entry
        series_json = json.dumps(list(series), ensure_ascii=False)
        return json.dumps([series_json, low_day.isoformat(), high_day.isoformat(), low, high], ensure_ascii=False)

    changed_items.sort(key=sample_sort_key)
    preserved = {"status": "baseline_preserved", "reason": "Silnik nie zmienil stawki w tej pozycji."}
    samples = []
    for (_, low_day, high_day, _, _), left, right in changed_items[:20]:
        position = right or left
        samples.append({
            "position": {"cell": position[1], "group": position[2], "zone": position[3],
                         "pickupDate": low_day.isoformat(), "pickupEndDate": high_day.isoformat(),
                         "durationBand": position[4]},
            "beforeCell": left[1] if left else None,
            "afterCell": right[1] if right else None,
            "beforeRate": left[0] if left else None,
            "afterRate": right[0] if right else None,
            "beforeDecision": before_reasons.get(left[1], preserved) if left else {"status": "absent"},
            "afterDecision": after_reasons.get(right[1], preserved) if right else {"status": "absent"},
        })
    return {
        "changedRateCells": changed,
        "increasedRateCells": increased,
        "decreasedRateCells": decreased,
        "addedRateCells": added,
        "removedRateCells": removed,
        "unchangedRateCells": unchanged,
        "samples": samples,
        "samplesTruncated": changed > len(samples),
    }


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


def review_decisions_from_changes(changes, config):
    sheet_name = str(config.get("recommendations_review_sheet") or "").strip()
    if not sheet_name:
        return {}
    output = {}
    for grouped_changes in uer.group_changes_for_changed_positions(changes):
        change = grouped_changes[0]
        record = {
            "status": _cell_value(uer.get_review_status(grouped_changes)),
            "reason": _cell_value(uer.format_for_changed_positions(uer.get_recommendation_reason_pl(change))),
            "controlNotes": _cell_value(uer.build_review_notes(grouped_changes)),
            "observedTargetOutcome": _cell_value(uer.get_recommendation_outcome_pl(change)),
        }
        for item in grouped_changes:
            coordinate = item.get("cell") or ""
            if coordinate:
                output[coordinate] = record
    return output


def export(task, label, directory, preloaded_workbook=None):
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
    baseline_path = Path(task["artifacts"]["baselineWorkbook"])
    report = directory / f"{label}-report.xlsx"
    imported = directory / f"{label}-import.xlsx"

    captured = {}
    orig_load = uer.openpyxl.load_workbook
    orig_save = openpyxl.Workbook.save
    orig_wcp = uer.write_changed_positions_sheet
    orig_wrr = uer.write_recommendations_review_sheet
    orig_wv = uer.write_validation_sheet
    orig_val_rel = uer.validate_workbook_relationships
    orig_save_imp = uer.save_import_ready_workbook

    def reuse_baseline(path, *args, **kwargs):
        if Path(path) == baseline_path:
            return preloaded_workbook
        return orig_load(path, *args, **kwargs)

    def capture_changed_positions(_workbook, ws, _cfg, changes):
        captured["ws"] = ws
        captured["changes"] = changes

    if preloaded_workbook is not None:
        uer.openpyxl.load_workbook = reuse_baseline
    openpyxl.Workbook.save = lambda _self, *_a, **_kw: None
    uer.write_changed_positions_sheet = capture_changed_positions
    uer.write_recommendations_review_sheet = lambda *_a, **_kw: None
    uer.write_validation_sheet = lambda *_a, **_kw: None
    uer.validate_workbook_relationships = lambda *_a, **_kw: None
    uer.save_import_ready_workbook = lambda *_a, **_kw: None
    try:
        summary = apply_updates(baseline_path, directory / f"{label}-recommendations.json",
                                report, config, None, False, import_output_path=imported)
    finally:
        uer.openpyxl.load_workbook = orig_load
        openpyxl.Workbook.save = orig_save
        uer.write_changed_positions_sheet = orig_wcp
        uer.write_recommendations_review_sheet = orig_wrr
        uer.write_validation_sheet = orig_wv
        uer.validate_workbook_relationships = orig_val_rel
        uer.save_import_ready_workbook = orig_save_imp

    guard(all(item["status"] not in {"ERROR", "FAIL"} for item in summary["validation"]),
          "validation_failed", "Real export validation reported an error.")
    guard("ws" in captured, "invalid_import", "Clean export must contain only Sheet1.")
    series_rows, rows = grid_from_ws(captured["ws"], config)
    reasons = review_decisions_from_changes(captured["changes"], config)
    meta = {"changeCount": summary["change_count"], "changeStatistics": summary["change_statistics"],
            "activeRecommendationCount": sum(item.get("action") != "hold" for item in task[label]["decisions"]),
            "holdDecisionCount": sum(item.get("action") == "hold" for item in task[label]["decisions"]),
            "importRowCount": rows, "rateCellCount": sum(len(rates) for items in series_rows.values() for *_, rates in items),
            "skippedTargetCount": summary["skipped_target_count"],
            "validation": summary["validation"], "recommendationDateScope": summary["recommendation_date_scope"],
            "floorChangeCount": summary["mandatory_zone_floor_change_count"] + summary["mandatory_group_floor_change_count"],
            "cityCapConflictCount": summary["city_top1_airport_cap_conflict_count"]}
    return meta, series_rows, reasons


def _waitpid_no_eintr(pid):
    while True:
        try:
            return os.waitpid(pid, 0)
        except InterruptedError:
            continue


def _run_both_exports(task, directory):
    use_fork = (
        hasattr(os, "fork")
        and threading.active_count() == 1
        and os.environ.get("IMPACT_PREVIEW_SEQUENTIAL") != "1"
    )
    if not use_fork:
        return export(task, "before", directory), export(task, "after", directory)

    baseline_path = Path(task["artifacts"]["baselineWorkbook"])
    workbook = openpyxl.load_workbook(baseline_path)
    result_path = directory / "before-export.pkl"
    sys.stdout.flush()
    sys.stderr.flush()
    try:
        pid = os.fork()
    except OSError:
        return export(task, "before", directory, preloaded_workbook=workbook), export(task, "after", directory)

    if pid == 0:
        exit_code = 0
        try:
            payload = ("ok", export(task, "before", directory, preloaded_workbook=workbook))
        except PreviewBlocked as error:
            payload = ("blocked", (error.code, str(error)))
        except Exception as error:
            payload = ("error", repr(error))
        try:
            result_path.write_bytes(pickle.dumps(payload, protocol=pickle.HIGHEST_PROTOCOL))
        except Exception:
            exit_code = 1
        os._exit(exit_code)

    child_reaped = False
    try:
        after_result = export(task, "after", directory, preloaded_workbook=workbook)
    except BaseException:
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        _waitpid_no_eintr(pid)
        child_reaped = True
        try:
            result_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    finally:
        if not child_reaped:
            _, status = _waitpid_no_eintr(pid)

    try:
        raw_payload = result_path.read_bytes() if result_path.exists() else None
    finally:
        result_path.unlink(missing_ok=True)

    if not os.WIFEXITED(status) or os.WEXITSTATUS(status) != 0 or raw_payload is None:
        raise RuntimeError("Isolated before export worker terminated unexpectedly.")

    tag, payload = pickle.loads(raw_payload)
    if tag == "blocked":
        raise PreviewBlocked(payload[0], payload[1])
    if tag == "error":
        raise RuntimeError(payload)
    return payload, after_result


def run(task_path):
    task = json.loads(task_path.read_text(encoding="utf-8"))
    directory = task_path.parent
    write_json(directory / "locations.json", task["current"]["locations"])
    (before, before_rows, before_reasons), (after, after_rows, after_reasons) = _run_both_exports(task, directory)
    impact = _fast_aligned_diff(before_rows, after_rows, before_reasons, after_reasons)
    return {"before": before, "after": after, "impact": impact,
            "limitations": ["Offline replay of recorded evidence, not a live ranking or revenue guarantee."]}


if __name__ == "__main__":
    try:
        result = run(Path(sys.argv[1]))
    except PreviewBlocked as error:
        result = {"error": {"code": error.code, "message": str(error)}}
    except Exception:
        result = {"error": {"code": "engine_failed", "message": "The real export engine rejected the evidence or configuration."}}
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))
