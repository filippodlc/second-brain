# Second Brain

Knowledge base aziendale condivisa, con OKF (Open Knowledge Format) come formato della conoscenza
e PostgreSQL come fonte di verità per utenti, permessi, stato e ricerca.

Questo repository contiene la **fase 1** dell'architettura (monorepo, schema del database,
multi-tenancy con row-level security, concept OKF versionati e permessi), la **fase 2, indicizzazione**
(caricamento e aggiornamento dei documenti, estrazione del testo, chunking, riassunti gerarchici in parallelo,
concept OKF generati e interfaccia unica verso i modelli) e la **fase 3, ricerca e fact checking**: ricerca
ibrida filtrata per permessi, risposte con citazioni, fact checking delle citazioni con decision model, pre-filtro
con un modello decisionale e giudice LLM, coda di revisione umana, smistamento delle domande per modello e suite
di valutazione per il cambio modello.

## Struttura

| Percorso | Contenuto |
| --- | --- |
| `apps/web` | Interfaccia Next.js (per ora solo la pagina iniziale) |
| `apps/api` | API Hono: documenti, concept, index.md, ricerca, domande, esiti del fact checking e revisione, tutto filtrato per permessi |
| `apps/worker` | Worker pg-boss (`permissions.refresh`, `document.index`, `folder.summarize`, `concept.verify`) e suite di valutazione (`pnpm eval`) |
| `packages/shared` | Schemi Zod condivisi: frontmatter OKF, livelli di permesso, stati di verifica |
| `packages/permissions` | Valutazione delle ACL, senza dipendenze dal database |
| `packages/db` | Schema Drizzle, migrazioni, row-level security e funzioni di accesso ai dati |
| `packages/models` | Interfaccia unica verso i modelli: rotte per compito, riserva, limiti per tenant, costi, modelli decisionali |
| `packages/answering` | Ricerca ibrida (fusione RRF), smistamento, risposte con citazioni, fact checking, prompt del giudice di valutazione |
| `packages/indexing` | Estrazione del testo, chunking, prompt, map-reduce dei riassunti, concept OKF e index.md |
| `packages/storage` | Archivio dei file originali (cartella locale; GCS e S3 da aggiungere) |
| `packages/queue` | Nomi e payload dei job, code pg-boss con deduplica e debounce |
| `evals/` | Suite di valutazione: corpus di esempio, casi per set (`suite.json`), soglie del cambio modello (`gates.json`) |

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

## Ricerca e risposte (fase 3)

```
GET  /v1/search?q=&spaceId=&limit=&verified=1   passaggi e concept, con percorso nell'albero
POST /v1/ask { question, spaceIds? }             risposta con citazioni, smistamento, concept correlati
```

- **Permessi prima di tutto**: ogni query di ricerca (full-text e vettoriale, su chunk e concept) filtra su
  `effective_read` al suo interno, quindi un passaggio che l'utente non può aprire non arriva né al ranking né al
  modello. I concept seguono la regola di visibilità della fase 1 (l'utente legge tutte le fonti).
- **Ricerca ibrida**: full-text italiano di PostgreSQL (query in OR sui lessemi della domanda) e pgvector con gli
  indici HNSW parziali, su `chunk` e su `concept_version` (nuove colonne `tsv` ed `embedding`). Le liste si fondono
  con Reciprocal Rank Fusion; un `Reranker` si può aggiungere dopo la fusione (oggi non cambia l'ordine). Con
  pgvector 0.8 o successivo la ricerca vettoriale usa la scansione iterativa, così il filtro sui permessi non riduce
  i risultati. Se gli embedding della domanda falliscono si usa solo il full-text.
- **Risposte**: 6 passaggi al modello, marcati P1...Pn; ogni frase deve finire con le note dei passaggi che la
  sostengono. Le note che non puntano a un passaggio ricevuto si tolgono, le citazioni si rinumerano e portano
  documento, sezione, percorso e locator. Una risposta senza citazioni valide diventa "non trovato".
- **Smistamento**: un modello decisionale (compito `query_routing`) dà la probabilità che la domanda richieda una
  sintesi; sopra `ROUTING_SYNTHESIS_THRESHOLD` (0,5) risponde `chat_answer` (Sonnet 5.5), altrimenti
  `chat_answer_fast` (Haiku 5.5, riserva Sonnet). Senza modello decisionale, o se non risponde, decidono regole
  semplici (domande lunghe, più domande, parole come "confronta" o "riassumi").

## Fact checking (fase 3)

Ogni nuova versione di un concept (creata o aggiornata dall'indicizzazione) accoda `concept.verify`. Il job
estrae le affermazioni (una per frase, con le sue note `[^id]`) e verifica ogni coppia affermazione-fonte:

1. **Controlli strutturali**: la nota punta a un `sources[].id`, il documento esiste, il suo hash coincide con
   quello letto in generazione, il locator porta a un passaggio.
2. **Accesso**: una fonte di un altro space vale solo se chi legge lo space del concept legge anche la fonte.
3. **Match testuale**: citazione letterale (testo intero, `x-sb-locator.quote` o testo tra virgolette),
   copertura delle parole, similarità tra embedding, numeri (cifre, date, mesi, numeri in lettere) trovati alla lettera.
4. **Pre-filtro** (compito `citation_prefilter`, modello decisionale come Jev dietro l'adattatore `decisions`):
   con probabilità ≥ 0,97 e match letterale la citazione è confermata senza giudice LLM; con probabilità ≤ 0,03 e
   copertura testuale bassa è rifiutata. Il modello decisionale non decide mai da solo.
5. **Giudice LLM** (`citation_judge`): supportata, parzialmente, contraddetta, non trovata, con confidenza e frase
   di prova, che deve comparire davvero nel passaggio.
6. **Secondo parere** (`citation_second_opinion`, Opus 5.5 con un altro prompt) se la confidenza è sotto 0,8 o il
   valore è numerico.
7. **Decision model** (`decideClaim`): la tabella dell'architettura, con la regola che ha deciso salvata in
   `claim_check.reason`.

Gli esiti stanno in `claim_check` (segnali compresi). Ogni fonte prende l'esito peggiore delle sue affermazioni;
se tutte sono confermate il frontmatter della versione riceve `verified` (`process:factcheck`, e `human:<id>` per
le revisioni), altrimenti lo perde; una citazione rifiutata riporta il concept a `draft` e scrive
`concept.claim_rejected` nell'audit. `verified` e `status` si aggiornano sulla versione verificata, senza crearne
una nuova; come prevede OKF, una verifica vale solo se successiva a `generated.at`.

Revisione umana: `GET /v1/reviews` (citazioni in revisione sui concept dove l'utente ha write),
`POST /v1/reviews/:id { decision: approve | reject, note? }`, `GET /v1/concepts/:id/checks`. Una nuova verifica
della stessa versione non cancella le decisioni dei revisori; una nuova versione riparte da zero.

Le soglie si cambiano con `FACTCHECK_*` (vedi `.env.example`) e si tarano sul set del giudice citazioni.

## Suite di valutazione (fase 3)

```bash
cd apps/worker
# configurazione attuale
pnpm eval --out ../../evals/results/attuale.json
# candidato: stesse variabili, rotte cambiate con MODEL_ROUTES
MODEL_ROUTES='{"chat_answer":{"provider":"openai-compatible","model":"..."}}' \
  pnpm eval --baseline ../../evals/results/attuale.json --out ../../evals/results/candidato.json
```

Ogni esecuzione crea un'organizzazione di prova (meglio su un database dedicato), carica e indicizza il corpus
con la pipeline vera e i modelli configurati, poi misura:

| Set | Metriche |
| --- | --- |
| Recupero | `recallAtK`, `mrr` |
| Risposte | `correctRate` (giudice fisso `eval_judge`), `citationSupportRate` (ogni frase citata passa dal fact checking), `uncitedSentenceRate`, `capableShare` |
| Domande senza risposta | `notFoundRate` |
| Permessi | `leaks` (passaggi, citazioni, fonti dei concept o testo riservato arrivati a chi non può leggerli), `allowedReachRate` |
| Riassunti | `keyPointCoverage`, `unsupported` |
| Giudice citazioni | `falseAccepted` (la metrica più importante), `trueRejected`, `reviewRate`, `judgeCallRate` |
| Formato e costi | chiamate fallite, frontmatter OKF non validi, costo e latenza per compito |

Il risultato (JSON) registra modello per compito, versioni dei prompt e data. `evals/gates.json` decide se il
candidato passa: zero contenuti trapelati, citazioni false accettate non superiori alla baseline, nessun'altra
metrica peggiorata oltre la tolleranza. Il comando esce con codice 1 se una soglia non è rispettata. La suite
contiene casi di partenza su un corpus di esempio: va ampliata con 100-200 casi scritti con gli utenti chiave su
documenti reali, e con i casi segnalati in produzione.

## Modelli

Il codice chiede un compito (`chunk_summary`, `section_summary`, `concept_extraction`, `folder_index`,
`chat_answer`, `chat_answer_fast`, `citation_judge`, `citation_second_opinion`, `eval_judge`, `embedding`,
e i compiti decisionali `query_routing` e `citation_prefilter`); la rotta decide fornitore, modello, parametri e
modello di riserva. Default: Claude Haiku 5.5 per i riassunti dei chunk e le risposte semplici, Claude Sonnet 5.5
(riserva Opus 5.5) per concept, index.md, risposte di sintesi e giudice citazioni, Opus 5.5 per il secondo parere
e il giudice della suite di valutazione.

**Modelli decisionali**: l'adattatore `decisions` parla l'API "decisions" (stato e domande chiuse, probabilità
calibrate) servita da AI/ML API, OpenRouter e altri per Jev di TypeSafe AI. Si attiva con `DECISIONS_API_KEY`
(e `DECISIONS_URL`, `DECISIONS_MODEL`, default `typesafe/jev-1.14`); senza, i due compiti hanno provider `none`:
nessun pre-filtro (decide sempre il giudice LLM) e smistamento a regole. Prima di attivarlo in produzione vanno
verificati la resa sui documenti in italiano e le condizioni su elaborazione e conservazione dei dati, e va
passata la suite di valutazione.
Le rotte si cambiano con `MODEL_ROUTES` o per organizzazione nella tabella `model_route`. Adattatori: Anthropic,
compatibile OpenAI (OpenAI, Grok, DeepSeek, OpenRouter, Voyage, vLLM...) e finto. Ogni chiamata, riuscita o no,
finisce in `model_call` con token e costo stimato.

**Embedding**: le dimensioni non sono fissate nello schema. La colonna `chunk.embedding` è un `vector` senza
dimensioni, `EMBEDDING_DIMENSIONS` dice quali produce il modello scelto (il gateway rifiuta vettori diversi) e
l'indice HNSW è parziale per quelle dimensioni (`ensureEmbeddingIndex`). Per la ricerca usare
`embeddingDistance(dims, vettore)` con `embeddingFilter(dims)`, così PostgreSQL usa l'indice.

## Fuori dalle fasi 1, 2 e 3, per ora

- Login SSO OIDC e sincronizzazione SCIM: l'API ha solo un'autenticazione di sviluppo via header
  (`AUTH_MODE=dev-headers`), da non usare in produzione.
- Adattatori GCS e S3 per lo storage, export del bundle OKF (le funzioni di rendering di concept e index.md ci sono).
- Riscrittura automatica delle frasi rifiutate dal fact checking (oggi il concept torna draft e l'evento va
  nell'audit), correzioni dalla chat, cache delle risposte, reranker.
- Esecuzione shadow e rilascio graduale dei modelli candidati (oggi c'è la suite offline con le soglie).
- Adattatori Gemini e Bedrock, Batch API per l'indicizzazione iniziale.
- Rigenerazione degli index.md quando cambiano le ACL (oggi restano corretti per visibilità, ma si aggiornano
  solo alla prossima indicizzazione nella cartella), spostamento ed eliminazione di documenti.
