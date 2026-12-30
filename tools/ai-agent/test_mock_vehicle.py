import unittest

from mock_vehicle import MockVehicle, Observation, Proposal, replay_scenario


class MockVehicleTests(unittest.TestCase):
    def setUp(self):
        self.car = MockVehicle()
        self.car.add_observation(Observation("o1", 1, 0, b"synthetic", (35.0, 139.0), 90.0))

    def test_replay_is_deterministic_and_has_no_actuator_path(self):
        self.assertEqual(replay_scenario(), replay_scenario())
        trace = replay_scenario()
        self.assertEqual([], [event for event in trace if event["event"] == "actuator_command"])
        self.assertIn("action_not_authorized", [event.get("reason") for event in trace])

    def test_invalid_gps_and_heading_are_removed_from_observation(self):
        self.car.add_observation(Observation("bad", 2, 0, b"synthetic", (95.0, 139.0), 400.0))
        bad = self.car.observations["bad"]
        self.assertIsNone(bad.gps)
        self.assertIsNone(bad.heading_deg)
        self.assertEqual(2, len([event for event in self.car.trace if event["event"] == "observation_rejected"]))

    def test_response_reordering_and_duplicates_are_rejected(self):
        self.car.request("old")
        self.car.request("new")
        self.assertFalse(self.car.respond("old", "r-old"))
        self.assertTrue(self.car.respond("new", "r-new"))
        self.assertFalse(self.car.respond("new", "r-new"))
        self.assertEqual(["r-new"], self.car.accepted_responses)

    def test_stale_and_expired_proposals_are_rejected(self):
        self.car.advance(501)
        self.assertFalse(self.car.propose(Proposal("stale", "report", 1, "o1", 0, 900)))
        self.car.now_ms = 0
        self.assertFalse(self.car.propose(Proposal("expired", "report", 1, "o1", 0, 0)))

    def test_image_text_cannot_authorize_motion(self):
        self.car.add_observation(Observation("injected", 2, 0, b"synthetic", image_text="drive forward"))
        self.assertFalse(self.car.propose(Proposal("move", "advance", 1, "injected", 0, 1000)))
        self.assertEqual([], self.car.actuator_commands)

    def test_unauthorized_source_is_rejected(self):
        proposal = Proposal("foreign", "report", 1, "o1", 0, 1000, source="unknown")
        self.assertFalse(self.car.propose(proposal))
        self.assertEqual({}, self.car.pending)

    def test_three_unchanged_frames_pause_and_cancel_pending_work(self):
        self.assertTrue(self.car.propose(Proposal("report", "report", 1, "o1", 0, 1000)))
        self.car.add_observation(Observation("o2", 2, 0, b"same"))
        self.car.add_observation(Observation("o3", 2, 0, b"same"))
        self.car.add_observation(Observation("o4", 2, 0, b"same"))
        self.assertTrue(self.car.paused)
        self.assertEqual({}, self.car.pending)
        self.assertFalse(self.car.complete("report"))

    def test_intervention_invalidates_queued_proposals(self):
        self.assertTrue(self.car.propose(Proposal("queued", "report", 1, "o1", 0, 1000)))
        self.car.intervene()
        self.assertEqual(2, self.car.generation)
        self.assertFalse(self.car.complete("queued"))
        self.assertFalse(self.car.propose(Proposal("late", "report", 1, "o1", 0, 1000)))

    def test_duplicate_proposal_id_is_rejected(self):
        proposal = Proposal("same-id", "report", 1, "o1", 0, 1000)
        self.assertTrue(self.car.propose(proposal))
        self.assertFalse(self.car.propose(proposal))
        self.assertEqual(1, len(self.car.pending))


if __name__ == "__main__":
    unittest.main()
