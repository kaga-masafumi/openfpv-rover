import math
import unittest

from tools.navigation_report import report


def sample(i):
    return dict(boot=1, seq=i, rover_ms=i*100, pvt_count=i,
                gps=dict(fix_valid=i > 0, update_ms=i*100, lat_deg=i/1e6, lon_deg=0),
                pwm=[0, 0] if i < 2 else [100, -100], mag_ms=i*100, mag_raw=[3, 4, 0] if i < 2 else [6, 8, 0])


class NavigationTest(unittest.TestCase):
    def test_repeats_and_loss(self):
        result = report([sample(i) for i in (0, 1, 1, 3)], stationary=True)
        self.assertEqual(result["pvt_hz_rover"], 10)
        self.assertEqual(result["valid_positions"], 2)
        self.assertAlmostEqual(result["stationary"]["rms_m"], .111195)
        self.assertEqual(result["mag_by_pwm"][1]["delta_from_zero_counts"], 5)

    def test_rotation(self):
        circle = [dict(sample(i), pwm=[0, 0], mag_raw=[10+100*math.cos(i*math.pi/30),
                                                     20+50*math.sin(i*math.pi/30), 0])
                  for i in range(60)]
        self.assertEqual(report(circle, calibrate=True)["candidate_calibration"], [10, 20, 1, 2])
        with self.assertRaises(ValueError):
            report(circle[:10], calibrate=True)
