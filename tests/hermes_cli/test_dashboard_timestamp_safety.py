"""A corrupt durable timestamp must not wedge a dashboard client.

The incident: a finite but wildly out-of-range ``messages.timestamp`` (not NaN) was promoted into
the session's ``last_active`` by ``MAX(messages.timestamp)``, and JavaScript ``Date`` cannot render
it, so the whole sessions surface crashed. The database stays untouched (diagnosable/recoverable);
every response carries a renderable value.
"""

from __future__ import annotations

import sqlite3
import time
from contextlib import closing
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

# JavaScript Date's ceiling in epoch seconds (8.64e15 ms).
_JS_DATE_MAX_SECONDS = 8.64e12


@pytest.fixture
def client(tmp_path, monkeypatch):
    from persistence_assembly import open_persistence, profile_scope
    from tests.fixtures.storage_seed import seed_messages, seed_session

    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    home = tmp_path / ".hermes"
    home.mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(home))

    started_at = time.time() - 120
    with open_persistence(profile_scope(home=home)) as store:
        seed_session(store, "bad-time", "desktop")
        seed_messages(store, "bad-time", {"role": "user", "content": "still recoverable"})
    # The storage interface refuses to write such a row, so damage the file the way the incident did.
    with closing(sqlite3.connect(home / "state.db")) as conn, conn:
        conn.execute("UPDATE sessions SET started_at = ? WHERE id = ?", (started_at, "bad-time"))
        conn.execute("UPDATE messages SET timestamp = ? WHERE session_id = ?", (1.0e100, "bad-time"))

    from hermes_cli.web_routers.sessions import list_router, manage_router

    app = FastAPI()
    app.include_router(list_router)
    app.include_router(manage_router)
    with TestClient(app) as test_client:
        yield test_client, started_at


def test_session_and_transcript_routes_contain_corrupt_timestamp(client):
    test_client, started_at = client

    response = test_client.get("/api/sessions", params={"min_messages": 1})
    assert response.status_code == 200
    row = next(item for item in response.json()["sessions"] if item["id"] == "bad-time")
    assert started_at - 1 <= row["last_active"] <= time.time() + 1

    response = test_client.get("/api/sessions/bad-time")
    assert response.status_code == 200
    detail = response.json()
    for field in ("started_at", "last_active"):
        if detail.get(field) is not None:
            assert detail[field] < _JS_DATE_MAX_SECONDS

    response = test_client.get("/api/sessions/bad-time/messages")
    assert response.status_code == 200
    message = response.json()["messages"][0]
    assert message["content"] == "still recoverable"
    assert message.get("timestamp") is None or message["timestamp"] < _JS_DATE_MAX_SECONDS
