import type { IncomingMessage, ServerResponse } from "node:http";
import app from "./app";

// Vercel serverless entry: export the Express app as a request handler without
// starting the long-running server or background timers from index.ts.
export default function handler(req: IncomingMessage, res: ServerResponse): void {
  (app as unknown as (request: IncomingMessage, response: ServerResponse) => void)(req, res);
}
