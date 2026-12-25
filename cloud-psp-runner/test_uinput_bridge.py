import unittest
from unittest import mock

import uinput_bridge


class UInputBridgeTests(unittest.TestCase):
    def test_maps_psp_buttons_and_analog_stick(self):
        events = []
        state = {
            "buttons": {
                "up": True, "down": False, "left": True, "right": False,
                "cross": True, "circle": True, "square": True, "triangle": True,
                "l": True, "r": True, "select": True, "start": True,
            },
            "axes": {"x": 0.5, "y": -0.5},
        }
        with mock.patch.object(uinput_bridge, "write_event", side_effect=lambda _fd, *event: events.append(event)):
            uinput_bridge.process_state(7, state, {})

        key_events = {(event_type, code, value) for event_type, code, value in events}
        self.assertIn((uinput_bridge.EV_KEY, uinput_bridge.BTN_SOUTH, 1), key_events)
        self.assertIn((uinput_bridge.EV_KEY, uinput_bridge.BTN_EAST, 1), key_events)
        self.assertIn((uinput_bridge.EV_KEY, uinput_bridge.BTN_WEST, 1), key_events)
        self.assertIn((uinput_bridge.EV_KEY, uinput_bridge.BTN_NORTH, 1), key_events)
        self.assertIn((uinput_bridge.EV_KEY, uinput_bridge.BTN_TL, 1), key_events)
        self.assertIn((uinput_bridge.EV_KEY, uinput_bridge.BTN_TR, 1), key_events)
        self.assertIn((uinput_bridge.EV_KEY, uinput_bridge.BTN_SELECT, 1), key_events)
        self.assertIn((uinput_bridge.EV_KEY, uinput_bridge.BTN_START, 1), key_events)
        self.assertIn((uinput_bridge.EV_ABS, uinput_bridge.ABS_X, 16383), key_events)
        self.assertIn((uinput_bridge.EV_ABS, uinput_bridge.ABS_Y, -16383), key_events)

    def test_releases_buttons_and_returns_stick_to_center(self):
        previous = {
            "cross": True, "axis_x": 32767, "axis_y": -32767,
        }
        events = []
        state = {"buttons": {"cross": False}, "axes": {"x": 0, "y": 0}}
        with mock.patch.object(uinput_bridge, "write_event", side_effect=lambda _fd, *event: events.append(event)):
            uinput_bridge.process_state(7, state, previous)

        self.assertIn((uinput_bridge.EV_KEY, uinput_bridge.BTN_SOUTH, 0), events)
        self.assertIn((uinput_bridge.EV_ABS, uinput_bridge.ABS_X, 0), events)
        self.assertIn((uinput_bridge.EV_ABS, uinput_bridge.ABS_Y, 0), events)


if __name__ == "__main__":
    unittest.main()
