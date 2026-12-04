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

For a bench drive from the configured operator PC, explicitly arm a
`DriveSession`. Use a single thread. Leaving the context requests STOP.
Transport failures and rejected motion raise `RoverControlError`.

```python
from tools.api import DriveSession, set_motor

with DriveSession(host=rover) as session:
    session.arm()  # Call only after operator consent.
    set_motor(30, 30, session=session)
```

Each call sends one motion command. Sustained drive requires accepted updates
inside the rover's nominal 500 ms watchdog window. Use wheels-up tests and an
independent cutoff. See [SECURITY.md](../../SECURITY.md).
