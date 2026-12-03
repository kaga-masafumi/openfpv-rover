from __future__ import annotations

from typing import Dict, List

import pygame


class GamepadReader:
    """Minimal pygame joystick wrapper that returns all axes and buttons."""

    def __init__(self, index: int = 0) -> None:
        pygame.init()
        pygame.joystick.init()
        count = pygame.joystick.get_count()
        if count == 0:
            raise RuntimeError("ゲームパッドが検出されていません。USB接続を確認してください。")
        if index >= count:
            raise RuntimeError(f"ジョイスティック #{index} は見つかりません (0..{count - 1} を指定してください)。")

        self.joystick = pygame.joystick.Joystick(index)
        self.joystick.init()

    def poll(self) -> Dict[str, List[float]]:
        pygame.event.pump()
        axes = [self.joystick.get_axis(i) for i in range(self.joystick.get_numaxes())]
        buttons = [self.joystick.get_button(i) for i in range(self.joystick.get_numbuttons())]
        return {"axes": axes, "buttons": buttons}

    def close(self) -> None:
        try:
            self.joystick.quit()
        except Exception:
            pass
