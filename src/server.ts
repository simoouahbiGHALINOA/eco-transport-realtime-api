import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const MAX_BODY_BYTES = 64 * 1024;
const MAX_COLLECTION_SIZE = 500;
const MAX_TELEMETRY_SIZE = 1_000;
const MAX_SSE_CLIENTS = 50;
const MAX_PAGE_SIZE = 100;

type VehicleStatus = "in_service" | "out_of_service" | "maintenance";
export interface FleetVehicle {
  id: string;
  name: string;
  type: string;
  status: VehicleStatus;
  capacity?: number;
}
export interface Route {
  id: string;
  name: string;
  stopIds: string[];
}
export interface Stop {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
}
export interface TelemetryEvent {
  cursor: number;
  id: string;
  vehicleId: string;
  recordedAt: string;
  latitude: number;
  longitude: number;
  speedKph: number;
  occupancy?: number;
  routeId?: string;
  stopId?: string;
}

class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 200) {
    throw new ApiError(400, `${name} must be a non-empty string of at most 200 characters`);
  }
  return value.trim();
}

function finiteNumber(value: unknown, name: string, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum) {
    throw new ApiError(400, `${name} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_BODY_BYTES) throw new ApiError(413, "request body exceeds 64 KiB");
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new ApiError(400, "request body must be valid JSON");
  }
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

class TransportStore {
  private readonly vehicles = new Map<string, FleetVehicle>();
  private readonly routes = new Map<string, Route>();
  private readonly stops = new Map<string, Stop>();
  private telemetry: TelemetryEvent[] = [];
  private nextCursor = 1;
  private readonly listeners = new Set<(event: TelemetryEvent) => void>();

  listVehicles(): FleetVehicle[] { return [...this.vehicles.values()]; }
  listRoutes(): Route[] { return [...this.routes.values()]; }
  listStops(): Stop[] { return [...this.stops.values()]; }

  addVehicle(vehicle: FleetVehicle): FleetVehicle {
    this.add(this.vehicles, vehicle);
    return vehicle;
  }

  addRoute(route: Route): Route {
    for (const stopId of route.stopIds) {
      if (!this.stops.has(stopId)) throw new ApiError(400, `unknown stopId: ${stopId}`);
    }
    this.add(this.routes, route);
    return route;
  }

  addStop(stop: Stop): Stop {
    this.add(this.stops, stop);
    return stop;
  }

  private add<T extends { id: string }>(collection: Map<string, T>, item: T): void {
    if (collection.has(item.id)) throw new ApiError(409, `id already exists: ${item.id}`);
    if (collection.size >= MAX_COLLECTION_SIZE) throw new ApiError(429, "collection capacity reached");
    collection.set(item.id, item);
  }

  addTelemetry(input: Omit<TelemetryEvent, "cursor" | "id">): TelemetryEvent {
    if (!this.vehicles.has(input.vehicleId)) throw new ApiError(400, `unknown vehicleId: ${input.vehicleId}`);
    if (input.routeId && !this.routes.has(input.routeId)) throw new ApiError(400, `unknown routeId: ${input.routeId}`);
    if (input.stopId && !this.stops.has(input.stopId)) throw new ApiError(400, `unknown stopId: ${input.stopId}`);
    const event: TelemetryEvent = { ...input, cursor: this.nextCursor, id: `telemetry-${this.nextCursor}` };
    this.nextCursor += 1;
    this.telemetry.push(event);
    if (this.telemetry.length > MAX_TELEMETRY_SIZE) this.telemetry.shift();
    for (const listener of this.listeners) listener(event);
    return event;
  }

  readTelemetry(after: number, limit: number): { events: TelemetryEvent[]; nextCursor: number; hasMore: boolean } {
    const available = this.telemetry.filter((event) => event.cursor > after);
    const events = available.slice(0, limit);
    return {
      events,
      nextCursor: events.at(-1)?.cursor ?? after,
      hasMore: available.length > events.length,
    };
  }

  subscribe(listener: (event: TelemetryEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

function parseVehicle(body: unknown): FleetVehicle {
  if (!isObject(body)) throw new ApiError(400, "request must be a JSON object");
  const status = body.status;
  if (status !== "in_service" && status !== "out_of_service" && status !== "maintenance") {
    throw new ApiError(400, "status must be in_service, out_of_service, or maintenance");
  }
  const vehicle: FleetVehicle = {
    id: requiredString(body.id, "id"),
    name: requiredString(body.name ?? body.id, "name"),
    type: requiredString(body.type ?? "bus", "type"),
    status,
  };
  if (body.capacity !== undefined) vehicle.capacity = finiteNumber(body.capacity, "capacity", 0, 100_000);
  return vehicle;
}

function parseRoute(body: unknown): Route {
  if (!isObject(body) || !Array.isArray(body.stopIds) || body.stopIds.length > 500) {
    throw new ApiError(400, "route requires a stopIds array with at most 500 entries");
  }
  return {
    id: requiredString(body.id, "id"),
    name: requiredString(body.name, "name"),
    stopIds: body.stopIds.map((value) => requiredString(value, "stopIds[]")),
  };
}

function parseStop(body: unknown): Stop {
  if (!isObject(body)) throw new ApiError(400, "request must be a JSON object");
  return {
    id: requiredString(body.id, "id"),
    name: requiredString(body.name, "name"),
    latitude: finiteNumber(body.latitude, "latitude", -90, 90),
    longitude: finiteNumber(body.longitude, "longitude", -180, 180),
  };
}

function parseTelemetry(body: unknown): Omit<TelemetryEvent, "cursor" | "id"> {
  if (!isObject(body)) throw new ApiError(400, "request must be a JSON object");
  const input: Omit<TelemetryEvent, "cursor" | "id"> = {
    vehicleId: requiredString(body.vehicleId, "vehicleId"),
    recordedAt: body.recordedAt === undefined ? new Date().toISOString() : requiredString(body.recordedAt, "recordedAt"),
    latitude: finiteNumber(body.latitude, "latitude", -90, 90),
    longitude: finiteNumber(body.longitude, "longitude", -180, 180),
    speedKph: finiteNumber(body.speedKph, "speedKph", 0, 500),
  };
  if (Number.isNaN(Date.parse(input.recordedAt))) throw new ApiError(400, "recordedAt must be an ISO-compatible date");
  if (body.occupancy !== undefined) input.occupancy = finiteNumber(body.occupancy, "occupancy", 0, 100_000);
  if (body.routeId !== undefined) input.routeId = requiredString(body.routeId, "routeId");
  if (body.stopId !== undefined) input.stopId = requiredString(body.stopId, "stopId");
  return input;
}

function parseCursor(value: string | null, fallback: number): number {
  if (value === null) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new ApiError(400, "after must be a non-negative integer cursor");
  return Number(value);
}

export function createTransportServer() {
  const store = new TransportStore();
  let activeStreams = 0;
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
      if (request.method === "GET" && url.pathname === "/health") {
        return sendJson(response, 200, { status: "ok", service: "eco-transport-realtime-api" });
      }
      if (request.method === "GET" && url.pathname === "/") {
        return sendJson(response, 200, { service: "eco-transport-realtime-api", endpoints: ["/api/fleet", "/api/routes", "/api/stops", "/api/telemetry", "/api/telemetry/stream"] });
      }
      const collections = new Map<string, "vehicles" | "routes" | "stops">([
        ["/api/fleet", "vehicles"], ["/vehicles", "vehicles"], ["/api/routes", "routes"], ["/api/stops", "stops"],
      ]);
      const collection = collections.get(url.pathname);
      if (collection && request.method === "GET") {
        const records = collection === "vehicles" ? store.listVehicles() : collection === "routes" ? store.listRoutes() : store.listStops();
        return sendJson(response, 200, { records, limit: MAX_COLLECTION_SIZE });
      }
      if (collection && request.method === "POST") {
        const input = await readJson(request);
        const record = collection === "vehicles" ? store.addVehicle(parseVehicle(input))
          : collection === "routes" ? store.addRoute(parseRoute(input))
            : store.addStop(parseStop(input));
        return sendJson(response, 201, record);
      }
      if (url.pathname === "/api/telemetry" && request.method === "GET") {
        const after = parseCursor(url.searchParams.get("after"), 0);
        const rawLimit = url.searchParams.get("limit");
        const limit = rawLimit === null ? 50 : Number(rawLimit);
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) throw new ApiError(400, `limit must be an integer from 1 to ${MAX_PAGE_SIZE}`);
        return sendJson(response, 200, store.readTelemetry(after, limit));
      }
      if (url.pathname === "/api/telemetry" && request.method === "POST") {
        const event = store.addTelemetry(parseTelemetry(await readJson(request)));
        return sendJson(response, 201, event);
      }
      if (url.pathname === "/api/telemetry/stream" && request.method === "GET") {
        if (activeStreams >= MAX_SSE_CLIENTS) throw new ApiError(429, "SSE client limit reached");
        const after = parseCursor(url.searchParams.get("after"), 0);
        activeStreams += 1;
        let lastCursor = after;
        response.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        response.write("retry: 3000\n\n");
        const writeEvent = (event: TelemetryEvent) => {
          if (event.cursor <= lastCursor || response.destroyed) return;
          lastCursor = event.cursor;
          const accepted = response.write(`id: ${event.cursor}\nevent: telemetry\ndata: ${JSON.stringify(event)}\n\n`);
          if (!accepted) response.destroy();
        };
        const unsubscribe = store.subscribe(writeEvent);
        for (const event of store.readTelemetry(after, MAX_TELEMETRY_SIZE).events) writeEvent(event);
        const heartbeat = setInterval(() => { if (!response.destroyed) response.write(": keepalive\n\n"); }, 15_000);
        response.on("close", () => {
          clearInterval(heartbeat);
          unsubscribe();
          activeStreams -= 1;
          if (!response.writableEnded) response.end();
        });
        return;
      }
      sendJson(response, 404, { error: "not found" });
    } catch (error) {
      if (response.headersSent) {
        response.destroy(error instanceof Error ? error : undefined);
        return;
      }
      const status = error instanceof ApiError ? error.status : 500;
      sendJson(response, status, { error: error instanceof Error ? error.message : "internal server error" });
    }
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT ?? 4173);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("PORT must be an integer from 0 to 65535");
  const server = createTransportServer();
  server.listen(port, "127.0.0.1", () => {
    const address = server.address();
    const actualPort = typeof address === "object" && address ? address.port : port;
    console.log(`eco-transport-realtime-api listening on http://127.0.0.1:${actualPort}`);
  });
}
