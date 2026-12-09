import test from "node:test";
import assert from "node:assert/strict";
import { createTransportServer } from "../dist/server.js";

async function withServer(run) {
  const server = createTransportServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try { await run(`http://127.0.0.1:${address.port}`); }
  finally { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

const post = (url, body) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("fleet, stop, and route resources validate and enforce references", async () => {
  await withServer(async (base) => {
    const fleet = await post(`${base}/api/fleet`, { id: "bus-1", name: "Bus 1", status: "in_service", capacity: 42 });
    assert.equal(fleet.status, 201);
    const missingStop = await post(`${base}/api/routes`, { id: "r1", name: "Route 1", stopIds: ["missing"] });
    assert.equal(missingStop.status, 400);
    assert.equal((await post(`${base}/api/stops`, { id: "s1", name: "Central", latitude: 40.1, longitude: -73.2 })).status, 201);
    assert.equal((await post(`${base}/api/routes`, { id: "r1", name: "Route 1", stopIds: ["s1"] })).status, 201);
    assert.equal((await (await fetch(`${base}/api/fleet`)).json()).records.length, 1);
  });
});

test("telemetry validates coordinates and provides bounded cursor pages", async () => {
  await withServer(async (base) => {
    await post(`${base}/api/fleet`, { id: "bus-1", status: "in_service" });
    const first = await post(`${base}/api/telemetry`, { vehicleId: "bus-1", latitude: 45, longitude: 10, speedKph: 35 });
    const second = await post(`${base}/api/telemetry`, { vehicleId: "bus-1", latitude: 46, longitude: 11, speedKph: 40 });
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    const firstPage = await (await fetch(`${base}/api/telemetry?limit=1`)).json();
    assert.equal(firstPage.events.length, 1);
    assert.equal(firstPage.hasMore, true);
    const nextPage = await (await fetch(`${base}/api/telemetry?after=${firstPage.nextCursor}`)).json();
    assert.equal(nextPage.events.length, 1);
    assert.equal(nextPage.events[0].speedKph, 40);
    assert.equal((await post(`${base}/api/telemetry`, { vehicleId: "bus-1", latitude: 91, longitude: 0, speedKph: 1 })).status, 400);
    assert.equal((await fetch(`${base}/api/telemetry?limit=101`)).status, 400);
  });
});

test("SSE stream delivers live telemetry with a resumable event id", async () => {
  await withServer(async (base) => {
    await post(`${base}/api/fleet`, { id: "bus-1", status: "in_service" });
    const controller = new AbortController();
    const response = await fetch(`${base}/api/telemetry/stream?after=0`, { signal: controller.signal });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = response.body?.getReader();
    assert.ok(reader);
    await post(`${base}/api/telemetry`, { vehicleId: "bus-1", latitude: 10, longitude: 20, speedKph: 12 });
    let stream = "";
    const decoder = new TextDecoder();
    for (let attempt = 0; attempt < 5 && !stream.includes("event: telemetry"); attempt += 1) {
      const chunk = await reader.read();
      if (chunk.done) break;
      stream += decoder.decode(chunk.value);
    }
    assert.match(stream, /id: 1\nevent: telemetry/);
    assert.match(stream, /"vehicleId":"bus-1"/);
    controller.abort();
  });
});
