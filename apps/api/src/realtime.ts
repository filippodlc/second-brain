import pg from "pg";

type Listener = () => void;

/**
 * Aggiornamenti in tempo reale: una connessione per processo resta in LISTEN sul canale sb_notification
 * (il trigger su notification manda solo organizzazione e utente) e sveglia gli stream SSE di quell'utente,
 * che rileggono le notifiche passando da withOrg e quindi dalla row-level security.
 * Se la connessione cade si riconnette; nel frattempo gli stream ripiegano sul polling.
 */
export class NotificationHub {
  #listeners = new Map<string, Set<Listener>>();
  #client: pg.Client | null = null;
  #closed = false;
  #retry: NodeJS.Timeout | null = null;

  constructor(private readonly connectionString: string) {}

  get connected(): boolean {
    return this.#client !== null;
  }

  async start(): Promise<void> {
    if (this.#closed) return;
    const client = new pg.Client({ connectionString: this.connectionString });
    client.on("notification", (msg) => {
      if (msg.channel !== "sb_notification" || !msg.payload) return;
      try {
        const { orgId, userId } = JSON.parse(msg.payload) as { orgId: string; userId: string };
        this.wake(orgId, userId);
      } catch {
        // messaggio non valido: si ignora
      }
    });
    const reconnect = () => {
      this.#client = null;
      if (this.#closed || this.#retry) return;
      this.#retry = setTimeout(() => {
        this.#retry = null;
        this.start().catch(() => reconnect());
      }, 5_000);
      this.#retry.unref();
    };
    client.on("error", reconnect);
    client.on("end", reconnect);
    await client.connect();
    await client.query("LISTEN sb_notification");
    this.#client = client;
  }

  subscribe(orgId: string, userId: string, fn: Listener): () => void {
    const key = `${orgId}:${userId}`;
    if (!this.#listeners.has(key)) this.#listeners.set(key, new Set());
    this.#listeners.get(key)!.add(fn);
    return () => {
      const set = this.#listeners.get(key);
      set?.delete(fn);
      if (set && !set.size) this.#listeners.delete(key);
    };
  }

  wake(orgId: string, userId: string): void {
    for (const fn of this.#listeners.get(`${orgId}:${userId}`) ?? []) fn();
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#retry) clearTimeout(this.#retry);
    const c = this.#client;
    this.#client = null;
    await c?.end().catch(() => undefined);
  }
}
