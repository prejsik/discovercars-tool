"""Impact preview compares the same pickup days when one export merges ranges and the other splits them."""

import sys
import tempfile
from pathlib import Path

import openpyxl

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "rules-panel" / "server"))
sys.path.insert(0, str(ROOT / "tests"))

from excel_test_fixtures import merge_fixture_config  # noqa: E402
from impact_preview import PreviewBlocked, _fast_aligned_diff, aligned_rates, grid  # noqa: E402


def export(path, rows):
    """Write a one-band Sheet1 export like the engine's import file."""
    book = openpyxl.Workbook()
    sheet = book.active
    sheet.title = "Sheet1"
    sheet.append(["Rental rates for packages: INCLUSIVE FP"])
    sheet.append(["Min days", None, None, None, None, None, None, None, 2])
    sheet.append(["Max days", None, None, None, None, None, None, None, 2])
    sheet.append(["Group", "Description", "Rate code", "Zone", "Booking start date", "Booking end date",
                  "Pickup start date", "Pickup end date", "Per day"])
    for start, end, rate in rows:
        sheet.append(["CDMV", None, None, "WALO", "01-01-26", end, start, end, rate])
    book.save(path)


def reference_diff(before, after, before_reasons=None, after_reasons=None):
    before_reasons = before_reasons or {}
    after_reasons = after_reasons or {}
    changed = increased = decreased = added = removed = 0
    samples = []
    preserved = {"status": "baseline_preserved", "reason": "Silnik nie zmienil stawki w tej pozycji."}
    for key in sorted(before.keys() | after.keys()):
        left = before.get(key)
        right = after.get(key)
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
            samples.append({
                "position": {name: value for name, value in position.items() if name != "rate"},
                "beforeCell": left["cell"] if left else None,
                "afterCell": right["cell"] if right else None,
                "beforeRate": left["rate"] if left else None,
                "afterRate": right["rate"] if right else None,
                "beforeDecision": before_reasons.get(left["cell"], preserved) if left else {"status": "absent"},
                "afterDecision": after_reasons.get(right["cell"], preserved) if right else {"status": "absent"},
            })
    return {
        "changedRateCells": changed,
        "increasedRateCells": increased,
        "decreasedRateCells": decreased,
        "addedRateCells": added,
        "removedRateCells": removed,
        "unchangedRateCells": len(before.keys() & after.keys()) - (changed - added - removed),
        "samples": samples,
        "samplesTruncated": changed > len(samples),
    }


def compare(before_rows, after_rows):
    config = merge_fixture_config()
    with tempfile.TemporaryDirectory() as temporary:
        before_path, after_path = Path(temporary) / "before.xlsx", Path(temporary) / "after.xlsx"
        export(before_path, before_rows)
        export(after_path, after_rows)
        before_grid, after_grid = grid(before_path, config)[0], grid(after_path, config)[0]
        before, after = aligned_rates(before_grid, after_grid)
        fast_impact = _fast_aligned_diff(before_grid, after_grid, {}, {})
    expected_impact = reference_diff(before, after)
    assert fast_impact == expected_impact, (fast_impact, expected_impact)
    changed = {key: (before.get(key, {}).get("rate"), after.get(key, {}).get("rate"))
               for key in before.keys() | after.keys() if before.get(key, {}).get("rate") != after.get(key, {}).get("rate")}
    return before, after, changed, fast_impact


def main():
    # A merged baseline range, and a new minimum that splits out one day.
    before, after, changed, impact = compare(
        [("27-01-27", "29-01-27", 150)],
        [("27-01-27", "27-01-27", 150), ("28-01-27", "28-01-27", 160), ("29-01-27", "29-01-27", 150)],
    )
    assert before.keys() == after.keys(), "both exports are compared on the same pickup days"
    assert list(changed.values()) == [(150, 160)], changed
    assert [after[key]["pickupDate"] for key in changed] == ["2027-01-28"], changed
    assert impact["changedRateCells"] == 1 and impact["increasedRateCells"] == 1 and impact["unchangedRateCells"] == 2

    # Splitting a range without changing rates is not an impact.
    _, _, changed, impact = compare(
        [("27-01-27", "29-01-27", 150)],
        [("27-01-27", "27-01-27", 150), ("28-01-27", "29-01-27", 150)],
    )
    assert changed == {}, changed
    assert impact["changedRateCells"] == 0 and impact["unchangedRateCells"] == 2

    # A day outside the other export still counts as added (and reverse counts as removed).
    before, after, changed, impact = compare([("27-01-27", "28-01-27", 150)], [("27-01-27", "29-01-27", 150)])
    assert list(changed.values()) == [(None, 150)], changed
    assert impact["addedRateCells"] == 1 and impact["removedRateCells"] == 0
    _, _, changed, impact = compare([("27-01-27", "29-01-27", 150)], [("27-01-27", "28-01-27", 150)])
    assert list(changed.values()) == [(150, None)], changed
    assert impact["removedRateCells"] == 1 and impact["addedRateCells"] == 0

    # Overlapping tariff ranges fail closed with ambiguous_grid in BOTH aligned_rates and _fast_aligned_diff.
    config = merge_fixture_config()
    with tempfile.TemporaryDirectory() as temporary:
        before_path, after_path = Path(temporary) / "before.xlsx", Path(temporary) / "after.xlsx"
        export(before_path, [("27-01-27", "29-01-27", 150), ("28-01-27", "29-01-27", 150)])
        export(after_path, [("27-01-27", "29-01-27", 150)])
        before_grid, after_grid = grid(before_path, config)[0], grid(after_path, config)[0]
        for label, fn in (
            ("aligned_rates", lambda: aligned_rates(before_grid, after_grid)),
            ("_fast_aligned_diff", lambda: _fast_aligned_diff(before_grid, after_grid, {}, {})),
        ):
            try:
                fn()
                raise AssertionError(f"{label} should raise PreviewBlocked(ambiguous_grid)")
            except PreviewBlocked as error:
                assert error.code == "ambiguous_grid", (label, error.code)

    print("Impact preview compares merged and split ranges day for day (including _fast_aligned_diff).")


if __name__ == "__main__":
    main()
