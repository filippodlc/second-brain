import { serve } from "@hono/node-server";
import { createDb } from "@sb/db";
import { createApp, devHeaderAuth, type Authenticate } from "./app.ts";

const url = process.env.APP_DATABASE_URL;
if (!url) throw new Error("APP_DATABASE_URL non impostata");

const authMode = process.env.AUTH_MODE ?? "none";
const authenticate: Authenticate = authMode === "dev-headers" ? devHeaderAuth : async () => null;
if (authMode === "dev-headers") console.warn("AUTH_MODE=dev-headers: autenticazione di sviluppo, non usarla in produzione");

const { db } = createDb(url);
const port = Number(process.env.API_PORT ?? 3001);
serve({ fetch: createApp({ db, authenticate }).fetch, port });
console.log(`API in ascolto su :${port}`);
