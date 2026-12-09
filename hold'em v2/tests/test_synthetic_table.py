"""Whole-screen synthetic pictures through the real recognition code (no calibration), and the pack made from them.

What this proves: on a picture shaped like the live table, the program finds the nine cards by itself and reads them correctly; on
pictures that are not a table it claims nothing. What it does NOT prove: anything about the casino's own artwork or video (that is
what the recorded real crops in test_all_52_cards.py are for), or anything about the packaged program - that needs the pack run on
a machine with the installed program (see the pack's EXPECTED.md).
"""

import ast
import hashlib
import os
import sys

import pytest

cv2 = pytest.importorskip("cv2")
np = pytest.importorskip("numpy")

import fake_cards  # noqa: E402
import synthetic_table as st  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "tools"))
import make_recognition_pack as pack  # noqa: E402

from config import settings  # noqa: E402

pytestmark = pytest.mark.skipif(not fake_cards.fonts_available(), reason="no fonts to draw the test cards with")

CASES = st.cases()
IDS = [case.slug for case in CASES]


def template_snapshot():
    """Name, size and hash of every template file: proof nothing was added, changed or removed."""
    snapshot = {}
    for base, _dirs, names in os.walk(settings.TEMPLATE_DIR):
        for name in names:
            path = os.path.join(base, name)
            with open(path, "rb") as handle:
                snapshot[os.path.relpath(path, settings.TEMPLATE_DIR)] = hashlib.sha256(handle.read()).hexdigest()
    return snapshot


# ---------------------------------------------------------------------------------------------------- the pictures themselves

def test_the_pictures_are_the_documented_size_and_deterministic():
    again = st.cases()
    assert [c.slug for c in again] == IDS
    for first, second in zip(CASES, again):
        assert first.image.shape[:2] in ((st.HEIGHT, st.WIDTH), (640, 360)), first.slug
        assert np.array_equal(first.image, second.image), "%s is not deterministic" % first.slug


def test_the_card_geometry_is_what_the_layout_finder_expects():
    width, height = st.CARD_W, st.CARD_H
    assert 0.55 <= width / height <= 1.05                                   # table_layout.ASPECT_RANGE
    assert width >= 25 and height >= 35                                     # smallest card it looks for
    rows = {}
    for slot, (x, y) in st.POSITIONS.items():
        rows.setdefault(y, []).append((x, slot))
    assert sorted(len(r) for r in rows.values()) == [2, 2, 5]               # dealer pair, player pair, board of five
    board = sorted(rows[480])
    assert all(b[0] - a[0] == width + st.GAP for a, b in zip(board, board[1:]))
    assert st.GAP < 1.5 * width                                             # table_layout.ROW_GAP_LIMIT


# ------------------------------------------------------------------------------------------------ the real recognition code

@pytest.mark.parametrize("case", CASES, ids=IDS)
def test_each_picture_is_handled_exactly_as_documented(case):
    outcome = st.read_frame(case.image)
    assert st.problems(case, outcome) == [], case.why


def test_every_table_picture_reads_its_cards_confidently_and_nothing_else():
    for case in CASES:
        outcome = st.read_frame(case.image)
        if case.expect_table:
            assert {s: r["card"] for s, r in outcome["reads"].items() if r["card"]} == case.expected, case.slug
            assert all(outcome["reads"][s]["confident"] for s in case.expected), case.slug
        else:
            assert outcome["table_found"] is False and outcome["reads"] == {}, case.slug


def test_a_card_back_is_never_read_as_a_card():
    case = next(c for c in CASES if c.slug == "03_dealer_face_down")
    reads = st.read_frame(case.image)["reads"]
    assert "dealer_1" not in reads and "dealer_2" not in reads
    assert len([r for r in reads.values() if r["card"]]) == 7


def test_the_lookalike_panel_never_becomes_a_card():
    case = next(c for c in CASES if c.slug == "04_lookalike_panel_beside_table")
    outcome = st.read_frame(case.image)
    assert len(outcome["regions"]) == 9
    px, py, pw, ph = case.panel
    for region in outcome["regions"].values():
        assert region["left"] + region["width"] <= px or region["left"] >= px + pw


def test_pictures_that_are_not_a_table_claim_nothing_even_with_a_stray_card_shaped_block():
    image = st.table({})
    image[300:470, 800:920] = (250, 250, 248)                                # one lonely card-sized white block
    outcome = st.read_frame(image)
    assert outcome["table_found"] is False and outcome["reads"] == {}


# ------------------------------------------------------------------------------ never teach, never write templates

def test_the_fixture_code_cannot_teach_cards_or_write_templates():
    for path in (os.path.join(ROOT, "tests", "synthetic_table.py"), os.path.join(ROOT, "tools", "make_recognition_pack.py")):
        tree = ast.parse(open(path, encoding="utf-8").read())
        names = {node.id for node in ast.walk(tree) if isinstance(node, ast.Name)}
        names |= {node.attr for node in ast.walk(tree) if isinstance(node, ast.Attribute)}
        names |= {alias.name for node in ast.walk(tree) if isinstance(node, (ast.Import, ast.ImportFrom)) for alias in node.names}
        assert not names & {"learn_templates", "save_glyph_templates", "calibrator", "TEMPLATE_DIR"}, path


def test_reading_every_picture_leaves_the_template_library_untouched(monkeypatch):
    from calibration import calibrator
    from recognition import card_recognizer

    def forbidden(*args, **kwargs):
        raise AssertionError("a synthetic picture reached the teaching / template-writing code")
    monkeypatch.setattr(calibrator, "learn_templates", forbidden)
    monkeypatch.setattr(card_recognizer, "save_glyph_templates", forbidden)
    before = template_snapshot()
    assert before, "expected the shipped templates to be present"
    for case in CASES:
        st.read_frame(case.image)
    assert template_snapshot() == before


def test_the_pack_refuses_to_be_written_among_the_program_data(tmp_path):
    for inside in ("recognition", os.path.join("recognition", "templates"), "config"):
        with pytest.raises(ValueError):
            pack.generate(os.path.join(ROOT, inside, "pack"))
    assert not os.path.exists(os.path.join(ROOT, "recognition", "templates", "pack"))
    assert st.output_folder_is_safe(str(tmp_path), ROOT)
    assert st.output_folder_is_safe(pack.DEFAULT_OUT, ROOT)


# ----------------------------------------------------------------------------------------------------------- the pack

def test_the_pack_is_exactly_the_documented_files_and_reproducible(tmp_path):
    first, second = tmp_path / "a", tmp_path / "b"
    before = template_snapshot()
    pack.generate(str(first))
    pack.generate(str(second))
    expected_files = sorted([c + ".png" for c in IDS] + ["EXPECTED.md", "SHA256SUMS.txt"])
    assert sorted(os.listdir(first)) == expected_files == sorted(os.listdir(second))
    for name in expected_files:
        assert (first / name).read_bytes() == (second / name).read_bytes(), "%s differs between two runs" % name
    assert template_snapshot() == before


def test_the_pack_checksums_and_expected_text_are_right(tmp_path):
    pack.generate(str(tmp_path))
    for line in (tmp_path / "SHA256SUMS.txt").read_text(encoding="ascii").splitlines():
        digest, name = line.split("  ")
        assert hashlib.sha256((tmp_path / name).read_bytes()).hexdigest().upper() == digest
    text = (tmp_path / "EXPECTED.md").read_text(encoding="utf-8")
    for case in CASES:
        assert case.filename in text
    assert "Do NOT use *Teach cards...*" in text and "Read screenshot file..." in text
    assert "8D" in text and "Player hand:" in text and "Cards found: none" in text and "Cards found: dynamic" in text
    for secret_like in ("password", "token", "postgres", "railway", "@"):
        assert secret_like not in text.lower(), secret_like


def test_a_bad_expectation_writes_nothing(tmp_path, monkeypatch):
    broken = st.cases()
    broken[0].expected["player_1"] = "AS"                                    # claim something the recognizer will not read
    monkeypatch.setattr(pack.st, "cases", lambda: broken)
    target = tmp_path / "never"
    with pytest.raises(RuntimeError):
        pack.generate(str(target))
    assert not target.exists()


def test_the_command_line_tool_reports_success_and_failure(tmp_path, capsys, monkeypatch):
    assert pack.main(["--out", str(tmp_path / "ok")]) == 0
    assert "Wrote 11 files" in capsys.readouterr().out
    assert pack.main(["--out", os.path.join(ROOT, "recognition", "pack")]) == 1
    assert "refusing" in capsys.readouterr().err
