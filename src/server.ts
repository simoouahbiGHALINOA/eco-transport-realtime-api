import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const port = Number(process.env.PORT ?? 4173);
const dataDirectory = path.resolve(process.env.ECO_DATA_DIR ?? ".data");
const dataFile = path.join(dataDirectory, "transport-realtime-api.json");
type RecordItem = { id: string; status: string; createdAt: string; [key: string]: unknown };

async function load(): Promise<RecordItem[]> {
  await mkdir(dataDirectory, { recursive: true });
  try {
    return JSON.parse(await readFile(dataFile, "utf8")) as RecordItem[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function save(records: RecordItem[]): Promise<void> {
  await mkdir(dataDirectory, { recursive: true });
  const temporary = dataFile + ".tmp";
  await writeFile(temporary, JSON.stringify(records, null, 2), "utf8");
  await mkdir(dataDirectory, { recursive: true });
  const { rename } = await import("node:fs/promises");
  await rename(temporary, dataFile);
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function body(request: IncomingMessage): Promise<RecordItem> {
  let text = "";
  for await (const chunk of request) text += chunk;
  const value = JSON.parse(text) as Partial<RecordItem>;
  if (typeof value.id !== "string" || !value.id.trim()) throw new Error("id is required");
  if (typeof value.status !== "string" || !value.status.trim()) throw new Error("status is required");
  return { id: value.id.trim(), status: value.status.trim(), createdAt: new Date().toISOString(), ...value };
}

const server = createServer(async (request, response) => {
  try {
    if (request.method === "GET" && request.url === "/health") return send(response, 200, { status: "ok", service: "eco-transport-realtime-api" });
    if (request.url === "/vehicles") {
      const records = await load();
      if (request.method === "GET") return send(response, 200, { records });
      if (request.method === "POST") {
        const record = await body(request);
        if (records.some((item) => item.id === record.id)) return send(response, 409, { error: "id already exists" });
        records.push(record);
        await save(records);
        return send(response, 201, record);
      }
    }
    send(response, 404, { error: "not found" });
  } catch (error) {
    send(response, 400, { error: error instanceof Error ? error.message : "invalid request" });
  }
});

server.listen(port, "127.0.0.1", () => console.log("eco-transport-realtime-api listening on http://127.0.0.1:" + port));
