"""Synthetic whole-screen table pictures with KNOWN answers, for testing recognition without a casino.

Used by tests/test_synthetic_table.py and tools/make_recognition_pack.py, so the pictures that are tested here are exactly the
pictures that are handed to the packaged program on another computer.

Everything is made up: a flat green "felt", cards drawn with the test helper in fake_cards.py (a different font than the casino's),
a seeded random generator for the "not a table" pictures. Nothing here reads a screen, a casino or a database, and NOTHING here
may ever be passed to "Teach cards" or saved as a recognition template - these cards are not the casino's artwork, and teaching them
would pollute the real template library. This module therefore imports neither the teaching code nor the template writer, and a
test enforces that.

The geometry follows what recognition/table_layout.py looks for (see its docstring and constants):

    dealer pair      above the board, centred on it
    board row        3 to 5 cards, shoulder to shoulder (gap well under 1.5 card widths)
    player pair      below the board, centred on it

on a 1920x1080 picture with cards 120x170 pixels (taller than wide, bright white face, low colour saturation). The pictures stay
near that size on purpose: shrink them and the 6 pixel gaps close up and the cards merge into one block (observed at 60%).
"""

import os
from collections import OrderedDict

import cv2
import numpy as np

import fake_cards
from capture.screen_capture import crop
from recognition import table_layout
from recognition.card_recognizer import read_slot

WIDTH, HEIGHT = 1920, 1080
CARD_W, CARD_H = 120, 170
GAP = 6                                  # between neighbouring cards of a row
FELT = (14, 90, 55)                      # BGR
CAPTION_COLOUR = (80, 140, 100)          # dim green on green: not bright enough to be mistaken for a card face
CAPTION = "SYNTHETIC TEST IMAGE - NOT A CASINO - DO NOT USE WITH TEACH CARDS"

# Slot -> top-left corner. All three rows are centred on the same vertical axis, like the real table.
_CX = WIDTH // 2
_PITCH = CARD_W + GAP
POSITIONS = {
    "dealer_1": (_CX - CARD_W - GAP // 2, 240), "dealer_2": (_CX + GAP // 2, 240),
    "flop_1": (_CX - 2 * _PITCH - CARD_W // 2, 480), "flop_2": (_CX - _PITCH - CARD_W // 2, 480),
    "flop_3": (_CX - CARD_W // 2, 480), "turn": (_CX + _PITCH - CARD_W // 2, 480), "river": (_CX + 2 * _PITCH - CARD_W // 2, 480),
    "player_1": (_CX - CARD_W - GAP // 2, 720), "player_2": (_CX + GAP // 2, 720),
}
SLOTS = list(POSITIONS)

# The hand every "table" picture is cut from (the same hand the project's own layout tests use for the real screenshot).
FULL_HAND = OrderedDict([
    ("dealer_1", "8D"), ("dealer_2", "QD"),
    ("flop_1", "2D"), ("flop_2", "QH"), ("flop_3", "3D"), ("turn", "3H"), ("river", "6S"),
    ("player_1", "8S"), ("player_2", "9C"),
])


def _canvas():
    image = np.zeros((HEIGHT, WIDTH, 3), np.uint8)
    image[:] = FELT
    cv2.putText(image, CAPTION, (30, HEIGHT - 30), cv2.FONT_HERSHEY_SIMPLEX, 0.8, CAPTION_COLOUR, 2, cv2.LINE_AA)
    return image


def _paste(image, slot, tile):
    x, y = POSITIONS[slot]
    image[y:y + CARD_H, x:x + CARD_W] = tile


def table(cards, face_down=()):
    """The table with `cards` (slot -> 'AS' ...) face up and the `face_down` slots showing a card back."""
    image = _canvas()
    for slot, card in cards.items():
        _paste(image, slot, fake_cards.render_card(card, CARD_W, CARD_H, "side"))
    for slot in face_down:
        _paste(image, slot, fake_cards.render_card_back(CARD_W, CARD_H))
    return image


def table_with_lookalike_panel(cards):
    """A full table plus a card-sized white rectangle in the board's row, further off than a hidden card could be (1.9 card widths)."""
    image = table(cards)
    right_edge = POSITIONS["river"][0] + CARD_W
    x = right_edge + int(1.9 * CARD_W)
    image[480:480 + CARD_H, x:x + CARD_W] = (250, 250, 248)
    return image, (x, 480, CARD_W, CARD_H)


def noise(seed=7):
    return np.random.default_rng(seed).integers(0, 255, (HEIGHT, WIDTH, 3), dtype=np.uint8)


def photo_like(seed=11, size=(HEIGHT, WIDTH)):
    """Smooth colour fields, a face-coloured disc and a pale panel: busy like a photo, with no row of cards."""
    rng = np.random.default_rng(seed)
    height, width = size
    base = cv2.resize(rng.integers(40, 200, (6, 8, 3), dtype=np.uint8), (width, height), interpolation=cv2.INTER_CUBIC)
    cv2.circle(base, (int(width * 0.47), int(height * 0.46)), int(min(width, height) * 0.2), (150, 175, 205), -1)
    cv2.rectangle(base, (int(width * 0.05), int(height * 0.1)), (int(width * 0.26), int(height * 0.28)), (235, 235, 235), -1)
    return base


class Case:
    """One picture and what the program must make of it."""

    def __init__(self, slug, title, image, expected, expect_table, why, panel=None):
        self.slug, self.title, self.image, self.expected = slug, title, image, dict(expected)
        self.expect_table, self.why, self.panel = expect_table, why, panel   # panel: box of a lookalike that must NOT be read

    @property
    def filename(self):
        return self.slug + ".png"


def cases():
    """Every picture, in the order they are numbered. Deterministic: same pixels on every call."""
    out = []
    full = dict(FULL_HAND)
    flop = {s: full[s] for s in ("flop_1", "flop_2", "flop_3", "player_1", "player_2")}
    seven = {s: c for s, c in full.items() if not s.startswith("dealer")}
    panel_image, panel = table_with_lookalike_panel(full)

    out.append(Case("01_full_table", "Full table, all nine cards face up", table(full), full, True,
                    "The normal case: every slot must be read, correctly and confidently."))
    out.append(Case("02_flop_and_player", "Flop and player only (dealer not dealt, no turn or river)", table(flop), flop, True,
                    "Early in a round: the five cards that are there must be read; the empty slots stay empty."))
    out.append(Case("03_dealer_face_down", "Full table, dealer's cards face down", table(seven, face_down=("dealer_1", "dealer_2")), seven, True,
                    "A card back is not a card: the dealer slots must stay empty while the other seven are read."))
    out.append(Case("04_lookalike_panel_beside_table", "Full table plus a card-sized white panel beside the board", panel_image, full, True,
                    "A white rectangle that is not part of the board must not become a card or push a card into the wrong slot.", panel=panel))
    out.append(Case("05_player_only", "Only the player's two cards on the table", table({s: full[s] for s in ("player_1", "player_2")}), {}, False,
                    "Too little to call a table: the program must claim nothing (no layout, no cards), not guess."))
    out.append(Case("06_empty_table", "Felt only, no cards", table({}), {}, False,
                    "Nothing there: no layout, no cards."))
    out.append(Case("07_not_a_table_photo", "Full-size photo-like picture, no cards", photo_like(), {}, False,
                    "A busy picture that is not a table: no layout, no cards."))
    out.append(Case("08_not_a_table_portrait", "Small portrait picture (like a phone photo)", photo_like(size=(640, 360)), {}, False,
                    "Not even screen-shaped: no layout, no cards. This is the kind of picture that gave 'no cards detected' on the laptop."))
    out.append(Case("09_not_a_table_noise", "Random noise", noise(), {}, False,
                    "Pure noise: no layout, no cards."))
    return out


def output_folder_is_safe(path, project_root):
    """False for any folder the program reads recognition data from: pictures must never be written among the templates."""
    path = os.path.abspath(path)
    protected = [os.path.join(project_root, "recognition"), os.path.join(project_root, "config")]
    return not any(path == p or path.startswith(p + os.sep) for p in protected)


def read_frame(image):
    """What the program makes of a whole-screen picture with NO calibration - the same steps as App.read_once in app.py:
    find the cards in the picture, accept the layout only if it is plausible, read each found box.

    Returns {"table_found": bool, "reads": {slot: {"card": str|None, "confident": bool, "present": bool, "confidence": float}}, "regions": {slot: region}}.
    """
    layout = table_layout.locate(image)
    found = table_layout.looks_plausible(layout)
    reads, regions = {}, {}
    if found:
        regions = layout["regions"]
        for slot, region in regions.items():
            result = read_slot(crop(image, region, (0, 0)))
            reads[slot] = {"card": result["card"], "confident": result["confident"], "present": result["present"],
                           "confidence": result["confidence"]}
    return {"table_found": found, "reads": reads, "regions": regions}


def problems(case, outcome=None):
    """Everything wrong with how the program handled `case`, as readable sentences (empty list = handled exactly as expected).

    A card read confidently but wrongly is the serious failure (it would be recorded); a card that is merely missing is reported too,
    because these pictures are clean and every expected card should be found.
    """
    outcome = outcome or read_frame(case.image)
    found = []
    if outcome["table_found"] != case.expect_table:
        found.append("table_found=%s but expected %s" % (outcome["table_found"], case.expect_table))
    for slot, read in outcome["reads"].items():
        wanted = case.expected.get(slot)
        if read["card"] and wanted is None:
            found.append("%s: read %s but nothing should be there" % (slot, read["card"]))
        elif read["card"] and read["card"] != wanted:
            found.append("%s: read %s, expected %s%s" % (slot, read["card"], wanted, "" if read["confident"] else " (not confident)"))
    for slot, wanted in case.expected.items():
        read = outcome["reads"].get(slot)
        if not read or read["card"] != wanted:
            found.append("%s: expected %s, got %s" % (slot, wanted, read["card"] if read else "nothing found"))
        elif not read["confident"]:
            found.append("%s: %s read but not confidently" % (slot, wanted))
    if case.panel and outcome["regions"]:
        px, py, pw, ph = case.panel
        for slot, region in outcome["regions"].items():
            if region["left"] < px + pw and px < region["left"] + region["width"] and region["top"] < py + ph and py < region["top"] + region["height"]:
                found.append("%s: its box overlaps the lookalike panel" % slot)
    return found
