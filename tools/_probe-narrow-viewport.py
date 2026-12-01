#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""格式化前后面板尺寸回归：桌面 + 窄视口"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path.home() / ".workbuddy" / "skills" / "browser-automation-cdp" / "scripts"))
from cdp import CDPClient  # noqa: E402

PROBE = Path(__file__).resolve().parent / "_probe-panel-size.js"

def run(width, height):
    client = CDPClient(port=9222)
    page = client.pick_page(url_contains="app.html")
    conn = client.connect_page(page["id"])
    conn.send("Emulation.setDeviceMetricsOverride",
              {"width": width, "height": height, "deviceScaleFactor": 1, "mobile": False})
    res = conn.send("Runtime.evaluate", {
        "expression": PROBE.read_text(encoding="utf-8").strip(),
        "returnByValue": True, "awaitPromise": True, "userGesture": True,
    }, timeout=60)
    rows = res.get("result", {}).get("value")
    print(f"=== viewport {width}x{height} ===")
    for row in json.loads(rows):
        d = json.loads(row)
        print(f"  {d['tag']:>8}: ws {d['ws']['w']}x{d['ws']['h']}  out {d['out']['h']}  "
              f"editorH={d['editorH']}  resultTbBtns={d['resultToolbarBtns']}  docH={d['docH']}  isInput={d['isInput']}")
    conn.send("Emulation.clearDeviceMetricsOverride", {})
    conn.close()

run(1280, 800)
run(860, 700)
