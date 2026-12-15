/** Semaforo semplice: limita le operazioni concorrenti. */
export class Semaphore {
  #active = 0;
  readonly #queue: Array<() => void> = [];

  constructor(readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error(`limite di concorrenza non valido: ${limit}`);
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#active >= this.limit) {
      // il posto viene ceduto direttamente da chi termina, senza passare dal contatore
      await new Promise<void>((resolve) => this.#queue.push(resolve));
    } else {
      this.#active++;
    }
    try {
      return await fn();
    } finally {
      const next = this.#queue.shift();
      if (next) next();
      else this.#active--;
    }
  }
}

/** Esegue `fn` su ogni elemento con al massimo `concurrency` operazioni in parallelo, mantenendo l'ordine. */
export async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const sem = new Semaphore(concurrency);
  return Promise.all(items.map((item, i) => sem.run(() => fn(item, i))));
}
