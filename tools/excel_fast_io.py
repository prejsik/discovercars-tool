#!/usr/bin/env python3
"""Fast streaming XML reader/writer for openpyxl workbooks with automatic fallback.

Accelerates loading and saving large single-sheet rate workbooks without duplicating
any business logic: everything operates directly on standard `openpyxl.Workbook` objects
and transparently falls back to `openpyxl.load_workbook()` / `workbook.save()` whenever
an unsupported spreadsheet feature is encountered (formulas, inlineStr on load, charts,
tables, hyperlinks, drawings/images, conditional formatting, data validations, etc.).
"""

from __future__ import annotations

import io
import math
import posixpath
import re
import zipfile
from array import array
from collections import defaultdict
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any
from xml.etree import ElementTree as ET

import openpyxl
from openpyxl.cell.cell import Cell, MergedCell
from openpyxl.cell.rich_text import CellRichText
from openpyxl.packaging.extended import ExtendedProperties
from openpyxl.reader.excel import load_workbook as _openpyxl_load_workbook
from openpyxl.reader.strings import read_string_table as _openpyxl_read_string_table
from openpyxl.styles.cell_style import StyleArray
from openpyxl.styles.stylesheet import write_stylesheet
from openpyxl.utils import get_column_letter
from openpyxl.utils.datetime import to_excel
from openpyxl.workbook._writer import WorkbookWriter
from openpyxl.worksheet.merge import MergeCell, MergeCells
from openpyxl.writer.theme import theme_xml as DEFAULT_THEME_XML
from openpyxl.xml.functions import tostring as opx_tostring

SS_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PKG_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"

_COL_LETTERS: list[str] = [get_column_letter(i) for i in range(1, 703)]
_COL_LETTER_TO_IDX: dict[str, int] = {letter: idx for idx, letter in enumerate(_COL_LETTERS, start=1)}

_ARRAY_NEW = array.__new__
_CELL_NEW = Cell.__new__
_SAFE_INT_LIMIT = 999_999_999_999_999


def _col_letter(col_idx: int) -> str:
    if 1 <= col_idx <= len(_COL_LETTERS):
        return _COL_LETTERS[col_idx - 1]
    return get_column_letter(col_idx)


def _xml_escape_text(text: str) -> str:
    if "&" in text:
        text = text.replace("&", "&amp;")
    if "<" in text:
        text = text.replace("<", "&lt;")
    if ">" in text:
        text = text.replace(">", "&gt;")
    return text


def _xml_escape_attr(text: str) -> str:
    text = _xml_escape_text(text)
    if '"' in text:
        text = text.replace('"', "&quot;")
    if "\r" in text:
        text = text.replace("\r", "&#13;")
    if "\n" in text:
        text = text.replace("\n", "&#10;")
    if "\t" in text:
        text = text.replace("\t", "&#9;")
    return text


def _format_number_like_openpyxl(value: int | float) -> str:
    """Match openpyxl.cell._writer.safe_string numeric formatting exactly."""
    t = type(value)
    if t is int:
        if -_SAFE_INT_LIMIT <= value <= _SAFE_INT_LIMIT:
            return str(value)
        return "%.16g" % value
    if t is float:
        if math.isnan(value) or math.isinf(value):
            return ""
        return "%.16g" % value
    if math.isnan(float(value)) or math.isinf(float(value)):
        return ""
    return "%.16g" % value


def _resolve_sheets_in_zip(zin: zipfile.ZipFile) -> list[tuple[str, str]]:
    """Return [(sheet_name, zip_path), ...] from workbook.xml and workbook.xml.rels."""
    wb_root = ET.fromstring(zin.read("xl/workbook.xml"))
    rels_root = ET.fromstring(zin.read("xl/_rels/workbook.xml.rels"))
    rid_to_target: dict[str, str] = {}
    for rel in rels_root:
        if rel.tag.endswith("Relationship"):
            if rel.attrib.get("TargetMode") == "External":
                continue
            rid_to_target[rel.attrib["Id"]] = rel.attrib["Target"]
    sheets: list[tuple[str, str]] = []
    for sh in wb_root.iter(f"{{{SS_NS}}}sheet"):
        name = sh.attrib["name"]
        rid = sh.attrib[f"{{{REL_NS}}}id"]
        target = rid_to_target.get(rid)
        if not target:
            raise ValueError(f"Missing target for worksheet {name}")
        path = target.lstrip("/") if target.startswith("/") else posixpath.normpath(posixpath.join("xl", target))
        sheets.append((name, path))
    return sheets


def _parse_shared_strings(zin: zipfile.ZipFile) -> list[str] | None:
    if "xl/sharedStrings.xml" not in zin.namelist():
        return []
    raw = zin.read("xl/sharedStrings.xml")
    if b"<rPh" in raw or b":rPh" in raw:
        return None
    return _openpyxl_read_string_table(io.BytesIO(raw))


def _try_fast_load_workbook(
    workbook_path: Path,
    sheet_name: str | None = None,
    data_start_row: int = 5,
) -> openpyxl.Workbook | None:
    """Attempt fast streaming XML load of Sheet1 data rows into a genuine openpyxl.Workbook.

    Returns None whenever anything falls outside the strict fast-path subset, signalling
    the caller to fall back cleanly to `openpyxl.load_workbook(workbook_path)`.
    """
    if data_start_row < 2:
        return None
    try:
        zin_ctx = zipfile.ZipFile(workbook_path, "r")
    except (zipfile.BadZipFile, OSError):
        return None

    with zin_ctx as zin:
        names = set(zin.namelist())
        if "xl/workbook.xml" not in names or "xl/_rels/workbook.xml.rels" not in names:
            return None
        try:
            sheets = _resolve_sheets_in_zip(zin)
        except Exception:
            return None
        # Only fast-load single-sheet workbooks; multi-sheet workbooks fall back to openpyxl.
        if len(sheets) != 1:
            return None
        actual_name, sheet_xml_path = sheets[0]
        if sheet_name is not None and actual_name != sheet_name:
            return None
        if sheet_xml_path not in names:
            return None

        # Any worksheet relationships (comments, drawings, hyperlinks, tables) -> fallback.
        sheet_dir, sheet_file = posixpath.split(sheet_xml_path)
        sheet_rels_path = posixpath.join(sheet_dir, "_rels", f"{sheet_file}.rels")
        if sheet_rels_path in names:
            return None

        s1_bytes = zin.read(sheet_xml_path)
        try:
            s1_str = s1_bytes.decode("utf-8")
        except UnicodeDecodeError:
            return None

        # Reject sheets with unsupported features anywhere in the worksheet XML.
        for forbidden in (
            "hyperlinks", "drawing", "legacyDrawing", "conditionalFormatting",
            "dataValidations", "sparklines", "tablePart ", "sheetProtection",
        ):
            if forbidden in s1_str:
                return None

        sd_open_m = re.search(r"<([a-zA-Z0-9_]*:?)sheetData>", s1_str)
        if not sd_open_m:
            return None
        pfx = sd_open_m.group(1)
        sd_start = sd_open_m.end()
        sd_close_tag = f"</{pfx}sheetData>"
        sd_end = s1_str.find(sd_close_tag, sd_start)
        if sd_end == -1:
            return None

        row_marker = f'<{pfx}row r="{data_start_row}"'
        data_pos = s1_str.find(row_marker, sd_start, sd_end)
        if data_pos == -1:
            return None

        data_xml = s1_str[data_pos:sd_end]
        if not data_xml:
            return None

        # Quick pre-check before touching openpyxl template load:
        # reject formulas, shared formulas, inlineStr, booleans, errors, ISO dates, string results,
        # row heights/hidden/outline/customFormat, etc.
        if (
            f"<{pfx}f" in data_xml
            or f"<{pfx}is" in data_xml
            or 't="inlineStr"' in data_xml
            or 't="str"' in data_xml
            or 't="b"' in data_xml
            or 't="e"' in data_xml
            or 't="d"' in data_xml
            or "ht=" in data_xml
            or "hidden=" in data_xml
            or "outlineLevel=" in data_xml
            or "customFormat=" in data_xml
            or "customHeight=" in data_xml
        ):
            return None

        strings = _parse_shared_strings(zin)
        if strings is None:
            return None

        # Load tiny header-only ZIP through standard openpyxl to preserve 100% of styles,
        # theme, headers, column widths, merges, autoFilter, page setup, properties, etc.
        tiny_s1 = (s1_str[:data_pos] + s1_str[sd_end:]).encode("utf-8")
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_STORED) as ztmp:
            for info in zin.infolist():
                if info.filename == sheet_xml_path:
                    ztmp.writestr(info.filename, tiny_s1)
                else:
                    ztmp.writestr(info.filename, zin.read(info.filename))
        buf.seek(0)
        wb = _openpyxl_load_workbook(buf)

    ws = wb[actual_name]
    # Merged cells overlapping data rows -> fallback.
    for rng in ws.merged_cells.ranges:
        if rng.max_row >= data_start_row:
            return None

    date_formats = getattr(wb, "_date_formats", set()) or set()
    timedelta_formats = getattr(wb, "_timedelta_formats", set()) or set()
    blocked_styles = date_formats | timedelta_formats
    styles_list = list(wb._cell_styles)
    if not styles_list:
        return None
    style_str_map: dict[str, StyleArray] = {str(i): sa for i, sa in enumerate(styles_list)}
    style_str_map[""] = styles_list[0]
    blocked_style_strs = {str(i) for i in blocked_styles}
    if 0 in blocked_styles:
        blocked_style_strs.add("")
    str_by_key: dict[str, str] = {str(i): s for i, s in enumerate(strings)}
    cells = ws._cells

    row_close_tag = f"</{pfx}row>"
    row_open_re = re.compile(
        rf'^<{pfx}row r="(\d+)"(?: spans="\d+:\d+")?(?: x14ac:dyDescent="[\d.]+")?>$'
    )
    # Strict grammar validation of every byte in data_xml (runs once in C regex engine)
    # so the Python cell loop can use fast findall() with zero silently skipped XML.
    row_body_valid_re = re.compile(
        rf'^(?:<{pfx}c r="[A-Z]+\d+"(?: s="\d+")?(?: t="[sn]")?(?: ?/>|><{pfx}v>[^<]*</{pfx}v></{pfx}c>))*$'
    )
    cell_re = re.compile(
        rf'<{pfx}c r="([A-Z]+)(\d+)"(?: s="(\d+)")?(?: t="(s|n)")?(?: ?/>|><{pfx}v>([^<]*)</{pfx}v></{pfx}c>)'
    )

    chunks = data_xml.split(row_close_tag)
    if chunks[-1] != "":
        return None

    col_map = _COL_LETTER_TO_IDX
    col_map_get = col_map.get
    style_get = style_str_map.get
    str_get = str_by_key.get
    cell_new = _CELL_NEW
    array_new = _ARRAY_NEW
    int_fn = int
    float_fn = float
    row_match = row_open_re.match
    body_valid = row_body_valid_re.match
    cell_findall = cell_re.findall
    has_blocked_styles = bool(blocked_style_strs)
    prev_row = data_start_row - 1
    max_row = ws.max_row

    for chunk in chunks[:-1]:
        gt = chunk.find(">")
        if gt == -1:
            return None
        rm = row_match(chunk[:gt + 1])
        if rm is None:
            return None
        row_str = rm.group(1)
        row_num = int_fn(row_str)
        if row_num <= prev_row:
            return None
        prev_row = row_num
        if row_num > max_row:
            max_row = row_num

        body = chunk[gt + 1:]
        if body_valid(body) is None:
            return None

        for col_letters, cell_row_s, style_s, ctype, raw_v in cell_findall(body):
            if cell_row_s != row_str:
                return None
            col_idx = col_map_get(col_letters)
            if col_idx is None:
                return None
            base_sa = style_get(style_s)
            if base_sa is None:
                return None

            if not raw_v:
                val = None
                dt = ctype or "n"
            elif ctype == "s":
                val = str_get(raw_v)
                if val is None:
                    return None
                dt = "s"
            else:
                if has_blocked_styles and style_s in blocked_style_strs:
                    return None
                try:
                    if "." in raw_v or "E" in raw_v or "e" in raw_v:
                        val = float_fn(raw_v)
                    else:
                        val = int_fn(raw_v)
                except ValueError:
                    return None
                dt = "n"

            c = cell_new(Cell)
            c.parent = ws
            c.row = row_num
            c.column = col_idx
            c._value = val
            c.data_type = dt
            c._hyperlink = None
            c._comment = None
            c._style = array_new(StyleArray, "i", base_sa)
            cells[(row_num, col_idx)] = c

    ws._current_row = max_row
    return wb


def fast_load_workbook(
    workbook_path: Any,
    sheet_name: str | None = None,
    data_start_row: int = 5,
    *,
    return_meta: bool = False,
) -> Any:
    """Load an .xlsx workbook via fast Sheet1 XML streaming, with automatic openpyxl fallback."""
    seekable = hasattr(workbook_path, "seek") and hasattr(workbook_path, "tell")
    start_pos = workbook_path.tell() if seekable else None
    wb = _try_fast_load_workbook(workbook_path, sheet_name=sheet_name, data_start_row=data_start_row)
    used_fast = wb is not None
    if wb is None:
        if seekable and start_pos is not None:
            workbook_path.seek(start_pos)
        wb = openpyxl.load_workbook(workbook_path)
    if return_meta:
        return wb, used_fast
    return wb


def _can_fast_save_workbook(workbook: openpyxl.Workbook) -> bool:
    """Return True if workbook uses only features supported by the streaming XML writer."""
    if getattr(workbook, "write_only", False) or getattr(workbook, "read_only", False):
        return False
    if getattr(workbook, "vba_archive", None) is not None:
        return False
    if getattr(workbook, "iso_dates", False):
        return False
    if getattr(workbook, "chartsheets", None):
        return False
    if getattr(workbook, "_external_links", None):
        return False
    if getattr(workbook, "_pivots", None):
        return False
    if len(getattr(workbook, "custom_doc_props", ()) or ()) >= 1:
        return False
    sec = getattr(workbook, "security", None)
    if sec is not None and any(getattr(sec, attr, None) for attr in (
        "workbookPassword", "revisionsPassword", "lockStructure", "lockWindows", "lockRevision",
    )):
        return False

    for ws in workbook.worksheets:
        if (
            getattr(ws, "_charts", None)
            or getattr(ws, "_images", None)
            or getattr(ws, "_tables", None)
            or getattr(ws, "_pivots", None)
            or getattr(ws, "_hyperlinks", None)
            or getattr(ws, "legacy_drawing", None) is not None
            or len(ws.conditional_formatting) > 0
            or ws.data_validations.dataValidation
            or ws.scenarios.scenario
            or ws.protection.sheet
            or ws.row_breaks.brk
            or ws.col_breaks.brk
        ):
            return False
    return True


def _build_comments_and_vml(comments: list[tuple[int, int, str, str, float, float]]) -> tuple[bytes, bytes]:
    """Generate openpyxl-compatible comments XML and VML drawing XML."""
    authors: list[str] = []
    author_map: dict[str, int] = {}
    c_parts = [f'<comments xmlns="{SS_NS}"><authors>']
    for _, _, _, author, _, _ in comments:
        if author not in author_map:
            author_map[author] = len(authors)
            authors.append(author)
    for author in authors:
        c_parts.append(f"<author>{_xml_escape_text(author)}</author>")
    c_parts.append("</authors><commentList>")

    v_parts = [
        '<xml xmlns:ns0="urn:schemas-microsoft-com:office:office" '
        'xmlns:ns1="urn:schemas-microsoft-com:vml" '
        'xmlns:ns2="urn:schemas-microsoft-com:office:excel">'
        '<ns0:shapelayout ns1:ext="edit"><ns0:idmap ns1:ext="edit" data="1" /></ns0:shapelayout>'
        '<ns1:shapetype id="_x0000_t202" coordsize="21600,21600" ns0:spt="202" '
        'path="m,l,21600r21600,l21600,xe">'
        '<ns1:stroke joinstyle="miter" />'
        '<ns1:path gradientshapeok="t" ns0:connecttype="rect" /></ns1:shapetype>'
    ]

    for idx, (r1, c1, text, author, width, height) in enumerate(comments):
        ref = f"{_col_letter(c1)}{r1}"
        aid = author_map[author]
        esc_text = _xml_escape_text(text)
        stripped = text.strip()
        sp = ' xml:space="preserve"' if (stripped and text != stripped) else ""
        c_parts.append(
            f'<comment ref="{ref}" authorId="{aid}" shapeId="0">'
            f"<text><t{sp}>{esc_text}</t></text></comment>"
        )
        shape_id = 1026 + idx
        v_parts.append(
            f'<ns1:shape type="#_x0000_t202" '
            f'style="position:absolute; margin-left:59.25pt;margin-top:1.5pt;'
            f'width:{width}px;height:{height}px;z-index:{idx + 1};visibility:hidden" '
            f'fillcolor="#ffffe1" ns0:insetmode="auto" id="_x0000_s{shape_id}">'
            '<ns1:fill color2="#ffffe1" /><ns1:shadow color="black" obscured="t" />'
            '<ns1:path ns0:connecttype="none" />'
            '<ns1:textbox style="mso-direction-alt:auto"><div style="text-align:left" /></ns1:textbox>'
            '<ns2:ClientData ObjectType="Note"><ns2:MoveWithCells /><ns2:SizeWithCells />'
            '<ns2:AutoFill>False</ns2:AutoFill>'
            f"<ns2:Row>{r1 - 1}</ns2:Row><ns2:Column>{c1 - 1}</ns2:Column>"
            "</ns2:ClientData></ns1:shape>"
        )

    c_parts.append("</commentList></comments>")
    v_parts.append("</xml>")
    return "".join(c_parts).encode("utf-8"), "".join(v_parts).encode("utf-8")


def _serialize_worksheet_xml(
    wb: openpyxl.Workbook,
    ws: Any,
    style_attr_cache: dict[StyleArray, str],
) -> tuple[bytes, bytes, bytes | None, bytes | None] | None:
    """Serialize one openpyxl Worksheet directly to UTF-8 XML bytes.

    Returns `(sheet_bytes_with_comments, clean_sheet_bytes_without_comments, comment_xml, vml_xml)`
    or `None` if an unsupported cell feature (formula, hyperlink, rich text, tz-aware date) is found.
    """
    cells = ws._cells
    rows_by_idx: dict[int, list[Cell]] = {}
    row_needs_sort: set[int] = set()
    min_r = min_c = 0
    max_r = max_c = 0
    rows_get = rows_by_idx.get

    for (r, c), cell in cells.items():
        row_list = rows_get(r)
        if row_list is None:
            rows_by_idx[r] = [cell]
        else:
            if c < row_list[-1].column:
                row_needs_sort.add(r)
            row_list.append(cell)
        if min_r == 0:
            min_r = max_r = r
            min_c = max_c = c
        else:
            if r < min_r:
                min_r = r
            elif r > max_r:
                max_r = r
            if c < min_c:
                min_c = c
            elif c > max_c:
                max_c = c

    dims = ws.row_dimensions
    if dims:
        for r in dims.keys() - rows_by_idx.keys():
            rows_by_idx[r] = []

    if min_r == 0:
        dim_ref = "A1:A1"
    else:
        dim_ref = f"{_col_letter(min_c)}{min_r}:{_col_letter(max_c)}{max_r}"

    ws.sheet_format.outlineLevelCol = ws.column_dimensions.max_outline
    head_parts = [
        f'<worksheet xmlns="{SS_NS}">',
        opx_tostring(ws.sheet_properties.to_tree()).decode("utf-8"),
        f'<dimension ref="{dim_ref}" />',
        opx_tostring(ws.views.to_tree()).decode("utf-8"),
        opx_tostring(ws.sheet_format.to_tree()).decode("utf-8"),
    ]
    cols_tree = ws.column_dimensions.to_tree()
    if cols_tree is not None:
        head_parts.append(opx_tostring(cols_tree).decode("utf-8"))
    head_parts.append("<sheetData>")

    chunks: list[str] = ["".join(head_parts)]
    row_buf: list[str] = []
    buf_append = row_buf.append
    comments: list[tuple[int, int, str, str, float, float]] = []
    cell_styles = wb._cell_styles
    style_cache_get = style_attr_cache.get
    epoch = wb.epoch
    col_letters = _COL_LETTERS
    n_col_letters = len(col_letters)
    esc_text = _xml_escape_text
    esc_attr = _xml_escape_attr
    fmt_num = _format_number_like_openpyxl
    has_dims = bool(dims)
    dims_get = dims.get
    col_key = lambda cell: cell.column

    for row_idx in sorted(rows_by_idx):
        row_cells = rows_by_idx[row_idx]
        if row_idx in row_needs_sort:
            row_cells.sort(key=col_key)

        r_str = str(row_idx)
        if has_dims:
            rdim = dims_get(row_idx)
            if rdim is not None:
                rattrs = dict(rdim)
                if rattrs:
                    attr_s = "".join(f' {k}="{esc_attr(str(v))}"' for k, v in rattrs.items())
                    buf_append(f'<row r="{r_str}"{attr_s}>')
                else:
                    buf_append(f'<row r="{r_str}">')
            else:
                buf_append(f'<row r="{r_str}">')
        else:
            buf_append(f'<row r="{r_str}">')

        for cell in row_cells:
            if type(cell) is Cell:
                if cell._hyperlink is not None:
                    return None
                dt = cell.data_type
                if dt == "f":
                    return None
                comment = cell._comment
                val = cell._value
            elif isinstance(cell, MergedCell):
                dt = "n"
                comment = None
                val = None
            else:
                if getattr(cell, "hyperlink", None) is not None:
                    return None
                dt = getattr(cell, "data_type", "n")
                if dt == "f":
                    return None
                comment = getattr(cell, "comment", None)
                val = getattr(cell, "_value", getattr(cell, "value", None))

            if comment is not None:
                comments.append((
                    row_idx,
                    cell.column,
                    comment.text,
                    comment.author,
                    getattr(comment, "width", 144),
                    getattr(comment, "height", 79),
                ))

            st = cell._style
            if st is None:
                s_attr = ""
            else:
                s_attr = style_cache_get(st)
                if s_attr is None:
                    if any(st):
                        s_attr = f' s="{cell_styles.add(st)}"'
                    else:
                        s_attr = ""
                    style_attr_cache[_ARRAY_NEW(StyleArray, "i", st)] = s_attr

            if val is None and not s_attr and comment is None:
                continue

            col_idx = cell.column
            c_let = col_letters[col_idx - 1] if 1 <= col_idx <= n_col_letters else get_column_letter(col_idx)

            if val is None or val == "":
                if dt == "s":
                    buf_append(f'<c r="{c_let}{r_str}"{s_attr} t="inlineStr" />')
                elif dt == "n":
                    buf_append(f'<c r="{c_let}{r_str}"{s_attr} />')
                else:
                    buf_append(f'<c r="{c_let}{r_str}"{s_attr} t="{dt}" />')
                continue

            if dt == "n":
                tv = type(val)
                if tv is int and -_SAFE_INT_LIMIT <= val <= _SAFE_INT_LIMIT:
                    buf_append(f'<c r="{c_let}{r_str}"{s_attr}><v>{val}</v></c>')
                else:
                    buf_append(f'<c r="{c_let}{r_str}"{s_attr}><v>{fmt_num(val)}</v></c>')
            elif dt == "s":
                if type(val) is str:
                    sval = val
                elif isinstance(val, CellRichText):
                    return None
                else:
                    sval = str(val)
                esc = esc_text(sval) if ("&" in sval or "<" in sval or ">" in sval) else sval
                c0 = sval[0]
                c1 = sval[-1]
                if c0 <= " " or c1 <= " " or c0 > "\x7e" or c1 > "\x7e":
                    stripped = sval.strip()
                    if stripped and sval != stripped:
                        buf_append(f'<c r="{c_let}{r_str}"{s_attr} t="inlineStr"><is><t xml:space="preserve">{esc}</t></is></c>')
                    else:
                        buf_append(f'<c r="{c_let}{r_str}"{s_attr} t="inlineStr"><is><t>{esc}</t></is></c>')
                else:
                    buf_append(f'<c r="{c_let}{r_str}"{s_attr} t="inlineStr"><is><t>{esc}</t></is></c>')
            elif dt == "b":
                buf_append(f'<c r="{c_let}{r_str}"{s_attr} t="b"><v>{"1" if val else "0"}</v></c>')
            elif dt == "d":
                if hasattr(val, "tzinfo") and val.tzinfo is not None:
                    return None
                excel_num = to_excel(val, epoch)
                buf_append(f'<c r="{c_let}{r_str}"{s_attr}><v>{fmt_num(excel_num)}</v></c>')
            elif dt == "e":
                buf_append(f'<c r="{c_let}{r_str}"{s_attr} t="e"><v>{esc_text(str(val))}</v></c>')
            else:
                return None

        buf_append("</row>")
        if len(row_buf) >= 24_000:
            chunks.append("".join(row_buf))
            row_buf.clear()

    if row_buf:
        chunks.append("".join(row_buf))
        row_buf.clear()

    tail_parts = ["</sheetData>"]
    if ws.auto_filter:
        tail_parts.append(opx_tostring(ws.auto_filter.to_tree()).decode("utf-8"))
    if ws.merged_cells:
        merge_cells = [MergeCell(str(ref)) for ref in ws.merged_cells]
        tail_parts.append(opx_tostring(MergeCells(mergeCell=merge_cells).to_tree()).decode("utf-8"))
    if ws.print_options:
        tail_parts.append(opx_tostring(ws.print_options.to_tree()).decode("utf-8"))
    if ws.page_margins:
        tail_parts.append(opx_tostring(ws.page_margins.to_tree()).decode("utf-8"))
    if ws.page_setup:
        tail_parts.append(opx_tostring(ws.page_setup.to_tree()).decode("utf-8"))
    if ws.HeaderFooter:
        tail_parts.append(opx_tostring(ws.HeaderFooter.to_tree()).decode("utf-8"))

    body_bytes = ("".join(chunks) + "".join(tail_parts)).encode("utf-8")
    chunks.clear()
    clean_bytes = body_bytes + b"</worksheet>"

    if comments:
        comment_xml, vml_xml = _build_comments_and_vml(comments)
        with_comments_bytes = body_bytes + (
            f'<legacyDrawing xmlns:r="{REL_NS}" r:id="anysvml" /></worksheet>'
        ).encode("utf-8")
        return with_comments_bytes, clean_bytes, comment_xml, vml_xml
    return clean_bytes, clean_bytes, None, None


def _write_xlsx_package(
    workbook: openpyxl.Workbook,
    output_path: Path,
    sheets_payload: list[tuple[int, bytes, bytes | None, bytes | None]],
    styles_xml: bytes,
    theme_bytes: bytes,
    core_xml: bytes,
    app_xml: bytes,
) -> None:
    """Package serialized worksheets and openpyxl metadata into a valid .xlsx ZIP archive."""
    for idx, ws in enumerate(workbook.worksheets, start=1):
        ws._id = idx

    wb_writer = WorkbookWriter(workbook)
    root_rels_xml = wb_writer.write_root_rels()
    wb_xml = wb_writer.write()
    wb_rels_xml = wb_writer.write_rels()

    has_vml = any(vbytes is not None for _, _, _, vbytes in sheets_payload)
    ct_parts = [
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml" />',
        '<Default Extension="xml" ContentType="application/xml" />',
    ]
    if has_vml:
        ct_parts.append('<Default Extension="vml" ContentType="application/vnd.openxmlformats-officedocument.vmlDrawing" />')
    ct_parts.extend([
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml" />',
        '<Override PartName="/xl/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml" />',
        '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml" />',
        '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml" />',
    ])

    with zipfile.ZipFile(output_path, "w", compression=zipfile.ZIP_DEFLATED) as zout:
        zout.writestr("docProps/app.xml", app_xml)
        zout.writestr("docProps/core.xml", core_xml)
        zout.writestr("xl/theme/theme1.xml", theme_bytes)

        for idx, sbytes, cbytes, vbytes in sheets_payload:
            fname = f"sheet{idx}.xml"
            zout.writestr(f"xl/worksheets/{fname}", sbytes)
            ct_parts.append(
                f'<Override PartName="/xl/worksheets/{fname}" '
                'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml" />'
            )
            if cbytes is not None and vbytes is not None:
                zout.writestr(f"xl/comments/comment{idx}.xml", cbytes)
                zout.writestr(f"xl/drawings/commentsDrawing{idx}.vml", vbytes)
                ct_parts.append(
                    f'<Override PartName="/xl/comments/comment{idx}.xml" '
                    'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml" />'
                )
                sh_rels = (
                    f'<Relationships xmlns="{PKG_REL_NS}">'
                    f'<Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" '
                    f'Target="/xl/comments/comment{idx}.xml" Id="comments" />'
                    f'<Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/vmlDrawing" '
                    f'Target="/xl/drawings/commentsDrawing{idx}.vml" Id="anysvml" />'
                    "</Relationships>"
                ).encode("utf-8")
                zout.writestr(f"xl/worksheets/_rels/{fname}.rels", sh_rels)

        ct_parts.append(
            '<Override PartName="/xl/workbook.xml" '
            'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml" />'
        )
        ct_parts.append("</Types>")

        zout.writestr("xl/styles.xml", styles_xml)
        zout.writestr("_rels/.rels", root_rels_xml)
        zout.writestr("xl/workbook.xml", wb_xml)
        zout.writestr("xl/_rels/workbook.xml.rels", wb_rels_xml)
        zout.writestr("[Content_Types].xml", "".join(ct_parts).encode("utf-8"))


def _sheet_has_frozen_panes(ws: Any) -> bool:
    return any(
        view.pane is not None and view.pane.state in {"frozen", "frozenSplit"}
        for view in ws.views.sheetView
    )


def fast_save_workbook(
    workbook: openpyxl.Workbook,
    output_path: Path,
    *,
    capture_clean_sheet: str | None = None,
) -> dict[str, Any] | None:
    """Save an openpyxl Workbook using fast streaming XML, with automatic fallback to `workbook.save()`.

    When fast save succeeds, returns a dict with `used_fast_path=True` (and, if `capture_clean_sheet`
    was requested, cached clean sheet bytes + metadata for zero-reserialize import export).
    When fallback is used, saves via `workbook.save(output_path)` and returns `None`.
    """
    if not _can_fast_save_workbook(workbook):
        workbook.save(output_path)
        return None

    style_attr_cache: dict[StyleArray, str] = {StyleArray(): ""}
    for idx, sa in enumerate(workbook._cell_styles):
        if any(sa):
            style_attr_cache[_ARRAY_NEW(StyleArray, "i", sa)] = f' s="{idx}"'
    sheets_payload: list[tuple[int, bytes, bytes | None, bytes | None]] = []
    captured_clean_bytes: bytes | None = None
    captured_has_frozen_panes = False

    for idx, ws in enumerate(workbook.worksheets, start=1):
        serialized = _serialize_worksheet_xml(workbook, ws, style_attr_cache)
        if serialized is None:
            workbook.save(output_path)
            return None
        sbytes, clean_bytes, cbytes, vbytes = serialized
        sheets_payload.append((idx, sbytes, cbytes, vbytes))
        if capture_clean_sheet is not None and ws.title == capture_clean_sheet:
            captured_clean_bytes = clean_bytes
            captured_has_frozen_panes = _sheet_has_frozen_panes(ws)

    styles_xml = opx_tostring(write_stylesheet(workbook))
    theme_bytes = workbook.loaded_theme if workbook.loaded_theme else DEFAULT_THEME_XML
    if isinstance(theme_bytes, str):
        theme_bytes = theme_bytes.encode("utf-8")
    core_xml = opx_tostring(workbook.properties.to_tree())
    app_xml = opx_tostring(ExtendedProperties().to_tree())

    _write_xlsx_package(
        workbook,
        output_path,
        sheets_payload,
        styles_xml,
        theme_bytes,
        core_xml,
        app_xml,
    )

    result: dict[str, Any] = {"used_fast_path": True}
    if captured_clean_bytes is not None:
        result.update(
            sheet_title=capture_clean_sheet,
            clean_sheet_bytes=captured_clean_bytes,
            has_frozen_panes=captured_has_frozen_panes,
            styles_xml=styles_xml,
            theme_bytes=theme_bytes,
            core_xml=core_xml,
            app_xml=app_xml,
        )
    return result


def write_import_package_from_precomputed(
    workbook: openpyxl.Workbook,
    output_path: Path,
    precomputed: dict[str, Any],
) -> None:
    """Write a 1-sheet import .xlsx reusing already-serialized clean Sheet1 XML bytes."""
    _write_xlsx_package(
        workbook,
        output_path,
        [(1, precomputed["clean_sheet_bytes"], None, None)],
        precomputed["styles_xml"],
        precomputed["theme_bytes"],
        precomputed["core_xml"],
        precomputed["app_xml"],
    )
