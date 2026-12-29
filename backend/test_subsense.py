"""Playwright end-to-end test against a running SubSense (http://127.0.0.1:8088)."""
import asyncio, os, sys, tempfile
from playwright.async_api import async_playwright

# Needs a running SubSense with at least one node. Override with env vars:
#   SUBSENSE_URL        base URL (default http://127.0.0.1:8088)
#   SUBSENSE_TEST_NODE  a node's display name to assert on (optional)
BASE = os.environ.get("SUBSENSE_URL", "http://127.0.0.1:8088")
NODE = os.environ.get("SUBSENSE_TEST_NODE", "")   # "" => node-name checks are skipped
SHOTS = tempfile.mkdtemp(prefix="subsense-shots-")
results = []
def check(name, ok, extra=""):
    results.append((ok, name)); print(("PASS" if ok else "FAIL"), name, extra)

async def main():
    async with async_playwright() as pw:
        b = await pw.chromium.launch()
        page = await b.new_page(viewport={"width":1180,"height":820}, device_scale_factor=2)
        await page.goto(BASE)
        # app renders after fetch + ws
        await page.wait_for_selector(".strip", timeout=15000)
        await page.wait_for_timeout(1500)

        # 1. Console: status strip + node telemetry cards + recent feed
        h1 = await page.inner_text(".h1")
        check("console: listening (companion connected)", "Listening" in h1, repr(h1[:60]))
        strip = await page.inner_text(".strip")
        check("console: status strip covers companion + HA + nodes",
              "Companion radio" in strip and "Home Assistant" in strip and "Nodes" in strip)
        console_html = await page.inner_text(".main")
        check("console: node telemetry card present", NODE in console_html)
        check("console: no 'Add node' button here", "Add node" not in console_html)
        check("console: companion radio reads 'last packet (any node)'", "last packet (any node)" in strip)
        await page.screenshot(path=f"{SHOTS}/pw_console.png")

        # 2. Nodes is a compact glance list, distinct from Console
        await page.click('.nav a[data-v="sensors"]')
        await page.wait_for_timeout(600)
        sensors_html = await page.inner_text(".main")
        check("nodes: distinct from console (no Recent activity)", "Recent activity" not in sensors_html)
        check("nodes: compact list has Add node + a node row + Request",
              "Add node" in sensors_html and NODE in sensors_html and "Request" in sensors_html)
        await page.screenshot(path=f"{SHOTS}/pw_nodes.png")

        # 2b. Opening a node shows the detail page: readout, trends, events
        try:
            await page.click('.nrow', timeout=5000)
            await page.wait_for_selector('.trends, .sechead', timeout=8000)
            await page.wait_for_timeout(700)
            detail = await page.inner_text(".main")
            check("node detail: subscription + trends + events",
                  "subscribed" in detail and "Trends" in detail and "Events" in detail and "Edit watches" in detail)
            await page.screenshot(path=f"{SHOTS}/pw_nodedetail.png")
        except Exception as e:
            check("node detail: subscription + trends + events", False, "no node row: " + str(e)[:40])
        await page.click('.nav a[data-v="sensors"]')
        await page.wait_for_timeout(400)

        # 3. Connections view has the forms
        await page.click('.nav a[data-v="connections"]')
        await page.wait_for_timeout(500)
        conn = await page.inner_text(".main")
        check("connections: companion + mqtt + test",
              "Companion" in conn and "MQTT broker" in conn and "Test connection" in conn)
        await page.screenshot(path=f"{SHOTS}/pw_connections.png")

        # 4. Live view has the event log
        await page.click('.nav a[data-v="live"]')
        await page.wait_for_timeout(500)
        live = await page.inner_text(".main")
        check("live: event log present", "received" in live and "sent by SubSense" in live)
        await page.screenshot(path=f"{SHOTS}/pw_live.png")

        # 5. Add-sensor modal with the 14-byte budget. Opened BEFORE the poll:
        # openAdd() reads /contacts, which needs the companion's single mesh lock,
        # so a still-running poll (step 6) would starve the modal's render.
        await page.click('.nav a[data-v="sensors"]')
        await page.wait_for_timeout(500)
        await page.click("text=Add node")
        await page.wait_for_selector(".modal", timeout=15000)
        modal = await page.inner_text(".modal")
        check("add modal: budget meter (x / 14 bytes)", "/ 14 bytes" in modal)
        check("add modal: role + watch + add&subscribe",
              "Admin" in modal and "Read-only" in modal and "Add & subscribe" in modal)
        check("add modal: location watch shows noise-floor hint (Below ~25 m)",
              "Below ~25 m" in modal and await page.locator(".modal .thr").count() >= 1)
        await page.screenshot(path=f"{SHOTS}/pw_add.png")
        await page.keyboard.press("Escape")
        await page.wait_for_timeout(300)

        # 6. The Request button actually calls the poll API (last — it holds the mesh lock)
        try:
            async with page.expect_request(lambda r: "/poll" in r.url and r.method == "POST", timeout=8000):
                await page.click('.nrow button:has-text("Request")')
            check("node: Request fires a poll request", True)
        except Exception as e:
            check("node: Request fires a poll request", False, str(e)[:60])

        await b.close()

    npass = sum(1 for ok,_ in results if ok)
    print(f"\n==== {npass}/{len(results)} checks passed ====")
    sys.exit(0 if npass == len(results) else 1)

asyncio.run(main())
