"""Write a pack of synthetic test pictures (and what each one must show) for the packaged program's Test Recognition window.

    python tools/make_recognition_pack.py                 -> dist/recognition-pack/   (dist/ is ignored by git)
    python tools/make_recognition_pack.py --out SOME_DIR

The pack is: nine PNG pictures, EXPECTED.md (what the Test Recognition window should say for each) and SHA256SUMS.txt.

Before anything is written, every picture is run through the REAL recognition code (the same steps App.read_once takes, with no
calibration) and compared with its expected answer. If a single picture is not handled as expected, nothing is written and the
exit status is 1: EXPECTED.md therefore only ever promises what the source code was seen to do.

The pictures are synthetic. They must never be used with "Teach cards" or saved as recognition templates; this tool imports neither
the teaching code nor the template writer, and refuses to write into the project's recognition/ or config/ folders.
"""

import argparse
import hashlib
import os
import sys

import cv2

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path[:0] = [ROOT, os.path.join(ROOT, "tests")]

import synthetic_table as st  # noqa: E402
from config.settings import SLOT_LABELS  # noqa: E402
from poker.hand_record import build_hand_record  # noqa: E402

DEFAULT_OUT = os.path.join(ROOT, "dist", "recognition-pack")
PACK_FILES_NOTE = "nine PNG pictures, EXPECTED.md, SHA256SUMS.txt"


def _verified_cases():
    """Every case with its outcome from the real recognizer; raises if any is not handled as expected."""
    result = []
    bad = []
    for case in st.cases():
        outcome = st.read_frame(case.image)
        wrong = st.problems(case, outcome)
        if wrong:
            bad.append("%s: %s" % (case.slug, "; ".join(wrong)))
        result.append((case, outcome))
    if bad:
        raise RuntimeError("the recognizer did not handle these pictures as expected - nothing written:\n  " + "\n  ".join(bad))
    return result


def _state_line(cards):
    try:
        from tracker import derive_state          # only to quote the same State: line the window prints
        return str(derive_state(cards))
    except Exception:  # noqa: BLE001 - a nicety; the pack is still correct without it
        return None


def _expected_md(verified):
    lines = [
        "# Recognition test pack (synthetic)",
        "",
        "**These pictures are made up.** They are drawn by a script on a flat green table. They are not from a casino, contain no",
        "personal data, and are only for checking that the installed program can find and read cards in a screenshot.",
        "",
        "> **Do NOT use *Teach cards...* with these pictures** (and do not calibrate on them). Their artwork is not the casino's;",
        "> teaching it would add wrong templates to the program. Only use **Read screenshot file...**.",
        "",
        "## How to run it (installed Poker Hand Tracker 1.0.1)",
        "",
        "1. Copy this whole folder to the laptop (for example to the Desktop). Optional check: in PowerShell run",
        "   `Get-FileHash .\\*.png -Algorithm SHA256` and compare with `SHA256SUMS.txt`.",
        "2. Start Poker Hand Tracker. Sign-in is not needed: choose **Work offline** if asked.",
        "3. Click **Test Recognition**. When the window opens it first reads the live screen; ignore that first report.",
        "4. Click **Read screenshot file...**, choose a picture below, and read the report. Repeat for each picture.",
        "5. Write down, for each picture, the line **Cards found:** and the **CARD** column (a screenshot of the window is ideal).",
        "",
        "Calibration is **not** needed: the program finds the cards in the picture by itself. On a fresh install there are no saved",
        "card positions, so when no table is found the report says `Cards found: none` and every CARD cell shows `--`.",
        "Numbers in the CONF column are from the development PC and may differ a little; the CARD column must match exactly.",
        "The STATUS and WHY columns can differ (they depend on the program's short memory) - do not judge by them.",
        "",
        "## What each picture must show",
        "",
    ]
    for case, outcome in verified:
        lines.append("### %s - %s" % (case.filename, case.title))
        lines.append("")
        lines.append(case.why)
        lines.append("")
        if case.expect_table:
            lines.append("* `Cards found: dynamic`")
            lines.append("* `RESULT PANEL: none visible`")
            lines.append("")
            lines.append("| Slot | CARD must be | reference CONF |")
            lines.append("| --- | --- | --- |")
            for slot in st.SLOTS:
                card = case.expected.get(slot)
                conf = "%.2f" % outcome["reads"][slot]["confidence"] if card else ""
                lines.append("| %s | %s | %s |" % (SLOT_LABELS.get(slot, slot), card or "-- (empty)", conf))
            if len(case.expected) == len(st.SLOTS):
                record = build_hand_record(dict(case.expected))
                lines += ["", "Further down, with all nine cards read, the report also says:", "",
                          "* `Player hand: %s`" % record["player_hand"], "* `Dealer hand: %s`" % record["dealer_hand"],
                          "* `Winner:      %s%s`" % (record["winner"], "" if record["dealer_qualified"] else "  (dealer does not qualify)")]
                state = _state_line(dict(case.expected))
                if state:
                    lines.append("* `State:  %s`" % state)
            else:
                lines += ["", "Further down: `Incomplete table - nothing would be saved.`"]
        else:
            lines += ["* `Cards found: none`", "* every CARD cell shows `--`", "* `Incomplete table - nothing would be saved.`"]
        lines.append("")
    lines += [
        "## If something differs",
        "",
        "* A picture that should be a table says `Cards found: none`: note the picture's name and your screen size; do not retry with",
        "  other images from the internet - the program needs a full-screen picture of the table in its usual arrangement.",
        "* A card is wrong (not just missing): that is the important failure. Send the picture name and a screenshot of the window.",
        "* A picture that is **not** a table shows any card: also send it - that would be a false detection.",
        "",
        "Nothing here is sent anywhere; the program reads the file on your computer only.",
        "",
    ]
    return "\n".join(lines)


def generate(out_dir=DEFAULT_OUT):
    """Verify, then write the pack. Returns the list of files written. Raises (writing nothing) if anything is off."""
    out_dir = os.path.abspath(out_dir)
    if not st.output_folder_is_safe(out_dir, ROOT):
        raise ValueError("refusing to write test pictures into %s (the program's recognition/config data live there)" % out_dir)
    verified = _verified_cases()
    os.makedirs(out_dir, exist_ok=True)
    written, sums = [], []
    for case, _outcome in verified:
        path = os.path.join(out_dir, case.filename)
        if not cv2.imwrite(path, case.image):
            raise OSError("could not write %s" % path)
        written.append(path)
    md_path = os.path.join(out_dir, "EXPECTED.md")
    with open(md_path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(_expected_md(verified))
    written.append(md_path)
    for path in written:
        if path.endswith(".png"):
            with open(path, "rb") as handle:
                sums.append("%s  %s" % (hashlib.sha256(handle.read()).hexdigest().upper(), os.path.basename(path)))
    sums_path = os.path.join(out_dir, "SHA256SUMS.txt")
    with open(sums_path, "w", encoding="ascii", newline="\n") as handle:
        handle.write("\n".join(sums) + "\n")
    written.append(sums_path)
    return written


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out", default=DEFAULT_OUT, help="folder to write the pack into (default: dist/recognition-pack)")
    args = parser.parse_args(argv)
    try:
        written = generate(args.out)
    except (RuntimeError, ValueError, OSError) as exc:
        print("ERROR: %s" % exc, file=sys.stderr)
        return 1
    print("Wrote %d files (%s) to %s" % (len(written), PACK_FILES_NOTE, os.path.abspath(args.out)))
    for path in written:
        print("  " + os.path.basename(path))
    return 0


if __name__ == "__main__":
    sys.exit(main())
