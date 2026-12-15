# Second Brain

Knowledge base aziendale condivisa, con OKF (Open Knowledge Format) come formato della conoscenza
e PostgreSQL come fonte di verità per utenti, permessi, stato e ricerca.

Questo repository contiene la **fase 1** dell'architettura: monorepo, schema del database,
multi-tenancy con row-level security, concept OKF versionati e permessi.

## Struttura

| Percorso | Contenuto |
| --- | --- |
| `apps/web` | Interfaccia Next.js (per ora solo la pagina iniziale) |
| `apps/api` | API Hono: health, documenti e concept filtrati per permessi |
| `apps/worker` | Worker pg-boss: job `permissions.refresh` che ricalcola i permessi effettivi |
| `packages/shared` | Schemi Zod condivisi: frontmatter OKF, livelli di permesso, stati di verifica |
| `packages/permissions` | Valutazione delle ACL, senza dipendenze dal database |
| `packages/db` | Schema Drizzle, migrazioni, row-level security e funzioni di accesso ai dati |

## Avvio in locale

Requisiti: Node 22.12+, pnpm 10, Docker (oppure PostgreSQL 16 con pgvector).

```bash
pnpm install
docker compose up -d
cp .env.example .env
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/second_brain
pnpm db:migrate
# ruolo di login per API e worker, soggetto alla row-level security
psql "$DATABASE_URL" -c "CREATE ROLE sb_app_login LOGIN PASSWORD 'cambiami' IN ROLE sb_app"
```

Poi `pnpm dev:api`, `pnpm dev:worker`, `pnpm dev:web`.

## Test

```bash
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm test
```

I test del database creano un database `second_brain_test`, applicano le migrazioni e si collegano
con un ruolo senza privilegi, così verificano davvero la row-level security.

## Modello dei dati

- **Tenant**: ogni tabella porta `org_id`. Le policy di PostgreSQL (`FORCE ROW LEVEL SECURITY`) mostrano
  solo le righe dell'organizzazione impostata in `app.org_id`; senza, non si vede nulla.
  Tutto il codice passa da `withOrg(db, orgId, fn)`. Le chiavi esterne includono `org_id`,
  così una riga non può puntare a dati di un'altra organizzazione.
- **Utenti e gruppi**: `app_user` (ruolo owner, admin, member), `user_group`, `group_member`.
- **Contenuti**: `space` → `folder` (albero) → `document` → `chunk` (testo, full-text in italiano,
  embedding pgvector con indice HNSW).
- **Concept OKF**: `concept` con versione corrente, `concept_version` con frontmatter e corpo,
  `concept_source` con una riga per ogni `sources[].id` (documento o nota firmata), hash del documento
  letto e stato di verifica; `concept_link` per i link markdown.
- **Permessi**: `acl_entry` (utente o gruppo; space, cartella o documento; read, write, admin; allow o deny),
  `effective_read` materializzata, `audit_log` (il ruolo applicativo può solo inserire e leggere).

## Regole dei permessi

1. Owner e admin dell'organizzazione hanno accesso completo.
2. Si parte dalla risorsa più specifica (documento, poi cartelle fino alla radice, poi space):
   la prima voce che decide vince.
3. A parità di livello la negazione vince.
4. Un allow di livello L concede L e i livelli inferiori; un deny di livello L nega L e i superiori.
5. Se nessuna voce decide, uno space con visibilità `organization` concede read a tutti i membri.
6. Un concept è visibile solo se l'utente può leggere tutte le sue fonti documento
   (e deve averne almeno una).

`effective_read` va ricalcolata dopo ogni modifica di ACL, gruppi, utenti, cartelle o documenti,
con `refreshEffectiveRead` o con il job `permissions.refresh`.

## Concept versionati

`createConcept` e `updateConcept` validano il frontmatter OKF e la coerenza tra `sources[].id` e le fonti.
`updateConcept` usa il controllo ottimistico di versione e non permette a una rigenerazione automatica di
sovrascrivere un concept corretto a mano (`human_edited`), salvo `overrideHumanEdit`.

## Fuori dalla fase 1, per ora

- Login SSO OIDC e sincronizzazione SCIM: l'API ha solo un'autenticazione di sviluppo via header
  (`AUTH_MODE=dev-headers`), da non usare in produzione.
- Upload su object storage ed export del bundle OKF.
- Indicizzazione, ricerca ibrida, fact checking (fasi 2 e 3).
