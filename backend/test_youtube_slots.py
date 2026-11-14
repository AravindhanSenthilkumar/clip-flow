import unittest
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo
from unittest.mock import Mock, patch

from backend import app as clipflow_app

IST = ZoneInfo("Asia/Kolkata")


class YouTubeSlotsTests(unittest.TestCase):
    def test_duration_parsing(self):
        self.assertEqual(clipflow_app._parse_iso8601_duration_seconds("PT15S"), 15)
        self.assertEqual(clipflow_app._parse_iso8601_duration_seconds("PT1M"), 60)
        self.assertEqual(clipflow_app._parse_iso8601_duration_seconds("PT1M30S"), 90)
        self.assertEqual(clipflow_app._parse_iso8601_duration_seconds("PT2M"), 120)
        self.assertEqual(clipflow_app._parse_iso8601_duration_seconds("PT1H"), 3600)
        self.assertEqual(clipflow_app._parse_iso8601_duration_seconds(""), 0)
        self.assertEqual(clipflow_app._parse_iso8601_duration_seconds("invalid"), 0)

    def test_user_example_afternoon(self):
        # User scenario: 14th November 2026, 3:15 PM -> next is 7:00 PM today
        now = datetime(2026, 11, 14, 15, 15, tzinfo=IST)
        slots = clipflow_app.calculate_next_available_slots(
            occupied_slots=set(),
            count=3,
            now=now,
        )
        self.assertEqual(len(slots), 3)
        self.assertEqual(slots[0]["localInput"], "2026-11-14T19:00")
        self.assertEqual(slots[1]["localInput"], "2026-11-15T06:00")
        self.assertEqual(slots[2]["localInput"], "2026-11-15T13:00")

    def test_user_example_evening(self):
        # User scenario: 14th November 2026, 7:00 PM -> next is 15th November 6:00 AM
        now = datetime(2026, 11, 14, 19, 0, tzinfo=IST)
        slots = clipflow_app.calculate_next_available_slots(
            occupied_slots=set(),
            count=3,
            now=now,
        )
        self.assertEqual(len(slots), 3)
        self.assertEqual(slots[0]["localInput"], "2026-11-15T06:00")
        self.assertEqual(slots[1]["localInput"], "2026-11-15T13:00")
        self.assertEqual(slots[2]["localInput"], "2026-11-15T19:00")

    def test_gap_filling_chronological(self):
        # User scenario: December 2nd is booked, but November days have gaps -> fill November gaps first!
        now = datetime(2026, 11, 14, 15, 15, tzinfo=IST)
        # Assume 14 Nov 7 PM is booked, and Dec 2 7 PM is booked
        occupied = {"2026-11-14 19", "2026-12-02 19"}
        slots = clipflow_app.calculate_next_available_slots(
            occupied_slots=occupied,
            count=3,
            now=now,
        )
        self.assertEqual(len(slots), 3)
        # Should pick Nov 15 6 AM, 1 PM, 7 PM (filling the early gaps before December!)
        self.assertEqual(slots[0]["localInput"], "2026-11-15T06:00")
        self.assertEqual(slots[1]["localInput"], "2026-11-15T13:00")
        self.assertEqual(slots[2]["localInput"], "2026-11-15T19:00")

    def test_excluded_slots_from_ui(self):
        # In UI, Short 1 is already assigned Nov 14 7 PM.
        # Adding Short 2 should exclude that and get Nov 15 6 AM!
        now = datetime(2026, 11, 14, 15, 15, tzinfo=IST)
        slots = clipflow_app.calculate_next_available_slots(
            occupied_slots=set(),
            count=1,
            excluded_slots=["2026-11-14T19:00"],
            now=now,
        )
        self.assertEqual(len(slots), 1)
        self.assertEqual(slots[0]["localInput"], "2026-11-15T06:00")

    def test_buffer_skips_imminent_slot(self):
        # If it's 12:55 PM, the 1:00 PM slot (5 min away) is too close to render & upload safely
        now = datetime(2026, 11, 14, 12, 55, tzinfo=IST)
        slots = clipflow_app.calculate_next_available_slots(
            occupied_slots=set(),
            count=1,
            now=now,
        )
        self.assertEqual(len(slots), 1)
        # Must skip 1:00 PM and give 7:00 PM
        self.assertEqual(slots[0]["localInput"], "2026-11-14T19:00")

    def test_endpoint_returns_valid_structure_even_if_not_connected(self):
        with patch.object(clipflow_app, "_google_credentials", return_value=None), \
             patch.object(clipflow_app, "_get_local_occupied_slots", return_value=set()):
            result = clipflow_app.youtube_next_slots(count=2, exclude=[])
            self.assertEqual(result["timezone"], "Asia/Kolkata")
            self.assertFalse(result["youtubeConnected"])
            self.assertIsNotNone(result["warning"])
            self.assertEqual(len(result["slots"]), 2)
            for s in result["slots"]:
                self.assertIn("localInput", s)
                self.assertIn("formatted", s)
                self.assertIn("utcIso", s)

    def test_local_upload_history_occupies_slot(self):
        # When 1:00 PM is in uploaded-shorts history, next slot must be 7:00 PM
        now = datetime(2026, 11, 14, 12, 0, tzinfo=IST)
        with patch.object(clipflow_app, "_get_local_occupied_slots", return_value={"2026-11-14 13"}):
            slots = clipflow_app.calculate_next_available_slots(
                occupied_slots=clipflow_app._get_local_occupied_slots(),
                count=1,
                now=now,
            )
            self.assertEqual(len(slots), 1)
            self.assertEqual(slots[0]["localInput"], "2026-11-14T19:00")

    def test_user_flow_nov14_nov15_gap_filling(self):
        # Scenario from user:
        # Today is 14 Nov 2026 (1:15 PM).
        # Channel has:
        # - 14 Nov 1:00 PM (occupied/public - Phoebe)
        # - 15 Nov 6:00 AM (occupied/scheduled - Doppelgänger)
        # - 15 Nov 7:00 PM (occupied/scheduled - Joey)
        # Next slots requested for 3 clips:
        # Short 1 -> 14 Nov 7:00 PM (missed slot from today's date picked first!)
        # Short 2 -> 15 Nov 1:00 PM (open slot tomorrow)
        # Short 3 -> 16 Nov 6:00 AM (Sunday morning, skipping Joey at 7 PM)
        now = datetime(2026, 11, 14, 13, 15, tzinfo=IST)
        occupied = {"2026-11-14 13", "2026-11-15 06", "2026-11-15 19"}
        slots = clipflow_app.calculate_next_available_slots(
            occupied_slots=occupied,
            count=3,
            now=now,
        )
        self.assertEqual(len(slots), 3)
        self.assertEqual(slots[0]["localInput"], "2026-11-14T19:00")
        self.assertEqual(slots[0]["formatted"], "14 Nov 2026, 07:00 PM IST")
        self.assertEqual(slots[1]["localInput"], "2026-11-15T13:00")
        self.assertEqual(slots[1]["formatted"], "15 Nov 2026, 01:00 PM IST")
        self.assertEqual(slots[2]["localInput"], "2026-11-16T06:00")
        self.assertEqual(slots[2]["formatted"], "16 Nov 2026, 06:00 AM IST")


if __name__ == "__main__":
    unittest.main()
