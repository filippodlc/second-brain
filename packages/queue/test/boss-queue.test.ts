import { randomUUID } from "node:crypto";
import { PgBoss } from "pg-boss";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createBossQueue, QUEUES, type JobQueue } from "../src/index.ts";

let boss: PgBoss;
let queue: JobQueue;

beforeAll(async () => {
  boss = new PgBoss(inject("ownerUrl"));
  boss.on("error", () => {});
  await boss.start();
  queue = await createBossQueue(boss, { debounceSeconds: 60 });
});
afterAll(() => boss.stop({ graceful: false }));

describe("code pg-boss", () => {
  it("una sola rigenerazione in attesa per cartella, ritardata dal debounce", async () => {
    const job = { orgId: randomUUID(), spaceId: randomUUID(), folderId: null };
    for (let i = 0; i < 5; i++) await queue.summarizeFolder(job);
    await queue.summarizeFolder({ ...job, folderId: randomUUID() });
    const jobs = await boss.findJobs(QUEUES.summarizeFolder, { data: { orgId: job.orgId } });
    expect(jobs).toHaveLength(2);
    const root = jobs.find((j) => (j.data as { folderId: string | null }).folderId === null)!;
    expect(new Date(root.startAfter).getTime()).toBeGreaterThan(Date.now() + 50_000);
  });

  it("un solo job di indicizzazione in attesa per documento", async () => {
    const job = { orgId: randomUUID(), documentId: randomUUID() };
    await queue.indexDocument(job);
    await queue.indexDocument(job);
    const jobs = await boss.findJobs(QUEUES.indexDocument, { key: job.documentId });
    expect(jobs).toHaveLength(1);
  });

  it("una sola verifica in attesa per concept", async () => {
    const job = { orgId: randomUUID(), conceptId: randomUUID() };
    await queue.verifyConcept(job);
    await queue.verifyConcept(job);
    const jobs = await boss.findJobs(QUEUES.verifyConcept, { key: job.conceptId });
    expect(jobs).toHaveLength(1);
  });
});
