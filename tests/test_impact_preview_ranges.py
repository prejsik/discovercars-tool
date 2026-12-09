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
from impact_preview import aligned_rates, grid  # noqa: E402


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


def compare(before_rows, after_rows):
    config = merge_fixture_config()
    with tempfile.TemporaryDirectory() as temporary:
        before_path, after_path = Path(temporary) / "before.xlsx", Path(temporary) / "after.xlsx"
        export(before_path, before_rows)
        export(after_path, after_rows)
        before, after = aligned_rates(grid(before_path, config)[0], grid(after_path, config)[0])
    changed = {key: (before.get(key, {}).get("rate"), after.get(key, {}).get("rate"))
               for key in before.keys() | after.keys() if before.get(key, {}).get("rate") != after.get(key, {}).get("rate")}
    return before, after, changed


def main():
    # A merged baseline range, and a new minimum that splits out one day.
    before, after, changed = compare([("27-01-27", "29-01-27", 150)],
                                     [("27-01-27", "27-01-27", 150), ("28-01-27", "28-01-27", 160),
                                      ("29-01-27", "29-01-27", 150)])
    assert before.keys() == after.keys(), "both exports are compared on the same pickup days"
    assert list(changed.values()) == [(150, 160)], changed
    assert [after[key]["pickupDate"] for key in changed] == ["2027-01-28"], changed

    # Splitting a range without changing rates is not an impact.
    _, _, changed = compare([("27-01-27", "29-01-27", 150)],
                            [("27-01-27", "27-01-27", 150), ("28-01-27", "29-01-27", 150)])
    assert changed == {}, changed

    # A day outside the other export still counts as added.
    before, after, changed = compare([("27-01-27", "28-01-27", 150)], [("27-01-27", "29-01-27", 150)])
    assert list(changed.values()) == [(None, 150)], changed
    print("Impact preview compares merged and split ranges day for day.")


if __name__ == "__main__":
    main()
