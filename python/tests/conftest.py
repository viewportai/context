from __future__ import annotations

import shutil
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    import pytest

pytest_plugins = ["viewportai.context.pytest_plugin", "pytester"]


def pytest_sessionfinish(session: pytest.Session) -> None:
    """Tests write under ``.pytest_tmp`` inside the project (``--basetemp``); leave nothing behind, and nothing in the
    system temp directory."""
    shutil.rmtree(Path(session.config.rootpath) / ".pytest_tmp", ignore_errors=True)
