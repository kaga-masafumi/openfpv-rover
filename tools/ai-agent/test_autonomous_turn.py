import unittest

from autonomous_turn import MAX_ACTION_MS, MAX_TURN_STEP_DEG, VirtualRover, align_heading


class AutonomousTurnTests(unittest.TestCase):
    def test_wraparound_heading_alignment_is_bounded_and_reobserves(self):
        rover = VirtualRover(heading_deg=350.0)
        result = align_heading(rover, 20.0)

        self.assertEqual("complete", result.status)
        self.assertLessEqual(abs(result.final_heading_deg - 20.0), 2.0)
        self.assertEqual(3, result.action_count)
        self.assertTrue(all(0 < action.angle_deg <= MAX_TURN_STEP_DEG
                            and action.duration_ms == MAX_ACTION_MS
                            for action in rover.simulated_actions))
        self.assertEqual(result.action_count + 1,
                         len([event for event in rover.trace if event["event"] == "observation"]))

    def test_missing_or_stale_heading_stops_before_more_turns(self):
        rover = VirtualRover(heading_deg=0.0)
        result = align_heading(rover, 20.0, heading_valid=lambda step: step == 0)
        self.assertEqual(("stopped", "heading_missing_or_stale"), (result.status, result.reason))
        self.assertEqual(1, result.action_count)
        self.assertTrue(rover.paused)

        stale_rover = VirtualRover(heading_deg=0.0)
        stale = align_heading(stale_rover, 20.0, heading_age_ms=lambda _step: 501)
        self.assertEqual("heading_missing_or_stale", stale.reason)
        self.assertEqual(0, stale.action_count)

    def test_no_heading_progress_stops_and_intervention_cancels_mission(self):
        stalled = VirtualRover(heading_deg=0.0)
        stalled_result = align_heading(stalled, 20.0, turn_gain=0.0)
        self.assertEqual("no_heading_progress", stalled_result.reason)
        self.assertTrue(stalled.paused)

        interrupted = VirtualRover(heading_deg=0.0)
        interrupted_result = align_heading(interrupted, 20.0, interrupt_after_actions=1)
        self.assertEqual("operator_intervention", interrupted_result.reason)
        self.assertEqual(1, interrupted_result.action_count)
        self.assertTrue(interrupted.paused)


if __name__ == "__main__":
    unittest.main()
