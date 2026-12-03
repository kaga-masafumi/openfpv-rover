# Python control and status API

Run scripts from the repository root in the ground-station environment. Set
`ROVER_HOST` or pass `host=` to name the rover. `tools.api.ping` reports control
reachability. `camera_status` checks a structurally valid video datagram from the
rover and needs the video port to itself. Use the GUI or video viewer to check
displayed frames.

```python
from tools.api import ping, stop

rover = "192.0.2.10"  # Replace with your rover's address
print(ping(host=rover))
print(stop(host=rover))
```

The rover must be manually armed on the configured operator PC before
`forward`, `backward`, `turn` or `set_motor` can apply PWM. The API does not
arm automatically. Calls that get a firmware `ERR` return `ok=False`; transport
errors raise `RoverControlError`. The synchronous motion helpers send one
command each. A sustained drive requires accepted motion updates inside the
firmware's nominal 500 ms window. Use wheels-up tests, explicit operator consent,
and the independent physical motor-power cutoff described in [SECURITY.md](../../SECURITY.md).
