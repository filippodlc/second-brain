# Second Brain

Knowledge base aziendale condivisa, con OKF (Open Knowledge Format) come formato della conoscenza
e PostgreSQL come fonte di verità per utenti, permessi, stato e ricerca.

Questo repository contiene la **fase 1** dell'architettura (monorepo, schema del database,
multi-tenancy con row-level security, concept OKF versionati e permessi) e la **fase 2, indicizzazione**:
caricamento e aggiornamento dei documenti, estrazione del testo, chunking, riassunti gerarchici in parallelo,
concept OKF generati e interfaccia unica verso i modelli.

## Struttura

| Percorso | Contenuto |
| --- | --- |
| `apps/web` | Interfaccia Next.js (per ora solo la pagina iniziale) |
| `apps/api` | API Hono: health, caricamento documenti, documenti, concept e index.md filtrati per permessi |
| `apps/worker` | Worker pg-boss: `permissions.refresh`, `document.index`, `folder.summarize` |
| `packages/shared` | Schemi Zod condivisi: frontmatter OKF, livelli di permesso, stati di verifica |
| `packages/permissions` | Valutazione delle ACL, senza dipendenze dal database |
| `packages/db` | Schema Drizzle, migrazioni, row-level security e funzioni di accesso ai dati |
| `packages/models` | Interfaccia unica verso i modelli: rotte per compito, riserva, limiti per tenant, costi |
| `packages/indexing` | Estrazione del testo, chunking, prompt, map-reduce dei riassunti, concept OKF e index.md |
| `packages/storage` | Archivio dei file originali (cartella locale; GCS e S3 da aggiungere) |
| `packages/queue` | Nomi e payload dei job, code pg-boss con deduplica e debounce |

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

Poi `pnpm dev:api`, `pnpm dev:worker`, `pnpm dev:web`. Con `MODELS_FAKE=1` (default di `.env.example`)
l'indicizzazione gira con un fornitore finto e deterministico, senza chiavi.

Per i modelli reali servono `ANTHROPIC_API_KEY` e un servizio di embedding compatibile OpenAI
(`EMBEDDING_MODEL`, `EMBEDDING_DIMENSIONS`, `EMBEDDING_BASE_URL`, `EMBEDDING_API_KEY`). Con
`EMBEDDING_DIMENSIONS` impostata, `pnpm db:migrate` crea anche l'indice HNSW per quelle dimensioni.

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

## Indicizzazione (fase 2)

```
POST /v1/documents (multipart: file, spaceId, folderId)
  → storage (chiave per hash) → document queued → job document.index
document.index: estrazione → chunking → embedding + riassunti dei chunk in parallelo (map)
  → riduzione a gruppi se il documento è lungo → riassunto del documento e concept OKF (reduce)
  → salvataggio in una transazione → job folder.summarize (debounce)
folder.summarize: un index.md per pubblico → cartella superiore, fino alla radice dello space
```

- **Inserimento e aggiornamento**: un file con lo stesso nome nella stessa cartella è una nuova versione
  (`revision` +1). Se l'hash non cambia non succede nulla; se l'hash e la versione della pipeline coincidono
  con l'ultima indicizzazione riuscita, il job termina subito. Serve il permesso write sulla cartella.
- **Estrazione** dietro l'interfaccia `TextExtractor`: PDF con testo (pagina nel locator), Word .docx, HTML,
  Markdown, testo. I PDF scansionati richiedono OCR, non incluso.
- **Chunking strutturale** per sezioni (titoli), con percorso dei titoli e locator (pagina, offset nel testo estratto).
- **Incrementale**: ogni chunk ha l'hash del contenuto; riassunti ed embedding dei chunk invariati si riusano.
  La chiave del riassunto include versione del prompt e modello, quindi cambiarli rigenera in modo controllato.
- **Concept OKF**: frontmatter con `type` dal vocabolario (`INDEXING_CONCEPT_TYPES`), `sources` con
  `x-sb-locator` per ogni passaggio citato, `generated`, `status: draft`. Le note `[^id]` che non puntano a un
  chunk del documento vengono scartate, e un concept senza citazioni valide non viene creato.
  Un concept corretto a mano, o che cita anche altri documenti, non viene sovrascritto: si crea una riga in
  `concept_proposal`. I concept che il documento non produce più passano a `deprecated`.
- **index.md** (`summary_node`): uno per ogni pubblico distinto della cartella (l'insieme esatto di utenti che
  leggono i documenti), visibile solo a chi legge tutti i documenti coperti. Un documento riservato ottiene
  quindi un riassunto separato. `GET /v1/spaces/:spaceId/index?folderId=`.
- **Parallelismo**: documenti in parallelo su più worker (`WORKER_DOCUMENT_CONCURRENCY` per processo), chiamate ai
  modelli in parallelo dentro un job (`INDEXING_CONCURRENCY`), limite per organizzazione nel gateway
  (`MODEL_MAX_CONCURRENT_PER_ORG`). Code pg-boss con politica `stately`: al massimo un job in attesa per documento
  e per cartella, e gli index.md partono dopo `INDEX_DEBOUNCE_SECONDS`.

## Modelli

Il codice chiede un compito (`chunk_summary`, `section_summary`, `concept_extraction`, `folder_index`,
`chat_answer`, `citation_judge`, `embedding`); la rotta decide fornitore, modello, parametri e modello di riserva.
Default: Claude Haiku 5.5 per i riassunti dei chunk, Claude Sonnet 5.5 (riserva Opus 5.5) per concept e index.md.
Le rotte si cambiano con `MODEL_ROUTES` o per organizzazione nella tabella `model_route`. Adattatori: Anthropic,
compatibile OpenAI (OpenAI, Grok, DeepSeek, OpenRouter, Voyage, vLLM...) e finto. Ogni chiamata, riuscita o no,
finisce in `model_call` con token e costo stimato.

**Embedding**: le dimensioni non sono fissate nello schema. La colonna `chunk.embedding` è un `vector` senza
dimensioni, `EMBEDDING_DIMENSIONS` dice quali produce il modello scelto (il gateway rifiuta vettori diversi) e
l'indice HNSW è parziale per quelle dimensioni (`ensureEmbeddingIndex`). Per la ricerca usare
`embeddingDistance(dims, vettore)` con `embeddingFilter(dims)`, così PostgreSQL usa l'indice.

## Fuori dalle fasi 1 e 2, per ora

- Login SSO OIDC e sincronizzazione SCIM: l'API ha solo un'autenticazione di sviluppo via header
  (`AUTH_MODE=dev-headers`), da non usare in produzione.
- Adattatori GCS e S3 per lo storage, export del bundle OKF (le funzioni di rendering di concept e index.md ci sono).
- Ricerca ibrida e set di test su recupero e risposte (resto della fase 2), fact checking (fase 3).
- Adattatori Gemini e Bedrock, Batch API per l'indicizzazione iniziale.
- Rigenerazione degli index.md quando cambiano le ACL (oggi restano corretti per visibilità, ma si aggiornano
  solo alla prossima indicizzazione nella cartella), spostamento ed eliminazione di documenti.
