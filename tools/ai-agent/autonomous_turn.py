#!/usr/bin/env python3
"""Hardware-free, bounded autonomous heading-alignment demonstration.

The planner, validator, and virtual vehicle run in one deterministic process.
Commands are trace records only; there is deliberately no rover or actuator I/O.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
import json
from typing import Callable


MAX_TURN_STEP_DEG = 10.0
MAX_ACTION_MS = 250
MAX_OBSERVATION_AGE_MS = 500
HEADING_TOLERANCE_DEG = 2.0
MAX_ACTIONS = 18
MAX_NO_PROGRESS = 3


@dataclass(frozen=True)
class HeadingObservation:
    frame_id: int
    captured_ms: int
    heading_deg: float | None


@dataclass(frozen=True)
class SimulatedTurn:
    action_id: str
    generation: int
    direction: str
    angle_deg: float
    duration_ms: int
    observation_frame: int


@dataclass
class VirtualRover:
    heading_deg: float
    now_ms: int = 0
    generation: int = 1
    paused: bool = False
    frame_id: int = 0
    simulated_actions: list[SimulatedTurn] = field(default_factory=list)
    trace: list[dict[str, object]] = field(default_factory=list)

    def observe(self, heading_valid: bool = True, age_ms: int = 0) -> HeadingObservation:
        self.frame_id += 1
        observation = HeadingObservation(
            frame_id=self.frame_id,
            captured_ms=self.now_ms - age_ms,
            heading_deg=self.heading_deg if heading_valid else None,
        )
        self.trace.append({"event": "observation", **asdict(observation)})
        return observation

    def apply_simulated_turn(self, action: SimulatedTurn, gain: float) -> bool:
        if self.paused or action.generation != self.generation:
            self.trace.append({"event": "action_rejected", "id": action.action_id,
                               "reason": "paused_or_stale_generation"})
            return False
        if (action.direction not in {"left", "right"}
                or not 0 < action.angle_deg <= MAX_TURN_STEP_DEG
                or not 0 < action.duration_ms <= MAX_ACTION_MS):
            self.trace.append({"event": "action_rejected", "id": action.action_id,
                               "reason": "outside_simulated_limits"})
            return False
        self.simulated_actions.append(action)
        self.trace.append({"event": "simulated_turn", **asdict(action)})
        if gain > 0:
            signed = action.angle_deg * gain * (1 if action.direction == "right" else -1)
            self.heading_deg = (self.heading_deg + signed) % 360.0
        self.now_ms += action.duration_ms
        return True

    def intervene(self, reason: str = "operator") -> None:
        self.generation += 1
        self.paused = True
        self.trace.append({"event": "intervention", "reason": reason,
                           "generation": self.generation})


@dataclass(frozen=True)
class MissionResult:
    status: str
    reason: str
    target_heading_deg: float
    final_heading_deg: float
    action_count: int


def signed_heading_error(target: float, current: float) -> float:
    """Return the shortest signed turn from current to target in [-180, 180)."""
    return (target - current + 180.0) % 360.0 - 180.0


def align_heading(
    rover: VirtualRover,
    target_heading_deg: float,
    *,
    turn_gain: float = 1.0,
    heading_valid: Callable[[int], bool] | None = None,
    heading_age_ms: Callable[[int], int] | None = None,
    interrupt_after_actions: int | None = None,
) -> MissionResult:
    """Align the virtual rover to a target using observe-check-turn cycles."""
    if not 0 <= target_heading_deg < 360:
        raise ValueError("target heading must be in [0, 360)")
    if not 0 <= turn_gain <= 2:
        raise ValueError("turn gain must be in [0, 2]")

    no_progress = 0
    previous_heading: float | None = None
    valid_at = heading_valid or (lambda _step: True)
    age_at = heading_age_ms or (lambda _step: 0)

    for step in range(MAX_ACTIONS + 1):
        if rover.paused:
            return MissionResult("stopped", "operator_intervention", target_heading_deg,
                                 rover.heading_deg, len(rover.simulated_actions))

        observation = rover.observe(valid_at(step), age_at(step))
        age = rover.now_ms - observation.captured_ms
        heading = observation.heading_deg
        if heading is None or age < 0 or age > MAX_OBSERVATION_AGE_MS:
            rover.intervene("heading_missing_or_stale")
            return MissionResult("stopped", "heading_missing_or_stale", target_heading_deg,
                                 rover.heading_deg, len(rover.simulated_actions))

        if previous_heading is not None and abs(signed_heading_error(heading, previous_heading)) < 0.1:
            no_progress += 1
        else:
            no_progress = 0
        previous_heading = heading
        if no_progress >= MAX_NO_PROGRESS:
            rover.intervene("no_heading_progress")
            return MissionResult("stopped", "no_heading_progress", target_heading_deg,
                                 rover.heading_deg, len(rover.simulated_actions))

        error = signed_heading_error(target_heading_deg, heading)
        if abs(error) <= HEADING_TOLERANCE_DEG:
            rover.trace.append({"event": "mission_complete", "target": target_heading_deg,
                                "heading": heading})
            return MissionResult("complete", "target_heading_reached", target_heading_deg,
                                 heading, len(rover.simulated_actions))
        if step == MAX_ACTIONS:
            rover.intervene("action_budget_exhausted")
            return MissionResult("stopped", "action_budget_exhausted", target_heading_deg,
                                 heading, len(rover.simulated_actions))

        angle = min(abs(error), MAX_TURN_STEP_DEG)
        action = SimulatedTurn(
            action_id=f"turn-{step + 1}",
            generation=rover.generation,
            direction="right" if error > 0 else "left",
            angle_deg=angle,
            duration_ms=MAX_ACTION_MS,
            observation_frame=observation.frame_id,
        )
        if not rover.apply_simulated_turn(action, turn_gain):
            return MissionResult("stopped", "action_rejected", target_heading_deg,
                                 rover.heading_deg, len(rover.simulated_actions))
        if interrupt_after_actions is not None and len(rover.simulated_actions) >= interrupt_after_actions:
            rover.intervene("operator_intervention")

    raise AssertionError("unreachable mission state")


def demo_trace() -> dict[str, object]:
    rover = VirtualRover(heading_deg=350.0)
    result = align_heading(rover, 20.0)
    return {
        "hardware_io": False,
        "result": asdict(result),
        "simulated_actions": [asdict(action) for action in rover.simulated_actions],
        "trace": rover.trace,
    }


def main() -> None:
    print(json.dumps(demo_trace(), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
