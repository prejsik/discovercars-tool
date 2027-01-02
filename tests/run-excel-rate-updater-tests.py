import gc
import json
import re
import subprocess
import sys
import tempfile
import zipfile
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from datetime import date, datetime, timedelta
from pathlib import Path

import openpyxl
from openpyxl.comments import Comment
from openpyxl.styles import PatternFill

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tests"))

from tools.update_excel_rates import (  # noqa: E402
    add_calendar_months,
    apply_updates,
    build_change_statistics,
    build_targets,
    calculate_target_base_rate,
    get_duration_columns,
    get_delta_fill,
    expand_pickup_date_rows,
    get_minimum_rate,
    get_mandatory_correction_floor,
    get_floor_legend_text,
    highlight_excluded_group_rates,
    load_baseline_confirmation,
    load_config,
    parse_date_value,
    seed_missing_zones,
    target_matches_recommendation_types,
)
from excel_test_fixtures import FIXTURE_REGISTRY_PATH, load_fixture_config, merge_fixture_config  # noqa: E402
from tools import update_excel_rates as engine  # noqa: E402


def assert_equal(actual, expected, message):
    if actual != expected:
        raise AssertionError(f"{message}: expected {expected!r}, got {actual!r}")


def assert_not_equal(actual, expected, message):
    if actual == expected:
        raise AssertionError(f"{message}: expected value different than {expected!r}")


def rgb(cell):
    return str(cell.fill.fgColor.rgb)[-6:]


def header_rows_snapshot(ws, rows=4):
    return {
        "row_heights": [ws.row_dimensions[row].height for row in range(1, rows + 1)],
        "merged_ranges": sorted(str(item) for item in ws.merged_cells.ranges),
        "cells": [
            [
                (
                    ws.cell(row, col).value,
                    str(ws.cell(row, col)._style),
                    ws.cell(row, col).number_format,
                )
                for col in range(1, ws.max_column + 1)
            ]
            for row in range(1, rows + 1)
        ],
    }


def build_workbook(path):
    workbook = openpyxl.Workbook()
    ws = workbook.active
    ws.title = "Sheet1"
    ws.append(["Rental rates for packages: INCLUSIVE FP"])
    ws.append(["Min days", None, None, None, "Date format:", None, None, None, 1, 2, 3, 5, 8, 21])
    ws.append(["Max days", None, None, None, "dd-MM-yy", None, None, None, 1, 2, 4, 7, 20, 35])
    ws.append([
        "Group",
        "Description",
        "Rate code",
        "Zone",
        "Booking start date",
        "Booking end date",
        "Pickup start date",
        "Pickup end date",
        "Per day",
        "Per day",
        "Per day",
        "Per day",
        "Per day",
        "Per day",
    ])
    rows = [
        ["CDMV", None, None, "WA1", "09-07-26", "10-07-26", "10-07-26", "11-07-26", 160, 70, 80, 90, 100, 120],
        ["CGAV", None, None, "WA1", "09-07-26", "10-07-26", "10-07-26", "11-07-26", 160, 70, 80, 90, 100, 120],
        ["CWAV", None, None, "WA1", "09-07-26", "10-07-26", "10-07-26", "11-07-26", 160, 70, 80, 90, 100, 120],
        ["EDMV", None, None, "WA1", "09-07-26", "10-07-26", "10-07-26", "11-07-26", 160, 70, 80, 90, 100, 120],
        ["FVMD", None, None, "WA1", "09-07-26", "10-07-26", "10-07-26", "11-07-26", 160, 70, 80, 90, 100, 120],
        ["SWAV", None, None, "WA1", "09-07-26", "10-07-26", "10-07-26", "11-07-26", 160, 70, 80, 90, 100, 120],
        ["CDMV", None, None, "WA1", "09-07-26", "10-07-26", "11-07-26", "12-07-26", 160, 90, 80, 90, 100, 120],
        ["EDMV", None, None, "WA1", "09-07-26", "10-07-26", "11-07-26", "12-07-26", 160, 90, 80, 90, 100, 120],
        ["CDMV", None, None, "WA1", "09-07-26", "10-07-26", "25-07-26", "26-07-26", 160, 90, 80, 90, 130, 120],
        ["EDMV", None, None, "WA1", "09-07-26", "10-07-26", "25-07-26", "26-07-26", 160, 90, 80, 90, 130, 120],
    ]
    for row in rows:
        ws.append(row)
    ws["A4"].fill = PatternFill(fill_type="solid", fgColor="1F4E78")
    ws.freeze_panes = "I5"
    workbook.save(path)


def build_minimal_workbook(path, rows):
    workbook = openpyxl.Workbook()
    ws = workbook.active
    ws.title = "Sheet1"
    ws.append(["Rental rates for packages: INCLUSIVE FP"])
    ws.append(["Min days", None, None, None, "Date format:", None, None, None, 1, 2, 3, 5, 8, 21])
    ws.append(["Max days", None, None, None, "dd-MM-yy", None, None, None, 1, 2, 4, 7, 20, 35])
    ws.append([
        "Group",
        "Description",
        "Rate code",
        "Zone",
        "Booking start date",
        "Booking end date",
        "Pickup start date",
        "Pickup end date",
        "Per day",
        "Per day",
        "Per day",
        "Per day",
        "Per day",
        "Per day",
    ])
    for row in rows:
        ws.append(row)
    ws.freeze_panes = "I5"
    workbook.save(path)


def expected_production_floor_rates(group, zone, pickup_date, rates, config):
    """`config` comes from production_policy(): its "_expected_floors" keeps each answer, asked for several times per row."""
    key = group, zone, pickup_date
    if key not in config["_expected_floors"]:
        config["_expected_floors"][key] = [
            get_mandatory_correction_floor(zone, group, low, high, config, pickup_date)[0] or 0
            for low, high in ((1, 1), (2, 2), (3, 4), (5, 7), (8, 20), (21, 35))]
    return tuple(map(max, rates, config["_expected_floors"][key]))


def expected_approved_floor_rates(group, zone, pickup_date, rates):
    expected = tuple(rates)
    protected = (date(2026, 10, 31) <= pickup_date <= date(2026, 11, 1)
                 or date(2026, 12, 15) <= pickup_date <= date(2027, 1, 10))
    if zone == "SZLO" and not protected:
        expected = tuple(max(rate, minimum) for rate, minimum in
                         zip(expected, (300, 150, 130, 110, 90, 90)))
    if group == "PDAH" and not protected:
        expected = (*expected[:5], max(expected[5], 170))
    if date(2026, 10, 30) <= pickup_date <= date(2026, 11, 1):
        expected = tuple(max(rate, 110) for rate in expected)
    if group == "FVMD" and date(2026, 12, 15) <= pickup_date <= date(2027, 1, 5):
        expected = tuple(max(rate, minimum) for rate, minimum in
                         zip(expected, (1000, 700, 600, 500, 500, 400)))
    return expected


def test_preserved_source_ranges():
    with tempfile.TemporaryDirectory() as directory:
        directory = Path(directory)
        source = directory / "source.xlsx"
        recommendations = directory / "recommendations.json"
        pricing = directory / "pricing.json"
        pricing.write_text(json.dumps({"pricing": {}}), encoding="utf-8")
        config = merge_fixture_config({
            "baseline_manifest_file": "", "pricing_rules_file": str(pricing),
            "location_zones": {"Fixture Airport": ["WALO"]},
            "apply_groups": ["CDMV"], "excluded_groups": ["CFAV", "FVMD"],
            "city_top1_airport_cap": {"enabled": False},
            "group_price_parity": {"enabled": False},
            "minimum_rates": {"global_min_pln_day": 0, "bands": []},
            "normalize_pickup_end_to_start": False,
            "pickup_date_expansion": {"enabled": True, "mode": "source_ranges"},
        })
        rows = [
            ["CDMV", None, None, "WALO", "01-01-26", "21-12-27", "01-10-26", "21-12-27", *([150] * 6)],
            ["CFAV", None, None, "WALO", "01-01-26", "21-12-27", "01-10-26", "21-12-27", *([250] * 6)],
            ["CDMV", None, None, "WALO", "01-01-26", "01-02-28", "01-01-28", "01-02-28", *([260] * 6)],
        ]
        build_minimal_workbook(source, rows)
        original_bytes = source.read_bytes()

        def run(dates, name, action="decrease", suggested_rate=100):
            recommendations.write_text(json.dumps({"recommendations": [{
                "action": action, "recommendation_type": "top1_undercut",
                "location": "Fixture Airport", "start_date": value, "rental_days": 2,
                "suggested_rate_pln_day": suggested_rate, "benchmark_rate_pln_day": suggested_rate + 1,
                "data_quality_status": "ok",
            } for value in dates]}), encoding="utf-8")
            report, import_file = directory / f"{name}-report.xlsx", directory / f"{name}-import.xlsx"
            summary = apply_updates(source, recommendations, report, config, None, False, import_output_path=import_file)
            snapshots = []
            for file in (report, import_file):
                book = openpyxl.load_workbook(file)
                ws = book["Sheet1"]
                snapshots.append(list(ws.iter_rows(min_row=5, values_only=True)))
                assert_equal(ws.freeze_panes, None, "source-range exports do not freeze panes")
                assert all(row["status"] != "FAIL" for row in summary["validation"]), summary["validation"]
                book.close()
            assert_equal(snapshots[0], snapshots[1], "both Excel outputs preserve the same complete tariff")
            assert_equal(source.read_bytes(), original_bytes, "source workbook is never overwritten")
            return summary, snapshots[0]

        summary, output = run(["2026-10-19", "2026-10-21"], "near-dates")
        for group, rate in (("CDMV", 150), ("CFAV", 250)):
            for day in (date(2026, 10, 1), date(2026, 10, 18), date(2026, 10, 19),
                        date(2026, 10, 20), date(2026, 10, 21), date(2027, 12, 21)):
                matching = [row for row in output if row[0] == group
                            and parse_date_value(row[6]) <= day <= parse_date_value(row[7])]
                assert_equal(len(matching), 1, f"source interval coverage for {group}/{day}")
                expected = 100 if group == "CDMV" and day.isoformat() in {"2026-10-19", "2026-10-21"} else rate
                assert_equal(matching[0][9], expected, f"only scraped start dates change {group}/{day}")
                assert_equal(tuple(matching[0][10:14]), (rate,) * 4, "other duration rates are preserved")
        assert_equal(max(parse_date_value(row[7]) for row in output), date(2028, 2, 1), "no hard-coded future horizon")
        assert not any(parse_date_value(row[6]) <= date(2027, 12, 25) <= parse_date_value(row[7]) for row in output)
        assert len(output) < 20, "future ranges must not become hundreds of daily rows"
        assert_equal(summary["recommendation_date_scope"]["date_count"], 2, "actual scrape dates govern market changes")

        empty_summary, empty_output = run([], "empty")
        assert_equal([tuple(row) for row in empty_output], [tuple(row) for row in rows], "empty scrape preserves every source interval")
        assert_equal(empty_summary["change_count"], 0, "no market changes without scraped dates")
        _, sparse_output = run(["2026-10-19", "2027-12-20"], "sparse")
        assert len(sparse_output) < 20, "sparse evidence does not expand the unobserved year"
        # A past booking start moves to the export day (cutoff), a future one and an unconfigured column stay.
        expansion = dict(config["pickup_date_expansion"])
        config["pickup_date_expansion"] = {**expansion, "start_date": "2026-10-18", "drop_rows_before_start_date": True}
        _, booking_output = run([], "booking-unset")
        assert_equal({row[4] for row in booking_output}, {row[4] for row in rows}, "booking start needs its configured column")
        config["columns"] = {**config["columns"], "booking_start_date": 5}
        future_booking = rows[0][4]
        rows[0][4] = "01-12-26"
        build_minimal_workbook(source, rows)
        original_bytes = source.read_bytes()
        _, booking_output = run([], "booking-start")
        assert_equal({row[4] for row in booking_output}, {"18-10-26", "01-12-26"}, "only past booking starts move to the export day")
        rows[0][4] = future_booking
        del config["columns"]["booking_start_date"]
        config["pickup_date_expansion"] = expansion
        build_minimal_workbook(source, rows)
        original_bytes = source.read_bytes()

        gap_summary, gap_output = run(["2027-12-25"], "gap")
        assert_equal(gap_summary["change_count"], 0, "market evidence cannot invent a missing source interval")
        assert_equal([tuple(row) for row in gap_output], [tuple(row) for row in rows], "source gaps remain unchanged")

        pricing.write_text(json.dumps({"pricing": {"mandatoryGroupFloorsPlnDay": {"FVMD": [{
            "minDays": 2, "maxDays": 2, "minimumRatePlnDay": 700,
            "start_date": "2026-12-15", "end_date": "2027-01-05", "override_protected_dates": True,
        }]}}}), encoding="utf-8")
        config["protected_rate_periods"] = [{"start_date": "2026-12-15", "end_date": "2027-01-10"}]
        rows[:] = [["FVMD", None, None, "WALO", "01-01-26", "01-02-27", "01-12-26", "01-02-27", *([150] * 6)]]
        build_minimal_workbook(source, rows)
        original_bytes = source.read_bytes()
        holiday_summary, holiday_output = run([], "holiday")
        for day, expected in ((date(2026, 12, 14), 150), (date(2026, 12, 15), 700),
                              (date(2027, 1, 5), 700), (date(2027, 1, 6), 150), (date(2027, 2, 1), 150)):
            matching = [row for row in holiday_output if parse_date_value(row[6]) <= day <= parse_date_value(row[7])]
            assert_equal(len(matching), 1, f"holiday boundary coverage for {day}")
            assert_equal(matching[0][9], expected, f"dated floor cannot spill over to {day}")
        assert_equal(holiday_summary["mandatory_group_floor_date_scope"], {
            "start_date": "2026-12-15", "end_date": "2027-01-05", "date_count": 22,
        }, "floor audit includes the entire corrected interval")
        assert len(holiday_output) < 10, "holiday rules split only their boundaries"

        def run_all_classes(name: str, *bands: dict) -> tuple:
            pricing.write_text(json.dumps({"pricing": {"mandatoryGroupFloorsPlnDay": {"*": list(bands)}}}), encoding="utf-8")
            return (*run([], name), get_floor_legend_text(config))

        # The rules panel saves a floor for every class ("*") without dates; the workbook must still be created.
        undated = {"minDays": 1, "maxDays": 35, "minimumRatePlnDay": 210}
        _, all_classes_output, legend = run_all_classes("all-classes", undated)
        for day, expected in ((date(2026, 12, 14), 210), (date(2026, 12, 20), 150), (date(2027, 2, 1), 210)):
            matching = [row for row in all_classes_output if parse_date_value(row[6]) <= day <= parse_date_value(row[7])]
            assert_equal([row[9] for row in matching], [expected], f"undated floor for every class on {day}")
        assert "bezterminowo, najem 1-35 dni: 210 PLN/dobe. Takze klasy wykluczone; chronione daty bez zmian" in legend, legend
        dated = {**undated, "start_date": "2026-12-15", "end_date": "2027-01-05", "override_protected_dates": True}
        legend = run_all_classes("all-classes-dated", dated)[2]
        assert ("2026-12-15-2027-01-05 (daty wlacznie), najem 1-35 dni: 210 PLN/dobe. "
                "Takze klasy wykluczone i chronione daty; podnosimy tylko nizsze stawki.") in legend, legend
        legend = run_all_classes("all-classes-mixed", {**dated, "maxDays": 7}, {**undated, "minDays": 8})[2]
        assert "najem 1-7 dni: 210 PLN/dobe (takze chronione daty), bezterminowo, najem 8-35 dni" in legend, legend
        assert "pozostale chronione daty bez zmian" in legend, legend

        pricing.write_text(json.dumps({"pricing": {}}), encoding="utf-8")
        config["protected_rate_periods"] = [{"start_date": "2026-10-31", "end_date": "2026-11-01"}]
        rows[:] = [["CDMV", None, None, "WALO", "01-01-26", "03-11-26", "25-10-26", "03-11-26", *([150] * 6)]]
        build_minimal_workbook(source, rows)
        original_bytes = source.read_bytes()
        _, protected_output = run(["2026-10-30", "2026-10-31", "2026-11-02"], "protected")
        for day, expected in ((date(2026, 10, 30), 100), (date(2026, 10, 31), 150),
                              (date(2026, 11, 1), 150), (date(2026, 11, 2), 100)):
            matching = [row for row in protected_output if parse_date_value(row[6]) <= day <= parse_date_value(row[7])]
            assert_equal(len(matching), 1, f"protected market coverage for {day}")
            assert_equal(matching[0][9], expected, f"market changes respect protected interval at {day}")

        config["protected_rate_periods"] = [
            {"start_date": "2026-10-31", "end_date": "2026-11-01"},
            {"start_date": "2026-12-15", "end_date": "2027-01-10"},
        ]
        rows[:] = [["CDMV", None, None, "WALO", "01-01-26", "15-01-27", "25-10-26", "15-01-27", *([150] * 6)]]
        build_minimal_workbook(source, rows)
        original_bytes = source.read_bytes()
        protected_dates = ["2026-10-31", "2026-11-01", "2026-12-15", "2027-01-10"]
        regular_dates = ["2026-11-02", "2027-01-11"]
        for action, suggested_rate in (("decrease", 100), ("increase", 200)):
            protected_summary, protected_output = run(protected_dates, f"all-protected-{action}", action, suggested_rate)
            assert_equal(protected_summary["change_count"], 0, "protected-only recommendations may produce zero changes")
            assert_equal(protected_summary["skipped_target_count"], len(protected_dates), "every protected target is reported")
            for row in protected_output:
                assert_equal(tuple(row[8:14]), (150,) * 6, "all protected rates survive attempted market changes")
            for value in protected_dates:
                day = date.fromisoformat(value)
                assert_equal(sum(parse_date_value(row[6]) <= day <= parse_date_value(row[7])
                                 for row in protected_output), 1, f"protected-only export retains {day}")
            mixed_summary, mixed_output = run(protected_dates + regular_dates, f"mixed-protected-{action}", action, suggested_rate)
            assert mixed_summary["change_count"] > 0, "protected targets cannot prevent valid changes on other dates"
            assert_equal(mixed_summary["skipped_target_count"], len(protected_dates), "mixed export skips only protected targets")
            for value in protected_dates + regular_dates:
                day = date.fromisoformat(value)
                matching = [row for row in mixed_output if parse_date_value(row[6]) <= day <= parse_date_value(row[7])]
                assert_equal(len(matching), 1, f"mixed export retains each requested date: {day}")
                expected = suggested_rate if value in regular_dates else 150
                assert_equal(matching[0][9], expected, f"date protection precedes market {action}: {day}")
                assert_equal(tuple(matching[0][8:9] + matching[0][10:14]), (150,) * 5, "other duration bands remain unchanged")

        pricing.write_text(json.dumps({"pricing": {"mandatoryZoneFloorsPlnDay": {"SZLO": [
            {"minDays": low, "maxDays": high, "minimumRatePlnDay": rate}
            for low, high, rate in ((1, 1, 300), (2, 2, 150), (3, 4, 130), (5, 7, 110), (8, 20, 90), (21, 35, 90))
        ]}}}), encoding="utf-8")
        config.update(protected_rate_periods=[], apply_groups=["CDMV", "CGAV"])
        rows[:] = [[group, None, None, "SZLO", "01-01-26", end, "21-03-27", end, *([10] * 6)]
                   for group, end in (("CDMV", "21-12-27"), ("CGAV", "21-11-27"))]
        build_minimal_workbook(source, rows)
        original_bytes = source.read_bytes()
        run([], "different-ends")
        book = openpyxl.load_workbook(directory / "different-ends-report.xlsx")
        changed = [row for row in book["Changed Positions"].iter_rows(values_only=True) if row[3] == "SZLO"]
        assert_equal(len(changed), 12, "audit must not merge different pickup range ends across classes")
        expected_ends = {"CDMV": date(2027, 12, 21), "CGAV": date(2027, 11, 21)}
        for row in changed:
            assert_equal(parse_date_value(row[7]), expected_ends[row[0]], "Changed Positions preserves each class period")
        review = list(book["Recommendations Review"].values)
        end_column = review[0].index("Koniec okresu odbioru")
        for row in review[1:]:
            assert_equal(parse_date_value(row[end_column]), expected_ends[row[5]], "review exposes the actual range end")
        book.close()
    print("Source range preservation, scoped market changes and holiday boundaries passed.")


def assert_declared_range(path, worksheet, message):
    """Readers that trust the range declared in the file skip every row outside it, so it must cover them all."""
    declared = openpyxl.load_workbook(path, read_only=True)
    assert_equal(declared["Sheet1"].calculate_dimension(), worksheet.calculate_dimension(), message)
    declared.close()


def daily_tariff(workbook):
    """Expand every Sheet1 range to single pickup days, so merged and unmerged files compare equal."""
    days = Counter()
    for values in workbook["Sheet1"].iter_rows(min_row=5, max_col=14, values_only=True):
        start, end = parse_date_value(values[6]), parse_date_value(values[7])
        booking_end = "pickup end" if parse_date_value(values[5]) == end else values[5]
        day = start
        while day <= end:
            days[(*values[:5], booking_end, day, *values[8:14])] += 1
            day += timedelta(days=1)
    return days


def test_import_merges_adjacent_identical_days():
    """Only the import merges adjacent days with equal rates; the review workbook keeps daily rows."""
    with tempfile.TemporaryDirectory() as temporary:
        directory = Path(temporary)
        source, recommendations, pricing = (directory / name for name in ("source.xlsx", "recommendations.json", "pricing.json"))
        report, import_file = (directory / name for name in ("report.xlsx", "import.xlsx"))
        pricing.write_text(json.dumps({"pricing": {}}), encoding="utf-8")
        config = merge_fixture_config({
            "baseline_manifest_file": "", "pricing_rules_file": str(pricing),
            "location_zones": {"Market": ["WALO"]}, "fixed_import_zones": ["BBDO"],
            "apply_groups": ["CDMV"], "excluded_groups": [], "protected_rate_periods": [],
            "city_top1_airport_cap": {"enabled": False}, "group_price_parity": {"enabled": False},
            "pickup_date_expansion": {"enabled": True, "mode": "source_ranges", "start_date": "2026-11-24",
                                      "drop_rows_before_start_date": True},
            "compact_import_ranges": True,
        })

        def day(group, zone, pickup, rate, booking_end=None):
            return [group, None, None, zone, "01-01-26", booking_end or pickup, pickup, pickup, *([rate] * 6)]
        build_minimal_workbook(source, [
            day("CDMV", "WALO", "27-11-26", 150), day("CDMV", "WALO", "25-11-26", 150),  # unsorted days
            day("CDMV", "WALO", "26-11-26", 150), day("CDMV", "WALO", "28-11-26", 160),  # new rate splits
            day("CDMV", "WALO", "29-11-26", 160), day("CDMV", "WALO", "01-12-26", 160),  # gap on 30.11 splits
            day("CDMV", "BBDO", "25-11-26", 150), day("CDMV", "BBDO", "26-11-26", 150),  # other zone merges apart
            # The updater aligns booking end to pickup end before the merge.
            day("CDMV", "BBDO", "27-11-26", 150, "31-12-27"), day("CDMV", "BBDO", "28-11-26", 150, "31-12-27"),
            day("CDMV", "WALO", "24-11-26", 150),  # recommendation changes this day, so it stays separate
        ])
        recommendations.write_text(json.dumps({"recommendations": [{
            "action": "decrease", "recommendation_type": "top1_undercut", "location": "Market",
            "start_date": "2026-11-24", "rental_days": 2, "suggested_rate_pln_day": 100,
            "benchmark_rate_pln_day": 101, "data_quality_status": "ok",
        }]}), encoding="utf-8")
        summary = apply_updates(source, recommendations, report, config, None, False, import_output_path=import_file)
        assert all(item["status"] != "FAIL" for item in summary["validation"])
        workbook = openpyxl.load_workbook(import_file, read_only=True)
        rows = sorted(row[3:9] for row in workbook["Sheet1"].iter_rows(min_row=5, max_col=9, values_only=True))
        workbook.close()
        assert_equal(rows, sorted([
            ("BBDO", "01-01-26", "28-11-26", "25-11-26", "28-11-26", 150),
            ("WALO", "01-01-26", "24-11-26", "24-11-26", "24-11-26", 150),
            ("WALO", "01-01-26", "27-11-26", "25-11-26", "27-11-26", 150),
            ("WALO", "01-01-26", "29-11-26", "28-11-26", "29-11-26", 160),
            ("WALO", "01-01-26", "01-12-26", "01-12-26", "01-12-26", 160),
        ]), "only adjacent days with equal rates and booking rule merge; booking end follows the merged pickup end")
        assert_equal(summary["import_compaction"], {"source_row_count": 11, "output_row_count": 5}, "merge summary")
        assert_equal(summary["import_row_count"], 4 + 5, "summary counts the merged import")
        imported, reviewed = openpyxl.load_workbook(import_file), openpyxl.load_workbook(report)
        assert_declared_range(import_file, imported["Sheet1"], "import file declares all its rows")
        assert_declared_range(report, reviewed["Sheet1"], "review file declares all its rows")
        assert_equal(daily_tariff(imported), daily_tariff(reviewed), "every day keeps its rates")
        assert_equal(reviewed["Sheet1"].max_row, 4 + 11, "review workbook keeps daily rows")
        summary = apply_updates(source, recommendations, report, {**config, "compact_import_ranges": False}, None, False,
                                import_output_path=import_file)
        assert_equal((summary["import_compaction"], summary["import_row_count"]), (None, 4 + 11), "merge is opt-in")
    print("Import merges adjacent identical days.")


def test_import_cutoff_and_fixed_zones():
    """Exercise both export files with past, active and fixed pickup ranges."""
    with tempfile.TemporaryDirectory() as temporary:
        directory = Path(temporary)
        source, recommendations, pricing = (directory / name for name in ("source.xlsx", "recommendations.json", "pricing.json"))
        report, import_file = (directory / name for name in ("report.xlsx", "import.xlsx"))
        pricing.write_text(json.dumps({"pricing": {"mandatoryGroupFloorsPlnDay": {
            "CDMV": [{"minDays": 2, "maxDays": 2, "minimumRatePlnDay": 80}]
        }}}), encoding="utf-8")
        config = merge_fixture_config({
            "baseline_manifest_file": "", "pricing_rules_file": str(pricing),
            "location_zones": {"Market": ["WALO", "BBDO"]}, "fixed_import_zones": ["BBDO"],
            "apply_groups": ["CDMV"], "excluded_groups": [],
            "city_top1_airport_cap": {"enabled": False}, "group_price_parity": {"enabled": False},
            "protected_rate_periods": [{"start_date": "2026-12-15", "end_date": "2027-01-02"}],
            "pickup_date_expansion": {"enabled": True, "mode": "source_ranges", "start_date": "2026-11-24",
                                      "drop_rows_before_start_date": True},
            "max_import_bytes": 1_000_000,
        })
        fixed = ("CDMV", None, None, "BBDO", "01-01-26", "31-12-27", "01-11-26", "31-12-27", *([47] * 6))
        build_minimal_workbook(source, [
            ["CDMV", None, None, "WALO", "01-01-26", "23-11-26", "22-11-26", "23-11-26", *([200] * 6)],
            ["CDMV", None, None, "WALO", "01-01-26", "30-11-26", "24-11-26", "30-11-26", *([150] * 6)],
            fixed,
        ])
        recommendations.write_text(json.dumps({"recommendations": [{
            "action": "decrease", "recommendation_type": "top1_undercut", "location": "Market",
            "start_date": "2026-11-26", "rental_days": 2, "suggested_rate_pln_day": 100,
            "benchmark_rate_pln_day": 101, "data_quality_status": "ok",
        }]}), encoding="utf-8")
        summary = apply_updates(source, recommendations, report, config, None, False, import_output_path=import_file)
        for output in (report, import_file):
            workbook = openpyxl.load_workbook(output, read_only=True)
            rows = list(workbook["Sheet1"].iter_rows(min_row=5, values_only=True))
            workbook.close()
            assert_equal([row for row in rows if row[3] == "BBDO"],
                         [(*fixed[:6], "24-11-26", *fixed[7:])], "fixed prices and a single live range")
            assert all(parse_date_value(row[6]) >= date(2026, 11, 24) for row in rows)
            assert_equal([row[9] for row in rows if row[3:4] == ("WALO",) and row[6] == "26-11-26"],
                         [100], "market recommendation still reaches the original zone")
        assert all(item["status"] != "FAIL" for item in summary["validation"])
        previous_bytes = import_file.read_bytes()
        try:
            apply_updates(source, recommendations, report, {**config, "max_import_bytes": 100}, None, False,
                          import_output_path=import_file)
        except ValueError as error:
            assert "100 bytes" in str(error)
        else:
            raise AssertionError("Oversized workbook must fail export")
        assert_equal(import_file.read_bytes(), previous_bytes, "previous import stays intact")


REAL_WORKBOOK = ROOT / "input" / "mm-cars-rental-rates-inclusive-fp.xlsx"
FROZEN_GROUPS = {"CFAV", "PDAH", "PDAV", "FVMD", "SWAV"}


def test_baseline_rate_sources():
    """A class with a configured source starts from that class's rates; protected dates and fixed zones keep their own."""
    config = merge_fixture_config({
        "baseline_rate_sources": {"CFAV": "CDMV"}, "fixed_import_zones": ["BBDO"],
        "protected_rate_periods": [{"start_date": "2026-12-15", "end_date": "2027-01-01"}],
    })
    days = ("01-01-27", "02-01-27")
    rows = [[group, None, None, zone, "01-01-26", day, day, day, *([rate] * 6)]
            for zone in ("WALO", "BBDO") for day in days for group, rate in (("CDMV", 100), ("CFAV", 250), ("SFAV", 250))]
    rows.append(["CFAV", None, None, "WALO", "01-01-26", "03-01-27", "03-01-27", "03-01-27", *([250] * 6)])
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "source.xlsx"
        build_minimal_workbook(path, rows)
        ws = openpyxl.load_workbook(path)["Sheet1"]
        summary = engine.mirror_baseline_group_rates(ws, config, engine.get_duration_columns(ws, config))
        rates = {(row[0], row[3], row[6]): set(row[8:14]) for row in ws.iter_rows(min_row=5, max_col=14, values_only=True)}
        assert_equal(rates["CFAV", "WALO", "02-01-27"], {100}, "all duration columns follow the source class")
        assert_equal(rates["CFAV", "WALO", "01-01-27"], {250}, "protected dates keep the baseline")
        assert_equal(rates["CFAV", "BBDO", "02-01-27"], {250}, "fixed zones keep the baseline")
        assert_equal(rates["SFAV", "WALO", "02-01-27"], {250}, "other classes are untouched")
        assert_equal(rates["CFAV", "WALO", "03-01-27"], {250}, "a row without a source keeps its rate")
        assert_equal((summary["mirrored_cell_count"], summary["unmatched_rows"]), (6, ["CFAV/WALO/2027-01-03"]),
                     "copied cells and rows without a source are reported")
        unchanged = engine.mirror_baseline_group_rates(ws, merge_fixture_config({}), engine.get_duration_columns(ws, config))
        assert_equal(unchanged["mirrored_cell_count"], 0, "no configured source, no change")


def production_policy():
    """The production config and the same config with every approved floor resolved for the expected rates."""
    config = load_config(ROOT / "excel-rate-update.config.example.json")
    return config, {**config,
        "_priority_top1_rules": engine.get_pricing_rules(config).get("priorityTop1Rules", []),
        "_pricing_policy": engine.get_pricing_policy(config),
        "_mandatory_zone_floors": engine.get_mandatory_zone_floors(config),
        "_mandatory_group_floors": engine.get_mandatory_group_floors(config),
        "_mandatory_scoped_floors": engine.get_mandatory_scoped_floors(config),
        "_location_type_floors": engine.get_location_type_floors(config),
        "_location_type_allowed_groups": engine.resolve_apply_groups(config, None),
        "_expected_floors": {},
    }


def mirrored_source_rates(ws, config):
    """Baseline rates that classes from baseline_rate_sources must take over, keyed by class, zone and pickup range."""
    periods = engine.get_protected_rate_periods(config)
    copies = {source: group for group, source in config["baseline_rate_sources"].items()}
    result = {}
    for row in ws.iter_rows(min_row=5, max_col=14, values_only=True):
        group, zone = str(row[0] or "").strip().upper(), str(row[3] or "").strip().upper()
        start, end = parse_date_value(row[6]), parse_date_value(row[7])
        if (group in copies and zone not in config["fixed_import_zones"]
                and not any(start <= last and first <= end for first, last in periods)):
            result[copies[group], zone, start, end] = tuple(row[8:14])
    return result


def real_workbook_coverage(sha256):
    """Zones, first and last pickup day of the real tariff. expected_from_source confirms them on the workbook itself."""
    coverage = json.loads((ROOT / "input" / "baseline-manifest.json").read_text(encoding="utf-8")).get("coverage") or {}
    if coverage.get("sha256") == sha256:
        return set(coverage["zones"]), date.fromisoformat(coverage["firstDate"]), date.fromisoformat(coverage["lastDate"])
    # A baseline replaced without a new coverage record: read it, which is slower.
    workbook = openpyxl.load_workbook(REAL_WORKBOOK, read_only=True)
    try:
        return rows_coverage(workbook["Sheet1"].iter_rows(min_row=5, max_col=8, values_only=True))
    finally:
        workbook.close()


def rows_coverage(rows):
    rows = [(str(row[3]).strip().upper(), row[0], row[6], row[7]) for row in rows if row[3]]
    return ({zone for zone, *_ in rows},
            min(parse_date_value(start) for _, group, start, _ in rows if group),
            max(parse_date_value(end) for _, group, _, end in rows if group))


def expected_from_source(cutoff, unmapped_source_zones, coverage):
    """What the real source workbook says the exported files must contain."""
    production_config, production_floor_config = production_policy()
    fixed_import_zones = set(production_config["fixed_import_zones"])
    real_before = openpyxl.load_workbook(REAL_WORKBOOK)
    real_ws = real_before["Sheet1"]
    assert_equal(rows_coverage(real_ws.iter_rows(min_row=5, max_col=8, values_only=True)), coverage,
                 "zones and pickup range used by this test match the workbook")
    before_snapshot = header_rows_snapshot(real_ws)
    mirrored_rates = mirrored_source_rates(real_ws, production_config)
    assert {key[0] for key in mirrored_rates} == {"CFAV"}, "CFAV takes over the CDMV baseline"
    frozen_source_rates = {}
    frozen_source_intervals = {}
    unmapped_source_rates = {}
    for row in range(5, real_ws.max_row + 1):
        group = str(real_ws.cell(row, 1).value or "").strip().upper()
        zone = str(real_ws.cell(row, 4).value or "").strip().upper()
        pickup_date = parse_date_value(real_ws.cell(row, 7).value)
        if pickup_date is None:
            continue
        end_date = parse_date_value(real_ws.cell(row, 8).value) or pickup_date
        if end_date < cutoff:
            continue
        mirrored = mirrored_rates.get((group, zone, pickup_date, end_date))
        pickup_date = max(pickup_date, cutoff)
        if zone in unmapped_source_zones and pickup_date is not None:
            unmapped_source_rates.setdefault((group, zone), []).append((
                pickup_date, end_date, tuple(real_ws.cell(row, col).value for col in range(9, 15)),
            ))
        if group in FROZEN_GROUPS and pickup_date:
            frozen_source_rates[(group, zone, pickup_date)] = mirrored or tuple(
                real_ws.cell(row, col).value for col in range(9, 15)
            )
            frozen_source_intervals.setdefault((group, zone), []).append((
                pickup_date, end_date,
                frozen_source_rates[group, zone, pickup_date],
            ))
    for group in FROZEN_GROUPS:
        assert any(key[0] == group for key in frozen_source_rates), f"Real workbook needs baseline rows for {group}."
    real_before.close()
    expected_unmapped_rows = Counter()
    floor_periods = engine.get_protected_rate_periods(production_config)
    floor_periods += [(parse_date_value(band["start_date"]), parse_date_value(band["end_date"]))
                      for bands in production_floor_config["_mandatory_group_floors"].values()
                      for band in bands if band.get("start_date")]
    floor_periods += [(parse_date_value(rule["startDate"]), parse_date_value(rule["endDate"]))
                      for rule in production_floor_config["_mandatory_scoped_floors"]]
    floor_boundaries = {start for start, _ in floor_periods}
    floor_boundaries.update(end + timedelta(days=1) for _, end in floor_periods if end < date.max)
    floor_boundaries = sorted(floor_boundaries)
    for (group, zone), source_rates in unmapped_source_rates.items():
        for pickup_date, pickup_end, rates in source_rates:
            cuts = [] if zone in fixed_import_zones else [day for day in floor_boundaries if pickup_date < day <= pickup_end]
            for start, end in zip([pickup_date, *cuts], [day - timedelta(days=1) for day in cuts] + [pickup_end]):
                expected_rates = (rates if zone in fixed_import_zones else
                                  expected_production_floor_rates(group, zone, start, rates, production_floor_config))
                expected_unmapped_rows[(group, zone, start, end, expected_rates)] += 1
    return {"snapshot": before_snapshot, "frozen_rates": frozen_source_rates,
            "frozen_intervals": frozen_source_intervals, "unmapped_rows": expected_unmapped_rows}


def check_review_workbook(path, source, cutoff, expected_pickup_end, unmapped_source_zones, with_tariff):
    """Every check of the saved review workbook; returns its row count and, if asked, its tariff to compare with the import."""
    production_config, production_floor_config = production_policy()
    fixed_import_zones = set(production_config["fixed_import_zones"])
    frozen_source_intervals = source["frozen_intervals"]
    # Current policy resolvers are unit-tested above with fixed inputs; here verify their exported rates.
    source_coverage = Counter()
    for (group, zone), intervals in frozen_source_intervals.items():
        for start, end, _ in intervals:
            source_coverage[group, zone, start] += 1
            source_coverage[group, zone, end + timedelta(days=1)] -= 1
    # The saved file is large: read it from disk once and run every check on that copy.
    baseline_real_workbook = openpyxl.load_workbook(path)
    baseline_real_ws = baseline_real_workbook["Sheet1"]
    assert_equal(header_rows_snapshot(baseline_real_ws), source["snapshot"],
                 "Sheet1 rows 1-4 values and formatting")
    assert_declared_range(path, baseline_real_ws, "review file declares all its rows")
    review_tariff = daily_tariff(baseline_real_workbook) if with_tariff else None
    pickup_dates = []
    pickup_ends = []
    frozen_output_rates = {}
    output_coverage = Counter()
    unmapped_output_rows = Counter()
    for values in baseline_real_ws.iter_rows(min_row=5, min_col=1, max_col=14, values_only=True):
        group = str(values[0] or "").strip().upper()
        zone = str(values[3] or "").strip().upper()
        pickup_date = parse_date_value(values[6])
        if pickup_date is not None:
            pickup_dates.append(pickup_date)
            pickup_ends.append(parse_date_value(values[7]))
        if group in FROZEN_GROUPS and pickup_date is not None:
            frozen_output_rates[(group, zone, pickup_date)] = tuple(values[8:14])
            source_intervals = frozen_source_intervals.get((group, zone), [])
            if source_intervals:
                pickup_end = parse_date_value(values[7]) or pickup_date
                original = next((item for item in source_intervals if item[0] <= pickup_date <= pickup_end <= item[1]), None)
                assert original is not None, f"Frozen output interval outside the baseline: {group}/{zone}/{pickup_date}/{pickup_end}"
                for boundary in (pickup_date, pickup_end):
                    expected = (original[2] if zone in fixed_import_zones else
                                expected_production_floor_rates(group, zone, boundary, original[2], production_floor_config))
                    assert_equal(tuple(values[8:14]), expected, f"current production floor or preserved frozen rate {group}/{zone}/{boundary}")
                output_coverage[group, zone, pickup_date] += 1
                output_coverage[group, zone, pickup_end + timedelta(days=1)] -= 1
        if zone in unmapped_source_zones:
            unmapped_output_rows[(group, zone, pickup_date, parse_date_value(values[7]), tuple(values[8:14]))] += 1
    baseline_real_workbook.close()
    assert_equal({key: count for key, count in output_coverage.items() if count},
                 {key: count for key, count in source_coverage.items() if count},
                 "frozen baseline intervals and multiplicities survive mandatory scoped-floor splits")
    assert_equal(unmapped_output_rows, source["unmapped_rows"],
                 "import-only zones preserve every live row and rate without market or minimum changes")
    review_row_count = baseline_real_ws.max_row - 4
    assert_equal(min(pickup_dates), cutoff, "real workbook starts at the export cutoff")
    assert_equal(max(pickup_ends), expected_pickup_end, "real workbook retains the entire future pickup range")
    for key, expected_rates in source["frozen_rates"].items():
        if key[1] not in fixed_import_zones:
            expected_rates = expected_production_floor_rates(*key, expected_rates, production_floor_config)
        assert_equal(frozen_output_rates.get(key), expected_rates, f"real frozen baseline rates for {key}")
    return review_row_count, review_tariff


def check_import_workbook(path, before_snapshot):
    """Every check of the saved import file on its own; returns its last row and tariff."""
    header_workbook = openpyxl.load_workbook(path)
    assert_equal(header_rows_snapshot(header_workbook["Sheet1"]), before_snapshot, "import rows 1-4 values and formatting")
    import_rows = header_workbook["Sheet1"].max_row
    assert_declared_range(path, header_workbook["Sheet1"], "import file declares all its rows")
    import_tariff = daily_tariff(header_workbook)
    header_workbook.close()
    return import_rows, import_tariff


def same_sheet_bytes(review_path, import_path):
    """True when both files store the same Sheet1 and styles, so a check of one of them covers the other."""
    parts = []
    for path in (review_path, import_path):
        with zipfile.ZipFile(path) as package:
            strings = [package.read(name) for name in package.namelist() if name == "xl/sharedStrings.xml"]
            # Only the review file has comments on its rates, and so a link to their drawing.
            sheet = re.sub(rb"<legacyDrawing [^>]*/>", b"", package.read("xl/worksheets/sheet1.xml"))
            parts.append((sheet, package.read("xl/styles.xml"), strings))
    return parts[0] == parts[1]


# GOOD TEST: caught an import file above the size limit in CI (12.2026).
def test_production_baseline():
    """The full production workbook: the slowest case, independent of the fixture cases.

    Reading a 60 000 row file takes as long as the export itself, so the source is read during the export, and
    the import file is read only when its sheet differs from the review file (with merged ranges it does)."""
    gc.disable()  # millions of live cells and no cycles to free: collecting only makes each read a quarter slower
    production_config, _ = production_policy()
    covered_zones = set().union(*production_config["location_zones"].values())
    real_source_sha256 = engine.sha256_file(REAL_WORKBOOK)
    coverage = real_workbook_coverage(real_source_sha256)
    real_zones, expected_pickup_start, expected_pickup_end = coverage
    assert_equal(sorted(set(production_config["zone_location_labels"]) - covered_zones), [],
                 "all registered zones are covered by location_zones")
    unmapped_source_zones = real_zones - covered_zones
    assert_equal(set(production_config["fixed_import_zones"]), unmapped_source_zones,
                 "all import-only baseline zones have fixed rates")
    cutoff = expected_pickup_start + timedelta(days=1)
    production_config = {**production_config, "pickup_date_expansion": {
        **production_config["pickup_date_expansion"], "start_date": cutoff.isoformat(),
    }}

    with tempfile.TemporaryDirectory() as tmp, ProcessPoolExecutor(max_workers=1) as pool:
        tmpdir = Path(tmp)
        source_job = pool.submit(expected_from_source, cutoff, unmapped_source_zones, coverage)
        baseline_real_recommendations_path = tmpdir / "baseline-real-recommendations.json"
        baseline_real_output_path = tmpdir / "baseline-real-recommendations.xlsx"
        baseline_real_import_path = tmpdir / "baseline-real-import.xlsx"
        baseline_real_recommendations_path.write_text(json.dumps({"recommendations": []}), encoding="utf-8")
        baseline_real_summary = apply_updates(
            workbook_path=REAL_WORKBOOK,
            recommendations_path=baseline_real_recommendations_path,
            output_path=baseline_real_output_path,
            config=production_config,
            cli_groups=None,
            dry_run=False,
            import_output_path=baseline_real_import_path,
        )
        assert_equal(baseline_real_summary["change_count"], baseline_real_summary["mandatory_zone_floor_change_count"]
                     + baseline_real_summary["mandatory_group_floor_change_count"],
                     "empty recommendations only enforce approved zone and class minima without market changes")
        assert_equal(baseline_real_summary["change_statistics"]["decrease_count"], 0,
                     "mandatory floor correction never lowers baseline prices")
        assert all(row["status"] != "FAIL" for row in baseline_real_summary["validation"]), baseline_real_summary["validation"]
        assert_equal(baseline_real_summary["max_import_rows"], None, "real workbook has no row limit")
        source = source_job.result()
        import_job = None
        if not same_sheet_bytes(baseline_real_output_path, baseline_real_import_path):
            import_job = pool.submit(check_import_workbook, baseline_real_import_path, source["snapshot"])
        review_row_count, review_tariff = check_review_workbook(
            baseline_real_output_path, source, cutoff, expected_pickup_end, unmapped_source_zones, import_job is not None)
        if import_job:
            import_rows, import_tariff = import_job.result()
        else:
            imported = openpyxl.load_workbook(baseline_real_import_path, read_only=True)
            import_rows, import_tariff = imported["Sheet1"].max_row, review_tariff
            imported.close()
        compaction = baseline_real_summary["import_compaction"]
        if production_config.get("compact_import_ranges"):
            assert_equal(review_row_count, compaction["source_row_count"],
                         "all generated rows reach the import before merging")
        else:
            assert_equal(compaction, None, "import keeps every day without merging")
        assert_equal(import_rows, baseline_real_summary["import_row_count"], "all import rows exported")
        if compaction is None:
            assert_equal(import_rows - 4, review_row_count, "unmerged import keeps one row per review row")
        else:
            # A baseline taken from an earlier merged import may have nothing left to merge.
            assert compaction["output_row_count"] <= compaction["source_row_count"], "merging never adds rows"
        assert_equal(import_tariff, review_tariff,
                     "merged import keeps every day's rates from the review workbook")
        assert baseline_real_import_path.stat().st_size <= production_config["max_import_bytes"]
        assert_equal(engine.sha256_file(REAL_WORKBOOK), real_source_sha256, "actual production baseline bytes preserved")


def test_fixture_workbooks():
    test_preserved_source_ranges()
    test_import_cutoff_and_fixed_zones()
    test_baseline_rate_sources()
    test_import_merges_adjacent_identical_days()
    for retired_rule in ("fixed_rate_groups", "mirrored_rate_groups", "competitor_evidence_sheet"):
        try:
            merge_fixture_config({retired_rule: {"CFAV": 200} if retired_rule.endswith("groups") else "Evidence"})
        except ValueError as error:
            assert retired_rule in str(error)
        else:
            raise AssertionError(f"Obsolete rule {retired_rule} must not silently override baseline rates or reports.")

    assert_equal(add_calendar_months(date(2026, 8, 27), 4), date(2026, 12, 27), "four-month pickup horizon")
    assert_equal(add_calendar_months(date(2026, 10, 31), 4), date(2027, 2, 28), "month-end pickup horizon")
    assert_equal(
        build_change_statistics([
            {"delta": 10},
            {"delta": 20},
            {"delta": -5},
            {"delta": -15},
            {"delta": 0},
            {"delta": None},
        ]),
        {
            "increase_count": 2,
            "decrease_count": 2,
            "average_increase_pln_day": 15.0,
            "average_decrease_pln_day": -10.0,
        },
        "change statistics use every non-zero applied delta",
    )


    example_config = load_fixture_config()
    # These fixtures explicitly exercise legacy scoped/seasonal rules; production floors are covered separately.
    example_config["_location_type_floors"] = {}
    legacy_groups = ["CDMV", "CGAV", "CWAV", "CWMR", "EDAV", "EDMV"]
    example_config["minimum_rates"]["scoped_overrides"] = [
        {"zones": ["*"], "groups": legacy_groups, "min_days": 8, "max_days": 20, "min_pln_day": 40},
        {"zones": ["KRTI", "KRLO"], "groups": legacy_groups, "min_days": 2, "max_days": 2, "min_pln_day": 30},
        {"zones": ["KRTI", "KRLO"], "groups": legacy_groups, "min_days": 3, "max_days": 4, "min_pln_day": 30},
    ]
    example_config["minimum_rates"]["zone_overrides_pln_day"] = {zone: 39 for zone in ("KRDW", "KRGA", "KRLO", "KRTI")}
    for zone in ("KRLO", "KRTI", "KRDW", "KRGA", "WALO"):
        for group in ("CDMV", "CGAV", "CWAV", "CWMR", "EDAV", "EDMV", "PDAV", "PDAH", "FVMD"):
            for low, high in ((1, 1), (2, 2), (3, 4), (5, 7), (8, 20), (21, 35)):
                target = {"zone": zone, "group": group, "target_date": date(2026, 9, 28), "duration_min_days": low, "duration_max_days": high}
                scoped = zone in {"KRLO", "KRTI"} and group in {"CDMV", "CGAV", "CWAV", "CWMR", "EDAV", "EDMV"} and (low, high) in {(2, 2), (3, 4)}
                long_band = (low, high) == (8, 20) and group in {"CDMV", "CGAV", "CWAV", "CWMR", "EDAV", "EDMV"}
                expected = 40 if long_band else 30 if scoped else 50 if zone == "WALO" else 39
                if group == "PDAH" and (low, high) == (21, 35):
                    expected = 170
                assert_equal(get_minimum_rate(target, example_config)[0], expected, f"scoped floor {zone}/{group}/{low}-{high}")
    assert "Wyjatek nadrzedny" in get_floor_legend_text(example_config)
    september_floor, _ = get_minimum_rate(
        {"target_date": date(2026, 9, 1), "duration_min_days": 1, "duration_max_days": 35},
        example_config,
    )
    assert_equal(september_floor, 50, "floor from September 2026")
    for zone in ("KRDW", "KRGA", "KRLO", "KRTI"):
        target = {"zone": zone, "target_date": date(2026, 9, 20), "rental_days": 2,
                  "duration_min_days": 2, "duration_max_days": 2, "suggested_rate_pln_day": 30}
        assert_equal(get_minimum_rate(target, example_config)[0], 39, f"Krakow floor for {zone}")
        assert_equal(calculate_target_base_rate(target, 90, example_config)[0], 39, f"Krakow update clamped for {zone}")
        assert_equal(get_minimum_rate({**target, "zone": "WALO"}, example_config)[0], 50, "other cities keep their floor")
    floor_legend = get_floor_legend_text(example_config)
    assert "39 PLN" in floor_legend and "KRLO" in floor_legend and "KRTI" in floor_legend
    august_gap_floor, _ = get_minimum_rate(
        {"target_date": date(2026, 8, 31), "duration_min_days": 1, "duration_max_days": 35},
        example_config,
    )
    assert_equal(august_gap_floor, 0, "no period floor on 31 August 2026")
    baseline_manifest = json.loads((ROOT / "input" / "baseline-manifest.json").read_text(encoding="utf-8"))
    production_config = load_config(ROOT / "excel-rate-update.config.example.json")
    baseline_confirmation = load_baseline_confirmation(production_config, baseline_manifest["workbook_sha256"])
    assert_equal(baseline_confirmation["status"], baseline_manifest["status"], "baseline status matches manifest")
    assert_equal(
        baseline_confirmation["calibration_eligible"],
        baseline_manifest["status"] in {"confirmed_imported", "verified_live"},
        "only imported baseline is eligible for calibration",
    )
    city_cap_types = {"top1_gap", "force_top1_maintain"}
    assert target_matches_recommendation_types({"recommendation_type": "top1_gap"}, city_cap_types)
    assert target_matches_recommendation_types({"recommendation_type": "force_top1_maintain"}, city_cap_types)
    assert not target_matches_recommendation_types({"recommendation_type": "top1_undercut"}, city_cap_types)

    duration_targets, duration_skipped = build_targets(
        [{
            "action": "decrease",
            "recommendation_type": "top1_undercut",
            "location": "Warsaw Train Station",
            "start_date": "2026-09-20",
            "rental_days": 21,
            "suggested_rate_pln_day": 80,
        }],
        {21: (14, "21-35", 21, 35)},
        example_config,
    )
    assert_equal(bool(duration_targets), False, "duration 21 target is blocked")
    assert_equal(len(duration_skipped), 1, "duration 21 skip count")
    assert "Maximum recommendation duration is 20 days" in duration_skipped[0]["skip_reason"]

    with tempfile.TemporaryDirectory() as temporary_dir:
        temporary_path = Path(temporary_dir)

        highlight_path = temporary_path / "highlight-count.xlsx"
        build_workbook(highlight_path)
        highlight_book = openpyxl.load_workbook(highlight_path)
        highlight_ws = highlight_book["Sheet1"]
        highlight_config = merge_fixture_config({})
        highlight_durations = get_duration_columns(highlight_ws, highlight_config)
        highlight_rates = [highlight_ws.cell(10, col).value for col in range(9, 15)]
        for dry_run in (True, False):
            highlighted = highlight_excluded_group_rates(
                highlight_ws, 10, highlight_config, highlight_durations, dry_run,
                scoped_rate_cols={10, 11, 12},
            )
            assert_equal(highlighted, 3, "highlight count uses cells, not rental days")
            for col in range(9, 15):
                assert_equal(
                    highlight_ws.cell(10, col).fill.fill_type,
                    "solid" if not dry_run and col in {10, 11, 12} else None,
                    f"highlight scope and dry-run for column {col}",
                )
        assert_equal(
            [highlight_ws.cell(10, col).value for col in range(9, 15)],
            highlight_rates, "highlighting preserves baseline rates",
        )
        highlight_book.close()


        frozen_workbook_path = temporary_path / "frozen-groups.xlsx"
        frozen_recommendations_path = temporary_path / "frozen-groups-recommendations.json"
        frozen_output_path = temporary_path / "frozen-groups-output.xlsx"
        frozen_group_rates = {
            "CDMV": [100, 101, 102, 103, 104, 105],
            "CGAV": [90, 91, 92, 93, 94, 95],
            "CWAV": [110, 111, 112, 113, 114, 115],
            "CWMR": [120, 121, 122, 123, 124, 125],
            "EDMV": [130, 131, 132, 133, 134, 135],
            "CFAV": [140, 141, 142, 143, 144, 145],
            "EDAV": [150, 151, 152, 153, 154, 155],
            "PDAH": [160, 161, 162, 163, 164, 170],
            "FVMD": [260, 261, 262, 263, 264, 265],
            "PDAV": [400, 350, 300, 290, 260, 250],
        }
        build_minimal_workbook(
            frozen_workbook_path,
            [
                [group, None, None, "WA1", "09-06-26", "20-06-26", "20-06-26", "20-06-26", *rates]
                for group, rates in frozen_group_rates.items()
            ],
        )
        frozen_recommendations_path.write_text(
            json.dumps({
                "recommendations": [{
                    "action": "increase",
                    "recommendation_type": "top1_gap",
                    "location": "Warsaw Test",
                    "start_date": "2026-06-20",
                    "rental_days": 2,
                    "suggested_rate_pln_day": 222,
                    "benchmark_rate_pln_day": 223,
                }]
            }),
            encoding="utf-8",
        )
        frozen_config = merge_fixture_config({
            "excluded_groups": example_config["excluded_groups"],
            "group_rate_adjustments_pln_day": example_config["group_rate_adjustments_pln_day"],
            "group_price_parity": example_config["group_price_parity"],
            "location_zones": {"Warsaw Test": ["WA1"]},
            "pickup_date_expansion": {"enabled": False},
            "city_top1_airport_cap": {"enabled": False},
        })
        frozen_summary = apply_updates(
            workbook_path=frozen_workbook_path,
            recommendations_path=frozen_recommendations_path,
            output_path=frozen_output_path,
            config=frozen_config,
            cli_groups=None,
            dry_run=False,
        )
        frozen_book = openpyxl.load_workbook(frozen_output_path)
        frozen_ws = frozen_book["Sheet1"]
        frozen_rows = {
            str(frozen_ws.cell(row, 1).value or "").strip().upper(): row
            for row in range(5, frozen_ws.max_row + 1)
        }
        for group in ("CDMV", "CGAV", "CWAV", "CWMR"):
            assert_equal(frozen_ws.cell(frozen_rows[group], 10).value, 222, f"{group} follows the recommendation")
        assert_equal(frozen_ws.cell(frozen_rows["EDMV"], 10).value, 223, "EDMV premium remains active")
        assert_equal(frozen_ws.cell(frozen_rows["EDAV"], 10).value, 223, "EDAV has the same premium rate as EDMV")
        for group in ("CFAV", "PDAH", "FVMD", "PDAV"):
            row = frozen_rows[group]
            assert_equal(
                [frozen_ws.cell(row, col).value for col in range(9, 15)],
                frozen_group_rates[group],
                f"{group} remains unchanged from baseline",
            )
        assert not ({"CFAV", "PDAH", "FVMD", "PDAV"} & {str(change["group"]) for change in frozen_summary["changes"]})
        for group in ("EDAV", "EDMV"):
            row = frozen_rows[group]
            assert_equal(
                [frozen_ws.cell(row, col).value for col in (9, 11, 12, 13, 14)],
                [frozen_group_rates[group][index] for index in (0, 2, 3, 4, 5)],
                f"{group} keeps all rate columns outside the recommendation scope",
            )
        frozen_book.close()

        scoped_path = temporary_path / "scoped-floor.xlsx"
        scoped_json = temporary_path / "scoped-floor.json"
        scoped_output = temporary_path / "scoped-floor-output.xlsx"
        scoped_groups = ["CDMV", "CGAV", "CWAV", "CWMR", "EDAV", "EDMV", "PDAV", "PDAH"]
        build_minimal_workbook(scoped_path, [
            [group, None, None, zone, "09-06-26", "28-09-26", "28-09-26", "28-09-26", *([100] * 6)]
            for zone in ("KRLO", "KRTI") for group in scoped_groups
        ])
        scoped_json.write_text(json.dumps({"recommendations": [
            {"action": "decrease", "recommendation_type": "top3_small_decrease", "location": "Krakow Test", "start_date": "2026-09-28", "rental_days": days, "suggested_rate_pln_day": 20, "benchmark_rate_pln_day": 21}
            for days in (2, 3, 4)
        ]}), encoding="utf-8")
        scoped_config = merge_fixture_config({
            "minimum_rates": example_config["minimum_rates"],
            "excluded_groups": example_config["excluded_groups"],
            "group_price_parity": example_config["group_price_parity"],
            "group_rate_adjustments_pln_day": example_config["group_rate_adjustments_pln_day"],
            "location_zones": {"Krakow Test": ["KRLO", "KRTI"]},
            "pickup_date_expansion": {"enabled": False},
            "city_top1_airport_cap": {"enabled": False},
        })
        apply_updates(scoped_path, scoped_json, scoped_output, scoped_config, cli_groups=None, dry_run=False)
        scoped_book = openpyxl.load_workbook(scoped_output)
        for row in scoped_book["Sheet1"].iter_rows(min_row=5, values_only=True):
            expected = 100 if row[0] in {"PDAV", "PDAH"} else 31 if row[0] in {"EDAV", "EDMV"} else 30
            assert_equal(row[9:11], (expected, expected), f"scoped applied floor {row[0]}/{row[3]}")
            assert_equal((row[8], *row[11:14]), (100, 100, 100, 170 if row[0] == "PDAH" else 100), "unaffected bands except approved PDAH minimum")
        scoped_book.close()

        priority_payload = json.loads(scoped_json.read_text())
        for item in priority_payload["recommendations"]:
            item["priority_rule_id"] = "all-locations-autumn-2026-short"
            item["recommendation_type"] = "force_top1_undercut"
        scoped_json.write_text(json.dumps(priority_payload), encoding="utf-8")
        priority_summary = apply_updates(scoped_path, scoped_json, scoped_output, scoped_config, cli_groups=None, dry_run=False)
        priority_book = openpyxl.load_workbook(scoped_output)
        for row in priority_book["Sheet1"].iter_rows(min_row=5, values_only=True):
            expected = 100 if row[0] in {"PDAV", "PDAH"} else 31 if row[0] in {"EDAV", "EDMV"} else 30
            assert_equal(row[9:11], (expected, expected), f"priority floor and EDAV/EDMV parity {row[0]}/{row[3]}")
            assert_equal((row[8], *row[11:14]), (100, 100, 100, 170 if row[0] == "PDAH" else 100), "priority leaves other bands unchanged except PDAH minimum")
        assert not any(v["status"] == "FAIL" for v in priority_summary["validation"])
        priority_book.close()

        build_minimal_workbook(scoped_path, [
            [group, None, None, zone, "09-06-26", "25-10-26", "25-10-26", "25-10-26", *([100] * 6)]
            for zone in ("KRLO", "WA1", "TO1") for group in scoped_groups
        ])
        scoped_config["location_zones"] = {"Priority Test": ["KRLO", "WA1", "TO1"]}
        scoped_config["city_top1_airport_cap"] = example_config["city_top1_airport_cap"]
        scoped_config["city_zone_airport_zones"] = {"WA1": ["WALO"]}
        scoped_json.write_text(json.dumps({"recommendations": [
            {"priority_rule_id": "all-locations-autumn-2026-short" if days <= 4 else "all-locations-autumn-2026-week",
             "action": "decrease", "recommendation_type": "force_top1_undercut", "location": "Priority Test",
             "start_date": "2026-10-25", "rental_days": days, "suggested_rate_pln_day": 20, "benchmark_rate_pln_day": 21}
            for days in range(2, 8)
        ]}), encoding="utf-8")
        all_city_summary = apply_updates(scoped_path, scoped_json, scoped_output, scoped_config, cli_groups=None, dry_run=False)
        all_city_book = openpyxl.load_workbook(scoped_output)
        for row in all_city_book["Sheet1"].iter_rows(min_row=5, values_only=True):
            expected = (100, 100, 100) if row[0] in {"PDAV", "PDAH"} else (31, 31, 41) if row[0] in {"EDAV", "EDMV"} else (30, 30, 40)
            assert_equal(row[9:12], expected, f"all-city short/week floors {row[0]}/{row[3]}")
            assert_equal((row[8], *row[12:14]), (100, 100, 170 if row[0] == "PDAH" else 100), "no market changes for 1 or 8+ days; PDAH minimum remains active")
        assert not any(v["status"] == "FAIL" for v in all_city_summary["validation"])
        all_city_book.close()

        holiday_workbook_path = temporary_path / "holiday-protection.xlsx"
        holiday_recommendations_path = temporary_path / "holiday-protection-recommendations.json"
        holiday_output_path = temporary_path / "holiday-protection-output.xlsx"
        holiday_dates = [
            "29-10-26",
            "30-10-26",
            "31-10-26",
            "01-11-26",
            "02-11-26",
            "14-12-26",
            "15-12-26",
            "05-01-27",
            "06-01-27",
            "10-01-27",
            "11-01-27",
        ]
        holiday_group_rates = {
            "CDMV": [100, 101, 102, 103, 104, 105],
            "CGAV": [90, 91, 92, 93, 94, 95],
            "CWAV": [110, 111, 112, 113, 114, 115],
            "CWMR": [120, 121, 122, 123, 124, 125],
            "EDMV": [130, 131, 132, 133, 134, 135],
            "EDAV": [140, 141, 142, 143, 144, 145],
            "CFAV": [150, 151, 152, 153, 154, 155],
            "PDAH": [160, 161, 162, 163, 164, 165],
            "FVMD": [1100, 110, 130, 109, 200, 450],
            "PDAV": [100, 101, 102, 103, 104, 105],
            "SWAV": [109, 110, 111, 70, 200, 105],
        }
        build_minimal_workbook(
            holiday_workbook_path,
            [
                [group, None, None, "WA1", "09-06-26", pickup_date, pickup_date, pickup_date, *rates]
                for pickup_date in holiday_dates
                for group, rates in holiday_group_rates.items()
            ],
        )
        holiday_recommendations = [
            {
                "action": "increase",
                "recommendation_type": "top1_gap",
                "location": "Warsaw Test",
                "start_date": parse_date_value(pickup_date).isoformat(),
                "rental_days": 2,
                "suggested_rate_pln_day": 222,
                "benchmark_rate_pln_day": 223,
            }
            for pickup_date in holiday_dates
        ]
        holiday_recommendations_path.write_text(
            json.dumps({"recommendations": holiday_recommendations}),
            encoding="utf-8",
        )
        holiday_config = merge_fixture_config({
            "excluded_groups": example_config["excluded_groups"],
            "group_rate_adjustments_pln_day": example_config["group_rate_adjustments_pln_day"],
            "group_price_parity": example_config["group_price_parity"],
            "protected_rate_periods": example_config["protected_rate_periods"],
            "location_zones": {"Warsaw Test": ["WA1"]},
            "pickup_date_expansion": {"enabled": False},
        })
        holiday_summary = apply_updates(
            workbook_path=holiday_workbook_path,
            recommendations_path=holiday_recommendations_path,
            output_path=holiday_output_path,
            config=holiday_config,
            cli_groups=None,
            dry_run=False,
        )
        assert_equal(holiday_summary["skipped_target_count"], 6, "six protected holiday recommendations skipped")
        assert not any(item["status"] == "FAIL" for item in holiday_summary["validation"])
        holiday_book = openpyxl.load_workbook(holiday_output_path)
        holiday_ws = holiday_book["Sheet1"]
        holiday_rows = {
            (
                str(holiday_ws.cell(row, 1).value or "").strip().upper(),
                parse_date_value(holiday_ws.cell(row, 7).value),
            ): row
            for row in range(5, holiday_ws.max_row + 1)
        }
        protected_dates = {
            date(2026, 10, 31),
            date(2026, 11, 1),
            date(2026, 12, 15),
            date(2027, 1, 5),
            date(2027, 1, 6),
            date(2027, 1, 10),
        }
        for pickup_date in protected_dates:
            for group, original_rates in holiday_group_rates.items():
                row = holiday_rows[(group, pickup_date)]
                assert_equal(
                    tuple(holiday_ws.cell(row, col).value for col in range(9, 15)),
                    expected_approved_floor_rates(group, "WA1", pickup_date, original_rates),
                    f"protected holiday rates change only for approved minima: {group}/{pickup_date.isoformat()}",
                )
        unprotected_dates = {
            date(2026, 10, 29),
            date(2026, 10, 30),
            date(2026, 11, 2),
            date(2026, 12, 14),
            date(2027, 1, 11),
        }
        for pickup_date in unprotected_dates:
            for group, expected_rate in (("CDMV", 222), ("CGAV", 222), ("CWAV", 222), ("CWMR", 222), ("EDAV", 223), ("EDMV", 223)):
                row = holiday_rows[(group, pickup_date)]
                assert_equal(holiday_ws.cell(row, 10).value, expected_rate, f"unprotected rate for {group}/{pickup_date.isoformat()}")
                expected_rates = expected_approved_floor_rates(group, "WA1", pickup_date, holiday_group_rates[group])
                assert_equal(
                    tuple(holiday_ws.cell(row, col).value for col in (9, 11, 12, 13, 14)),
                    (expected_rates[0], *expected_rates[2:]),
                    f"non-target duration rates change only for approved minima: {group}/{pickup_date.isoformat()}",
                )
            for group in ("CFAV", "PDAH", "FVMD", "PDAV", "SWAV"):
                row = holiday_rows[(group, pickup_date)]
                assert_equal(
                    tuple(holiday_ws.cell(row, col).value for col in range(9, 15)),
                    expected_approved_floor_rates(group, "WA1", pickup_date, holiday_group_rates[group]),
                    f"excluded classes change only for approved minima: {group}/{pickup_date.isoformat()}",
                )
        holiday_book.close()

        floor_workbook_path = temporary_path / "all-class-holiday-floor.xlsx"
        floor_recommendations_path = temporary_path / "all-class-holiday-floor-recommendations.json"
        floor_output_path = temporary_path / "all-class-holiday-floor-output.xlsx"
        floor_zones = sorted(real_workbook_coverage(engine.sha256_file(REAL_WORKBOOK))[0]
                             | {zone for zones in example_config["location_zones"].values() for zone in zones}
                             | {"UNMAPPED"})
        floor_rows = [
            [group, None, None, zone, "09-06-26", pickup_date, pickup_date, pickup_date, *range(100, 106)]
            for pickup_date in holiday_dates[:5]
            for zone in floor_zones
            for group in (*holiday_group_rates, "MDMR")
            if group not in example_config["omitted_group_zones"].get(zone, [])
        ]
        build_minimal_workbook(floor_workbook_path, floor_rows)
        floor_recommendations_path.write_text(json.dumps({"recommendations": []}), encoding="utf-8")
        floor_summary = apply_updates(
            floor_workbook_path, floor_recommendations_path, floor_output_path, holiday_config, None, False,
        )
        assert_equal(floor_summary["change_statistics"]["decrease_count"], 0, "mandatory minima never lower rates")
        assert not any(item["status"] == "FAIL" for item in floor_summary["validation"])
        expected_floor_rows = Counter(
            (row[0], row[3], parse_date_value(row[6]),
             expected_approved_floor_rates(row[0], row[3], parse_date_value(row[6]), row[8:14]))
            for row in floor_rows
        )
        floor_book = openpyxl.load_workbook(floor_output_path)
        assert_equal(
            Counter((row[0], row[3], parse_date_value(row[6]), tuple(row[8:14]))
                    for row in floor_book["Sheet1"].iter_rows(min_row=5, values_only=True)),
            expected_floor_rows,
            "110 minimum covers every class, zone and duration on Oct 30-Nov 1 only, preserving other approved minima",
        )
        floor_book.close()

        pending_manifest = {
            "schema_version": 1,
            "status": "prepared",
            "workbook_sha256": baseline_manifest["workbook_sha256"],
        }
        (temporary_path / "baseline.json").write_text(json.dumps(pending_manifest), encoding="utf-8")
        pending_config = merge_fixture_config({"baseline_manifest_file": "baseline.json"})
        pending_config["_config_dir"] = str(temporary_path)
        try:
            load_baseline_confirmation(pending_config, baseline_manifest["workbook_sha256"])
        except ValueError as error:
            assert "not confirmed as imported" in str(error)
        else:
            raise AssertionError("prepared baseline should not be accepted")

        extension_manifest = {
            **pending_manifest,
            "status": "user_approved_extension",
            "approved_by": "user",
            "approved_at": "2026-10-03",
            "source_baseline": {
                "status": "confirmed_imported",
                "workbook_sha256": "a" * 64,
            },
            "zone_additions": {"SZLO": "LOLO", "SZO1": "LOLO", "SZ1": "LOLO"},
        }
        (temporary_path / "baseline.json").write_text(json.dumps(extension_manifest), encoding="utf-8")
        extension = load_baseline_confirmation(pending_config, baseline_manifest["workbook_sha256"])
        assert_equal(extension["confirmed"], False, "approved additions are not yet confirmed imported")
        assert_equal(extension["recommendation_eligible"], True, "explicitly approved additions support recommendations")
        assert_equal(extension["calibration_eligible"], False, "approved additions cannot calibrate broker markup")
        assert_equal(extension["zone_additions"], extension_manifest["zone_additions"], "approved zone provenance")
        assert_equal(extension["source_baseline"], extension_manifest["source_baseline"], "imported source provenance survives")

        for missing_field in ("approved_by", "approved_at", "source_baseline", "zone_additions"):
            incomplete_extension = {key: value for key, value in extension_manifest.items() if key != missing_field}
            (temporary_path / "baseline.json").write_text(json.dumps(incomplete_extension), encoding="utf-8")
            try:
                load_baseline_confirmation(pending_config, baseline_manifest["workbook_sha256"])
            except ValueError as error:
                assert "explicit user approval" in str(error)
            else:
                raise AssertionError(f"extension without {missing_field} should not be accepted")

        for invalid_source in (
            {"status": "prepared", "workbook_sha256": "a" * 64},
            {"status": "confirmed_imported", "workbook_sha256": "not-a-hash"},
            "not-a-source-object",
        ):
            (temporary_path / "baseline.json").write_text(
                json.dumps({**extension_manifest, "source_baseline": invalid_source}), encoding="utf-8"
            )
            try:
                load_baseline_confirmation(pending_config, baseline_manifest["workbook_sha256"])
            except ValueError as error:
                assert "explicit user approval" in str(error)
            else:
                raise AssertionError("extension with invalid imported source provenance should not be accepted")

        (temporary_path / "baseline.json").write_text(json.dumps(extension_manifest), encoding="utf-8")
        try:
            load_baseline_confirmation(pending_config, "b" * 64)
        except ValueError as error:
            assert "does not match" in str(error)
        else:
            raise AssertionError("approved extension with a mismatched workbook must be rejected")

    registry_aliases = json.loads(FIXTURE_REGISTRY_PATH.read_text(encoding="utf-8"))["aliases"]
    assert registry_aliases and all(example_config["location_zones"].get(alias) == zones
                                    for alias, zones in registry_aliases.items()), "older point names keep their zones"
    assert_equal(example_config["city_zone_airport_zones"]["WA1"], ["WALO"], "Warsaw West city-airport mapping")
    assert_equal(example_config["city_zone_airport_zones"]["WA2"], ["WALO"], "Warsaw city-airport mapping")
    assert_equal(example_config["city_zone_airport_zones"]["KRDW"], ["KRLO"], "Krakow station-airport mapping")
    assert_equal(example_config["city_zone_airport_zones"]["KRGA"], ["KRLO"], "Krakow gallery-airport mapping")
    assert "KRTI" not in example_config["city_zone_airport_zones"]
    assert_equal(example_config["city_zone_airport_zones"]["WR2"], ["WRLO"], "Wroclaw station-airport mapping")
    assert_equal(example_config["city_zone_airport_zones"]["SZO1"], ["SZLO"], "Szczecin downtown-airport mapping")
    assert_equal(example_config["city_zone_airport_zones"]["SZ1"], ["SZLO"], "Szczecin station-airport mapping")

    class MeasuredSeedWorksheet(openpyxl.worksheet.worksheet.Worksheet):
        dimension_reads = 0

        @property
        def max_row(self):
            self.dimension_reads += 1
            return super().max_row

        @property
        def max_column(self):
            self.dimension_reads += 1
            return super().max_column

    szczecin_book = openpyxl.Workbook()
    szczecin_ws = MeasuredSeedWorksheet(szczecin_book)
    for _ in range(4):
        szczecin_ws.append(["header"])
    for group in ("CDMV", "EDAV", "PDAH", "CFAV"):
        szczecin_ws.append([group, None, None, "LOLO", "27-04-26", "03-10-26", "03-10-26", "03-10-26", 150, 99, 90, 80, 100, 120])
    szczecin_ws["J5"].fill = PatternFill(fill_type="solid", fgColor="FF0000")
    szczecin_ws.row_dimensions[5].hidden = True
    header_rows_snapshot(szczecin_ws)  # openpyxl creates the default styles on first read, so read once before comparing
    szczecin_header = header_rows_snapshot(szczecin_ws)
    szczecin_source = list(szczecin_ws.values)
    szczecin_ws.dimension_reads = 0
    szczecin_seeding = seed_missing_zones(szczecin_ws, example_config)
    assert szczecin_ws.dimension_reads <= 3, "seeding must not rescan all worksheet dimensions for each copied row"
    assert_equal(szczecin_seeding["seeded_row_count"], 12, "all three Szczecin points receive all source classes, including hidden rows")
    assert_equal(header_rows_snapshot(szczecin_ws), szczecin_header, "Szczecin seeding preserves headers")
    assert_equal(list(szczecin_ws.values)[:8], szczecin_source, "Szczecin seeding does not alter old zones")
    for zone, first_row in (("SZLO", 9), ("SZO1", 13), ("SZ1", 17)):
        for offset in range(4):
            expected = list(szczecin_source[4 + offset])
            expected[3] = zone
            assert_equal([szczecin_ws.cell(first_row + offset, col).value for col in range(1, 15)], expected, "Szczecin rates exactly match LOLO")
        assert_equal(szczecin_ws.cell(first_row, 10)._style, szczecin_ws["J5"]._style, "Szczecin retains source formatting")
    szczecin_ws["J9"] = 88
    szczecin_ws["J13"] = 77
    szczecin_ws["J17"] = 66
    assert_equal(seed_missing_zones(szczecin_ws, example_config)["seeded_row_count"], 0, "existing Szczecin points are never reseeded")
    assert_equal(szczecin_ws["J9"].value, 88, "Szczecin airport prices remain independent")
    assert_equal(szczecin_ws["J13"].value, 77, "Szczecin downtown prices remain independent")
    assert_equal(szczecin_ws["J17"].value, 66, "Szczecin station prices remain independent")
    szczecin_book.close()

    with tempfile.TemporaryDirectory() as directory:
        folder = Path(directory)
        source = folder / "szczecin-baseline.xlsx"
        build_minimal_workbook(source, [
            [group, None, None, "LOLO", "27-04-26", "03-10-26", "03-10-26", "03-10-26"] + [150] * 6
            for group in ("CDMV", "CGAV", "CWAV", "CWMR", "EDAV", "EDMV", "PDAH", "CFAV", "SWAV")
        ])
        recommendations = folder / "szczecin-recommendations.json"
        recommendations.write_text(json.dumps({"recommendations": [{
            "action": "decrease", "recommendation_type": "force_top1_undercut",
            "location": location, "start_date": "2026-10-03", "rental_days": 2,
            "suggested_rate_pln_day": rate, "benchmark_rate_pln_day": rate + 61, "target_rank": 1,
            "broker_markup_model": "fixed_amount", "broker_markup_amount_pln_day": 60,
            "broker_markup_multiplier": 1,
        } for location, rate in (("Szczecin Goleniow Airport (SZZ)", 70), ("Szczecin Downtown", 120), ("Szczecin Train Station", 80))]}), encoding="utf-8")
        config = {**example_config, "baseline_manifest_file": "", "pickup_date_expansion": {"enabled": False}}
        output = folder / "szczecin-updated.xlsx"
        import_output = folder / "szczecin-import.xlsx"
        summary = apply_updates(source, recommendations, output, config, None, False, import_output_path=import_output)
        updated = openpyxl.load_workbook(output)
        imported = openpyxl.load_workbook(import_output)
        prices = {(row[0], row[3]): row[9] for row in updated["Sheet1"].iter_rows(min_row=5, values_only=True)}
        for zone, base_rate in (("SZLO", 150), ("SZO1", 119), ("SZ1", 79)):
            for group in ("CDMV", "CGAV", "CWAV", "CWMR"):
                assert_equal(prices[(group, zone)], base_rate, "Szczecin recommendations match only the correct zone")
            for group in ("EDAV", "EDMV"):
                assert_equal(prices[(group, zone)], base_rate + 1, "Szczecin premium parity is preserved")
            for group in ("PDAH", "CFAV", "SWAV"):
                assert_equal(prices[(group, zone)], 150, "Szczecin excluded class keeps its copied rate")
        assert prices[("CDMV", "SZO1")] <= prices[("CDMV", "SZLO")] * 1.3, "Szczecin downtown top1 rate stays within 130 percent of the floor-aware airport rate"
        for row in updated["Sheet1"].iter_rows(min_row=5, values_only=True):
            assert_equal(row[8], 300 if row[3] == "SZLO" else 150,
                         "the permanent airport floor covers one-day rates without changing other points")
        for group in ("CDMV", "CGAV", "CWAV", "CWMR", "EDAV", "EDMV", "PDAH", "CFAV", "SWAV"):
            assert_equal(prices[(group, "LOLO")], 150, "new recommendations never alter the old source zone")
        assert_equal(summary["zone_seeding"]["seeded_row_count"], 27, "all three new points appear in the audit")
        assert_equal(imported.sheetnames, ["Sheet1"], "Szczecin import remains Sheet1-only")
        assert_equal(list(imported["Sheet1"].values), list(updated["Sheet1"].values), "import and recommendations have identical rate rows")
        assert_equal(imported["Sheet1"].freeze_panes, None, "Szczecin import has no frozen panes")
        updated.close()
        imported.close()

    range_book = openpyxl.Workbook()
    range_ws = range_book.active
    for _ in range(4):
        range_ws.append(["header"])
    range_ws.append(["CDMV", None, None, "WR1", "27-04-26", "30-09-26", "30-09-26", "30-09-26"] + [100] * 6)
    range_config = {**example_config, "pickup_date_expansion": {
        "enabled": True, "start_date": "2026-09-30", "rolling_days": 100,
        "months_ahead": 4, "drop_rows_before_start_date": True, "drop_rows_after_end_date": True,
    }}
    seed_missing_zones(range_ws, range_config)
    range_summary = expand_pickup_date_rows(range_ws, range_config)
    dates = {parse_date_value(range_ws.cell(row, 7).value) for row in range(5, range_ws.max_row + 1)}
    assert_equal(len(dates), 100, "exactly 100 pickup days")
    assert_equal(min(dates), date(2026, 9, 30), "100-day horizon includes its start")
    assert_equal(max(dates), date(2027, 1, 7), "100-day horizon ends at start plus 99 days")
    assert_equal(range_ws.max_row, 204, "every zone retains all 100 dates")
    assert_equal(range_summary["end_date"], "2027-01-07", "shared recommendation/import date limit")
    for invalid_days in (True, 0, -1, 100.0, "100"):
        invalid_config = {**range_config, "pickup_date_expansion": {**range_config["pickup_date_expansion"], "rolling_days": invalid_days}}
        try:
            expand_pickup_date_rows(range_ws, invalid_config)
        except ValueError as error:
            assert "positive integer" in str(error)
        else:
            raise AssertionError(f"Invalid rolling day count accepted: {invalid_days!r}")
    assert_equal(range_ws.max_row, 204, "invalid horizon never modifies the worksheet")
    range_book.close()

    with tempfile.TemporaryDirectory() as directory:
        folder = Path(directory)
        source = folder / "station-baseline.xlsx"
        build_minimal_workbook(source, [
            [group, None, None, zone, "27-04-26", "01-10-26", "01-10-26", "01-10-26"] + [100] * 6
            for zone in ("WR1", "WRLO") for group in ("CDMV", "EDMV", "PDAH")
        ])
        station_recs = folder / "station-recommendations.json"
        station_recs.write_text(json.dumps({"recommendations": [{
            "action": "decrease", "recommendation_type": "force_top1_undercut",
            "location": "Wroclaw Train Station", "start_date": "2026-10-01", "rental_days": 2,
            "suggested_rate_pln_day": 70, "benchmark_rate_pln_day": 98, "target_rank": 1,
            "broker_markup_model": "fixed_amount", "broker_markup_amount_pln_day": 26,
            "broker_markup_multiplier": 1,
        }]}), encoding="utf-8")
        station_config = {**example_config, "baseline_manifest_file": "", "pickup_date_expansion": {"enabled": False}}
        output = folder / "station-updated.xlsx"
        station_summary = apply_updates(source, station_recs, output, station_config, None, False)
        updated = openpyxl.load_workbook(output)
        prices = {(row[0], row[3]): row[9] for row in updated["Sheet1"].iter_rows(min_row=5, values_only=True)}
        assert_equal(prices[("CDMV", "WR2")], 69, "station recommendation reaches its own seeded zone")
        assert_equal(prices[("EDMV", "WR2")], 70, "station preserves premium rule")
        assert_equal(prices[("PDAH", "WR2")], 100, "excluded station class remains unchanged")
        assert_equal(prices[("CDMV", "WR1")], 100, "station recommendation does not affect downtown")
        assert_equal(station_summary["zone_seeding"]["seeded_row_count"], 3, "zone seeding appears in audit summary")
        updated.close()

    with tempfile.TemporaryDirectory() as tmp:
        tmpdir = Path(tmp)
        workbook_path = tmpdir / "rates.xlsx"
        recommendations_path = tmpdir / "pricing-recommendations.json"
        output_path = tmpdir / "rates-updated.xlsx"
        import_output_path = tmpdir / "rates-import-ready.xlsx"
        build_workbook(workbook_path)

        recommendations_path.write_text(
            json.dumps(
                {
                    "recommendations": [
                        {
                            "action": "increase",
                            "recommendation_type": "top1_gap",
                            "reason": "MM Cars Rental jest top1, a top2 jest drozszy o co najmniej 10 PLN/dzien; cel to 1 PLN ponizej top2.",
                            "location": "Warsaw",
                            "start_date": "2026-07-10",
                            "rental_days": 2,
                            "suggested_rate_pln_day": 81,
                            "mm_rate_pln_day": 70,
                            "benchmark_provider": "Flex To Go",
                            "benchmark_rate_pln_day": 82,
                            "scenario_id": "2026-07-10-2",
                        },
                        {
                            "action": "decrease",
                            "recommendation_type": "top1_undercut",
                            "reason": "MM Cars Rental jest top2 i brakuje mniej niz 10 PLN/dzien, zeby zostac top1; cel to 1 PLN ponizej top1.",
                            "location": "Warsaw",
                            "start_date": "2026-07-10",
                            "rental_days": 21,
                            "suggested_rate_pln_day": 80,
                            "mm_rate_pln_day": 120,
                            "benchmark_provider": "Flex To Go",
                            "benchmark_rate_pln_day": 101,
                            "scenario_id": "2026-07-10-21",
                        },
                        {
                            "action": "decrease",
                            "recommendation_type": "top1_undercut",
                            "reason": "MM Cars Rental jest top2 i brakuje mniej niz 10 PLN/dzien, zeby zostac top1; cel to 1 PLN ponizej top1.",
                            "location": "Warsaw",
                            "start_date": "2026-07-11",
                            "rental_days": 2,
                            "suggested_rate_pln_day": 60,
                            "mm_rate_pln_day": 90,
                            "benchmark_provider": "Car24",
                            "benchmark_rate_pln_day": 61,
                            "scenario_id": "2026-07-11-2",
                        },
                        {
                            "action": "decrease",
                            "recommendation_type": "top3_small_decrease",
                            "reason": "Cel top3 wymaga roznicy mniejszej niz 10 PLN/dzien; cel to 1 PLN ponizej top3.",
                            "location": "Warsaw",
                            "start_date": "2026-07-25",
                            "rental_days": 8,
                            "suggested_rate_pln_day": 90,
                            "mm_rate_pln_day": 120,
                            "benchmark_provider": "Kaizen Rent",
                            "benchmark_rate_pln_day": 91,
                            "scenario_id": "2026-07-25-8",
                        }
                    ]
                }
            ),
            encoding="utf-8",
        )

        config = merge_fixture_config(
            {
                "location_zones": {"Warsaw": ["WA1"]},
                "max_recommendation_duration_days": 35,
                "duration_band_evidence_max_days": None,
                "minimum_rates": {"scoped_overrides": []},
            }
        )

        summary = apply_updates(
            workbook_path=workbook_path,
            recommendations_path=recommendations_path,
            output_path=output_path,
            config=config,
            cli_groups=None,
            dry_run=False,
            import_output_path=import_output_path,
        )

        limited_output_path = tmpdir / "rates-over-limit.xlsx"
        limited_import_path = tmpdir / "rates-import-over-limit.xlsx"
        try:
            apply_updates(
                workbook_path=workbook_path,
                recommendations_path=recommendations_path,
                output_path=limited_output_path,
                config=merge_fixture_config({
                    "location_zones": {"Warsaw": ["WA1"]},
                    "max_recommendation_duration_days": 35,
                    "max_import_rows": 13,
                }),
                cli_groups=None,
                dry_run=False,
                import_output_path=limited_import_path,
            )
            raise AssertionError("workbook above the broker row limit should fail")
        except ValueError as error:
            assert "row limit exceeded" in str(error)
        assert_equal(limited_output_path.exists(), False, "over-limit recommendation workbook is not saved")
        assert_equal(limited_import_path.exists(), False, "over-limit import workbook is not saved")

        assert_equal(summary["change_count"], 12, "change_count")
        assert_equal(summary["group_price_parity_change_count"], 0, "group_price_parity_change_count")
        assert_equal(summary["group_price_parity_scope_count"], 4, "group_price_parity_scope_count")
        assert_equal(summary["import_output"], str(import_output_path), "import output path")
        assert_equal(summary["max_import_rows"], None, "summary import row limit disabled")
        assert_equal(summary["import_row_count"], 14, "summary import row count")
        assert_equal(
            summary["recommendation_date_scope"],
            {"start_date": "2026-07-10", "end_date": "2026-07-25", "date_count": 3},
            "summary recommendation date scope",
        )
        assert_equal(summary["normalized_pickup_end_count"], 10, "normalized_pickup_end_count")
        assert_equal(summary["synced_booking_end_count"], 4, "synced_booking_end_count")
        updated = openpyxl.load_workbook(output_path)
        ws = updated["Sheet1"]
        changed_ws = updated["Changed Positions"]
        assert_equal(
            updated.sheetnames,
            ["Sheet1", "Changed Positions", "Recommendations Review", "Validation"],
            "workbook sheets",
        )
        assert str(ws["A4"].fill.fgColor.rgb).endswith("1F4E78")
        review_ws = updated["Recommendations Review"]
        validation_ws = updated["Validation"]
        assert_equal(
            [tuple("" if value is None else value for value in row)
             for row in validation_ws.iter_rows(min_row=2, values_only=True)],
            [(item["check"], item["status"], item["issue_count"], item["details"])
             for item in summary["validation"]],
            "validation sheet matches the checks returned in the summary",
        )
        import_ready = openpyxl.load_workbook(import_output_path)
        for book in (updated, import_ready):
            for sheet in book.worksheets:
                assert_equal(sheet.freeze_panes, None, f"no frozen panes in {sheet.title}")
        assert_equal(import_ready.sheetnames, ["Sheet1"], "import-ready workbook sheets")
        import_ready_ws = import_ready["Sheet1"]
        assert_equal(import_ready_ws["J5"].value, 81, "import-ready updated rate")
        assert_equal(import_ready_ws["N5"].value, 100, "import-ready long duration minimum")
        assert_equal(ws.max_row, 14, "main import sheet row count")
        assert_equal(ws["J5"].value, 81, "updated rate")
        assert_equal(ws["J6"].value, ws["J7"].value, "CGAV rate equals CWAV")
        assert_equal(ws["N6"].value, ws["N7"].value, "CGAV long-duration rate equals CWAV")
        assert_equal(ws["J7"].value, 81, "CWAV parity rate")
        assert_equal(ws["J8"].value, 82, "EDMV adjusted rate")
        assert_equal(ws["J9"].value, 70, "excluded FVMD rate")
        assert_equal(ws["J10"].value, 70, "excluded SWAV rate")
        assert_equal(ws["I7"].value, 160, "CWAV duration 1 rate outside recommendations is unchanged")
        assert_equal(ws["I8"].value, 160, "EDMV duration 1 rate outside recommendations is unchanged")
        assert_equal(ws["I9"].value, 160, "excluded FVMD duration 1 rate")
        assert_equal(ws["K7"].value, 80, "CWAV duration 3-4 rate outside recommendations is unchanged")
        assert_equal(ws["K8"].value, 80, "EDMV duration 3-4 rate outside recommendations is unchanged")
        assert_equal(ws["N5"].value, 100, "long duration minimum")
        assert_equal(ws["N7"].value, 100, "long duration minimum for CWAV")
        assert_equal(ws["N8"].value, 101, "long duration minimum with EDMV adjustment")
        assert_equal(ws["N9"].value, 120, "excluded FVMD long duration rate")
        assert_equal(ws["J11"].value, 70, "global minimum")
        assert_equal(ws["J12"].value, 71, "global minimum with EDMV adjustment")
        assert_equal(ws["M13"].value, 115, "seasonal duration minimum")
        assert_equal(ws["M14"].value, 116, "seasonal duration minimum with EDMV adjustment")
        assert_equal(ws["H5"].value, ws["G5"].value, "pickup end normalized for CDMV")
        assert_equal(ws["H6"].value, ws["G6"].value, "pickup end normalized for CGAV")
        for row in range(5, 15):
            assert_equal(ws.cell(row, 6).value, ws.cell(row, 8).value, f"booking end equals pickup end in row {row}")
        assert_equal(rgb(ws["J5"]), "A9D18E", "increase color uses a stepped green scale")
        assert_not_equal(rgb(ws["J11"]), rgb(ws["M13"]), "larger decrease uses a stronger red")
        assert ws["J5"].comment is not None
        assert_equal(
            ws["J5"].comment.text,
            "Poprzednia stawka: 70 PLN\nNowa stawka: 81 PLN\nZmiana: +11 PLN\nCel na stronie: 81 PLN\nPrognoza na stronie: 81 PLN",
            "short Sheet1 comment",
        )
        assert ws["J8"].comment is not None
        assert_equal(
            ws["J8"].comment.text,
            "Poprzednia stawka: 70 PLN\nNowa stawka: 82 PLN\nZmiana: +12 PLN\nCel na stronie: 81 PLN\nPrognoza na stronie: 82 PLN\nCel rankingowy: wymaga kontroli",
            "short adjusted Sheet1 comment",
        )
        assert "brutto/dzien" not in ws["N5"].comment.text
        assert ws["J6"].comment is not None
        assert_equal(changed_ws["A1"].value, "Legenda", "changed sheet legend title")
        assert_equal(changed_ws["A2"].value, "Top1 gap", "top1 legend label")
        assert "co najmniej 10 PLN" in changed_ws["B2"].value
        assert_equal(rgb(changed_ws["A2"]), "9DC3E6", "top1 legend color")
        assert_equal(changed_ws["A3"].value, "Male obnizenie top3", "top3 legend label")
        assert_equal(rgb(changed_ws["A3"]), "FFC7CE", "top3 legend color")
        assert_equal(changed_ws["A4"].value, "Przebicie top1", "top1 undercut legend label")
        assert_equal(rgb(changed_ws["A4"]), "F4B183", "top1 undercut legend color")
        assert_equal(changed_ws["A5"].value, "Hierarchia i scalanie", "pricing hierarchy and duration aggregation legend label")
        assert_equal(changed_ws["A6"].value, "Kontrola celu", "target verification legend label")
        assert_equal(changed_ws["A9"].value, "Floor cenowy", "floor legend label")
        assert "Floor cenowy" in changed_ws["B9"].value
        assert_equal(changed_ws["O15"].value, "Komentarz zmiany", "changed sheet comment header")
        assert_equal(changed_ws.max_row, 20, "changed sheet row count")
        assert_equal(changed_ws["A16"].value, "CDMV, CGAV, CWAV", "first changed group set")
        assert "Powod rekomendacji: MM Cars Rental jest na 1 miejscu" in changed_ws["O16"].value
        assert "co najmniej 10 PLN" in changed_ws["O16"].value
        assert "Co pozwoli osiagnac: utrzymanie top1" in changed_ws["O16"].value
        assert "Poprzednia stawka: 70 PLN" in changed_ws["O16"].value
        assert "Nowa stawka: 81 PLN" in changed_ws["O16"].value
        assert "Zmiana: +11 PLN" in changed_ws["O16"].value
        assert "brutto/dzien" not in changed_ws["O16"].value
        assert_equal(changed_ws["J16"].value, 81, "grouped base rate cell")
        assert "Co pozwoli osiagnac: cel rankingowy nie jest gwarantowany" in changed_ws["O20"].value
        assert "Minimum sezonowe" not in changed_ws["O20"].value
        assert_equal(rgb(changed_ws["O16"]), "9DC3E6", "top1 gap row is blue")
        assert_equal(rgb(changed_ws["O17"]), "F4B183", "top1 undercut row is orange")
        assert_equal(rgb(changed_ws["O20"]), "FFC7CE", "top3 small decrease row is red")
        assert changed_ws["O16"].comment is not None
        for row in range(1, changed_ws.max_row + 1):
            for col in range(1, 15):
                assert changed_ws.cell(row, col).comment is None
        changed_groups = {changed_ws.cell(row, 1).value for row in range(16, changed_ws.max_row + 1)}
        assert "FVMD" not in ",".join(changed_groups)
        assert "SWAV" not in ",".join(changed_groups)
        assert_equal(review_ws["A1"].value, "Akceptacja?", "review header")
        assert_equal(review_ws["B1"].value, "Status", "review status header")
        assert_equal(review_ws.max_row, 6, "review row count")
        assert_equal(review_ws["D2"].value, "Warsaw", "review location")
        assert_equal(review_ws["F2"].value, "CDMV, CGAV, CWAV", "review grouped groups")
        assert review_ws["C2"].value == "OK"
        validation_rows = {
            validation_ws.cell(row, 1).value: validation_ws.cell(row, 2).value
            for row in range(2, validation_ws.max_row + 1)
        }
        assert_equal(validation_rows["Booking end date = Pickup end date"], "OK", "booking date validation")
        assert_equal(validation_rows["Pickup end date = Pickup start date"], "OK", "pickup date validation")
        assert_equal(validation_rows["Puste stawki w kolumnach duration"], "OK", "blank rate validation")
        assert_equal(validation_rows["Zmienione stawki ponizej floor cenowego"], "OK", "floor validation")

        exact_location_workbook_path = tmpdir / "exact-location-rates.xlsx"
        exact_location_recommendations_path = tmpdir / "exact-location-recommendations.json"
        exact_location_output_path = tmpdir / "exact-location-rates-updated.xlsx"
        build_minimal_workbook(
            exact_location_workbook_path,
            [
                ["CDMV", None, None, "WA1", "09-06-26", "20-06-26", "20-06-26", "20-06-26", 160, 70, 80, 90, 100, 120],
                ["CDMV", None, None, "WA2", "09-06-26", "20-06-26", "20-06-26", "20-06-26", 160, 70, 80, 90, 100, 120],
            ],
        )
        exact_location_recommendations_path.write_text(
            json.dumps(
                {
                    "recommendations": [
                        {
                            "action": "increase",
                            "recommendation_type": "top1_gap",
                            "location": "Warsaw West Train Station",
                            "start_date": "2026-06-20",
                            "rental_days": 2,
                            "suggested_rate_pln_day": 90,
                            "mm_rate_pln_day": 70,
                            "benchmark_provider": "GO Rental Cars",
                            "benchmark_rate_pln_day": 91,
                            "scenario_id": "exact-location-2026-06-20-2",
                        }
                    ]
                }
            ),
            encoding="utf-8",
        )
        exact_location_summary = apply_updates(
            workbook_path=exact_location_workbook_path,
            recommendations_path=exact_location_recommendations_path,
            output_path=exact_location_output_path,
            config=merge_fixture_config(
                {
                    "location_zones": example_config["location_zones"],
                    "pickup_date_expansion": {"enabled": False},
                }
            ),
            cli_groups=None,
            dry_run=False,
        )
        exact_location_updated = openpyxl.load_workbook(exact_location_output_path)
        exact_location_ws = exact_location_updated["Sheet1"]
        assert_equal(exact_location_summary["change_count"], 1, "exact location updates only one zone")
        assert_equal(exact_location_ws["J5"].value, 90, "WA1 exact location update")
        assert_equal(exact_location_ws["J6"].value, 70, "WA2 is not changed by WA1 exact location")

        dedup_workbook_path = tmpdir / "dedup-rates.xlsx"
        dedup_recommendations_path = tmpdir / "dedup-recommendations.json"
        dedup_output_path = tmpdir / "dedup-rates-updated.xlsx"
        build_minimal_workbook(
            dedup_workbook_path,
            [
                ["CDMV", None, None, "WA1", "09-06-26", "10-06-26", "10-06-26", "11-06-26", 160, 70, 80, 90, 100, 120],
                ["MDMR", None, None, "WA1", "09-06-26", "10-06-26", "10-06-26", "11-06-26", 160, 70, 80, 90, 100, 120],
            ],
        )
        dedup_recommendations_path.write_text(
            json.dumps(
                {
                    "recommendations": [
                        {
                            "action": "increase",
                            "recommendation_type": "top1_gap",
                            "reason": "MM Cars Rental jest top1, a top2 jest drozszy o co najmniej 10 PLN/dzien; cel to 1 PLN ponizej top2.",
                            "location": "Warsaw",
                            "start_date": "2026-06-10",
                            "rental_days": 2,
                            "suggested_rate_pln_day": 81,
                            "mm_rate_pln_day": 70,
                            "benchmark_provider": "Flex To Go",
                            "benchmark_rate_pln_day": 82,
                            "scenario_id": "dedup-2026-06-10-2",
                        }
                    ]
                }
            ),
            encoding="utf-8",
        )
        dedup_summary = apply_updates(
            workbook_path=dedup_workbook_path,
            recommendations_path=dedup_recommendations_path,
            output_path=dedup_output_path,
            config=merge_fixture_config({"apply_groups": ["CDMV", "MDMR"], "location_zones": {"Warsaw": ["WA1"]}}),
            cli_groups=None,
            dry_run=False,
        )
        assert_equal(dedup_summary["change_count"], 2, "deduplicated change count")
        dedup_updated = openpyxl.load_workbook(dedup_output_path)
        dedup_changed_ws = dedup_updated["Changed Positions"]
        assert_equal(dedup_changed_ws.max_row, 16, "deduplicated changed sheet row count")
        assert_equal(dedup_changed_ws["A16"].value, "CDMV, MDMR", "deduplicated group list")
        assert_equal(dedup_changed_ws["J16"].value, 81, "deduplicated changed rate cell")
        assert "70 PLN; 70 PLN" not in dedup_changed_ws["O16"].value
        assert "81 PLN; 81 PLN" not in dedup_changed_ws["O16"].value
        assert "+11 PLN; +11 PLN" not in dedup_changed_ws["O16"].value

        accepted_only_workbook_path = tmpdir / "accepted-only-rates.xlsx"
        accepted_only_recommendations_path = tmpdir / "accepted-only-recommendations.json"
        accepted_only_output_path = tmpdir / "accepted-only-rates-updated.xlsx"
        build_minimal_workbook(
            accepted_only_workbook_path,
            [
                ["CDMV", None, None, "WA1", "09-06-26", "10-06-26", "10-06-26", "11-06-26", 160, 70, 80, 90, 100, 120],
            ],
        )
        accepted_only_recommendations_path.write_text(
            json.dumps(
                {
                    "recommendations": [
                        {
                            "action": "increase",
                            "accepted": True,
                            "location": "Warsaw",
                            "start_date": "2026-06-10",
                            "rental_days": 2,
                            "suggested_rate_pln_day": 85,
                        },
                        {
                            "action": "increase",
                            "accepted": False,
                            "location": "Warsaw",
                            "start_date": "2026-06-10",
                            "rental_days": 3,
                            "suggested_rate_pln_day": 95,
                        },
                    ]
                }
            ),
            encoding="utf-8",
        )
        accepted_only_summary = apply_updates(
            workbook_path=accepted_only_workbook_path,
            recommendations_path=accepted_only_recommendations_path,
            output_path=accepted_only_output_path,
            config=merge_fixture_config({"location_zones": {"Warsaw": ["WA1"]}}),
            cli_groups=None,
            dry_run=False,
            accepted_only=True,
        )
        assert_equal(accepted_only_summary["accepted_target_count"], 1, "accepted-only target count")
        assert_equal(accepted_only_summary["filtered_unaccepted_target_count"], 1, "filtered target count")
        accepted_only_updated = openpyxl.load_workbook(accepted_only_output_path)
        accepted_only_ws = accepted_only_updated["Sheet1"]
        assert_equal(accepted_only_ws["J5"].value, 85, "accepted recommendation applied")
        assert_equal(accepted_only_ws["K5"].value, 80, "unaccepted recommendation skipped")

        acceptance_review_path = tmpdir / "acceptance-review.xlsx"
        acceptance_review = openpyxl.Workbook()
        acceptance_review_ws = acceptance_review.active
        acceptance_review_ws.title = "Recommendations Review"
        acceptance_review_ws.append(["Akceptacja?", "Lokalizacja", "Data odbioru", "Przedzial duration", "ID scenariusza"])
        acceptance_review_ws.append(["YES", "Warsaw", "2026-06-10", "2", ""])
        acceptance_review.save(acceptance_review_path)

        acceptance_workbook_path = tmpdir / "acceptance-rates.xlsx"
        acceptance_recommendations_path = tmpdir / "acceptance-recommendations.json"
        acceptance_output_path = tmpdir / "acceptance-rates-updated.xlsx"
        build_minimal_workbook(
            acceptance_workbook_path,
            [
                ["CDMV", None, None, "WA1", "09-06-26", "10-06-26", "10-06-26", "11-06-26", 160, 70, 80, 90, 100, 120],
            ],
        )
        acceptance_recommendations_path.write_text(
            json.dumps(
                {
                    "recommendations": [
                        {
                            "action": "increase",
                            "location": "Warsaw",
                            "start_date": "2026-06-10",
                            "rental_days": 2,
                            "suggested_rate_pln_day": 86,
                        },
                        {
                            "action": "increase",
                            "location": "Warsaw",
                            "start_date": "2026-06-10",
                            "rental_days": 3,
                            "suggested_rate_pln_day": 96,
                        },
                    ]
                }
            ),
            encoding="utf-8",
        )
        acceptance_summary = apply_updates(
            workbook_path=acceptance_workbook_path,
            recommendations_path=acceptance_recommendations_path,
            output_path=acceptance_output_path,
            config=merge_fixture_config({"location_zones": {"Warsaw": ["WA1"]}}),
            cli_groups=None,
            dry_run=False,
            accepted_only=True,
            acceptance_workbook_path=acceptance_review_path,
        )
        assert_equal(acceptance_summary["accepted_target_count"], 1, "acceptance workbook target count")
        acceptance_updated = openpyxl.load_workbook(acceptance_output_path)
        acceptance_ws = acceptance_updated["Sheet1"]
        assert_equal(acceptance_ws["J5"].value, 86, "acceptance workbook recommendation applied")
        assert_equal(acceptance_ws["K5"].value, 80, "non-accepted workbook recommendation skipped")

        expansion_workbook_path = tmpdir / "expansion-rates.xlsx"
        expansion_recommendations_path = tmpdir / "expansion-recommendations.json"
        expansion_output_path = tmpdir / "expansion-rates-updated.xlsx"
        build_minimal_workbook(
            expansion_workbook_path,
            [
                ["CDMV", None, None, "WA1", "09-06-26", "10-06-26", "10-06-26", "10-06-26", 155, 65, 75, 85, 95, 115],
                ["CDMV", None, None, "WA1", "09-06-26", "10-06-26", "10-06-26", "12-06-26", 160, 70, 80, 90, 100, 120],
                ["CDMV", None, None, "WA1", "09-06-26", "13-06-26", "13-06-26", "13-06-26", 165, 75, 85, 95, 105, 125],
            ],
        )
        expansion_before = openpyxl.load_workbook(expansion_workbook_path)
        expansion_before_snapshot = header_rows_snapshot(expansion_before["Sheet1"])
        expansion_recommendations_path.write_text(
            json.dumps(
                {
                    "recommendations": [
                        {
                            "action": "decrease",
                            "recommendation_type": "top1_undercut",
                            "reason": "MM Cars Rental jest top2 i brakuje mniej niz 10 PLN/dzien, zeby zostac top1; cel to 1 PLN ponizej top1.",
                            "location": "Warsaw",
                            "start_date": "2026-06-11",
                            "rental_days": 1,
                            "suggested_rate_pln_day": 75,
                            "mm_rate_pln_day": 160,
                            "benchmark_provider": "Car24",
                            "benchmark_rate_pln_day": 76,
                            "scenario_id": "expansion-2026-06-11-1",
                        },
                        {
                            "action": "increase",
                            "recommendation_type": "top1_gap",
                            "reason": "MM Cars Rental jest top1, a top2 jest drozszy o co najmniej 10 PLN/dzien; cel to 1 PLN ponizej top2.",
                            "location": "Warsaw",
                            "start_date": "2026-06-11",
                            "rental_days": 2,
                            "suggested_rate_pln_day": 81,
                            "mm_rate_pln_day": 70,
                            "benchmark_provider": "Flex To Go",
                            "benchmark_rate_pln_day": 82,
                            "scenario_id": "expansion-2026-06-11-2",
                        },
                    ]
                }
            ),
            encoding="utf-8",
        )
        expansion_summary = apply_updates(
            workbook_path=expansion_workbook_path,
            recommendations_path=expansion_recommendations_path,
            output_path=expansion_output_path,
            config=merge_fixture_config(
                {
                    "location_zones": {"Warsaw": ["WA1"]},
                    "normalize_pickup_end_to_start": False,
                    "pickup_date_expansion": {
                        "enabled": True,
                        "start_date": "2026-06-11",
                        "end_date": "2026-06-12",
                        "drop_rows_before_start_date": True,
                        "drop_rows_after_end_date": True,
                        "time_zone": "Europe/Warsaw",
                    },
                }
            ),
            cli_groups=None,
            dry_run=False,
        )
        assert_equal(expansion_summary["pickup_date_expansion"]["source_row_count"], 1, "expanded source row count")
        assert_equal(expansion_summary["pickup_date_expansion"]["expanded_row_count"], 2, "expanded row count")
        assert_equal(expansion_summary["pickup_date_expansion"]["preserved_out_of_range_row_count"], 0, "preserved source row count")
        assert_equal(expansion_summary["pickup_date_expansion"]["dropped_before_start_row_count"], 2, "past row count")
        assert_equal(expansion_summary["pickup_date_expansion"]["dropped_after_end_row_count"], 1, "future row count")
        assert_equal(expansion_summary["pickup_date_expansion"]["output_row_count"], 2, "full output row count")
        assert_equal(expansion_summary["normalized_pickup_end_count"], 0, "expansion disables pickup end normalization")
        assert_equal(expansion_summary["synced_booking_end_count"], 2, "expanded booking end sync count")
        assert_equal(expansion_summary["change_count"], 2, "expanded duration-specific change count")
        expansion_updated = openpyxl.load_workbook(expansion_output_path)
        expansion_ws = expansion_updated["Sheet1"]
        expansion_after_snapshot = header_rows_snapshot(expansion_ws)
        assert_equal(expansion_after_snapshot, expansion_before_snapshot, "expanded Sheet1 rows 1-4 values and formatting")
        assert_equal(expansion_ws.max_row, 6, "expanded Sheet1 row count")
        assert_equal(expansion_ws["G5"].value, "11-06-26", "first expanded pickup date")
        assert_equal(expansion_ws["H5"].value, "11-06-26", "first expanded pickup end")
        assert_equal(expansion_ws["F5"].value, expansion_ws["H5"].value, "first expanded booking end")
        assert_equal(expansion_ws["G6"].value, "12-06-26", "second expanded pickup date")
        assert_equal(expansion_ws["H6"].value, "12-06-26", "second expanded pickup end")
        assert_equal(expansion_ws["F6"].value, expansion_ws["H6"].value, "unchanged date booking end")
        assert_equal(expansion_ws["I5"].value, 75, "duration 1 rate update")
        assert_equal(expansion_ws["J5"].value, 81, "duration 2 rate update on the same pickup date row")
        assert_equal(expansion_ws["I6"].value, 165, "duration 1 rate does not update a different pickup date")
        assert_equal(expansion_ws["J6"].value, 75, "duration 2 rate does not update a different pickup date")

        partial_range_workbook_path = tmpdir / "partial-range-rates.xlsx"
        partial_range_recommendations_path = tmpdir / "partial-range-recommendations.json"
        partial_range_output_path = tmpdir / "partial-range-updated.xlsx"
        partial_range_recommendations_path.write_text(json.dumps({"recommendations": []}), encoding="utf-8")
        build_minimal_workbook(
            partial_range_workbook_path,
            [["CDMV", None, None, "WA1", "09-06-26", "11-06-26", "11-06-26", "11-06-26", 155, 65, 75, 85, 95, 115]],
        )
        partial_range_summary = apply_updates(
            workbook_path=partial_range_workbook_path,
            recommendations_path=partial_range_recommendations_path,
            output_path=partial_range_output_path,
            config=merge_fixture_config(
                {
                    "pickup_date_expansion": {
                        "enabled": True,
                        "start_date": "2026-06-11",
                        "end_date": "2026-06-12",
                        "drop_rows_before_start_date": True,
                        "drop_rows_after_end_date": True,
                        "time_zone": "Europe/Warsaw",
                    },
                }
            ),
            cli_groups=None,
            dry_run=False,
        )
        assert_equal(
            partial_range_summary["pickup_date_expansion"]["appended_horizon_row_count"],
            1,
            "partial source range is extended through configured end date",
        )
        partial_range_ws = openpyxl.load_workbook(partial_range_output_path)["Sheet1"]
        assert_equal(partial_range_ws.max_row, 6, "partial source range output row count")
        assert_equal(partial_range_ws["G6"].value, "12-06-26", "partial source range final pickup date")
        assert_equal(partial_range_ws["J6"].value, 65, "partial source range carries the latest rate forward")

        internal_gap_workbook_path = tmpdir / "internal-gap-rates.xlsx"
        internal_gap_output_path = tmpdir / "internal-gap-updated.xlsx"
        build_minimal_workbook(
            internal_gap_workbook_path,
            [
                ["CDMV", None, None, "WA1", "09-06-26", "11-06-26", "11-06-26", "11-06-26", 155, 65, 75, 85, 95, 115],
                ["CDMV", None, None, "WA1", "09-06-26", "13-06-26", "13-06-26", "13-06-26", 165, 75, 85, 95, 105, 125],
            ],
        )
        apply_updates(
            workbook_path=internal_gap_workbook_path,
            recommendations_path=partial_range_recommendations_path,
            output_path=internal_gap_output_path,
            config=merge_fixture_config(
                {
                    "pickup_date_expansion": {
                        "enabled": True,
                        "start_date": "2026-06-11",
                        "end_date": "2026-06-14",
                        "drop_rows_before_start_date": True,
                        "drop_rows_after_end_date": True,
                        "time_zone": "Europe/Warsaw",
                    },
                }
            ),
            cli_groups=None,
            dry_run=False,
        )
        internal_gap_ws = openpyxl.load_workbook(internal_gap_output_path)["Sheet1"]
        assert_equal(
            [internal_gap_ws.cell(row, 7).value for row in range(5, internal_gap_ws.max_row + 1)],
            ["11-06-26", "13-06-26", "14-06-26"],
            "internal source gaps are preserved while the horizon is extended",
        )

        aggregate_workbook_path = tmpdir / "aggregate-duration-rates.xlsx"
        aggregate_recommendations_path = tmpdir / "aggregate-duration-recommendations.json"
        aggregate_output_path = tmpdir / "aggregate-duration-updated.xlsx"
        build_minimal_workbook(
            aggregate_workbook_path,
            [["CDMV", None, None, "WA1", "14-07-26", "15-07-26", "15-07-26", "15-07-26", 160, 100, 100, 100, 100, 120]],
        )
        aggregate_recommendations_path.write_text(
            json.dumps(
                {
                    "decisions": [
                        {
                            "action": "increase",
                            "recommendation_type": "top1_gap",
                            "location": "Warsaw",
                            "start_date": "2026-07-15",
                            "rental_days": 3,
                            "suggested_rate_pln_day": 120,
                            "maximum_import_rate_pln_day": 120,
                            "site_cap_rate_pln_day": 120,
                            "broker_markup_multiplier": 1,
                            "data_quality_status": "ok",
                        },
                        {
                            "action": "decrease",
                            "recommendation_type": "top1_undercut",
                            "location": "Warsaw",
                            "start_date": "2026-07-15",
                            "rental_days": 4,
                            "suggested_rate_pln_day": 80,
                            "maximum_import_rate_pln_day": 80,
                            "site_cap_rate_pln_day": 80,
                            "broker_markup_multiplier": 1,
                            "data_quality_status": "ok",
                        },
                    ]
                }
            ),
            encoding="utf-8",
        )
        aggregate_summary = apply_updates(
            workbook_path=aggregate_workbook_path,
            recommendations_path=aggregate_recommendations_path,
            output_path=aggregate_output_path,
            config=merge_fixture_config({"location_zones": {"Warsaw": ["WA1"]}}),
            cli_groups=None,
            dry_run=False,
        )
        aggregate_ws = openpyxl.load_workbook(aggregate_output_path)["Sheet1"]
        assert_equal(aggregate_ws["K5"].value, 80, "duration band uses the most restrictive recommendation")
        assert_equal(aggregate_summary["change_count"], 1, "duration band writes one cell once")
        assert_equal(aggregate_summary["changes"][0]["source_decision_count"], 2, "duration band source count")
        assert_equal(aggregate_summary["changes"][0]["aggregation_conflict"], True, "duration band conflict flag")

        partial_workbook_path = tmpdir / "partial-duration-rates.xlsx"
        partial_recommendations_path = tmpdir / "partial-duration-recommendations.json"
        partial_output_path = tmpdir / "partial-duration-updated.xlsx"
        build_minimal_workbook(
            partial_workbook_path,
            [["CDMV", None, None, "WA1", "14-09-26", "15-09-26", "15-09-26", "15-09-26", 160, 100, 100, 100, 100, 120]],
        )
        partial_recommendations_path.write_text(
            json.dumps(
                {
                    "decisions": [{
                        "action": "increase",
                        "recommendation_type": "top1_gap",
                        "location": "Warsaw",
                        "start_date": "2026-09-15",
                        "rental_days": 8,
                        "suggested_rate_pln_day": 150,
                        "maximum_import_rate_pln_day": 150,
                        "site_cap_rate_pln_day": 150,
                        "broker_markup_multiplier": 1,
                        "data_quality_status": "ok",
                    }]
                }
            ),
            encoding="utf-8",
        )
        partial_summary = apply_updates(
            workbook_path=partial_workbook_path,
            recommendations_path=partial_recommendations_path,
            output_path=partial_output_path,
            config=merge_fixture_config({"location_zones": {"Warsaw": ["WA1"]}}),
            cli_groups=None,
            dry_run=False,
        )
        partial_ws = openpyxl.load_workbook(partial_output_path)["Sheet1"]
        assert_equal(partial_ws["M5"].value, 100, "incomplete duration band does not raise the current rate")
        assert_equal(partial_summary["change_count"], 0, "incomplete duration band increase is skipped")
        assert_equal(partial_summary["skipped_target_count"], 1, "incomplete duration band is reported")

        force_top1_workbook_path = tmpdir / "force-top1-rates.xlsx"
        force_top1_recommendations_path = tmpdir / "force-top1-recommendations.json"
        force_top1_output_path = tmpdir / "force-top1-updated.xlsx"
        build_minimal_workbook(
            force_top1_workbook_path,
            [
                ["CDMV", None, None, "WA1", "14-09-26", "15-09-26", "15-09-26", "15-09-26", 160, 100, 100, 100, 100, 120],
                ["EDMV", None, None, "WA1", "14-09-26", "15-09-26", "15-09-26", "15-09-26", 160, 101, 100, 100, 100, 120],
            ],
        )
        force_top1_recommendations_path.write_text(
            json.dumps(
                {
                    "decisions": [{
                        "action": "decrease",
                        "recommendation_type": "force_top1_undercut",
                        "location": "Warsaw",
                        "start_date": "2026-09-15",
                        "rental_days": 2,
                        "suggested_rate_pln_day": 80,
                        "site_cap_rate_pln_day": 80,
                        "broker_markup_multiplier": 1,
                        "data_quality_status": "ok",
                    }]
                }
            ),
            encoding="utf-8",
        )
        force_top1_summary = apply_updates(
            workbook_path=force_top1_workbook_path,
            recommendations_path=force_top1_recommendations_path,
            output_path=force_top1_output_path,
            config=merge_fixture_config({"location_zones": {"Warsaw": ["WA1"]}}),
            cli_groups=None,
            dry_run=False,
        )
        force_top1_ws = openpyxl.load_workbook(force_top1_output_path)["Sheet1"]
        assert_equal(force_top1_ws["J5"].value, 79, "force top1 reserves premium adjustment in base rate")
        assert_equal(force_top1_ws["J6"].value, 80, "force top1 keeps EDMV below the site cap")
        assert all(
            change["target_achievable"]
            for change in force_top1_summary["changes"]
            if change["recommendation_type"] != "group_parity"
        )

        city_cap_workbook_path = tmpdir / "city-cap-rates.xlsx"
        city_cap_recommendations_path = tmpdir / "city-cap-recommendations.json"
        city_cap_output_path = tmpdir / "city-cap-updated.xlsx"
        parity_groups = ["CDMV", "CWAV", "CWMR", "EDMV"]
        city_cap_rows = []
        for zone, base_rate in (("WA1", 90), ("WALO", 100)):
            for group in parity_groups:
                adjustment = 1 if group == "EDMV" else 0
                city_cap_rows.append([
                    group,
                    None,
                    None,
                    zone,
                    "14-09-26",
                    "15-09-26",
                    "15-09-26",
                    "15-09-26",
                    160,
                    base_rate + adjustment,
                    100,
                    100,
                    100,
                    120,
                ])
        build_minimal_workbook(city_cap_workbook_path, city_cap_rows)
        city_cap_recommendations_path.write_text(
            json.dumps({
                "decisions": [{
                    "action": "increase",
                    "recommendation_type": "top1_gap",
                    "location": "Warsaw Train Station",
                    "start_date": "2026-09-15",
                    "rental_days": 2,
                    "suggested_rate_pln_day": 150,
                    "maximum_import_rate_pln_day": 150,
                    "site_cap_rate_pln_day": 150,
                    "broker_markup_multiplier": 1,
                    "benchmark_provider": "Car24",
                    "benchmark_rate_pln_day": 151,
                    "mm_rate_pln_day": 90,
                    "data_quality_status": "ok",
                    "target_rank": 1,
                }]
            }),
            encoding="utf-8",
        )
        city_cap_summary = apply_updates(
            workbook_path=city_cap_workbook_path,
            recommendations_path=city_cap_recommendations_path,
            output_path=city_cap_output_path,
            config=merge_fixture_config({
                "location_zones": {"Warsaw Train Station": ["WA1"]},
                "city_zone_airport_zones": {"WA1": ["WALO"]},
                "zone_location_labels": {"WALO": "Warsaw Chopin Airport (WAW)"},
            }),
            cli_groups=None,
            dry_run=False,
        )
        city_cap_workbook = openpyxl.load_workbook(city_cap_output_path)
        city_cap_ws = city_cap_workbook["Sheet1"]
        for offset, group in enumerate(parity_groups, start=5):
            expected_rate = 131 if group == "EDMV" else 130
            assert_equal(city_cap_ws.cell(offset, 10).value, expected_rate, f"city cap rate for {group}")
        for offset, group in enumerate(parity_groups, start=5 + len(parity_groups)):
            expected_rate = 101 if group == "EDMV" else 100
            assert_equal(city_cap_ws.cell(offset, 10).value, expected_rate, f"unchanged airport rate for {group}")
        assert_equal(city_cap_summary["city_top1_airport_cap_scope_count"], 1, "city cap scope count")
        assert_equal(city_cap_summary["city_top1_airport_cap_applied_count"], 4, "city cap applied count")
        assert_equal(city_cap_summary["city_top1_airport_cap_violation_count"], 0, "city cap violations")
        assert_equal(city_cap_summary["city_top1_airport_cap_ignored_count"], 0, "compatible floor does not ignore airport cap")
        assert_equal(city_cap_summary["city_top1_airport_cap_ignored_scopes"], [], "compatible cap has no ignored scopes")
        assert "max 130% ceny lotniskowej" in city_cap_ws["J5"].comment.text
        assert_equal(city_cap_workbook["Changed Positions"]["A10"].value, "Limit miasto vs lotnisko", "city cap legend")
        assert "maksymalnie 130%" in city_cap_workbook["Changed Positions"]["B10"].value

        permission_cap_rows = [list(row) for row in city_cap_rows]
        for row in permission_cap_rows:
            if row[3] == "WA1" and row[0] != "CDMV":
                row[9] = 250
        unknown_city_row = list(permission_cap_rows[0])
        unknown_city_row[0], unknown_city_row[9] = "ZZAV", 500
        permission_cap_rows.append(unknown_city_row)
        permission_cap_source = tmpdir / "city-cap-permissions-source.xlsx"
        permission_cap_output = tmpdir / "city-cap-permissions-output.xlsx"
        build_minimal_workbook(permission_cap_source, permission_cap_rows)
        permission_cap_summary = apply_updates(
            workbook_path=permission_cap_source,
            recommendations_path=city_cap_recommendations_path,
            output_path=permission_cap_output,
            config=merge_fixture_config({
                "location_zones": {"Warsaw Train Station": ["WA1"]},
                "city_zone_airport_zones": {"WA1": ["WALO"]},
            }),
            cli_groups="CDMV",
            dry_run=False,
        )
        assert_equal(permission_cap_summary["change_count"], 1, "cap validation respects CLI group selection")
        permission_cap_book = openpyxl.load_workbook(permission_cap_output)
        for row_number, original in enumerate(permission_cap_rows, start=5):
            expected = 130 if original[0] == "CDMV" and original[3] == "WA1" else original[9]
            assert_equal(permission_cap_book["Sheet1"].cell(row_number, 10).value, expected, "unselected and unknown city rates preserved")
        permission_cap_book.close()

        city_cap_out_of_scope_output_path = tmpdir / "city-cap-out-of-scope.xlsx"
        city_cap_out_of_scope_summary = apply_updates(
            workbook_path=city_cap_workbook_path,
            recommendations_path=city_cap_recommendations_path,
            output_path=city_cap_out_of_scope_output_path,
            config=merge_fixture_config({
                "location_zones": {"Warsaw Train Station": ["WA1"]},
                "city_zone_airport_zones": {"WA1": ["WALO"]},
                "pickup_date_expansion": {
                    "enabled": True,
                    "start_date": "2026-09-16",
                    "end_date": "2026-09-16",
                    "drop_rows_before_start_date": True,
                    "drop_rows_after_end_date": True,
                    "time_zone": "Europe/Warsaw",
                },
            }),
            cli_groups=None,
            dry_run=False,
        )
        assert_equal(
            city_cap_out_of_scope_summary["recommendation_out_of_pickup_range_count"],
            1,
            "out-of-range recommendation count",
        )
        assert_equal(city_cap_out_of_scope_summary["city_top1_airport_cap_scope_count"], 0, "out-of-range city cap scope")
        city_cap_out_of_scope_ws = openpyxl.load_workbook(city_cap_out_of_scope_output_path)["Sheet1"]
        assert_equal(
            {parse_date_value(city_cap_out_of_scope_ws.cell(row, 7).value) for row in range(5, city_cap_out_of_scope_ws.max_row + 1)},
            {date(2026, 9, 16)},
            "out-of-range recommendations do not restore removed dates",
        )

        conflict_rows = [list(row) for row in city_cap_rows]
        conflict_rows[1][9] = 112
        for row in conflict_rows:
            if row[3] == "WALO":
                row[10] = 150
        conflict_source = tmpdir / "city-cap-conflict-source.xlsx"
        build_minimal_workbook(conflict_source, conflict_rows)
        conflict_source_book = openpyxl.load_workbook(conflict_source)
        conflict_source_book["Sheet1"]["J5"].fill = PatternFill(fill_type="solid", fgColor="FFF2CC")
        conflict_source_book["Sheet1"]["J5"].comment = Comment("Original baseline note", "Baseline")
        conflict_source_book.save(conflict_source)
        conflict_source_book.close()
        conflict_source_bytes = conflict_source.read_bytes()
        conflict_recommendations = tmpdir / "city-cap-conflict-recommendations.json"
        conflict_decisions = json.loads(city_cap_recommendations_path.read_text())["decisions"]
        conflict_decisions += [
            {**conflict_decisions[0], "rental_days": days, "suggested_rate_pln_day": 140,
             "maximum_import_rate_pln_day": 140, "site_cap_rate_pln_day": 141}
            for days in (3, 4)
        ]
        conflict_recommendations.write_text(json.dumps({"decisions": conflict_decisions}), encoding="utf-8")
        conflict_output = tmpdir / "city-cap-floor-conflict.xlsx"
        conflict_import = tmpdir / "city-cap-floor-conflict-import.xlsx"
        conflict_config = merge_fixture_config({
            "location_zones": {"Warsaw Train Station": ["WA1"]},
            "city_zone_airport_zones": {"WA1": ["WALO"]},
            "minimum_rates": {"global_min_pln_day": 131},
        })
        conflict_summary = apply_updates(
            workbook_path=conflict_source,
            recommendations_path=conflict_recommendations,
            output_path=conflict_output,
            import_output_path=conflict_import,
            config=conflict_config,
            cli_groups=None,
            dry_run=False,
        )
        assert_equal(conflict_summary["city_top1_airport_cap_conflict_count"], 0, "resolved cap is not a blocking conflict")
        assert_equal(conflict_summary["city_top1_airport_cap_conflicts"], [], "resolved cap creates no conflict rows")
        assert_equal(conflict_summary["skipped_target_count"], 0, "floor/cap conflict never skips an otherwise valid recommendation")
        assert_equal(conflict_summary["city_top1_airport_cap_ignored_count"], 1, "ignored cap counted per band, not per class")
        ignored_scope, = conflict_summary["city_top1_airport_cap_ignored_scopes"]
        assert_equal((ignored_scope["zone"], ignored_scope["pickup_date"], ignored_scope["duration_band"]),
                     ("WA1", "2026-09-15", "2"), "resolved cap identifies exact location/date/band")
        assert_equal(ignored_scope["groups"], sorted(legacy_groups), "whole selected parity family ignores cap")
        assert "131" in ignored_scope["reason"] and "130" in ignored_scope["reason"]
        assert_equal(conflict_summary["city_top1_airport_cap_violation_count"], 0, "ignored caps are not violations")
        for change in conflict_summary["changes"]:
            ignored = change["duration_band"] == "2"
            assert_equal(change["city_top1_airport_cap_ignored"], ignored, "cap override stays in conflicting duration band")
            assert_equal(change["city_top1_airport_cap_active"], not ignored, "ignored cap is not active")
            assert_equal(change["target_rank"], 1, "market rank retained after ignoring cap")
            if ignored:
                assert_equal(change["city_top1_airport_cap_ignored_reason"], ignored_scope["reason"], "change explains resolved cap")
                assert_equal(change["city_top1_airport_cap_applied"], False, "ignored cap does not clamp market target")
        for path in (conflict_output, conflict_import):
            book = openpyxl.load_workbook(path)
            sheet = book["Sheet1"]
            assert_equal(sheet.max_row, 12, "all original rate rows preserved")
            assert_not_equal(rgb(sheet["J5"]), "FFF2CC", "applied market change gets updated fill")
            if path == conflict_import:
                assert_equal(sheet["J5"].comment, None, "import removes inherited and generated comments")
            else:
                assert "Nowa stawka: 150 PLN" in sheet["J5"].comment.text
                assert "Limit oddzialu miejskiego" not in sheet["J5"].comment.text
                assert_not_equal(sheet["J5"].comment.text, "Original baseline note", "active recommendation replaces stale baseline comment")
            for row_number, original in enumerate(conflict_rows, start=5):
                expected_market = 151 if original[0] == "EDMV" else 150
                expected = expected_market if original[3] == "WA1" else original[9]
                assert_equal(sheet.cell(row_number, 10).value, expected, "ignored cap permits market target and restores parity")
                expected = 141 if original[0] == "EDMV" else 140
                if original[3] == "WA1":
                    assert_equal(sheet.cell(row_number, 11).value, expected, "unaffected duration band still updated")
                else:
                    assert_equal(sheet.cell(row_number, 11).value, original[10], "airport reference remains unchanged")
                for col in (9, 12, 13, 14):
                    assert_equal(sheet.cell(row_number, col).value, original[col - 1], "unrelated duration rates preserved")
            if path == conflict_import:
                assert_equal(book.sheetnames, ["Sheet1"], "clean import contains only Sheet1")
            else:
                review = book["Recommendations Review"]
                records = [dict(zip(next(review.values), row)) for row in list(review.values)[1:]]
                assert any("pominieto limit" in str(row["Uwagi kontroli"]).lower()
                           and "131" in str(row["Powod"]) and "130" in str(row["Powod"])
                           for row in records), "resolved cap explained on active recommendation review row"
            book.close()
        dry_conflict_summary = apply_updates(
            workbook_path=conflict_source,
            recommendations_path=conflict_recommendations,
            output_path=None,
            config=conflict_config,
            cli_groups=None,
            dry_run=True,
        )
        for field in ("changes", "change_statistics", "skipped_target_count", "city_top1_airport_cap_conflict_count",
                      "city_top1_airport_cap_conflicts", "city_top1_airport_cap_ignored_count", "city_top1_airport_cap_ignored_scopes"):
            assert_equal(dry_conflict_summary[field], conflict_summary[field], f"dry-run/export agree on {field}")
        assert_equal(conflict_source.read_bytes(), conflict_source_bytes, "export and dry-run preserve source workbook bytes")

        premium_conflict_config = merge_fixture_config({
            "location_zones": {"Warsaw Train Station": ["WA1"]},
            "city_zone_airport_zones": {"WA1": ["WALO"]},
            "minimum_rates": {"scoped_overrides": [{
                "zones": ["WA1"], "groups": ["EDMV"],
                "min_days": 2, "max_days": 2, "min_pln_day": 131,
            }]},
        })
        premium_conflict_output = tmpdir / "city-cap-premium-conflict.xlsx"
        premium_conflict_summary = apply_updates(
            workbook_path=conflict_source,
            recommendations_path=city_cap_recommendations_path,
            output_path=premium_conflict_output,
            config=premium_conflict_config,
            cli_groups=None,
            dry_run=False,
        )
        assert_equal(premium_conflict_summary["city_top1_airport_cap_conflict_count"], 0, "premium-only conflict resolved before base classes are written")
        assert_equal(premium_conflict_summary["city_top1_airport_cap_conflicts"], [], "premium-only conflict is not blocking")
        assert_equal(premium_conflict_summary["skipped_target_count"], 0, "premium floor never skips parity family")
        assert_equal(premium_conflict_summary["city_top1_airport_cap_ignored_count"], 1, "premium-only conflict resolves one band")
        assert_equal(premium_conflict_summary["city_top1_airport_cap_ignored_scopes"][0]["groups"],
                     sorted(legacy_groups), "premium-only conflict ignores cap across selected parity family")
        premium_conflict_book = openpyxl.load_workbook(premium_conflict_output)
        for row_number, original in enumerate(conflict_rows, start=5):
            expected = (151 if original[0] == "EDMV" else 150) if original[3] == "WA1" else original[9]
            assert_equal(premium_conflict_book["Sheet1"].cell(row_number, 10).value, expected, "premium-only conflict keeps active market target across parity family")
        premium_conflict_book.close()

        selected_conflict_output = tmpdir / "city-cap-selected-no-conflict.xlsx"
        selected_conflict_summary = apply_updates(
            workbook_path=conflict_source,
            recommendations_path=city_cap_recommendations_path,
            output_path=selected_conflict_output,
            config=premium_conflict_config,
            cli_groups="CDMV",
            dry_run=False,
        )
        assert_equal(selected_conflict_summary["city_top1_airport_cap_conflict_count"], 0, "unselected premium class cannot block an allowed base-class change")
        assert_equal(selected_conflict_summary["city_top1_airport_cap_ignored_count"], 0, "unselected conflict cannot disable selected base cap")
        assert_equal(selected_conflict_summary["city_top1_airport_cap_ignored_scopes"], [], "unselected premium class is absent from resolved scopes")
        selected_conflict_book = openpyxl.load_workbook(selected_conflict_output)
        assert_equal(selected_conflict_book["Sheet1"]["J5"].value, 130, "selected base class respects airport cap")
        assert_equal(selected_conflict_book["Sheet1"]["J8"].value, 91, "unselected premium price preserved")
        selected_conflict_book.close()

        independent_rows = [list(row) for row in conflict_rows]
        independent_rows.append(["MDMR", None, None, "WA1", "14-09-26", "15-09-26",
                                 "15-09-26", "15-09-26", 160, 90, 100, 100, 100, 120])
        independent_source = tmpdir / "city-cap-independent-class.xlsx"
        build_minimal_workbook(independent_source, independent_rows)
        independent_source_bytes = independent_source.read_bytes()
        for conflict_group, minimum, expected_base, expected_premium, expected_independent in (
            ("EDMV", 131, 150, 151, 130),
            ("EDMV", 161, 161, 162, 130),
            ("MDMR", 131, 130, 131, 150),
            ("MDMR", 161, 130, 131, 161),
        ):
            independent_output = tmpdir / f"city-cap-independent-{conflict_group}-{minimum}.xlsx"
            independent_config = merge_fixture_config({
                "apply_groups": ["CDMV", "EDMV", "MDMR"],
                "location_zones": {"Warsaw Train Station": ["WA1"]},
                "city_zone_airport_zones": {"WA1": ["WALO"]},
                "minimum_rates": {"scoped_overrides": [{
                    "zones": ["WA1"], "groups": [conflict_group],
                    "min_days": 2, "max_days": 2, "min_pln_day": minimum,
                }]},
            })
            independent_summary = apply_updates(
                workbook_path=independent_source,
                recommendations_path=city_cap_recommendations_path,
                output_path=independent_output,
                config=independent_config,
                cli_groups=None,
                dry_run=False,
            )
            independent_book = openpyxl.load_workbook(independent_output)
            assert_equal(independent_book["Sheet1"]["J5"].value, expected_base, "parity family unaffected by an independent-class conflict")
            assert_equal(independent_book["Sheet1"]["J8"].value, expected_premium, "premium follows selected parity family only")
            assert_equal(independent_book["Sheet1"]["J13"].value, expected_independent, "independent class unaffected by a parity-family conflict")
            assert_equal(independent_summary["city_top1_airport_cap_conflict_count"], 0, "resolved independent/parity cap never blocks")
            assert_equal(independent_summary["city_top1_airport_cap_conflicts"], [], "resolved cap has no blocking conflict record")
            assert_equal(independent_summary["skipped_target_count"], 0, "valid independent and parity targets remain active")
            assert_equal(independent_summary["city_top1_airport_cap_ignored_count"], 1, "independent/parity override counted per band")
            expected_ignored = ["CDMV", "EDMV"] if conflict_group == "EDMV" else ["MDMR"]
            scope, = independent_summary["city_top1_airport_cap_ignored_scopes"]
            assert_equal(scope["groups"], expected_ignored, "ignored groups contain only selected affected family or independent class")
            assert scope["reason"]
            for change in independent_summary["changes"]:
                ignored = change["group"] in expected_ignored
                assert_equal(change["city_top1_airport_cap_ignored"], ignored, "independent and parity cap decisions are separate")
                assert_equal(change["city_top1_airport_cap_active"], not ignored, "nonconflicting classes keep active cap")
                assert_equal(change["city_top1_airport_cap_applied"], not ignored, "nonconflicting classes remain clamped")
                assert_equal(change["target_rank"], 1, "all selected class targets keep rank")
                if ignored:
                    assert_equal(change["city_top1_airport_cap_ignored_reason"], scope["reason"], "ignored class carries resolved reason")
                else:
                    assert_equal(change["city_top1_airport_cap_ignored_reason"], "", "clamped class does not claim a cap override")
            independent_book.close()
            dry_independent = apply_updates(independent_source, city_cap_recommendations_path, None,
                                            independent_config, cli_groups=None, dry_run=True)
            for field in ("changes", "city_top1_airport_cap_ignored_count", "city_top1_airport_cap_ignored_scopes"):
                assert_equal(dry_independent[field], independent_summary[field], f"independent/parity dry-run agrees on {field}")
        assert_equal(independent_source.read_bytes(), independent_source_bytes, "independent class tests preserve source bytes")
        assert_equal(conflict_source.read_bytes(), conflict_source_bytes, "premium and selection fixtures preserve source bytes")

        city_only_workbook_path = tmpdir / "city-cap-missing-airport.xlsx"
        build_minimal_workbook(city_only_workbook_path, city_cap_rows[:len(parity_groups)])
        try:
            apply_updates(
                workbook_path=city_only_workbook_path,
                recommendations_path=city_cap_recommendations_path,
                output_path=tmpdir / "city-cap-missing-airport-output.xlsx",
                config=merge_fixture_config({
                    "location_zones": {"Warsaw Train Station": ["WA1"]},
                    "city_zone_airport_zones": {"WA1": ["WALO"]},
                }),
                cli_groups=None,
                dry_run=False,
            )
            raise AssertionError("missing airport reference should block the workbook")
        except ValueError as error:
            assert "Missing airport rate required" in str(error)

        expired_config = merge_fixture_config(
            {
                "location_zones": {"Warsaw": ["WA1"]},
                "pickup_date_expansion": {
                    "enabled": True,
                    "start_date": "2027-02-01",
                    "end_date": "2027-01-31",
                    "time_zone": "Europe/Warsaw",
                },
            }
        )
        try:
            apply_updates(
                workbook_path=aggregate_workbook_path,
                recommendations_path=aggregate_recommendations_path,
                output_path=tmpdir / "expired-output.xlsx",
                config=expired_config,
                cli_groups=None,
                dry_run=False,
            )
            raise AssertionError("expired pickup range should fail before modifying Sheet1")
        except ValueError as error:
            assert "Sheet1 was not modified" in str(error)


def _workbook_exact_snapshot(path: Path) -> dict:
    """Capture values, exact Python types, number_formats, styles, comments and metadata."""
    from openpyxl.styles.numbers import BUILTIN_FORMATS
    from openpyxl.xml.functions import tostring as opx_tostring

    wb = openpyxl.load_workbook(path)
    try:
        style_cache = {}

        def style_sig(sa):
            key = tuple(sa)
            if key not in style_cache:
                nf_id = sa.numFmtId
                nf = BUILTIN_FORMATS.get(nf_id, "General") if nf_id < 164 else wb._number_formats[nf_id - 164]
                style_cache[key] = (
                    nf,
                    opx_tostring(wb._fills[sa.fillId].to_tree()),
                    opx_tostring(wb._fonts[sa.fontId].to_tree()),
                    opx_tostring(wb._borders[sa.borderId].to_tree()),
                    opx_tostring(wb._alignments[sa.alignmentId].to_tree()),
                    opx_tostring(wb._protections[sa.protectionId].to_tree()),
                )
            return style_cache[key]

        default_sig = style_sig(wb._cell_styles[0])
        sheets = {}
        for name in wb.sheetnames:
            ws = wb[name]
            cells = {}
            for coord, cell in sorted(ws._cells.items()):
                sig = style_sig(cell._style) if cell.has_style else default_sig
                c_obj = cell._comment if type(cell) is openpyxl.cell.cell.Cell else getattr(cell, "comment", None)
                comment = (c_obj.text, c_obj.author) if c_obj else None
                cells[coord] = (cell._value, type(cell._value).__name__, sig, comment)
            sheets[name] = {
                "dims": (ws.max_row, ws.max_column),
                "merged": sorted(str(rng) for rng in ws.merged_cells.ranges),
                "freeze_panes": ws.freeze_panes,
                "auto_filter": ws.auto_filter.ref,
                "col_widths": {
                    k: (round(v.width, 4) if v.width else None, bool(v.hidden))
                    for k, v in ws.column_dimensions.items() if v.width or v.hidden
                },
                "row_dims": {
                    k: (v.height, bool(v.hidden), int(v.outlineLevel or 0))
                    for k, v in ws.row_dimensions.items() if v.height is not None or v.hidden or v.outlineLevel
                },
                "cells": cells,
            }
        return {"sheetnames": list(wb.sheetnames), "sheets": sheets}
    finally:
        wb.close()


def _build_shared_strings_workbook(path: Path) -> None:
    """Build a minimal Sheet1 workbook with x: prefix, sharedStrings.xml, and numFmtId=164 ('')."""

    with zipfile.ZipFile(ROOT / "input/mm-cars-rental-rates-inclusive-fp.xlsx", "r") as zin:
        s1_str = zin.read("xl/worksheets/sheet1.xml").decode("utf-8")
        # Keep rows 1..4 and first 6 data rows from production workbook so styles/sharedStrings match production.
        end_row10 = s1_str.index('<x:row r="11"')
        end_sd = s1_str.index("</x:sheetData>")
        trimmed = (s1_str[:end_row10] + s1_str[end_sd:]).encode("utf-8")
        with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zout:
            for info in zin.infolist():
                zout.writestr(info.filename, trimmed if info.filename == "xl/worksheets/sheet1.xml" else zin.read(info.filename))


def test_fast_io_and_parity():
    from openpyxl.chart import BarChart, Reference
    from tools.excel_fast_io import fast_load_workbook, fast_save_workbook

    with tempfile.TemporaryDirectory() as tmp:
        tmpdir = Path(tmp)

        # 1. Fast load + fast save parity on production-format sharedStrings workbook (with numFmtId=164 '').
        ss_wb_path = tmpdir / "shared-strings-prod-slice.xlsx"
        _build_shared_strings_workbook(ss_wb_path)
        wb_fast, used_fast = fast_load_workbook(ss_wb_path, sheet_name="Sheet1", data_start_row=5, return_meta=True)
        assert_equal(used_fast, True, "sharedStrings single-sheet workbook uses fast XML reader")
        wb_std = openpyxl.load_workbook(ss_wb_path)

        # Mutate identical float/int/whitespace/special-char values & comments on both workbooks.
        for wb in (wb_fast, wb_std):
            ws = wb["Sheet1"]
            ws["I5"].value = 150.0  # float integer -> must serialize identically to openpyxl ('150' -> int)
            ws["J5"].value = 123.45
            ws["K5"].value = round(100 / 3, 6)
            ws["B5"].value = "  padded & <tag>  "
            ws["I5"].comment = Comment("Komentarz & <test>\nDruga linia", "Codex")
            # Add a second sheet with default StyleArray() (General vs '' parity check)
            ws2 = wb.create_sheet("Review")
            ws2["A1"] = "Plain"
            ws2["B1"] = ""
            ws2["C1"] = 42.0
            ws2["D1"] = 42.75
            ws2["B1"].alignment = openpyxl.styles.Alignment(wrap_text=True, vertical="top")

        fast_out = tmpdir / "fast-out.xlsx"
        std_out = tmpdir / "std-out.xlsx"
        save_meta = fast_save_workbook(wb_fast, fast_out, capture_clean_sheet="Sheet1")
        assert save_meta and save_meta.get("used_fast_path") is True, "fast_save_workbook should use fast path"
        assert "clean_sheet_bytes" in save_meta, "capture_clean_sheet should return Sheet1 XML bytes"
        wb_std.save(std_out)
        engine.validate_workbook_relationships(fast_out)
        assert_equal(
            _workbook_exact_snapshot(fast_out),
            _workbook_exact_snapshot(std_out),
            "fast_load_workbook + fast_save_workbook exact parity (values, types, '' vs General, floats, comments)",
        )
        wb_fast.close()
        wb_std.close()

        # GOOD TEST: MergedCell placeholders (A1:H1, E2:H2, E3:H3) loaded via standard openpyxl.load_workbook
        # must serialize cleanly via fast_save_workbook (without fallback) and never access private Cell._comment
        # or Cell._hyperlink attributes that MergedCell lacks on older/strict openpyxl versions.
        from openpyxl.cell.cell import MergedCell

        wb_merged = openpyxl.load_workbook(ss_wb_path)
        ws_merged = wb_merged["Sheet1"]
        merged_cells = [c for c in ws_merged._cells.values() if isinstance(c, MergedCell)]
        assert len(merged_cells) >= 13, f"expected MergedCell placeholders in A1:H1/E2:H2/E3:H3, got {len(merged_cells)}"
        assert_equal(
            sorted(str(rng) for rng in ws_merged.merged_cells.ranges),
            ["A1:H1", "E2:H2", "E3:H3"],
            "merged header ranges present on loaded workbook",
        )
        merged_fast_out = tmpdir / "merged-fast-out.xlsx"
        merged_std_out = tmpdir / "merged-std-out.xlsx"
        merged_meta = fast_save_workbook(wb_merged, merged_fast_out, capture_clean_sheet="Sheet1")
        assert merged_meta and merged_meta.get("used_fast_path") is True, "merged headers must still use fast_save_workbook without fallback"
        wb_merged.save(merged_std_out)
        engine.validate_workbook_relationships(merged_fast_out)
        assert_equal(
            _workbook_exact_snapshot(merged_fast_out),
            _workbook_exact_snapshot(merged_std_out),
            "openpyxl.load_workbook + fast_save_workbook exact parity on merged headers",
        )

        # Simulate older openpyxl MergedCell that has no `_comment` / `_hyperlink` attributes at all.
        class _StrictMergedCell(MergedCell):
            @property
            def _comment(self):
                raise AttributeError("'MergedCell' object has no attribute '_comment'")

            @property
            def _hyperlink(self):
                raise AttributeError("'MergedCell' object has no attribute '_hyperlink'")

        strict_wb = openpyxl.load_workbook(ss_wb_path)
        strict_ws = strict_wb["Sheet1"]
        for key, cell in list(strict_ws._cells.items()):
            if isinstance(cell, MergedCell):
                proxy = _StrictMergedCell(strict_ws, row=cell.row, column=cell.column)
                proxy._style = cell._style
                strict_ws._cells[key] = proxy
        strict_fast_out = tmpdir / "strict-merged-fast.xlsx"
        strict_imp_out = tmpdir / "strict-merged-import.xlsx"
        strict_meta = fast_save_workbook(strict_wb, strict_fast_out, capture_clean_sheet="Sheet1")
        assert strict_meta and strict_meta.get("used_fast_path") is True, "strict MergedCell without _comment must still fast-save"
        engine.save_import_ready_workbook(strict_wb, "Sheet1", strict_imp_out)
        engine.validate_workbook_relationships(strict_fast_out)
        engine.validate_workbook_relationships(strict_imp_out)
        assert_equal(
            _workbook_exact_snapshot(strict_fast_out),
            _workbook_exact_snapshot(merged_std_out),
            "strict MergedCell fast_save_workbook matches standard openpyxl output",
        )
        imp_std_out = tmpdir / "merged-import-std.xlsx"
        engine.clear_frozen_panes(wb_merged)
        wb_merged.save(imp_std_out)
        assert_equal(
            _workbook_exact_snapshot(strict_imp_out),
            _workbook_exact_snapshot(imp_std_out),
            "strict MergedCell save_import_ready_workbook matches standard openpyxl output",
        )
        wb_merged.close()
        strict_wb.close()

        # 2. Automatic fallback checks: inlineStr (openpyxl re-save), multi-sheet, date serial,
        #    formula, hyperlink, and chart.
        resave_path = tmpdir / "resave-inlinestr.xlsx"
        build_workbook(resave_path)
        wb_re, used_re = fast_load_workbook(resave_path, sheet_name="Sheet1", data_start_row=5, return_meta=True)
        assert_equal(used_re, False, "openpyxl inlineStr workbook must fall back to openpyxl.load_workbook")
        wb_re.close()

        # Multi-sheet workbook -> load fallback
        multi_path = tmpdir / "multi-sheet.xlsx"
        wb_multi = openpyxl.load_workbook(ss_wb_path)
        wb_multi.create_sheet("Extra")
        wb_multi.save(multi_path)
        wb_multi.close()
        wb_m, used_m = fast_load_workbook(multi_path, sheet_name="Sheet1", data_start_row=5, return_meta=True)
        assert_equal(used_m, False, "multi-sheet workbook must fall back on load")
        wb_m.close()

        # Formula / hyperlink / chart -> both load fallback and save fallback with 0 diffs
        for kind in ("formula", "hyperlink", "chart"):
            fb_path = tmpdir / f"fallback-{kind}.xlsx"
            build_workbook(fb_path)
            wb_fb = openpyxl.load_workbook(fb_path)
            ws_fb = wb_fb["Sheet1"]
            if kind == "formula":
                ws_fb["B5"] = "=A5"
            elif kind == "hyperlink":
                ws_fb["C5"] = "link"
                ws_fb["C5"].hyperlink = "https://example.com"
            elif kind == "chart":
                chart = BarChart()
                chart.add_data(Reference(ws_fb, min_col=9, min_row=4, max_row=8))
                ws_fb.add_chart(chart, "P2")
            wb_fb.save(fb_path)
            wb_fb.close()

            wb_loaded, used_load = fast_load_workbook(fb_path, sheet_name="Sheet1", data_start_row=5, return_meta=True)
            assert_equal(used_load, False, f"{kind} workbook must fall back on load")
            out_fb_fast = tmpdir / f"fallback-{kind}-fast.xlsx"
            out_fb_std = tmpdir / f"fallback-{kind}-std.xlsx"
            res_fb = fast_save_workbook(wb_loaded, out_fb_fast)
            assert_equal(res_fb, None, f"{kind} workbook must fall back on save")
            wb_loaded.save(out_fb_std)
            wb_loaded.close()
            assert_equal(
                _workbook_exact_snapshot(out_fb_fast),
                _workbook_exact_snapshot(out_fb_std),
                f"{kind} fallback save produces exact parity",
            )

        # 3. FloorIndex equivalence vs uncached get_mandatory_floor / get_mandatory_correction_floor
        prod_cfg = load_config(ROOT / "excel-rate-update.config.example.json")
        prod_cfg["_pricing_rules"] = engine.get_pricing_rules(prod_cfg)
        prod_cfg["_location_type_floors"] = engine.get_location_type_floors(prod_cfg)
        prod_cfg["_mandatory_zone_floors"] = engine.get_mandatory_zone_floors(prod_cfg)
        prod_cfg["_mandatory_group_floors"] = engine.get_mandatory_group_floors(prod_cfg)
        prod_cfg["_mandatory_scoped_floors"] = engine.get_mandatory_scoped_floors(prod_cfg)
        fi = engine.FloorIndex(prod_cfg)
        test_dates = [date(2026, 7, 15), date(2026, 12, 24), date(2027, 1, 1), date(2027, 2, 10)]
        test_zones = ["WA1", "WALO", "SZLO", "GDLO", "KR1"]
        test_groups = ["CDMV", "EDMV", "SWAV", "FVMD", "CFAV"]
        test_bands = [(1, 1), (2, 2), (3, 4), (5, 7), (8, 20), (21, 35)]
        for z in test_zones:
            for g in test_groups:
                for d in test_dates:
                    for lo, hi in test_bands:
                        uncached_m = engine.get_mandatory_floor(z, g, lo, hi, prod_cfg, d)
                        cached_m = fi.mandatory_floor(z, g, lo, hi, d)
                        assert_equal(cached_m, uncached_m, f"FloorIndex.mandatory_floor mismatch for {z}/{g}/{d}/{lo}-{hi}")
                        uncached_c = engine.get_mandatory_correction_floor(z, g, lo, hi, prod_cfg, d)
                        cached_c = fi.correction_floor(z, g, lo, hi, d)
                        assert_equal(cached_c, uncached_c, f"FloorIndex.correction_floor mismatch for {z}/{g}/{d}/{lo}-{hi}")

        # 4. Standalone CLI invocation test (verifies relative excel_fast_io import works when invoked as script)
        cli_wb = tmpdir / "cli-input.xlsx"
        build_workbook(cli_wb)
        cli_recs = tmpdir / "cli-recs.json"
        cli_recs.write_text("[]", encoding="utf-8")
        cli_cfg = tmpdir / "cli-cfg.json"
        cli_cfg.write_text(json.dumps({
            "location_zones": {"Warsaw": ["WA1"]},
            "pricing_rules_file": str(tmpdir / "no-pricing-rules.json"),
        }), encoding="utf-8")
        cli_out = tmpdir / "cli-out.xlsx"
        cli_imp = tmpdir / "cli-imp.xlsx"
        proc = subprocess.run(
            [
                sys.executable,
                str(ROOT / "tools/update_excel_rates.py"),
                "--workbook", str(cli_wb),
                "--recommendations", str(cli_recs),
                "--config", str(cli_cfg),
                "--output", str(cli_out),
                "--import-output", str(cli_imp),
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        cli_summary = json.loads(proc.stdout)
        assert_equal(cli_summary["change_count"], 0, "CLI standalone invocation succeeds")
        assert cli_out.exists() and cli_imp.exists(), "CLI produces both updated and import workbooks"

        # GOOD TEST: enforce_mandatory_floors req_days_cache must include `prot` (protected-date flag).
        # With two scoped rules active for the same date range (one overrideProtected=True on an existing
        # column, one overrideProtected=False on a missing duration column), a protected row followed by an
        # unprotected row for the same (group, zone) must still raise Missing Excel duration columns.
        scoped_rules_path = tmpdir / "req-days-cache-rules.json"
        scoped_rules_path.write_text(json.dumps({
            "pricing": {
                "mandatoryScopedFloorsPlnDay": [
                    {
                        "groups": ["CDMV"], "zones": ["WA1"],
                        "startDate": "2026-12-20", "endDate": "2027-01-10",
                        "minDays": 1, "maxDays": 1, "minimumRatePlnDay": 150,
                        "overrideProtected": True,
                    },
                    {
                        "groups": ["CDMV"], "zones": ["WA1"],
                        "startDate": "2026-12-20", "endDate": "2027-01-10",
                        "minDays": 21, "maxDays": 35, "minimumRatePlnDay": 140,
                        "overrideProtected": False,
                    },
                ],
            },
        }), encoding="utf-8")
        scoped_cfg = merge_fixture_config({
            "location_zones": {"Warsaw": ["WA1"]},
            "protected_rate_periods": [{"start_date": "2026-12-15", "end_date": "2027-01-01"}],
            "pricing_rules_file": str(scoped_rules_path),
        })
        for order_label, row_dates in (
            ("protected-first", ("24-12-26", "05-01-27")),
            ("unprotected-first", ("05-01-27", "24-12-26")),
        ):
            wb_req = openpyxl.Workbook()
            ws_req = wb_req.active
            ws_req.title = "Sheet1"
            ws_req.append(["Rental rates for packages: INCLUSIVE FP"])
            ws_req.append(["Min days", None, None, None, "Date format:", None, None, None, 1, 2, 3, 5, 8])
            ws_req.append(["Max days", None, None, None, "dd-MM-yy", None, None, None, 1, 2, 4, 7, 20])
            ws_req.append(["Group", "Description", "Rate code", "Zone", "Booking start date",
                           "Booking end date", "Pickup start date", "Pickup end date",
                           "Per day", "Per day", "Per day", "Per day", "Per day"])
            for d_str in row_dates:
                ws_req.append(["CDMV", None, None, "WA1", "01-12-26", d_str, d_str, d_str, 200, 180, 170, 160, 150])
            dur_cols = get_duration_columns(ws_req, scoped_cfg)
            try:
                engine.enforce_mandatory_floors(ws_req, scoped_cfg, dur_cols, dry_run=True, existing_changes=[])
                raise AssertionError(f"Expected Missing Excel duration columns error ({order_label})")
            except ValueError as err:
                assert "Missing Excel duration columns for mandatory floor CDMV/WA1" in str(err), (
                    f"Unexpected error for {order_label}: {err}"
                )
            wb_req.close()

        # 5. Parity edge cases: sharedStrings _x0041_ unescape, CRLF XML 1.0 normalization,
        #    _fast_set_cell_value ERROR_CODES + >32767 truncation, nan/inf guard, BytesIO + export,
        #    freeze_panes reuse guard, and preserve_pickup_date_ranges comment clearing on seg_idx==0.
        import io

        # GOOD TEST: caught the fast reader decoding group names differently from openpyxl (30.12.2026).
        # 5a. sharedStrings escape decoding parity (_x005F_ and _x0041_ match openpyxl.reader.strings)
        esc_wb_path = tmpdir / "escaped-shared-strings.xlsx"
        with zipfile.ZipFile(ss_wb_path, "r") as zin, zipfile.ZipFile(esc_wb_path, "w", compression=zipfile.ZIP_DEFLATED) as zout:
            for info in zin.infolist():
                data = zin.read(info.filename)
                if info.filename == "xl/sharedStrings.xml":
                    data = data.replace(b">CDMV<", b">CDMV_x005F_x0041__x0041_<", 1)
                zout.writestr(info.filename, data)
        wb_esc_fast, used_esc = engine.fast_load_workbook(esc_wb_path, sheet_name="Sheet1", data_start_row=5, return_meta=True)
        assert_equal(used_esc, True, "escaped sharedStrings workbook uses fast loader")
        wb_esc_std = openpyxl.load_workbook(esc_wb_path)
        assert_equal(wb_esc_fast["Sheet1"]["A5"].value, wb_esc_std["Sheet1"]["A5"].value, "sharedStrings escape handling matches openpyxl")
        wb_esc_fast.close()
        wb_esc_std.close()

        # 5b. CRLF XML 1.0 normalization parity
        wb_crlf_fast = openpyxl.Workbook()
        wb_crlf_std = openpyxl.Workbook()
        for wb_c in (wb_crlf_fast, wb_crlf_std):
            ws_c = wb_c.active
            ws_c["A1"] = "line1\r\nline2"
            ws_c["A2"] = "line1\rline2"
            ws_c["A3"] = "line1\nline2"
        crlf_fast_out = tmpdir / "crlf-fast.xlsx"
        crlf_std_out = tmpdir / "crlf-std.xlsx"
        fast_save_workbook(wb_crlf_fast, crlf_fast_out)
        wb_crlf_std.save(crlf_std_out)
        assert_equal(
            _workbook_exact_snapshot(crlf_fast_out),
            _workbook_exact_snapshot(crlf_std_out),
            "CRLF/CR line endings match openpyxl on reload",
        )
        wb_crlf_fast.close()
        wb_crlf_std.close()

        # 5c. _fast_set_cell_value: ERROR_CODES and >32767 truncation parity
        wb_sv = openpyxl.Workbook()
        ws_sv = wb_sv.active
        c_err_fast, c_err_std = ws_sv.cell(1, 1), ws_sv.cell(1, 2)
        engine._fast_set_cell_value(c_err_fast, "#N/A")
        c_err_std.value = "#N/A"
        assert_equal((c_err_fast._value, c_err_fast.data_type), (c_err_std._value, c_err_std.data_type), "ERROR_CODES data_type parity")
        c_long_fast, c_long_std = ws_sv.cell(2, 1), ws_sv.cell(2, 2)
        long_str = "A" * 33000
        engine._fast_set_cell_value(c_long_fast, long_str)
        c_long_std.value = long_str
        assert_equal((len(c_long_fast._value), c_long_fast.data_type), (32767, "s"), "strings > 32767 truncated like openpyxl")
        assert_equal(c_long_fast._value, c_long_std._value, "long string truncation matches openpyxl")
        wb_sv.close()

        # 5d. nan/inf protection in build_validation_rows & enforce_mandatory_floors
        wb_nan = openpyxl.Workbook()
        ws_nan = wb_nan.active
        ws_nan.title = "Sheet1"
        ws_nan.append(["Rental rates for packages: INCLUSIVE FP"])
        ws_nan.append(["Min days", None, None, None, "Date format:", None, None, None, 1])
        ws_nan.append(["Max days", None, None, None, "dd-MM-yy", None, None, None, 1])
        ws_nan.append(["Group", "Description", "Rate code", "Zone", "Booking start date",
                       "Booking end date", "Pickup start date", "Pickup end date", "Per day"])
        ws_nan.append(["CDMV", None, None, "WA1", "01-07-26", "10-07-26", "10-07-26", "10-07-26", float("nan")])
        nan_cfg = merge_fixture_config({"location_zones": {"Warsaw": ["WA1"]}, "pricing_rules_file": str(tmpdir / "none.json")})
        nan_durs = get_duration_columns(ws_nan, nan_cfg)
        val_rows = engine.build_validation_rows(ws_nan, nan_cfg, nan_durs, [], [])
        missing_row = next(r for r in val_rows if r[0] == "Puste stawki w kolumnach duration")
        assert_equal(missing_row[2], 1, "float('nan') must be treated as missing rate in validation")
        wb_nan.close()

        # 5e. BytesIO input to engine.fast_load_workbook (both fast path and fallback path)
        bio_fast = io.BytesIO(ss_wb_path.read_bytes())
        wb_bio_f, used_bio_f = engine.fast_load_workbook(bio_fast, sheet_name="Sheet1", data_start_row=5, return_meta=True)
        assert_equal(used_bio_f, True, "BytesIO sharedStrings workbook uses fast loader")
        assert_equal(wb_bio_f["Sheet1"].max_row, 10, "BytesIO fast loader reads all rows")
        wb_bio_f.close()

        bio_fb = io.BytesIO(resave_path.read_bytes())
        wb_bio_fb, used_bio_fb = engine.fast_load_workbook(bio_fb, sheet_name="Sheet1", data_start_row=5, return_meta=True)
        assert_equal(used_bio_fb, False, "BytesIO inlineStr workbook falls back cleanly after rewind")
        assert_equal(wb_bio_fb["Sheet1"].max_row, 14, "BytesIO fallback reads full workbook")
        wb_bio_fb.close()

        # 5f. save_import_ready_workbook does not reuse _precomputed if freeze_panes was still set
        wb_frz = openpyxl.load_workbook(ss_wb_path)
        frz_out = tmpdir / "frz-updated.xlsx"
        frz_imp = tmpdir / "frz-import.xlsx"
        frz_meta = fast_save_workbook(wb_frz, frz_out, capture_clean_sheet="Sheet1")
        assert_equal(frz_meta["has_frozen_panes"], True, "capture records active freeze_panes")
        engine.save_import_ready_workbook(wb_frz, "Sheet1", frz_imp, _precomputed=frz_meta)
        wb_frz_check = openpyxl.load_workbook(frz_imp)
        assert_equal(wb_frz_check["Sheet1"].freeze_panes, None, "import workbook always clears freeze_panes even if _precomputed had them")
        wb_frz_check.close()
        wb_frz.close()

        # 5g. preserve_pickup_date_ranges clears stale comments on seg_idx==0 rows (matching main)
        wb_cmt = openpyxl.Workbook()
        ws_cmt = wb_cmt.active
        ws_cmt.title = "Sheet1"
        ws_cmt.append(["Rental rates for packages: INCLUSIVE FP"])
        ws_cmt.append(["Min days", None, None, None, "Date format:", None, None, None, 1])
        ws_cmt.append(["Max days", None, None, None, "dd-MM-yy", None, None, None, 1])
        ws_cmt.append(["Group", "Description", "Rate code", "Zone", "Booking start date",
                       "Booking end date", "Pickup start date", "Pickup end date", "Per day"])
        ws_cmt.append(["CDMV", None, None, "WA1", "01-07-26", "10-07-26", "10-07-26", "10-07-26", 150])
        ws_cmt["I5"].comment = Comment("old comment", "Codex")
        cmt_cfg = merge_fixture_config({
            "location_zones": {"Warsaw": ["WA1"]},
            "pricing_rules_file": str(tmpdir / "none.json"),
            "pickup_date_expansion": {"enabled": True, "mode": "source_ranges"},
        })
        engine.preserve_pickup_date_ranges(ws_cmt, cmt_cfg, set())
        assert_equal(ws_cmt["I5"].comment, None, "preserve_pickup_date_ranges clears comments on unsplit seg_idx==0 rows")
        wb_cmt.close()


CASES = {"baseline": test_production_baseline, "fixtures": test_fixture_workbooks, "fast_io": test_fast_io_and_parity}


def main():
    # Both parts are CPU-bound and share nothing, so each one gets its own process.
    if len(sys.argv) > 1:
        CASES[sys.argv[1]]()
        return
    parts = [(name, subprocess.Popen([sys.executable, __file__, name])) for name in CASES]
    failed = [name for name, part in parts if part.wait() != 0]
    if failed:
        sys.exit(f"Excel rate updater tests failed: {', '.join(failed)}")
    print("All Excel rate updater tests passed.")


if __name__ == "__main__":
    main()
