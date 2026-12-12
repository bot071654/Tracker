"""Poker Hand Tracker - simple desktop UI.

Reads the cards visible on screen, works out the player's and dealer's final
hands, and records each completed hand in PostgreSQL and Excel. It only reads
the screen; it never interacts with the game.
"""

import logging
import os
import queue
import time
import threading
import tkinter as tk
from tkinter import filedialog, messagebox, ttk

import cv2

from calibration.calibrator import learn_templates, make_dpi_aware, run_calibration
from capture.screen_capture import (
    CaptureError, crop, grab_full_screen, monitor_origin,
)
from config.settings import (
    CARD_SLOTS, EXCEL_PATH, SLOT_LABELS, is_calibrated, load_config, setup_logging,
)
from database import db
from export import excel_export
from poker import scenarios as scenario_rules
from poker.hand_record import build_hand_record, hands_so_far
from poker import teaching
from recognition import result_panel, table_layout
import window_focus
from recognition.dealer_watch import describe_slot
from recognition.card_recognizer import TemplatesMissingError, template_status
from tick_timing import TimingSummary
from tracker import Tracker, card_status, derive_state, read_table
import round_lifecycle
from ui.ante_alert import (PENDING, READY, SHOW, UNKNOWN, AnteAlertBanner,
                           AnteAlertLogic, preround_decision)
from ui.decision_banner import DecisionBanner, spoken
from poker import flop_odds
from poker import scenario_engine as _engine
from voice.announcer import TRANSIENT, Announcer
from voice.events import VoiceEvents
from ui.rule_windows import (
    FlopRules, PreRoundRules, TeachScenarioWindow,
)
from ui.scenario_panel import ScenarioPanel
from ui.window_geometry import (
    BASE_CONTENT_HEIGHT, BASE_CONTENT_WIDTH, MIN_HEIGHT, MIN_WIDTH,
    WindowStateStore, get_adaptive_window_geometry, layout_mode, parse_geometry,
    resize_within_screen, screen_scaling, screen_size, validate_saved_geometry,
    windows_work_area,
)

logger = logging.getLogger(__name__)

# The banner keys beside which the chances at the flop are shown (the Scenario Engine's PLAY / DON'T PLAY and their
# provisional forms; never WAIT, the pre-round ANTE / SKIP or the result notices).
ODDS_KEYS = (_engine.PLAY, _engine.DONT_PLAY, round_lifecycle.LEANING_PLAY, round_lifecycle.LEANING_DONT_PLAY)

DASH = "--"

# Room left for the scrollbar and the frame's padding when a wrapping label is
# told how wide it may be.
WRAP_PADDING = 34
MIN_WRAP = 180
SCROLLBAR_ALLOWANCE = 18

# "Fit screen" asks for more height than any screen has, so the sums hand back
# the tallest window this screen allows.
FIT_TO_SCREEN = 100_000

# How many finished rounds to keep for the pre-round rules. Only a run of
# consecutive player wins is ever counted, and a rule asking for a longer run
# than this cannot be built in the rule window.
HISTORY_ROUNDS = 10

# How often the window drains the tracker's updates, in milliseconds. An update waits in the queue until the next drain, so this
# is the longest the screen can lag behind a poll (it was 200). Draining an empty queue costs next to nothing.
EVENT_POLL_MS = 50

# The status line while the game window is not in front. Grey rather than red:
# a paused tracker is waiting, not broken.
PAUSED_GREY = "#777777"
ACTIVE_GREEN = "#0b6"
GAME_ACTIVE_STATUS = "TRACKING ACTIVE — GAME ACTIVE"
GAME_PAUSED_STATUS = "TRACKING PAUSED — GAME NOT ACTIVE"
GAME_PAUSED_TEACH = ("The game was out of the front while this scenario was on "
                     "screen, so it may be out of date. Bring the game back "
                     "to the front, wait for a decision, then press Teach / "
                     "Correct Scenario again.")

# STOPPED needs to read as unmistakably different from RUNNING at a glance -
# text alone ("Status: STOPPED" vs "Status: RUNNING") was too easy to miss,
# which is exactly how a tracker sat idle through a real 35-minute session.
STOPPED_RED = "#b00020"
MID_HAND_NOTICE = ("Tracking started during an existing hand - waiting for "
                    "the next stable decision state.")


class App:
    def __init__(self, root, screen=None, work_area=None, window_state=None):
        """Build the window.

        ``screen``/``work_area`` are only passed by the tests, to lay the
        window out for a resolution other than the one this machine has; left
        out, both are measured from the display in use.
        """
        self.root = root
        self.config = load_config()
        self.events = queue.Queue()
        self.tracker = Tracker(self.config, self.events)
        self.card_vars = {}
        self.scenarios = scenario_rules.load()
        self.last_record = None       # the round that just finished
        self._announced_results = set()   # (session, round, fingerprint) whose confirmed result was spoken
        self.layout_source = None     # where the last reading's boxes came from
        self.last_panels = {}         # what the result panels last showed
        self.debug_window = None      # the Live Recognition Debug window, when open
        self._dealer_displayed = {}   # the dealer cards last put on screen
        # Rounds played, most recent first. A rule about consecutive wins needs
        # more than the last round, and only the last few are ever looked at.
        self.history = []

        # What Teach / Correct Scenario captures from. The last update the
        # tracker sent, kept so the button can freeze the scenario that was on
        # screen when it was pressed rather than re-reading the table.
        #
        # `teach_session` is bumped every time tracking starts. CardMemory's
        # generation - the round id - is not reset by stopping and starting, so
        # the round id alone cannot tell a correction captured before a restart
        # from one captured after it. The pair can.
        self.latest_payload = None
        # True from the moment the game goes out of the front until the next
        # update the tracker sends: until then latest_payload is from before
        # the pause and says nothing about the round now on the screen.
        self._payload_stale = False
        # How long an update waits in the queue before the window shows it, and
        # how long showing it takes. Measurement only (see tick_timing.py).
        self._ui_summary = TimingSummary("UI_TIMING", every=20, slow_ms=500.0, slow_key="queue")
        self.teach_session = 0
        # Whether this window considers itself to be tracking. The decision
        # banner is an always-on-top frame with no title bar, so one left
        # behind sits over whatever the person does next; the question "may a
        # decision be shown at all" therefore has to have one owner, and this
        # is it. teach_session beside it is the session identity, bumped on
        # every start, so work from an earlier session can be recognised.
        self.tracking = False
        # Whether the tracker thread has actually been seen running this
        # session. Without it the reconciliation below would fire in the
        # moment between start() returning and the thread being scheduled.
        self._tracker_seen_running = False
        # The last decision the voice actually said. Not the same thing as the
        # one on the banner: see _announce_decision.
        self._spoken_decision = None
        # A pre-round SKIP, held to the hand it was issued for: see
        # round_lifecycle.HandBinding and _show_engine_decision.
        # The new-deal confirmation is the card memory's own (tracker.py).
        self._hand_binding = round_lifecycle.HandBinding(
            confirm_frames=self.config.get("change_confirm_frames", 2))

        # The voice. Announces what the tracker has already decided, on its own
        # thread, and is fed from this window's event loop rather than from the
        # tracker - so nothing about it can reach the recognition loop. With
        # voice_enabled false the Announcer starts no thread and creates no
        # speech engine, and VoiceEvents returns immediately.
        self.announcer = Announcer(
            enabled=bool(self.config.get("voice_enabled", True)),
            rate=self.config.get("voice_rate"),
            volume=self.config.get("voice_volume"),
            voice=self.config.get("voice_name") or None,
        )
        self.voice_events = VoiceEvents(
            self.announcer,
            announce_cards=bool(self.config.get("voice_announce_cards",
                                                False)))

        # Where this window may sit, measured now rather than assumed. The
        # tests pass a screen in to lay the window out for another laptop.
        self.screen = tuple(screen) if screen else screen_size(root)
        if work_area is not None:
            self.work_area = tuple(work_area)
        elif screen is None:
            # The desktop minus the taskbar, so the last rows of the window do
            # not end up behind it.
            self.work_area = windows_work_area()
        else:
            # Laid out for a screen this machine does not have: this machine's
            # taskbar says nothing about that one.
            self.work_area = None
        self.requested_geometry = None    # the size and position last asked for
        self.scaling = screen_scaling(root)
        self.window_state = (window_state if window_state is not None
                             else WindowStateStore())
        self._wrapping_labels = []    # labels whose text follows the window's width
        self._scrollbar_width = SCROLLBAR_ALLOWANCE   # measured once the UI exists
        self._layout = None           # the arrangement currently on screen
        self._laid_out_for = None     # the width that arrangement was chosen for

        root.title(window_focus.APP_WINDOW_TITLE)
        # Sized and placed for this screen once the content exists, below. The
        # window is resizable now: a fixed size was what made a small laptop
        # unusable, with no way out but editing the source.
        root.resizable(True, True)
        # Stay visible above the browser while it is being used. Topmost only
        # sets where the window sits in the stacking order: clicks on other
        # windows still go to them, it never takes focus, and the window can
        # still be moved, minimised and restored as usual.
        root.attributes("-topmost", True)
        root.protocol("WM_DELETE_WINDOW", self.on_close)

        self._build_ui()
        self._apply_initial_geometry()
        # The ANTE alert: a banner and a sound when betting opens, saying what
        # the pre-round rules recommend. Display only - the bet is placed by
        # hand. Off with config["ante_alert"] = False.
        self.ante_alert = None
        self.ante_banner = None
        self.decision_banner = None
        if self.config.get("ante_alert", True):
            self.ante_alert = AnteAlertLogic(
                # 1, not 3: state WAITING (see AnteAlertLogic.observe) is
                # already the debounced signal - CardMemory only reports the
                # player's seat empty after clear_frames consecutive confirmed
                # empty reads. Re-confirming that for several more polls here
                # was pure added latency: real sessions measured 0.5-1.8s of
                # it on top of an already-settled WAITING state.
                empty_polls=int(self.config.get("ante_alert_empty_polls", 1)),
                timeout=float(self.config.get("ante_alert_seconds", 25)))
            # ONE banner for every decision. AnteAlertBanner is DecisionBanner
            # under its old name, so this is a single widget in a single
            # place; self.ante_banner is kept as a second name for it because
            # the pre-round path and its tests already use that name.
            self.decision_banner = AnteAlertBanner(
                root, sound=bool(self.config.get("ante_alert_sound", True)))
            self.ante_banner = self.decision_banner
            self.decision_banner.on_dismiss = self._dismiss_handler()
        self._poll_events()
        self._startup_checks()
        self._refresh_statistics()

    # -- layout ------------------------------------------------------------

    def _build_ui(self):
        # Everything sits on a scrolling canvas. On a screen with no room for
        # the whole column - a 768-pixel-high laptop, say - the rest scrolls
        # into view instead of being cut off at the bottom.
        outer = ttk.Frame(self.root)
        outer.pack(fill="both", expand=True)
        outer.rowconfigure(0, weight=1)
        outer.columnconfigure(0, weight=1)
        self.canvas = tk.Canvas(outer, highlightthickness=0, borderwidth=0, takefocus=0)
        self.canvas.grid(row=0, column=0, sticky="nsew")
        self.vscroll = ttk.Scrollbar(outer, orient="vertical", command=self.canvas.yview)
        self.hscroll = ttk.Scrollbar(outer, orient="horizontal",
                                     command=self.canvas.xview)
        self.canvas.configure(yscrollcommand=self._set_vscroll,
                              xscrollcommand=self._set_hscroll)
        self._vscroll_shown = False
        self._hscroll_shown = False

        frame = ttk.Frame(self.canvas, padding=12)
        self.content = frame
        self._content_id = self.canvas.create_window((0, 0), window=frame, anchor="nw")
        frame.bind("<Configure>", self._on_content_configure)
        self.canvas.bind("<Configure>", self._on_canvas_configure)
        self.root.bind_all("<MouseWheel>", self._on_mousewheel)
        self.root.bind_all("<Button-4>", self._on_mousewheel)
        self.root.bind_all("<Button-5>", self._on_mousewheel)

        ttk.Label(frame, text="Poker Hand Tracker",
                  font=("Segoe UI", 15, "bold")).pack(anchor="w")

        self.status_var = tk.StringVar(value="Status: STOPPED")
        # Kept, so a paused tracker can grey the line out. set_status owns the
        # colour, so every other caller puts it back without knowing it exists.
        self.status_label = ttk.Label(frame, textvariable=self.status_var,
                                      font=("Segoe UI", 10, "bold"))
        self.status_label.pack(anchor="w", pady=(4, 8))

        # Whether the game window is in front, on its own line ABOVE the
        # status. Its own line rather than part of the status text because the
        # two say different things and both are wanted at once: this one is
        # about the game window, the one below is about the round. Shown only
        # while the tracker is watching for it - with no game_window_title
        # configured nothing is being checked, so nothing is claimed.
        self.focus_var = tk.StringVar(value="")
        self.focus_label = ttk.Label(frame, textvariable=self.focus_var,
                                     font=("Segoe UI", 10, "bold"))

        buttons = ttk.Frame(frame)
        buttons.pack(fill="x")
        self.buttons_frame = buttons
        self.start_button = ttk.Button(buttons, text="Start Tracker", command=self.start)
        self.stop_button = ttk.Button(buttons, text="Stop Tracker", command=self.stop,
                                      state="disabled")
        # In order. Two to a row while there is room for two, one to a row when
        # there is not, so a narrow window loses nothing off the right-hand side.
        self.buttons = [
            self.start_button,
            self.stop_button,
            ttk.Button(buttons, text="Calibrate", command=self.calibrate),
            ttk.Button(buttons, text="Test Recognition", command=self.test_recognition),
            ttk.Button(buttons, text="Export Excel", command=self.export_excel),
            ttk.Button(buttons, text="Live Recognition Debug",
                       command=self.open_live_debug),
            ttk.Button(buttons, text="Scenarios: before the round",
                       command=self.edit_preround_rules),
            ttk.Button(buttons, text="Scenarios: after the flop",
                       command=self.edit_flop_rules),
            ttk.Button(buttons, text="Teach / Correct Scenario",
                       command=self.teach_scenario),
        ]
        self.button_columns = None
        self._grid_buttons(2)

        # Resizing by hand, for when the automatic size is not the one wanted.
        # The window can also be dragged by its edges; these are here so the
        # size can be changed without hunting for a two-pixel border.
        size_row = ttk.Frame(frame)
        size_row.pack(fill="x", pady=(6, 0))
        ttk.Label(size_row, text="Window:").pack(side="left")
        ttk.Button(size_row, text="−", width=3,
                   command=self.shrink_window).pack(side="left", padx=(4, 0))
        ttk.Button(size_row, text="+", width=3,
                   command=self.grow_window).pack(side="left", padx=(2, 0))
        ttk.Button(size_row, text="Fit screen",
                   command=self.fit_window_to_screen).pack(side="left", padx=(6, 0))
        ttk.Button(size_row, text="Reset",
                   command=self.reset_window_size).pack(side="left", padx=(2, 0))
        # Voice controls. A row of its own, like the window-size row, so the
        # button grid the layout tests measure is left as it was.
        voice_row = ttk.Frame(frame)
        voice_row.pack(fill="x", pady=(6, 0))
        ttk.Label(voice_row, text="Voice:").pack(side="left")
        self.voice_var = tk.StringVar(value=self.announcer.state())
        ttk.Label(voice_row, textvariable=self.voice_var,
                  width=10).pack(side="left", padx=(4, 0))
        self.voice_buttons = {
            "pause": ttk.Button(voice_row, text="Pause", width=7,
                                command=self.pause_voice),
            "resume": ttk.Button(voice_row, text="Resume", width=8,
                                 command=self.resume_voice),
            "stop": ttk.Button(voice_row, text="Stop", width=6,
                               command=self.stop_voice),
            "mute": ttk.Button(voice_row, text="Mute", width=7,
                               command=self.toggle_mute),
        }
        for button in self.voice_buttons.values():
            button.pack(side="left", padx=(4, 0))
        self._refresh_voice_state()

        self.root.bind("<Control-minus>", lambda _event: self.shrink_window())
        self.root.bind("<Control-plus>", lambda _event: self.grow_window())
        self.root.bind("<Control-equal>", lambda _event: self.grow_window())
        self.root.bind("<Control-Key-0>", lambda _event: self.reset_window_size())

        ttk.Separator(frame).pack(fill="x", pady=10)
        ttk.Label(frame, text="Current Hand:",
                  font=("Segoe UI", 10, "bold")).pack(anchor="w")

        # The cards take the left third of this row and the Scenario Engine's
        # decision uses the space beside them, as long as the window is wide
        # enough for both. When it is not, the Scenario panel moves underneath
        # the cards rather than being pushed off the right-hand edge.
        hand_row = ttk.Frame(frame)
        hand_row.pack(fill="x", pady=(4, 0))
        self.hand_row = hand_row
        table = ttk.Frame(hand_row)
        self.card_table = table
        self.scenario_panel = ScenarioPanel(hand_row)
        self.scenario_stacked = None
        self._stack_scenario(False)
        rows = [
            ("Player:", ["player_1", "player_2"]),
            ("Flop:", ["flop_1", "flop_2", "flop_3"]),
            ("Turn:", ["turn"]),
            ("River:", ["river"]),
            ("Dealer:", ["dealer_1", "dealer_2"]),
        ]
        for index, (label, slots) in enumerate(rows):
            ttk.Label(table, text=label, width=8).grid(row=index, column=0, sticky="w")
            for column, slot in enumerate(slots):
                var = tk.StringVar(value=DASH)
                self.card_vars[slot] = var
                ttk.Label(table, textvariable=var, width=5,
                          font=("Consolas", 11, "bold")).grid(
                    row=index, column=column + 1, sticky="w")

        ttk.Separator(frame).pack(fill="x", pady=10)
        results = ttk.Frame(frame)
        results.pack(fill="x")
        self.player_hand_var = tk.StringVar(value=DASH)
        self.dealer_hand_var = tk.StringVar(value=DASH)
        ttk.Label(results, text="Player Hand:", width=13).grid(row=0, column=0, sticky="w")
        ttk.Label(results, textvariable=self.player_hand_var,
                  font=("Segoe UI", 10, "bold")).grid(row=0, column=1, sticky="w")
        ttk.Label(results, text="Dealer Hand:", width=13).grid(row=1, column=0, sticky="w")
        ttk.Label(results, textvariable=self.dealer_hand_var,
                  font=("Segoe UI", 10, "bold")).grid(row=1, column=1, sticky="w")
        self.winner_var = tk.StringVar(value=DASH)
        ttk.Label(results, text="Winner:", width=13).grid(row=2, column=0, sticky="w")
        ttk.Label(results, textvariable=self.winner_var,
                  font=("Segoe UI", 10, "bold")).grid(row=2, column=1, sticky="w")

        # The casino's own result panel, shown beside what the table says. The
        # panel is the source for each seat's final hand; the table is the
        # source for which card sits where. A disagreement is shown, not hidden.
        ttk.Separator(frame).pack(fill="x", pady=10)
        ttk.Label(frame, text="Result Panel:",
                  font=("Segoe UI", 10, "bold")).pack(anchor="w")
        panel = ttk.Frame(frame)
        panel.pack(fill="x", pady=(4, 0))
        self.panel_vars = {}
        for index, side in enumerate(("player", "dealer")):
            ttk.Label(panel, text="%s best 5:" % side.title(), width=13).grid(
                row=index, column=0, sticky="w")
            var = tk.StringVar(value=DASH)
            self.panel_vars[side] = var
            ttk.Label(panel, textvariable=var, font=("Consolas", 10, "bold")).grid(
                row=index, column=1, sticky="w")
        self.verification_var = tk.StringVar(value=DASH)
        self.verification_label = self._wrapping(ttk.Label(
            frame, textvariable=self.verification_var, justify="left"))
        self.verification_label.pack(anchor="w", fill="x", pady=(2, 0))

        ttk.Separator(frame).pack(fill="x", pady=10)
        ttk.Label(frame, text="Last Saved Hand:",
                  font=("Segoe UI", 10, "bold")).pack(anchor="w")
        self.last_saved_var = tk.StringVar(value=DASH)
        self._wrapping(ttk.Label(
            frame, textvariable=self.last_saved_var,
            justify="left")).pack(anchor="w", fill="x", pady=(2, 0))

        ttk.Separator(frame).pack(fill="x", pady=10)
        ttk.Label(frame, text="Results so far:",
                  font=("Segoe UI", 10, "bold")).pack(anchor="w")
        self.stats_var = tk.StringVar(value="No completed rounds yet.")
        self._wrapping(ttk.Label(
            frame, textvariable=self.stats_var, justify="left",
            font=("Consolas", 9))).pack(anchor="w", fill="x", pady=(2, 0))

        self.message_var = tk.StringVar(value="")
        self._wrapping(ttk.Label(
            frame, textvariable=self.message_var, justify="left",
            foreground="#b00020")).pack(anchor="w", fill="x", side="bottom",
                                        pady=(10, 0))

    def _wrapping(self, label):
        """Register a label whose text should re-wrap with the window."""
        self._wrapping_labels.append(label)
        return label

    def _grid_buttons(self, columns):
        """Lay the buttons out two to a row, or one when the window is narrow."""
        if columns == self.button_columns:
            return
        self.button_columns = columns
        for index, button in enumerate(self.buttons):
            button.grid(row=index // columns, column=index % columns,
                        sticky="ew", padx=2, pady=2)
        for column in (0, 1):
            self.buttons_frame.columnconfigure(
                column, weight=1 if column < columns else 0)

    def _stack_scenario(self, stacked):
        """Put the Scenario panel under the cards, or back beside them."""
        if stacked == self.scenario_stacked:
            return
        self.scenario_stacked = stacked
        self.card_table.pack_forget()
        self.scenario_panel.pack_forget()
        if stacked:
            self.card_table.pack(side="top", anchor="w")
            self.scenario_panel.pack(side="top", anchor="w", fill="x", pady=(6, 0))
        else:
            self.card_table.pack(side="left", anchor="n")
            self.scenario_panel.pack(side="left", anchor="n", padx=(8, 0))

    # -- size and position -------------------------------------------------

    def _measure_content(self):
        """What the finished content asks for, in this display's pixels.

        Measured rather than written down, so display scaling and a different
        font size move the thresholds with them.
        """
        padding = 24                      # the content frame's own padding
        scale = self.scaling
        try:
            self.content.update_idletasks()
            # Measured, not assumed: a scrollbar is half as wide again on a
            # display scaled to 150%, and guessing it too narrow is enough to
            # push the Scenario panel out from beside the cards.
            self._scrollbar_width = max(SCROLLBAR_ALLOWANCE,
                                        int(self.vscroll.winfo_reqwidth()))
            wanted_width = int(self.content.winfo_reqwidth())
            wanted_height = int(self.content.winfo_reqheight())
            side_by_side = (int(self.card_table.winfo_reqwidth())
                            + int(self.scenario_panel.winfo_reqwidth()) + 8 + padding)
            two_column = int(self.buttons_frame.winfo_reqwidth()) + padding
        except tk.TclError:               # pragma: no cover - a dead window
            wanted_width = wanted_height = side_by_side = two_column = 0
            self._scrollbar_width = SCROLLBAR_ALLOWANCE

        # A window that has never been drawn reports 1 pixel; fall back to the
        # size the tracker has always used rather than to nonsense.
        self._content_width = (wanted_width + self._scrollbar_width
                               if wanted_width > 100
                               else int(BASE_CONTENT_WIDTH * scale))
        self._content_height = (wanted_height if wanted_height > 100
                                else int(BASE_CONTENT_HEIGHT * scale))
        self._side_by_side_width = (side_by_side if side_by_side > 100
                                    else int(BASE_CONTENT_WIDTH * scale))
        self._two_column_width = (two_column if two_column > 100
                                  else int(BASE_CONTENT_WIDTH * scale))

    def adaptive_geometry(self, content_width=None, content_height=None):
        """A safe width, height, x and y for this machine's screen."""
        screen_width, screen_height = self.screen
        return get_adaptive_window_geometry(
            screen_width, screen_height,
            content_width=(self._content_width if content_width is None
                           else content_width),
            content_height=(self._content_height if content_height is None
                            else content_height),
            work_area=self.work_area)

    def _apply_initial_geometry(self):
        """Size and place the window for the screen that is attached now.

        Last time's size and position are used when they still make sense on
        this screen; otherwise, and on a machine that has never run it, the
        window is sized from the screen and docked to the right, where the
        whole of it - the Scenario section included - is visible.
        """
        self._measure_content()
        screen_width, screen_height = self.screen
        saved = None
        try:
            saved = self.window_state.load(screen_width, screen_height)
        except Exception as exc:          # noqa: BLE001 - a bad file is not fatal
            logger.info("Could not read the remembered window position: %s", exc)
        geometry = validate_saved_geometry(saved, screen_width, screen_height,
                                           self.work_area)
        if geometry is None:
            geometry = self.adaptive_geometry()
        else:
            logger.info("Restored the window at %s", geometry.as_string())
        try:
            self.root.minsize(min(MIN_WIDTH, geometry.width),
                              min(MIN_HEIGHT, geometry.height))
        except tk.TclError:               # pragma: no cover
            pass
        self._apply_geometry(geometry)

    def _apply_geometry(self, geometry):
        """Move and size the window, then re-arrange the content to match."""
        if geometry is None:
            return
        self.requested_geometry = geometry
        try:
            self.root.geometry(geometry.as_string())
            self.root.update_idletasks()
        except tk.TclError:               # pragma: no cover - a dead window
            return
        self._apply_layout(force=True)

    def current_geometry(self):
        """Where the window is now, as a Geometry, or None."""
        try:
            return parse_geometry(self.root.winfo_geometry())
        except tk.TclError:               # pragma: no cover
            return None

    def _effective_geometry(self):
        """The size and position to work from.

        The real one while the window is on screen - the user may have dragged
        it since - and otherwise the one last asked for, because Tk reports an
        unmapped window at the size its content wants rather than the size it
        has been given.
        """
        try:
            if self.root.winfo_viewable():
                current = self.current_geometry()
                if current is not None:
                    return current
        except tk.TclError:               # pragma: no cover
            pass
        return self.requested_geometry or self.current_geometry()

    def _viewport_width(self):
        """How many pixels wide the scrolling area is, or is about to be.

        A window that is not on screen yet reports the size its content asked
        for rather than the size the window manager will give it, so until it
        is visible the width asked for is the one to arrange the content by.
        """
        try:
            if self.root.winfo_viewable():
                width = int(self.canvas.winfo_width())
                if width > 1:
                    return width
        except tk.TclError:               # pragma: no cover
            pass
        geometry = self._effective_geometry()
        if geometry is not None and geometry.width > 1:
            return max(1, geometry.width
                       - (self._scrollbar_width if self._vscroll_shown else 0))
        return self.screen[0]

    def _apply_layout(self, width=None, force=False):
        """Arrange the content for the width available to it.

        Narrow enough and the Scenario panel moves below the cards and the
        buttons go one to a row, so the right-hand side is reflowed rather
        than cut off. The wrapping text follows the width either way.
        """
        if width is None:
            width = self._viewport_width()
        if width <= 1:
            return
        if not force and width == self._laid_out_for:
            return
        self._laid_out_for = width
        mode = layout_mode(width, self._side_by_side_width, self._two_column_width)
        if mode != self._layout:
            self._layout = mode
            self._stack_scenario(mode["stack_scenario"])
            self._grid_buttons(1 if mode["single_column_buttons"] else 2)
        wrap = max(MIN_WRAP, width - WRAP_PADDING)
        for label in self._wrapping_labels:
            label.configure(wraplength=wrap)
        # Beside the cards the panel keeps its designed width; underneath them
        # it has the whole window and the dealer line stops being cramped.
        self.scenario_panel.set_wraplength(wrap if mode["stack_scenario"] else None)

    def shrink_window(self):
        """The "-" button: a little smaller, still on screen."""
        self._resize_by(1.0 / 1.1)

    def grow_window(self):
        """The "+" button: a little larger, never larger than the screen."""
        self._resize_by(1.1)

    def _resize_by(self, factor):
        geometry = self._effective_geometry()
        if geometry is None:
            return
        self._apply_geometry(resize_within_screen(
            geometry, self.screen[0], self.screen[1], factor, self.work_area))

    def fit_window_to_screen(self):
        """As tall as this screen allows, for reading the whole column at once."""
        self._apply_geometry(self.adaptive_geometry(content_height=FIT_TO_SCREEN))

    def reset_window_size(self):
        """Back to the size and position worked out for this screen."""
        self._apply_geometry(self.adaptive_geometry())

    def _save_window_state(self):
        """Remember this window for next time, for this machine and screen."""
        try:
            if not self.root.winfo_exists() or not self.root.winfo_viewable():
                return False
            if self.root.state() not in ("normal", "zoomed"):
                return False
            geometry = self.current_geometry()
        except tk.TclError:               # pragma: no cover
            return False
        if geometry is None:
            return False
        try:
            return self.window_state.save(geometry, self.screen[0], self.screen[1])
        except Exception as exc:          # noqa: BLE001 - never block shutdown
            logger.info("Could not remember the window position: %s", exc)
            return False

    # -- scrolling ---------------------------------------------------------

    def _on_content_configure(self, _event=None):
        try:
            self.canvas.configure(scrollregion=self.canvas.bbox("all"))
        except tk.TclError:               # pragma: no cover
            pass

    def _on_canvas_configure(self, _event=None):
        width = self._viewport_width()
        self._apply_layout(width)
        # At least as wide as the canvas, so the text fills the window, and
        # never narrower than the content needs, so nothing is cut off the
        # right-hand edge: what is left over scrolls.
        self.canvas.itemconfigure(
            self._content_id, width=max(width, int(self.content.winfo_reqwidth())))

    def _scrollbar(self, bar, shown_attribute, first, last, **grid):
        bar.set(first, last)
        try:
            needed = float(first) > 0.0 or float(last) < 1.0
        except (TypeError, ValueError):   # pragma: no cover
            needed = True
        if needed == getattr(self, shown_attribute):
            return needed
        setattr(self, shown_attribute, needed)
        if needed:
            bar.grid(**grid)
        else:
            bar.grid_remove()
        return needed

    def _set_vscroll(self, first, last):
        """Show the vertical scrollbar exactly when the content overflows."""
        self._scrollbar(self.vscroll, "_vscroll_shown", first, last,
                        row=0, column=1, sticky="ns")

    def _set_hscroll(self, first, last):
        self._scrollbar(self.hscroll, "_hscroll_shown", first, last,
                        row=1, column=0, sticky="ew")

    def _on_mousewheel(self, event):
        """Scroll the tracker, but only while the pointer is over it."""
        if not self._vscroll_shown:
            return
        widget = getattr(event, "widget", None)
        while widget is not None:
            if widget is self.canvas:
                break
            widget = getattr(widget, "master", None)
        else:
            return
        number = getattr(event, "num", None)
        if number == 4:
            steps = -1
        elif number == 5:
            steps = 1
        else:
            delta = getattr(event, "delta", 0)
            steps = -(delta // 120) if abs(delta) >= 120 else (-1 if delta > 0 else 1)
        try:
            self.canvas.yview_scroll(int(steps), "units")
        except tk.TclError:               # pragma: no cover
            pass

    # -- helpers -----------------------------------------------------------

    def show_statistics(self, stats):
        """Show how the recorded rounds turned out. Counts only; no forecast."""
        if not stats or not stats["rounds"]:
            self.stats_var.set("No completed rounds yet.")
            return
        self.stats_var.set(
            "Completed rounds : %d\n"
            "Player wins      : %-4d (%.1f%%)\n"
            "Dealer wins      : %-4d (%.1f%%)\n"
            "Ties             : %-4d (%.1f%%)"
            % (stats["rounds"],
               stats["player"], stats["player_percent"],
               stats["dealer"], stats["dealer_percent"],
               stats["tie"], stats["tie_percent"])
        )

    def _refresh_statistics(self):
        """Recount from the stored hands, off the UI thread."""
        def work():
            try:
                self.events.put(("statistics", db.win_statistics()))
            except db.DatabaseError as exc:
                logger.info("Could not count results: %s", exc)
        threading.Thread(target=work, daemon=True).start()

    def set_status(self, text, paused=False):
        """The one status line. `paused` greys it; anything else restores it.

        The colour is set here rather than by the caller that greys it, so a
        status set anywhere else - STOPPED, RUNNING, a frame's state - puts it
        back without having to know a paused state exists.

        RUNNING and STOPPED get their own colours - green and red - rather
        than both sharing the default text colour. Text alone ("Status:
        RUNNING" vs "Status: STOPPED") was too easy to overlook at a glance,
        which is how a tracker went unnoticed sitting idle through a real
        35-minute session: the window was relaunched many times, but nothing
        made "not tracking" visually obvious.
        """
        self.status_var.set("Status: %s" % text)
        if paused:
            colour = PAUSED_GREY
        elif text.startswith("RUNNING"):
            colour = ACTIVE_GREEN
        elif text.startswith("STOPPED"):
            colour = STOPPED_RED
        else:
            colour = ""
        self.status_label.configure(foreground=colour)

    def set_message(self, text):
        self.message_var.set(text)

    def _startup_checks(self):
        """Run the checks off the UI thread - reaching PostgreSQL can take seconds."""
        self.set_message("Checking configuration...")
        threading.Thread(target=self._run_startup_checks, daemon=True).start()

    def _run_startup_checks(self):
        notes = []
        if not is_calibrated(self.config):
            notes.append(
                "Not calibrated - the cards will be found on screen instead. "
                "Calibrate only if they are not being picked up.")

        try:
            missing_ranks, missing_suits = template_status()
            if missing_ranks or missing_suits:
                notes.append(
                    "Missing templates (%s) - run tools/generate_templates.py."
                    % ", ".join(missing_ranks + missing_suits)
                )
        except Exception as exc:  # noqa: BLE001
            notes.append("Template problem: %s" % exc)

        ok, message = db.check_connection()
        if ok:
            # Asked, not built. Creating the schema here would mean a
            # developer pointed at the wrong database got one made for them
            # and never found out; the server's schema is set up once, by
            # tools/setup_database.py. See docs/DATABASE.md.
            schema_ok, schema_message = db.verify_schema()
            if not schema_ok:
                notes.append(schema_message)
            # Rounds already recorded are what a rule about consecutive wins
            # asks about, so a restart mid-session should not forget them.
            try:
                stored = db.fetch_all_hands()[-HISTORY_ROUNDS:]
                self.events.put(("history", list(reversed(stored))))
            except db.DatabaseError as exc:
                logger.info("Could not load the recent rounds: %s", exc)
        else:
            notes.append(message)

        try:
            excel_export.ensure_workbook()
        except excel_export.ExcelError as exc:
            notes.append(str(exc))

        # Report through the queue: Tk widgets are only touched on the main thread.
        self.events.put(("startup", "\n".join(notes)))

    # -- buttons -----------------------------------------------------------

    def start(self):
        # Calibration is no longer a prerequisite: the cards are found in the
        # frame, and calibrated boxes are only the fallback for the frames
        # where they cannot be. A table that is never found simply reads as
        # empty, which is the right answer rather than a reason to refuse.
        ok, message = db.check_connection()
        if not ok and not messagebox.askyesno(
            "PostgreSQL unavailable",
            "%s\n\nStart anyway? Completed hands will be retried, "
            "but nothing can be stored until the database is reachable."
            % message,
            parent=self.root,
        ):
            return

        self.set_message("")
        self.scenario_panel.reset()
        # A new tracking session: nothing captured before it can be taught, and
        # the scenario that was on screen when it stopped is not one now.
        self.teach_session += 1
        self.latest_payload = None
        self._payload_stale = False
        self._spoken_decision = None
        self._hand_binding.clear()
        self.tracking = True
        self._tracker_seen_running = False
        if self.ante_alert is not None:
            self._apply_ante_event(self.ante_alert.reset())
        if self.decision_banner is not None:
            # Hidden, and with the last session's decision forgotten, until
            # this session's scenario engine produces one.
            self.decision_banner.start()
        # Nothing is claimed about the game window until the tracker's first
        # look reports one - and with no game_window_title set it never will.
        self._hide_focus_line()
        # Frames the last session left in the queue are not about this one.
        # The guard in _handle_event drops them while stopped, but tracking is
        # true again from here on and nothing downstream could tell them from
        # this session's own, so they go before the new tracker produces any.
        self._drop_queued_updates()
        # self.config was read once at App.__init__ and is never reloaded
        # after that, so a title typed into config.json while the app is
        # already running would otherwise sit there unused until the whole
        # application is relaunched - Stop then Start would not be enough.
        # Only this one key is re-read, not the whole file: everything else
        # (regions, thresholds) keeps whatever this session already has,
        # including anything Calibrate wrote in memory.
        self.config["game_window_title"] = load_config().get(
            "game_window_title", "")
        self.tracker = Tracker(self.config, self.events)
        self.tracker.start()
        self.set_status("RUNNING")
        self.start_button.config(state="disabled")
        self.stop_button.config(state="normal")

    def stop(self):
        """End the tracking session and take the banner down with it.

        The order here is the whole point. The banner used to be closed on the
        last line while the status line was set on the first, so anything that
        raised in between - the voice, the scenario panel, the ANTE alert -
        left an always-on-top green banner reading PLAY NOW over whatever the
        person did next, above a window that already said STOPPED. In a Tk
        button callback that traceback goes to stderr, which nobody launching
        from a shortcut ever sees.

        So the session ends and the banner closes first, unconditionally, and
        everything that can fail is kept behind them.
        """
        self.tracking = False
        self._tracker_seen_running = False
        if self.decision_banner is not None:
            # Not just cleared: closed. Updates queued before the tracker
            # stopped are still waiting to be drained, and the banner must
            # refuse them rather than reappear over whatever is on screen now.
            self.decision_banner.stop()
        # The session is over, so there is no game window to be in front of.
        self._hide_focus_line()
        # The voice is silenced here for the same reason and with the same
        # unconditionality: the announcer's queue outlives the tracker exactly
        # as the window's event queue does, so a decision from the round that
        # was in progress would otherwise be spoken over whatever happens next
        # - and after a restart, spoken about the new session.
        self.announcer.stop()
        self._spoken_decision = None
        self._hand_binding.clear()
        self.set_status("STOPPED")
        self.start_button.config(state="normal")
        self.stop_button.config(state="disabled")

        try:
            self.tracker.stop()
            # A stopped tracker's last decision is not a decision about the
            # table now.
            self.scenario_panel.reset()
            # Nor is it something to teach a rule from. Dropped here as well as
            # refused in the dialog, so a window left open cannot activate
            # against a hand that finished before the tracker was stopped.
            self.latest_payload = None
            self._payload_stale = False
            self._refresh_voice_state()
            if self.ante_alert is not None:
                self._apply_ante_event(self.ante_alert.reset())
        except Exception:                       # noqa: BLE001 - see above
            logger.exception(
                "Something failed while stopping the tracker; the decision "
                "banner was already closed")

    def calibrate(self):
        was_running = self.tracker.is_running()
        if was_running:
            self.stop()
        updated = run_calibration(self.root, self.config)
        if updated:
            self.config = updated
            self.set_message("Calibration saved.")
        if was_running:
            self.start()

    def edit_preround_rules(self):
        PreRoundRules(self.root, on_change=self.reload_scenarios)

    def edit_flop_rules(self):
        FlopRules(self.root, on_change=self.reload_scenarios)

    def teach_scenario(self):
        """Correct the decision on screen, by writing one of the existing rules.

        Freezes the last update the tracker sent - the one the banner was drawn
        from - and hands it to the rule builder. Nothing is decided here and
        nothing is saved here; the window builds an ordinary rule and only
        writes it when someone presses Activate.
        """
        if not self.tracker.is_running():
            messagebox.showinfo(
                "Teach / Correct Scenario",
                "The tracker is not running, so there is no current scenario "
                "to correct.\n\nStart the tracker, wait for a decision, then "
                "press this again.\n\nRules can still be written by hand in "
                "the two Scenarios windows.",
                parent=self.root)
            return
        if self._payload_stale:
            messagebox.showinfo("Teach / Correct Scenario", GAME_PAUSED_TEACH,
                                parent=self.root)
            return

        snapshot, why = teaching.capture(
            self.latest_payload, self.scenarios, self.teach_session,
            self.last_record, self.history)
        if snapshot is None:
            messagebox.showinfo("Teach / Correct Scenario", why, parent=self.root)
            return

        def still_current():
            # The last update is from before the game left the front.
            if self._payload_stale:
                return False, GAME_PAUSED_TEACH
            return snapshot.is_current(
                self.teach_session,
                (self.latest_payload or {}).get("round_id"),
                self.tracker.is_running())

        TeachScenarioWindow(
            self.root, snapshot, rules=self.scenarios,
            # Asked again at Save & Test and at Activate. The round id is the
            # tracker's own (CardMemory's generation), never one invented here.
            is_current=still_current,
            on_change=self.reload_scenarios)

    def reload_scenarios(self):
        self.scenarios = scenario_rules.load()

    def export_excel(self):
        try:
            rows = db.fetch_all_hands()
        except db.DatabaseError as exc:
            messagebox.showerror("Export Excel", str(exc), parent=self.root)
            return
        try:
            count = excel_export.rebuild(rows)
        except excel_export.ExcelError as exc:
            messagebox.showerror("Export Excel", str(exc), parent=self.root)
            return
        messagebox.showinfo(
            "Export Excel",
            "Wrote %d hand(s) to:\n%s" % (count, EXCEL_PATH),
            parent=self.root,
        )

    # -- test recognition --------------------------------------------------

    def open_live_debug(self):
        if self.debug_window is not None and self.debug_window.winfo_exists():
            self.debug_window.lift()
            return
        self.debug_window = LiveDebugWindow(self.root, self)

    def test_recognition(self):
        # Uncalibrated is fine here too - and this is the quickest way to see
        # whether the table is being found on a machine that has never been
        # calibrated at all.
        TestWindow(self.root, self)

    def read_once(self, image=None, origin=(0, 0)):
        """Read every region once, from the screen or from a supplied image.

        The cards are found in the picture the same way the tracker finds
        them, so what this reports is what tracking would see - falling back
        to the calibrated boxes only when the table cannot be made out.
        """
        monitor = int(self.config.get("monitor", 1) or 1)
        if image is None:
            image = grab_full_screen(monitor)
            origin = monitor_origin(monitor)

        layout = table_layout.locate(image, origin=origin)
        if table_layout.looks_plausible(layout):
            self.layout_source = "dynamic"
        else:
            layout = None
            self.layout_source = ("calibrated" if self.config.get("regions")
                                  else "none")
        regions = table_layout.merge(layout, self.config.get("regions") or {})

        images = {slot: crop(image, regions[slot], origin)
                  for slot in CARD_SLOTS if slot in regions}
        # The panels are read here too, so Test Recognition can show what the
        # slower, longer-lived source makes of the same moment.
        self.last_panels = result_panel.read_panels(image, origin)
        return read_table(self.config, images)

    # -- event pump --------------------------------------------------------

    def _poll_events(self):
        """Drain the tracker's updates onto the window. Never stops polling.

        The reschedule below is the whole event loop of the user interface: the
        banner, the card table, the voice and the saved-hand line are all fed
        from here. It used to sit after a bare `except queue.Empty`, so any
        other exception raised while handling one event escaped before the
        reschedule ran and the loop simply ended. Tk printed the traceback to
        stderr - invisible to anyone who starts the program from a shortcut -
        and the window carried on looking perfectly alive while it silently
        stopped showing anything the tracker said, including every decision the
        voice announces.

        One bad event is therefore logged and dropped, and the next one is
        still handled.
        """
        try:
            while True:
                kind, payload = self.events.get_nowait()
                try:
                    self._handle_event(kind, payload)
                except Exception:               # noqa: BLE001 - see above
                    logger.exception(
                        "Could not handle a %r event; carrying on", kind)
        except queue.Empty:
            pass
        self._reconcile_tracking()
        self.root.after(EVENT_POLL_MS, self._poll_events)

    def _reconcile_tracking(self):
        """Notice a tracker that ended without anyone pressing Stop.

        The banner is only ever taken down by stop(), so a tracker thread that
        ends on its own - an unhandled error in the recognition loop - leaves
        an always-on-top green banner showing the last decision it made, above
        a window still claiming to be RUNNING. Nothing else watches for that,
        because every other consumer is fed by events that simply stop
        arriving.

        Checked once per poll, and only after the thread has actually been
        seen alive: start() returns before the thread is necessarily
        scheduled, and treating that instant as "it has ended" would stop the
        session it had just begun.
        """
        if not self.tracking:
            return
        if self.tracker.is_running():
            self._tracker_seen_running = True
            return
        if not self._tracker_seen_running:
            return
        logger.warning(
            "The tracker is no longer running but Stop was not pressed; "
            "ending the session so the decision banner does not stay up")
        self.stop()

    def _drop_queued_updates(self):
        """Forget tracker frames still queued from an earlier session.

        Only the tracker's own updates. A saved hand, the statistics and the
        startup notes are not about a session - they are answers to something
        the window asked for - so they are put back and still arrive.
        """
        keep = []
        try:
            while True:
                event = self.events.get_nowait()
                if event[0] != "update":
                    keep.append(event)
        except queue.Empty:
            pass
        for event in keep:
            self.events.put(event)

    def _handle_event(self, kind, payload):
        if kind == "update":
            if not self.tracking or self.tracker.focus.paused:
                # A frame from a session that has ended, or from a poll the
                # tracker's own queue is only now catching up to after the
                # game already went out of focus - the queue outlives both.
                # self.tracker.focus.paused is read live rather than from
                # anything this event itself carries, because the "focus"
                # event for THIS pause may still be sitting further back in
                # the same queue: by the time it is processed here it would
                # already be too late. Dropped whole rather than per-widget:
                # the same payload also feeds the decision banner, the voice
                # and the debug window, and none of them wants a stale frame.
                return
            self._payload_stale = False
            arrived = time.monotonic()
            self._show_reading(payload)
            self._update_ante_alert(payload)
            window = self.debug_window
            if window is not None and window.winfo_exists():
                window.show(payload)
            emitted = payload.get("emitted_mono")
            if emitted is not None:
                self._ui_summary.add({"queue": (arrived - emitted) * 1000.0,
                                      "show": (time.monotonic() - arrived) * 1000.0})
        elif kind == "focus":
            self._show_focus(payload)
        elif kind == "saved":
            self._show_saved(payload)
        elif kind == "duplicate":
            self.set_message("Hand already recorded - not saved again.")
        elif kind == "startup":
            self.set_message(payload)
        elif kind == "statistics":
            self.show_statistics(payload)
        elif kind == "history":
            # Only fill in what this session has not already seen: a round
            # finishing while the database was being read must not be lost.
            if not self.history:
                self.history = list(payload)
                self.last_record = self.history[0] if self.history else None
        elif kind == "warning":
            self.set_message(payload)
        elif kind == "error":
            self.set_message(payload)
            if self.tracker.is_running() is False:
                self.set_status("STOPPED")
                self.start_button.config(state="normal")
                self.stop_button.config(state="disabled")

    def _note_dealer_display(self, payload):
        """Log each dealer card as it reaches the screen, and how long it waited.

        The tracker stamps each update as it sends it; the window picks updates
        up on its own timer. If the tracker had a dealer card long before it
        appeared, this line says so - and the fault is not recognition.
        """
        emitted = payload.get("emitted_at")
        for slot in ("dealer_1", "dealer_2"):
            card = (payload.get("cards") or {}).get(slot)
            if card and self._dealer_displayed.get(slot) != card and emitted:
                logger.info("DEALER_GUI %s=%s displayed %.0fms after the tracker sent it",
                            slot, card, (time.time() - emitted) * 1000.0)
            self._dealer_displayed[slot] = card

    def _show_reading(self, payload):
        cards = payload["cards"]
        held = payload.get("held") or set()
        statuses = payload.get("statuses") or {}
        self._note_dealer_display(payload)
        for slot in CARD_SLOTS:
            self.card_vars[slot].set(
                card_cell(cards.get(slot), statuses.get(slot), slot in held))

        # A cold start reads the same as WAITING - no cards, nothing to show -
        # but it is not: no real hand has been seen yet this session, so there
        # is no previous round for the pre-round rules to be about either.
        # Said here, in the state that already updates every poll, rather
        # than inventing a new banner decision for it.
        if (payload["state"] == "WAITING" and self.ante_alert is not None
                and not self.ante_alert.seen_a_hand):
            status = "RUNNING - WAITING FOR FIRST ROUND"
        else:
            status = "RUNNING - %s" % payload["state"]
        status += round_lifecycle.status_suffix(payload.get("lifecycle"))
        if held:
            status += " (%d covered)" % len(held)
        self.set_status(status)

        if payload.get("started_mid_hand"):
            # Takes priority over "uncertain": it explains why confirmation
            # may be slow this one round, which is more useful right now than
            # the generic notice - and it is rare and short-lived (one round,
            # only when tracking began mid-hand), so it is never fighting the
            # uncertain message for more than that.
            self.set_message(MID_HAND_NOTICE)
        elif payload["uncertain"]:
            self.set_message(
                "Recognition uncertain: %s"
                % ", ".join(SLOT_LABELS[slot] for slot in payload["uncertain"])
            )
        elif self.message_var.get() == MID_HAND_NOTICE or \
                self.message_var.get().startswith("Recognition uncertain"):
            self.set_message("")

        # Evaluate whatever is on the table: the player's hand can be worked
        # out as soon as the flop lands, and improves on the turn and river.
        # The dealer's only appears at the showdown, and the winner with it.
        progress = hands_so_far(cards)
        panels = payload.get("panels") or {}
        final = panels.get("outcome") or {}
        # Each seat's final hand comes from the result panel once it has a
        # confirmed five; until then the table's own evaluation is shown. The
        # label says which, so the two are never confused.
        self.player_hand_var.set(
            _sourced(final.get("player_hand"), progress["player_hand"]))
        self.dealer_hand_var.set(
            _sourced(final.get("dealer_hand"), progress["dealer_hand"]))

        source = final if final.get("winner") else progress
        lifecycle = payload.get("lifecycle")
        # Never a winner next to a source conflict, and never one source
        # picked silently when the table and the panel name different winners.
        override = round_lifecycle.winner_override(lifecycle, panels, progress, final)
        if override:
            self.winner_var.set(override)
        elif source["winner"]:
            verdict = "%s wins" % source["winner"]
            if source["winner"] == "Tie":
                verdict = "Tie"
            if source["qualified"] is False:
                verdict += " (dealer does not qualify)"
            verdict += "  (panel)" if source is final else (
                "  (table)" + round_lifecycle.winner_note(lifecycle))
            self.winner_var.set(verdict)
        else:
            self.winner_var.set(DASH)
        self._show_panels(panels, lifecycle)

        # Worked out by the tracker's Scenario Engine; shown, never recalculated.
        self.scenario_panel.show(round_lifecycle.annotate(payload.get("scenario"),
                                                          payload.get("lifecycle")))
        self.scenario_panel.show_action(payload.get("action"))

        # The voice gets the same payload the window just drew, plus the
        # progress already computed above - it evaluates nothing of its own.
        # This only queues; the speaking happens on the voice thread.
        self.voice_events.observe(payload, progress)
        self._announce_round_outcome(payload)
        self._refresh_voice_state()

    def _announce_round_outcome(self, payload):
        """Say who won, once, and only when the casino's result panel confirmed it.

        A winner calculated from the table's nine cards is not announced as a
        result: while it is unconfirmed the decision wording says RESULT
        PENDING, and when the panel contradicts the table it says it cannot
        determine the result - never a winner. The sentence is the same one
        that was spoken on save before; only the moment it becomes true moved.
        """
        lifecycle = payload.get("lifecycle")
        if (not lifecycle or lifecycle.get("state") != round_lifecycle.COMPLETE
                or lifecycle.get("result_status") != round_lifecycle.RESULT_CONFIRMED):
            return
        record = lifecycle.get("record")
        key = (self.teach_session, lifecycle.get("round_id"), lifecycle.get("fingerprint"))
        if not record or key in self._announced_results:
            return
        self._announced_results.add(key)
        self._announce_confirmed_result(record)

    def _announce_confirmed_result(self, record):
        self.voice_events.announce_result(record)

    def _show_panels(self, panels, lifecycle=None):
        """The result panel's two rows and how they fit the table.

        `lifecycle` is the round's own judgement of the panels (round_lifecycle.py). A round whose result the panel has
        already confirmed is not in SOURCE CONFLICT because the panel's player row has gone back to the next deal's two
        hole cards: that row is the next round arriving, and the line says so instead of calling it a conflict.
        """
        if not hasattr(self, "panel_vars"):
            return
        sides = panels.get("sides") or {}
        verdicts = panels.get("verdicts") or {}
        for side, var in self.panel_vars.items():
            data = sides.get(side) or {}
            if not data or data.get("state") == result_panel.NOT_VISIBLE:
                var.set("not visible")
            elif data.get("stale"):
                var.set("previous round - ignored")
            elif data.get("confirmed"):
                var.set("%s%s" % (" ".join(data["confirmed"]),
                                  "" if data.get("complete") else "  (partial)"))
            else:
                var.set("%s  (reading)" % " ".join(
                    card or "?" for card in data.get("cards") or []))

        conflicts = [message for verdict, message in verdicts.values()
                     if verdict == "conflict"]
        agreeing = [side for side, (verdict, _) in verdicts.items()
                    if verdict == "consistent"]
        waiting = [side for side, (verdict, _) in verdicts.items()
                   if verdict in ("pending", "mismatch")]
        if conflicts and (lifecycle or {}).get("result_status") == round_lifecycle.RESULT_CONFIRMED:
            text, colour = "Result confirmed - the next deal's panel row is ignored", ""
        elif conflicts:
            text, colour = "SOURCE CONFLICT: %s" % "; ".join(conflicts), "#b00020"
        elif agreeing or waiting:
            # Both halves are shown: a seat still waiting must not disappear
            # behind the other seat agreeing.
            parts = []
            if agreeing:
                parts.append("CONSISTENT (%s)" % ", ".join(agreeing))
            if waiting:
                parts.append("waiting (%s)" % ", ".join(waiting))
            text = "Table vs panel: %s" % " | ".join(parts)
            colour = "#0b6" if agreeing and not waiting else ""
        else:
            text, colour = DASH, ""
        self.verification_var.set(text)
        self.verification_label.configure(foreground=colour)

    # -- voice controls ----------------------------------------------------
    #
    # Every one of these affects the voice only. The tracker, the card
    # recognition, the scenario engine and the database carry on regardless -
    # none of them can even see the Announcer.

    def pause_voice(self):
        self.announcer.pause()
        self._refresh_voice_state()

    def resume_voice(self):
        self.announcer.resume()
        self._refresh_voice_state()

    def stop_voice(self):
        self.announcer.stop()
        self._refresh_voice_state()

    def toggle_mute(self):
        if self.announcer.is_muted():
            self.announcer.unmute()
        else:
            self.announcer.mute()
        self._refresh_voice_state()

    def _refresh_voice_state(self):
        """Put the voice's state on screen. Called on every update; cheap."""
        if not hasattr(self, "voice_var"):
            return
        state = self.announcer.state()
        self.voice_var.set(state)
        error = self.announcer.error
        if error and self.message_var.get() == "":
            self.set_message("Voice unavailable: %s" % error)
        enabled = self.announcer.enabled
        for name, button in self.voice_buttons.items():
            button.config(state="normal" if enabled else "disabled")
        if enabled:
            self.voice_buttons["mute"].config(
                text="Unmute" if self.announcer.is_muted() else "Mute")

    def _show_engine_decision(self, payload):
        """Put the Scenario Engine's current decision on the one banner.

        Only while the pre-round alert is not using it: betting opening is its
        own moment, and ANTE NOW should not be shoved aside by the WAIT that
        follows a second later.

        The decision and the round come from the payload the window was given
        - this reads them, it does not work anything out. The banner itself
        ignores a decision equal to the one already showing, so a decision
        repeated on every poll is drawn once.
        """
        if self.decision_banner is None or not self.tracker.is_running():
            return
        if self._hand_binding.holding:
            # A different player pair has been read but not yet confirmed as a
            # new deal: the old hand's decision must not be shown or spoken for
            # this one, and neither may the engine's, which would be a decision
            # for a hand the binding has not released yet. Before the alert
            # check on purpose: the alert hides its notice from the raw frame,
            # which can lag the confirmed cards. reset() empties what the banner
            # remembers as well as what it shows, so the next decision - the
            # engine's on release, or the bound one if the pair reverts - is a
            # change whatever the banner was last showing.
            self.decision_banner.reset()
            return
        if self.ante_alert is not None and self.ante_alert.showing:
            return
        if self._hand_binding.governing:
            # The pre-round SKIP is binding for the whole hand it was issued
            # for, through its result: whatever the engine says meanwhile -
            # WAIT, a provisional PLAY, the final PLAY - is not shown or spoken
            # over it. The result still reaches the screen, in the reason line.
            # Same path as every other decision, so the banner and the voice
            # are handed the one value; a repeat is dropped by both as usual.
            if self._hand_binding.dismissed:
                # Dismissed by the person: not shown again for this hand, and
                # nothing left over from before (a result notice the alert's
                # hide did not take down) stays up in its place.
                self.decision_banner.reset()
                return
            reason = self._hand_binding.reason or ""
            note = round_lifecycle.result_note(payload.get("lifecycle"))
            if note:
                reason = "%s - %s" % (reason, note) if reason else note
            self._publish_decision(self._hand_binding.action, reason,
                                   payload.get("round_id"))
            return
        scenario = payload.get("scenario") or {}
        # PLAY / DON'T PLAY are provisional while the round is in progress and
        # not final until it is complete with a known result; WAIT is untouched.
        key, note, final = round_lifecycle.present(scenario.get("decision"),
                                                   payload.get("lifecycle"))
        reason = scenario.get("reason") or ""
        if note:
            reason = "%s - %s" % (note, reason) if reason else note
        # A decision shown once its round is already over asks nothing of the
        # watcher: it is neither sounded nor spoken. (The provisional and the
        # pending / unknown wording, which do say something, are.)
        # Beside a PLAY / DON'T PLAY that still asks something of the watcher: the chances at the flop (1.2.0).
        detail = ""
        if not final and key in ODDS_KEYS and scenario.get("odds"):
            detail = flop_odds.summary(scenario["odds"])
            if scenario.get("my_rule_applied"):
                detail = "MY RULE | %s" % detail
            # A decision card read only weakly: the advice stands, but the watcher should look at that card first.
            uncertain = [card for card in scenario.get("uncertain_cards") or [] if card]
            if uncertain:
                detail = "CHECK %s | %s" % (" ".join(uncertain), detail)
        self._publish_decision(key, reason, payload.get("round_id"),
                               **({"chime": False, "speak": False} if final else {}),
                               **({"detail": detail} if detail else {}))

    def _preround_ready(self, payload):
        """Whether the round that just ended is finished with a CONFIRMED result.

        The pre-round rules are about that round's result, so an empty-looking
        table is not enough, and neither is a result the table merely
        calculated: the tracker's lifecycle must say the round was complete
        and the casino's own result panel confirmed it. A missing, unreadable
        or late panel leaves it unconfirmed (pending, then unknown); a panel
        that contradicts the table makes it unknown. A payload without a
        lifecycle (older callers) is answered as it always was.
        """
        lifecycle = payload.get("lifecycle")
        if lifecycle is None:
            return READY, ""
        previous = lifecycle.get("previous")
        if previous is None or not previous.get("complete"):
            return PENDING, "the round has not been confirmed finished"
        status = previous.get("result_status")
        if status == round_lifecycle.RESULT_CONFIRMED:
            return READY, ""
        if status == round_lifecycle.RESULT_CONFLICT:
            return UNKNOWN, ("Unable to determine result: the table and the "
                             "casino's result panel disagree")
        return PENDING, ("the finished round's result has not been confirmed "
                         "by the casino's result panel")

    def _preround_key(self, payload):
        """Which finished round the next-round alert is about, for once-per-round."""
        lifecycle = payload.get("lifecycle")
        if lifecycle is None:
            return None
        previous = lifecycle.get("previous") or {}
        return (self.teach_session, previous.get("round_id"))

    def _preround_for(self, payload):
        """(action, reason) from the pre-round rules, about the round that just finished."""
        lifecycle = payload.get("lifecycle")
        previous = (lifecycle or {}).get("previous") or {}
        record = previous.get("record")
        if lifecycle is None or not record:
            return preround_decision(self.scenarios, self.last_record, self.history)
        # That round's own record, not whichever hand was stored last; the
        # history behind it is the rounds recorded before it.
        fingerprint = record.get("hand_fingerprint")
        history = [record] + [row for row in self.history
                              if row.get("hand_fingerprint") != fingerprint]
        return preround_decision(self.scenarios, record, history)

    def _update_ante_alert(self, payload):
        """Show or hide the ANTE alert for this update. Never touches the game."""
        # Kept whether or not the ANTE alert is switched on: Teach / Correct
        # Scenario captures from this, and it is the payload the banner was
        # drawn from, so the two cannot disagree about what was on screen.
        self.latest_payload = payload
        if self.ante_alert is None:
            return
        event = self.ante_alert.observe(
            payload.get("state"), payload.get("seen"),
            lambda: self._preround_for(payload),
            ready=lambda: self._preround_ready(payload),
            key=self._preround_key(payload))
        self._bind_preround(event, payload.get("lifecycle"), payload.get("cards"))
        self._apply_ante_event(event)
        self._show_engine_decision(payload)

    def _bind_preround(self, event, lifecycle, cards=None):
        """Hold a pre-round SKIP to the hand it was issued for, and follow that hand.

        Only a real ANTE / SKIP decision binds (or, for ANTE, releases the
        previous hand's SKIP). A PENDING / UNKNOWN notice is about the finished
        round: it neither binds nor releases, it makes the binding dormant
        until that hand's cards come back. See HandBinding.
        """
        if event and event[0] == SHOW and event[1] in (scenario_rules.ANTE,
                                                       scenario_rules.SKIP):
            if event[1] == scenario_rules.SKIP:
                self._hand_binding.bind(event[1], event[2], lifecycle)
            else:
                self._hand_binding.clear()
        elif event and event[0] == SHOW and event[1] in (
                round_lifecycle.RESULT_PENDING_KEY, round_lifecycle.RESULT_UNKNOWN_KEY):
            # A status about the bound hand's result, shown by the alert in
            # place of its decision (the binding stands aside: DORMANT). Before the
            # binding looks at this update, so the notice is drawn with it already
            # standing aside.
            self._hand_binding.notice()
        self._hand_binding.observe(lifecycle, cards)

    def _dismiss_handler(self):
        """What a click on the banner does: dismiss the alert, and a bound decision that was on the banner.

        A closure over the three objects it needs and not a method of the window: the banner holds this function, and one
        that reached back to the window would make window and banner a reference cycle, which moves when the garbage
        collector gets to the window's Tk variables - and it sometimes does that on the voice thread, which stalls it.
        """
        binding, shown, alert = self._hand_binding, self.decision_banner.current, self.ante_alert

        def dismissed():
            if binding.action is not None and shown.decision == binding.action:
                binding.dismiss()
            return alert.dismiss()
        return dismissed

    def _apply_ante_event(self, event):
        if not event or self.ante_banner is None:
            return
        if event[0] == SHOW:
            self._publish_decision(
                event[1], event[2],
                (self.latest_payload or {}).get("round_id"))
        elif not self._hand_binding.governing:
            # (Not while the binding governs: neither the bound hand's own deal
            # nor the alert's timeout before it takes the bound SKIP down.)
            self.ante_banner.hide()

    def _publish_decision(self, decision, reason="", round_id=None, chime=True,
                          speak=True, detail=""):
        """The one place a decision reaches the screen and the voice.

        Both consume the same `decision` argument, in this order, in this
        method. That is the whole of the single-source-of-truth rule and it is
        structural: there is no second call site where the banner could be
        given one value and the voice another, and the voice never evaluates
        anything - it is handed what the banner was handed.

            scenario/pre-round engine -> canonical decision
                                      -> DecisionBanner.show
                                      -> _announce_decision

        Logged in three stages so the log can never confuse what was decided,
        what was displayed and what was said. Only on a change: the tracker
        polls about five times a second, and logging a stable decision at that
        rate would bury everything else.
        """
        if self.decision_banner is None or not self.tracking:
            # Two independent guards on purpose. This one is the window's own
            # answer to "are we tracking"; DecisionBanner.show has its own,
            # because the banner is the thing left on screen and must be able
            # to refuse without trusting its caller.
            return False
        # Only a silent show is spelled out: sounding is the banner's default.
        changed = self.decision_banner.show(decision, reason, round_id,
                                            **({} if chime else {"chime": False}),
                                            **({"detail": detail} if detail else {}))
        if changed:
            logger.info("[DECISION] canonical=%s round=%s", decision, round_id)
            logger.info("[BANNER] displaying=%s",
                        self.decision_banner.text or "(nothing)")
        self._announce_decision(decision, changed, round_id,
                                **({} if speak else {"speak": False}))
        return changed

    def _announce_decision(self, decision, changed, round_id, speak=True):
        """Say the decision the banner has just put on screen. Display only.

        Nothing here works anything out. `decision` is the value the banner was
        given and `changed` is the banner's own answer to "is this different
        from what is already showing" - so the voice says what the banner says,
        when the banner says it, and at no other time.

        That is also the whole of the de-duplication. The tracker polls about
        five times a second and re-reports the same decision every time;
        DecisionBanner.show returns True only when the displayed decision
        actually changes, and it already drops the decision when the round id
        changes, so WAIT, WAIT, WAIT is said once and WAIT, PLAY, WAIT is said
        three times. No key is passed for the same reason: a key would make the
        second WAIT a duplicate of the first, which is not what a person
        watching the banner would expect to hear.

        TRANSIENT with the round id, so a decision queued behind a long phrase
        is dropped rather than spoken about a round that has already finished -
        see Announcer._should_speak.
        """
        if not changed:
            return
        if not speak:
            logger.info("[VOICE] decision=%s is final for a finished round "
                        "(round %s) - not announced", decision, round_id)
            return
        phrase = spoken(decision)
        if decision is None or not phrase:
            logger.info("[VOICE] decision cleared (round %s) - nothing to say",
                        round_id)
            self._spoken_decision = None
            return
        if decision == self._spoken_decision:
            # The banner drops its decision whenever the round id changes, and
            # the round id is CardMemory's generation, which is bumped on every
            # clear rather than once per hand. Live it ticked four times in six
            # seconds between two real rounds, and each tick made the banner
            # report a change - so the voice said "Wait, Wait, Wait, Wait"
            # while the decision had not moved at all.
            #
            # The banner is right to redraw; it is showing the current round.
            # The voice is answering a different question - has the decision
            # changed - so it keeps its own memory of what it last said. A
            # round that genuinely brings a different decision still announces,
            # and starting or stopping the tracker forgets this.
            logger.info("[VOICE] duplicate decision=%s -> suppressed", decision)
            return
        # topic="decision": there is only one current decision, so a newer one
        # replaces any still waiting. Without it the announcement was tied to
        # round_id - CardMemory's generation - and was discarded unspoken
        # whenever the generation ticked, which it does several times between
        # real hands. That is why the log said accepted=True and nothing was
        # heard.
        accepted = self.announcer.announce(phrase, round_id=round_id,
                                           kind=TRANSIENT, topic="decision")
        self._spoken_decision = decision
        # Logged on every change, because until now nothing recorded what the
        # voice was asked to say. "The voice is not working" could mean the
        # decision never changed, the phrase was refused, or the engine was
        # dead, and the log could not tell those three apart.
        logger.info(
            "[VOICE] canonical=%s phrase=%r accepted=%s round=%s state=%s%s",
            decision, phrase, accepted, round_id, self.announcer.state(),
            "" if accepted else " - %s" % self._why_not_spoken())

    def _why_not_spoken(self):
        """Why announce() refused, in the announcer's own terms."""
        voice = self.announcer
        if not voice.enabled:
            return "the voice is switched off"
        if voice.error:
            return "the engine is unavailable: %s" % voice.error
        if voice.is_paused():
            return "paused"
        if voice.is_muted():
            return "muted"
        return "the queue was full, or it was already said this round"

    def _show_focus(self, state):
        """The tracker paused or resumed because the game window moved.

        Two things, and no more: the line that says which state the tracker is
        in, and the decision banner.

        The banner has to come down. It is always-on-top and has no title bar,
        so a decision left on it while the person is in another application
        sits over that application, about a table nobody is looking at - the
        same fault App.stop() already guards against, for the same reason.
        It is taken down with its own lifecycle, the one the tracker's start
        and stop use.

        Nothing else is told. No hand is recorded, nothing is announced, no
        decision is made and CardMemory is not touched: the tracker has simply
        stopped feeding this window, which is what pausing means.

        Refused when not tracking, for the same reason an update is: a Stop
        pressed while the game was behind something else must leave the window
        reading STOPPED, and coming back to the game must not undo it.
        """
        if not self.tracking:
            return
        if state == window_focus.GAME_INACTIVE:
            self._payload_stale = True
            # The pre-round alert first, because it shares this banner and
            # keeps its own record of what is on it. Nothing polls that record
            # while the tracker is paused, so left alone it still says an ANTE
            # is showing - and _show_engine_decision steps aside for an alert
            # that is not there any more.
            if self.ante_alert is not None:
                self._apply_ante_event(self.ante_alert.reset())
            if self.decision_banner is not None:
                self.decision_banner.stop()
            self._show_focus_line(GAME_PAUSED_STATUS, PAUSED_GREY)
            # The status line keeps the last reading's words - "RUNNING -
            # FLOP" - because that is genuinely the last thing seen. Greyed,
            # so it reads as frozen rather than as still happening. The next
            # frame after the person comes back calls set_status, which puts
            # the colour back without knowing any of this.
            self.status_label.configure(foreground=PAUSED_GREY)
        else:
            if self.decision_banner is not None:
                # start(), not anything that shows: the banner comes back
                # empty and waits for this session's next decision. Returning
                # to the game is not itself a decision.
                self.decision_banner.start()
            self._show_focus_line(GAME_ACTIVE_STATUS, ACTIVE_GREEN)
            self.status_label.configure(foreground="")

    def _show_focus_line(self, text, colour):
        """Put the game-window line above the status, and keep it there."""
        self.focus_var.set(text)
        self.focus_label.configure(foreground=colour)
        if not self.focus_label.winfo_ismapped():
            self.focus_label.pack(anchor="w", pady=(4, 0),
                                  before=self.status_label)

    def _hide_focus_line(self):
        """No tracking session, so nothing to say about the game window."""
        self.focus_var.set("")
        if self.focus_label.winfo_ismapped():
            self.focus_label.pack_forget()

    def _show_saved(self, payload):
        record, row = payload["record"], payload["row"]
        # The round that just finished is what the pre-round rules ask about,
        # so it has to be remembered here - this is the only place the app
        # learns that a round is complete.
        self.last_record = record
        self.history.insert(0, record)
        del self.history[HISTORY_ROUNDS:]
        self._refresh_statistics()
        self.last_saved_var.set(
            "#%s  %s\nPlayer: %s   Dealer: %s"
            % (row["id"], record["hand_fingerprint"],
               record["player_hand"], record["dealer_hand"])
        )
        self.set_message(payload.get("excel_error") or "")
        # Storing the hand is not confirming its result, so nothing is
        # announced here: the outcome is spoken from the tracker's lifecycle,
        # once the casino's result panel has confirmed it.
        # See _announce_round_outcome.

    # -- shutdown ----------------------------------------------------------

    def on_close(self):
        if self.tracker.is_running():
            self.tracker.stop()
        if self.decision_banner is not None:
            self.decision_banner.stop()
        # Ends the voice thread and releases the speech engine, so nothing is
        # left running to keep the process alive.
        self.announcer.shutdown()
        # Remember where this machine's user put the window, so the next run
        # opens where they left it rather than back at the default corner.
        self._save_window_state()
        logger.info("Application shutdown")
        self.root.destroy()


class LiveDebugWindow(tk.Toplevel):
    """LIVE RECOGNITION DEBUG: this frame's raw reading of every slot, beside memory.

    A diagnostic view, not a control. It shows, poll by poll, what each slot's
    box read as in the current frame, what card memory holds, what the main
    window shows, where each box came from, the result panel, the table-versus-
    panel check, and every problem the diagnostics found. It can also switch on
    saving of annotated frames and card crops.
    """

    def __init__(self, parent, app):
        super().__init__(parent)
        self.app = app
        self.title("Live Recognition Debug")
        # Sized for the screen in use rather than for a 1920-pixel one: on a
        # small laptop this opened wider and taller than the desktop. Docked
        # left, where it does not land on the tracker.
        self.geometry(get_adaptive_window_geometry(
            content_width=980, content_height=560, root=self, dock="left",
            max_width_fraction=0.9, max_height_fraction=0.9).as_string())
        # The main window is always on top, so this must be too or it opens behind it.
        self.attributes("-topmost", True)

        controls = ttk.Frame(self, padding=8)
        controls.pack(fill="x")
        self.save_var = tk.BooleanVar(value=bool(app.config.get("live_diagnostics")))
        ttk.Checkbutton(controls,
                        text="Save annotated frames and card crops to debug/",
                        variable=self.save_var, command=self._toggle).pack(side="left")

        self.text = tk.Text(self, font=("Consolas", 9), wrap="none")
        self.text.pack(fill="both", expand=True, padx=8, pady=(0, 8))
        self.text.insert("1.0", "Waiting for the tracker - press Start Tracker.")

    def _toggle(self):
        self.app.config["live_diagnostics"] = bool(self.save_var.get())

    def show(self, payload):
        self.text.delete("1.0", "end")
        self.text.insert("1.0", "\n".join(debug_lines(payload)))


class TestWindow(tk.Toplevel):
    """One-shot recognition check, from the live screen or a saved screenshot."""

    def __init__(self, parent, app):
        super().__init__(parent)
        self.app = app
        self.title("Test Recognition")
        self.geometry(get_adaptive_window_geometry(
            content_width=460, content_height=420, root=self, dock="left",
            max_width_fraction=0.9, max_height_fraction=0.9).as_string())
        self.attributes("-topmost", True)

        controls = ttk.Frame(self, padding=8)
        controls.pack(fill="x")
        ttk.Button(controls, text="Read screen now",
                   command=self.read_screen).pack(side="left", padx=2)
        ttk.Button(controls, text="Read screenshot file...",
                   command=self.read_file).pack(side="left", padx=2)
        ttk.Button(controls, text="Teach cards...",
                   command=self.teach).pack(side="left", padx=2)

        self.text = tk.Text(self, height=20, font=("Consolas", 10), wrap="none")
        self.text.pack(fill="both", expand=True, padx=8, pady=(0, 8))
        self.read_screen()

    def _report(self, cards, reads, source):
        state = derive_state(cards)
        lines = ["Source: %s" % source,
                 "Cards found: %s" % (self.app.layout_source or "--"),
                 "State:  %s" % state, ""]
        lines.append("%-16s %-6s %-6s %-11s %s" % (
            "SLOT", "CARD", "CONF", "STATUS", "WHY"))
        for slot in CARD_SLOTS:
            read = reads[slot]
            memory = self.app.tracker.memory
            status, why = card_status(read, memory.support(slot), card=memory.cards.get(slot))
            lines.append("%-16s %-6s %-6.2f %-11s %s" % (
                SLOT_LABELS[slot],
                read["card"] or DASH,
                read["confidence"],
                status,
                why,
            ))

        if all(cards.get(slot) for slot in CARD_SLOTS):
            record = build_hand_record(cards)
            lines += [
                "",
                "Player hand: %s  (%s)" % (record["player_hand"],
                                           " ".join(record["player_best_five"])),
                "Dealer hand: %s  (%s)" % (record["dealer_hand"],
                                           " ".join(record["dealer_best_five"])),
                "Winner:      %s%s" % (
                    record["winner"],
                    "" if record["dealer_qualified"] else "  (dealer does not qualify)"),
                "Fingerprint: %s" % record["hand_fingerprint"],
            ]
        else:
            lines += ["", "Incomplete table - nothing would be saved."]

        panels = getattr(self.app, "last_panels", None) or {}
        if panels:
            lines += ["", "RESULT PANEL DETECTED"]
            for side in ("player", "dealer"):
                if side not in panels:
                    continue
                data = panels[side]
                lines.append("  %s:" % side.title())
                for index, read in enumerate(data["reads"], start=1):
                    lines.append("    card %d: %-5s confidence %.2f  %s%s" % (
                        index, read["card"] if read["confident"] else "UNKNOWN",
                        read["confidence"], result_panel.thumbnail_status(read),
                        "" if read["confident"] else "   (not used)"))
                if data["complete"]:
                    verdict, message = result_panel.verify(
                        side, {"confirmed": data["cards"]}, cards)
                    lines.append("    table vs panel: %s - %s" % (verdict.upper(), message))
                shown = [card for card in data["cards"] if card]
                lines.append("    result: %s" % (" ".join(shown) or "--"))
                if data["complete"]:
                    from poker.hand_evaluator import evaluate_hand
                    lines.append("    evaluated hand: %s"
                                 % evaluate_hand(data["cards"])["name"])
        else:
            lines += ["", "RESULT PANEL: none visible"]

        uncertain = [slot for slot in CARD_SLOTS
                     if reads[slot]["present"] and not reads[slot]["confident"]]
        if uncertain:
            lines += ["", "Recognition uncertain: %s" %
                      ", ".join(SLOT_LABELS[slot] for slot in uncertain),
                      "Use 'Teach cards...' to learn this table's artwork."]

        self.text.delete("1.0", "end")
        self.text.insert("1.0", "\n".join(lines))

    def read_screen(self):
        try:
            cards, reads = self.app.read_once()
        except TemplatesMissingError as exc:
            messagebox.showerror("Test Recognition", str(exc), parent=self)
            return
        except CaptureError as exc:
            messagebox.showerror("Test Recognition", str(exc), parent=self)
            return
        self._report(cards, reads, "live screen")

    def read_file(self):
        path = filedialog.askopenfilename(
            parent=self,
            title="Choose a full-screen screenshot",
            filetypes=[("Images", "*.png *.jpg *.jpeg *.bmp"), ("All files", "*.*")],
        )
        if not path:
            return
        image = cv2.imread(path)
        if image is None:
            messagebox.showerror("Test Recognition", "Could not read %s" % path, parent=self)
            return
        try:
            cards, reads = self.app.read_once(image)
        except TemplatesMissingError as exc:
            messagebox.showerror("Test Recognition", str(exc), parent=self)
            return
        self._report(cards, reads, os.path.basename(path))

    def teach(self):
        learn_templates(self, self.app.config)
        self.read_screen()


def dealer_lines(payload):
    """DEALER LIVE DEBUG: both dealer slots, and where this poll's time went."""
    dealer = (payload or {}).get("dealer")
    if not dealer:
        return ["DEALER LIVE DEBUG   off (dealer_debug) or unavailable this poll", ""]
    lines = ["DEALER LIVE DEBUG   crops saved: %s" % dealer.get("saved", 0)]
    for slot in ("dealer_1", "dealer_2"):
        evidence = (dealer.get("slots") or {}).get(slot)
        marks = (dealer.get("marks_ms_ago") or {}).get(slot) or {}
        if evidence:
            lines.append("  " + describe_slot(evidence))
            lines.append("     ms ago - boxed %s  read %s  memory %s  shown %s  (recognition %s ms)" % (
                marks.get("boxed", "--"), marks.get("read", "--"), marks.get("memory", "--"),
                marks.get("shown", "--"), evidence.get("recognition_ms")))
    timing = (payload or {}).get("timing") or {}
    lines.append("  this poll ms - capture %.0f  roi %.0f  crop %.1f  recognition %.0f  memory %.2f  "
                 "gate %.2f  panel %.0f  diagnostics %.1f  total %.0f" % tuple(
                     timing.get(key, 0.0) for key in ("capture", "roi", "crop", "recognition",
                                                      "memory", "gate", "panel", "diagnostics",
                                                      "total")))
    for record in dealer.get("latency") or []:
        lines.append("  SHOWN %s=%s  boxed->read %s  read->memory %s  memory->shown %s  "
                     "boxed->shown %s ms" % (record["slot"], record["card"],
                                            record["boxed_to_read_ms"], record["read_to_memory_ms"],
                                            record["memory_to_shown_ms"], record["boxed_to_shown_ms"]))
    lines.append("")
    return lines


def debug_lines(payload):
    """The Live Recognition Debug text for one tracker update."""
    diag = (payload or {}).get("diagnostics")
    if not diag:
        return dealer_lines(payload) + ["Live diagnostics unavailable for this poll."]
    lines = dealer_lines(payload) + ["LIVE RECOGNITION DEBUG   round %s   state %s   boxes: %s   saved: %s" % (
        diag.get("round_id") if diag.get("round_id") is not None else "--",
        payload.get("state"), diag.get("layout_source") or "--", diag.get("saved", 0)), ""]
    lines.append("%-9s %-26s %-12s %-6s %-6s %-10s %-30s %s" % (
        "SLOT", "RAW FRAME  rank/suit/all", "SUIT SCORES", "MEMORY", "SHOWN",
        "STATUS", "BOX x,y wxh (from)", "FLAGS"))
    for row in diag.get("slots") or []:
        raw = "--"
        if row["read_as"]:
            raw = "%-4s %.2f/%.2f/%.2f%s" % (
                row["read_as"], row["rank_confidence"] or 0, row["suit_confidence"] or 0,
                row["confidence"] or 0, "" if row["raw_card"] else " refused")
        suits = " ".join("%s%.2f" % (label, score)
                         for label, score in row.get("suit_scores") or []) or "-"
        region = row["region"]
        box = ("%d,%d %dx%d (%s)" % (region["left"], region["top"], region["width"],
                                     region["height"], row["region_source"] or "?")
               if region else "no box")
        lines.append("%-9s %-26s %-12s %-6s %-6s %-10s %-30s %s" % (
            row["slot"], raw, suits, row["memory_card"] or "--", row["shown_card"] or "--",
            row["status"] or "--", box, " ".join(row["flags"])))
    lines += ["", "RESULT PANEL"]
    for side in ("player", "dealer"):
        data = (diag.get("panel") or {}).get(side) or {}
        shown = " ".join(card or "?" for card in data.get("cards") or []) or "--"
        lines.append("  %-7s %-22s confirmed %-18s %s%s" % (
            side.title() + ":", shown, " ".join(data.get("confirmed") or []) or "--",
            data.get("state") or "--", "  (previous round)" if data.get("stale") else ""))
    lines += ["", "VERIFICATION  CENTER vs PANEL"]
    verification = diag.get("verification") or {}
    for side in ("player", "dealer"):
        if side in verification:
            verdict, message = verification[side]
            lines.append("  %-7s %s - %s" % (side + ":", verdict.upper(), message))
    lines += ["", "PROBLEMS"]
    lines += ["  " + text for text in diag.get("problems") or []] or ["  none"]
    return lines


# What each recognition status looks like beside a card, so the window shows
# which card is missing and why: confirmed (or covered but confirmed), still
# being confirmed, a suit too close to call, or a card there but unreadable.
STATUS_MARKS = {"CONFIRMED": "✓", "HELD": "✓", "CONFIRMING": "…",
                "AMBIGUOUS": "?", "UNKNOWN": "✗"}


def card_cell(card, status=None, held=False):
    """The text for one card in the Current Hand grid, e.g. "AC ✓" or "-- ✗"."""
    mark = STATUS_MARKS.get(status)
    if card:
        if mark:
            # The cell is five characters wide: a ten's mark goes without the space.
            return ("%s%s" if len(card) > 2 else "%s %s") % (card, mark)
        # No status sent (an older update): a dot still marks a remembered card.
        return ("%s." % card) if held else card
    return "%s %s" % (DASH, mark) if status in ("AMBIGUOUS", "UNKNOWN") else DASH


def _sourced(panel_value, table_value):
    """A hand name labelled with where it came from."""
    if panel_value:
        return "%s  (panel)" % panel_value
    if table_value:
        return "%s  (table)" % table_value
    return DASH


def main():
    setup_logging()
    logger.info("Application startup")
    make_dpi_aware()
    # Captured before tk.Tk() exists, so the window it names is whatever the
    # person was actually looking at - the poker game, say - not the tracker
    # itself. See window_focus.py.
    previous_foreground = window_focus.capture_foreground_window()
    root = tk.Tk()
    # tk.Tk() alone does not steal the foreground - confirmed directly, on
    # this real sequence: it only happens once Tk actually maps the window,
    # which is idle, lazy work the event loop does on its own schedule.
    # update_idletasks() forces that mapping - and with it, the steal - to
    # happen right here, where it can still be corrected, instead of letting
    # it happen implicitly later (inside App's own widget building, or
    # whoever calls this next) once this one-shot restore has already run
    # and found nothing yet to fix.
    root.update_idletasks()
    window_focus.restore_foreground_window(previous_foreground)
    # Packaged/desktop build: log the version banner and sign in to the backend if this build uses one. From
    # source with no backend configured this only writes the banner to the log.
    from desktop import bootstrap
    bootstrap.startup(root)
    app = App(root)
    bootstrap.finish(app, root)
    root.mainloop()


if __name__ == "__main__":
    main()
