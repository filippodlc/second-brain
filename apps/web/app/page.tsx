import { PERMISSION_LEVELS } from "@sb/shared";

export default function Home() {
  return (
    <main>
      <h1>Second Brain</h1>
      <p>
        Fase 1: database, tenant, space, documenti, concept OKF versionati e permessi. Interfaccia, ricerca e
        revisione arrivano nelle fasi successive.
      </p>
      <p>Livelli di permesso: {PERMISSION_LEVELS.join(", ")}.</p>
    </main>
  );
}
