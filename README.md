# Second Brain

Knowledge base aziendale condivisa, con OKF (Open Knowledge Format) come formato della conoscenza
e PostgreSQL come fonte di verità per utenti, permessi, stato e ricerca.

Questo repository contiene la **fase 1** dell'architettura (monorepo, schema del database,
multi-tenancy con row-level security, concept OKF versionati e permessi), la **fase 2, indicizzazione**
(caricamento e aggiornamento dei documenti, estrazione del testo, chunking, riassunti gerarchici in parallelo,
concept OKF generati e interfaccia unica verso i modelli) e la **fase 3, ricerca e fact checking**: ricerca
ibrida filtrata per permessi, risposte con citazioni, fact checking delle citazioni con decision model, pre-filtro
con un modello decisionale e giudice LLM, coda di revisione umana, smistamento delle domande per modello e suite
di valutazione per il cambio modello. La **fase 4, uso quotidiano**, aggiunge chat con conversazioni salvate,
correzioni della knowledge base dalla chat, versioni con controllo dei conflitti, revisione periodica dei concept
scaduti, notifiche in tempo reale a chi segue uno space, log.md, server MCP per gli agenti e interfaccia web.
La **fase 5, scala**, aggiunge misure su qualche migliaio di documenti, taratura delle soglie dai risultati della
suite, divisione automatica delle cartelle grandi, rilascio graduale ed esecuzione shadow dei modelli candidati,
fornitori di terze parti con nome (compresi Bedrock e OpenRouter) e un'API di amministrazione per metriche e rotte.

## Struttura

| Percorso | Contenuto |
| --- | --- |
| `apps/web` | Interfaccia Next.js: chat con citazioni e correzioni, coda di revisione, concept con versioni ed editor, space seguiti e log.md, notifiche in tempo reale |
| `apps/api` | API Hono: documenti, concept, index.md, ricerca, domande, fact checking e revisione, conversazioni, correzioni, notifiche (SSE), server MCP (`/mcp`) e amministrazione (`/v1/admin`), tutto filtrato per permessi |
| `apps/worker` | Worker pg-boss (`permissions.refresh`, `document.index`, `folder.summarize`, `folder.split`, `concept.verify`, `concepts.stale_scan`, `models.shadow_compare`), suite di valutazione (`pnpm eval`), taratura (`pnpm calibrate`) e misure di scala (`pnpm scale`) |
| `packages/shared` | Schemi Zod condivisi: frontmatter OKF, livelli di permesso, stati di verifica |
| `packages/permissions` | Valutazione delle ACL, senza dipendenze dal database |
| `packages/db` | Schema Drizzle, migrazioni, row-level security e funzioni di accesso ai dati |
| `packages/models` | Interfaccia unica verso i modelli: rotte per compito, riserva, limiti per tenant, costi, modelli decisionali |
| `packages/answering` | Ricerca ibrida (fusione RRF), smistamento, risposte con citazioni, fact checking, prompt del giudice di valutazione, turni di chat e proposte di correzione |
| `packages/indexing` | Estrazione del testo, chunking, prompt, map-reduce dei riassunti, concept OKF e index.md |
| `packages/storage` | Archivio dei file originali (cartella locale; GCS e S3 da aggiungere) |
| `packages/queue` | Nomi e payload dei job, code pg-boss con deduplica e debounce |
| `evals/` | Suite di valutazione: corpus di esempio, casi per set (`suite.json`), soglie del cambio modello (`gates.json`) |

## Avvio in locale

### Tutto in Docker

```bash
docker compose up -d --build
```

Avvia PostgreSQL con pgvector, applica le migrazioni, crea dati di prova con identificativi fissi
(`apps/worker/src/dev-seed.ts`), poi API (http://localhost:3001), worker e interfaccia (http://localhost:3000).
I modelli sono finti (`MODELS_FAKE=1`): nessuna chiave, nessun costo. Nella pagina `/accesso` usare:

| Campo | Valore |
| --- | --- |
| Organizzazione | `00000000-0000-4000-8000-000000000001` |
| Utente (owner) | `00000000-0000-4000-8000-000000000011` |
| Utente (membro) | `00000000-0000-4000-8000-000000000012` |

L'interfaccia non ha ancora il caricamento dei documenti: si carica dall'API, nello space "Generale".

```bash
curl -H "x-sb-org: 00000000-0000-4000-8000-000000000001" -H "x-sb-user: 00000000-0000-4000-8000-000000000011" \
  -F file=@documento.pdf -F spaceId=00000000-0000-4000-8000-000000000021 http://localhost:3001/v1/documents
```

Embedding veri e gratuiti con Ollama (bge-m3), gli altri compiti restano finti:
`docker compose -f docker-compose.yml -f docker-compose.ollama.yml up -d --build`.
Ripartire da zero: `docker compose down -v`.

### Con pnpm

Requisiti: Node 22.12+, pnpm 10, Docker (oppure PostgreSQL 16 con pgvector).

```bash
pnpm install
docker compose up -d postgres
cp .env.example .env
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/second_brain
pnpm db:migrate
pnpm --filter @sb/worker seed:dev   # facoltativo: dati di prova
```

Il container del database crea già il ruolo di login `sb_app_login` (password `sb_app`, vedi
`docker/postgres-init.sql`), soggetto alla row-level security: in `.env` usare
`APP_DATABASE_URL=postgres://sb_app_login:sb_app@localhost:5432/second_brain`. Con un PostgreSQL
installato a mano, crearlo dopo le migrazioni:
`psql "$DATABASE_URL" -c "CREATE ROLE sb_app_login LOGIN PASSWORD 'cambiami' IN ROLE sb_app"`.

Poi `pnpm dev:api`, `pnpm dev:worker`, `pnpm dev:web` (interfaccia su http://localhost:3000, che parla con l'API
indicata da `API_URL`, default http://localhost:3001). Con `AUTH_MODE=dev-headers` sull'API, la pagina `/accesso`
dell'interfaccia chiede organizzazione e utente. Con `MODELS_FAKE=1` (default di `.env.example`)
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
- **Uso quotidiano**: `conversation` e `chat_message` (private per utente), `concept_correction`, `space_follow`,
  `notification`, `change_log` (log.md, solo inserimento e lettura), `answer_test_case`; `concept.stale_since`;
  `org_directory` (solo gli id delle organizzazioni, per i job pianificati).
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
compatibile OpenAI (OpenAI, Grok, DeepSeek, OpenRouter, Voyage, vLLM...), Bedrock e finto (vedi fase 5). Ogni chiamata, riuscita o no,
finisce in `model_call` con token e costo stimato.

**Embedding**: le dimensioni non sono fissate nello schema. La colonna `chunk.embedding` è un `vector` senza
dimensioni, `EMBEDDING_DIMENSIONS` dice quali produce il modello scelto (il gateway rifiuta vettori diversi) e
l'indice HNSW è parziale per quelle dimensioni (`ensureEmbeddingIndex`). Per la ricerca usare
`embeddingDistance(dims, vettore)` con `embeddingFilter(dims)`, così PostgreSQL usa l'indice.

## Uso quotidiano (fase 4)

### Chat con risposte citate

```
POST /v1/conversations { title?, spaceIds? }        GET /v1/conversations      GET|PATCH|DELETE /v1/conversations/:id
POST /v1/conversations/:id/messages { content }      domanda e risposta citata, salvate
POST /v1/messages/:id/feedback { rating: up | down | null, note? }
```

- Le conversazioni sono private: un altro utente della stessa organizzazione riceve 404.
- Con una conversazione avviata, il modello economico (compito `chat_condense`, Haiku 5.5) riscrive la domanda in
  modo autonomo ("e per i dirigenti?") prima della ricerca; se fallisce si usa la domanda così com'è. Ricerca,
  smistamento e risposta sono quelli della fase 3, con i permessi dell'utente e gli space della conversazione.
- Una risposta salvata che cita documenti che l'utente non può più leggere non si mostra più (né all'utente né al
  modello come contesto delle domande successive): il testo deriva da quei documenti.

### Correzioni dalla chat

```
POST /v1/corrections { messageId? | conceptId?, comment, source }   proposta, mostrata come differenza
     source: { type: "document", documentId } | { type: "note" } | { type: "superseded", documentId }
POST /v1/corrections/:id/submit                      conferma di chi l'ha proposta
GET  /v1/corrections?scope=mine|review               le mie, o la coda dei responsabili
GET  /v1/corrections/:id                             versione di partenza e proposta affiancate, con differenza
POST /v1/corrections/:id/decision { decision: approve | reject, note? }
```

Il modello (compito `correction_proposal`, Sonnet 5.5) prepara la nuova versione del concept usato nella risposta;
non scrive nulla da solo. La fonte è obbligatoria:

- **documento più recente**, già caricato e indicizzato, che l'utente legge: si citano i suoi passaggi più vicini
  alla segnalazione (se nessuno è pertinente, 422);
- **nota**: la dichiarazione dell'utente diventa una fonte di tipo nota firmata (`human:<id>`, con data), mostrata in
  modo distinto e sempre in revisione nel fact checking finché un revisore non la conferma;
- **documento superato**: come una nota, e alla pubblicazione chi può aggiornare il documento riceve la richiesta di
  caricarne la nuova versione.

Le note che il modello inventa si tolgono; una proposta che non cita la nuova fonte, o non cambia nulla, è rifiutata.
Tutte le fonti precedenti restano nel frontmatter (la visibilità del concept dipende da quelle). Le frasi tolte o
cambiate che citavano documenti ancora validi (esistono, stesso hash) sono **conflitti**.

Pubblicazione: chi ha write sul concept conferma e la versione si pubblica, salvo una nota che contraddice documenti
validi; in quel caso, e sempre per chi ha solo read, la proposta va nella coda dei responsabili (write sul concept)
con le due versioni affiancate, e chi l'ha proposta non può approvarla da solo (salvo owner e admin). La
pubblicazione usa il controllo ottimistico: se il concept è cambiato nel frattempo la correzione diventa
`superseded` e va rifatta (409). La nuova versione è marcata come corretta a mano (`human_edited`: le
rigenerazioni proporranno differenze), perde `verified` e passa dal job `concept.verify`; nascono una riga di log.md,
le notifiche e un caso del set "Risposte" (`GET /v1/eval-cases`, solo owner e admin, nel formato di
`evals/suite.json`). I documenti originali non si modificano mai dalla chat.

### Versioni e modifica manuale

```
PUT /v1/concepts/:id { expectedVersion, body, title?, description?, changeNote? }   409 se la versione è cambiata
GET /v1/concepts/:id/versions        GET /v1/concepts/:id/versions/:n        GET /v1/concepts/:id/diff?from=&to=
```

Serve write sul concept; il corpo può citare solo fonti esistenti. Una versione precedente si mostra solo a chi legge
anche tutti i documenti che citava.

### Revisione periodica dei concept scaduti

Il job `concepts.stale_scan` è pianificato con pg-boss (`STALE_SCAN_CRON`, default ogni giorno alle 6,
`STALE_SCAN_TZ` default Europe/Rome): si divide per organizzazione e segna con `stale_since` i concept non
deprecati la cui scadenza è passata. La scadenza è `stale_after` del frontmatter, oppure, con `CONCEPT_STALE_DAYS`,
la data di generazione più quei giorni. I responsabili (vedono il concept e hanno write) ricevono una notifica una
volta sola e la riga va in log.md.

```
GET  /v1/stale                                               concept scaduti che posso rivedere
POST /v1/concepts/:id/confirm { expectedVersion, staleAfter? | days?, note? }   ancora valido: nuova scadenza
POST /v1/concepts/:id/deprecate { expectedVersion, supersededBy?, note? }
```

La riconferma non crea una nuova versione (il contenuto non cambia e la verifica resta valida): aggiorna
`stale_after` della versione corrente, come il fact checking fa con `verified` e `status`. Una nuova versione
riparte con la propria scadenza.

### Space seguiti, notifiche e log.md

```
GET /v1/spaces                         space leggibili, con canWrite e following
PUT|DELETE /v1/spaces/:id/follow
GET /v1/notifications?unread=1         POST /v1/notifications/read { ids? }
GET /v1/events                         stream SSE: "unread" all'apertura, poi "notification"
GET /v1/spaces/:id/log?format=md       log.md dello space
```

Una notifica si crea solo per chi vede la risorsa (per i concept: legge tutte le fonti), così il titolo non fa
trapelare contenuti riservati. Tipi: `concept.corrected`, `concept.edited`, `concept.deprecated` (a chi segue lo
space), `correction.review_requested`, `concept.stale` (ai responsabili), `correction.published`,
`correction.rejected` (a chi ha proposto), `document.update_requested`.

Tempo reale: un trigger su `notification` fa `pg_notify('sb_notification')` con solo organizzazione e utente; ogni
processo API tiene una connessione in LISTEN (`NotificationHub`) e sveglia gli stream SSE di quell'utente, che
rileggono le notifiche con `withOrg`, quindi passando dalla row-level security. Senza LISTEN gli stream
interrogano il database a intervalli.

log.md (tabella `change_log`): creazioni, aggiornamenti, proposte e deprecazioni dall'indicizzazione, verifiche,
correzioni, modifiche manuali, scadenze e riconferme. Ogni utente vede solo le righe dei concept che vede.

### Server MCP per gli agenti

`POST /mcp` (Streamable HTTP senza sessione, risposte JSON), con la stessa autenticazione dell'API e i permessi
dell'utente che chiama. Strumenti in sola lettura: `list_spaces`, `read_index`, `list_concepts`, `read_concept`
(file OKF con frontmatter), `read_log`, `search`, `ask`. Le modifiche passano dalla chat e dalla revisione, dove
serve la conferma di una persona.

### Interfaccia web

Next.js (`apps/web`), con un proxy (`/api/sb/...`) che aggiunge l'identità della sessione alle chiamate all'API:
chat con citazioni, valutazione e pannello di correzione; revisione (correzioni affiancate, citazioni incerte,
concept scaduti); pagina del concept con badge di affidabilità, fonti (le note firmate sono distinte), versioni,
differenze ed editor; space con segui e log.md; campanella delle notifiche aggiornata via SSE. L'accesso è quello
di sviluppo (`/accesso`) finché non arriva il login SSO.

## Scala (fase 5)

### Misure su qualche migliaio di documenti

```bash
cd apps/worker
# corpus sintetico: 3000 documenti in 4 space, modelli finti (misura database, ricerca, permessi, pipeline)
MODELS_FAKE=1 pnpm scale --documents 3000 --owner-url $DATABASE_URL --out ../../evals/results/scala.json
# documenti reali da una cartella (la prima sottocartella diventa lo space), modelli configurati
pnpm scale --dir /percorso/documenti --documents 3000 --out ../../evals/results/scala-reale.json
```

Ogni esecuzione crea un'organizzazione di prova con utenti e ACL, carica e indicizza i documenti con la pipeline
vera (`--workers` in parallelo), riassume le cartelle (dividendo quelle troppo grandi), poi misura ricerca con
permessi (p50/p95 su `--queries` domande, `--concurrency` in parallelo), risposte complete e fact checking.
Il rapporto (JSON e testo) riporta tempi di indicizzazione per documento, costo per documento e per compito,
dimensioni degli index.md, cartelle oltre la soglia, code di revisione e avvisi (per esempio indice HNSW mancante
per le dimensioni degli embedding: `--owner-url` lo crea). Le stesse metriche, sull'organizzazione vera, sono in
`GET /v1/admin/metrics`. Il documento registra ora inizio e durata dell'indicizzazione (`indexing_ms`).

### Divisione automatica delle cartelle grandi

Quando una cartella supera `FOLDER_SPLIT_MAX_CHILDREN` elementi diretti (default 200), il riassunto della cartella
accoda `folder.split`: i documenti vengono raggruppati per argomento (k-means sferico, con seme fisso, sulla media
degli embedding dei loro chunk; gruppi di circa `FOLDER_SPLIT_TARGET_SIZE` documenti, quelli sotto
`FOLDER_SPLIT_MIN_GROUP` uniti al più vicino), il compito `folder_split` dà un nome a ogni gruppo, e i documenti
vengono spostati in sottocartelle con `origin = 'auto_split'`, che ereditano le ACL della cartella. I concept le cui
fonti finiscono tutte nello stesso gruppo si spostano con loro (percorso riscritto, change_log "spostato"). Le
divisioni successive riusano le sottocartelle automatiche esistenti assegnando i documenti nuovi alla più vicina.
I documenti in indicizzazione vengono saltati e ripresi alla divisione successiva. Il caricamento di un documento
con lo stesso nome lo ritrova anche se è stato spostato in una sottocartella automatica, così le nuove versioni non
creano duplicati. La divisione si può forzare con `POST /v1/admin/folders/split`.

### Taratura delle soglie

```bash
cd apps/worker
pnpm eval --out ../../evals/results/attuale.json
pnpm calibrate --run ../../evals/results/attuale.json --out ../../evals/results/taratura.json
```

Il set del giudice citazioni registra tutti i segnali (similarità, probabilità del pre-filtro, del giudice e del
secondo parere) per ogni caso, raccolti una volta sola. La taratura rigioca le decisioni offline su una griglia di
soglie `FACTCHECK_*` e sceglie quella con zero citazioni false accettate e il minor numero di revisioni umane e
chiamate al giudice; il set `routing` (nuovo in `evals/suite.json`) fa lo stesso per
`ROUTING_SYNTHESIS_THRESHOLD`. Il comando stampa le soglie consigliate come variabili d'ambiente pronte da copiare e salva il dettaglio in JSON;
con meno casi di `--min-cases` (default 100) avvisa che le soglie non sono affidabili.

### Modelli di terze parti, rilascio graduale e shadow

Oltre ad `anthropic`, `openai-compatible`, `decisions` e `bedrock` (Bedrock Converse con output strutturato,
embedding Titan; regione da `BEDROCK_REGION` o `AWS_REGION`, credenziali dalla catena standard AWS), si possono
registrare fornitori con nome in `MODEL_PROVIDERS`, per esempio OpenRouter o Gemini via endpoint compatibile OpenAI:

```bash
MODEL_PROVIDERS='{"openrouter":{"type":"openai-compatible","baseURL":"https://openrouter.ai/api/v1","apiKeyEnv":"OPENROUTER_API_KEY"}}'
```

Una rotta (`MODEL_ROUTES`, tabella `model_route` o `PUT /v1/admin/model-routes/:task`) può avere:

- `candidate: {provider, model, percent}`: rilascio graduale. Una quota stabile di utenti (bucket sha256 di compito
  e utente) usa il candidato; se fallisce si torna al modello principale e poi alla riserva.
- `shadow: {provider, model, rate}`: esecuzione shadow. Una frazione delle chiamate riuscite viene ripetuta in
  sottofondo con il modello shadow, senza effetti per l'utente (al massimo `SHADOW_MAX_CONCURRENT_PER_ORG` per
  organizzazione, le altre vengono scartate). Le coppie finiscono in `model_shadow_sample`; il job
  `models.shadow_compare` (`SHADOW_COMPARE_CRON`) le confronta (accordo strutturale per JSON e decisioni, giudice
  `eval_judge` a coppie con ordine A/B alternato per i testi) e cancella quelle oltre `SHADOW_RETENTION_DAYS`.

Ogni chiamata in `model_call` registra la variante (`primary`, `fallback`, `candidate`, `shadow`).
`GET /v1/admin/models` confronta costi, latenze p95, errori e valutazioni della chat per modello e variante, e
`GET /v1/admin/models/shadow` mostra l'accordo dei campioni shadow. Prima di portare un candidato al 100% va
comunque passata la suite di valutazione con le soglie di `evals/gates.json`.

### API di amministrazione

Solo per owner e admin dell'organizzazione: `GET /v1/admin/metrics`, `GET /v1/admin/models`,
`GET /v1/admin/models/shadow`, `GET /v1/admin/model-routes`, `PUT /v1/admin/model-routes/:task` (valida fornitori
registrati e compiti; ogni modifica va nell'audit) e `POST /v1/admin/folders/split`.

## Fuori dalle fasi 1-5, per ora

- Login SSO OIDC e sincronizzazione SCIM: l'API ha solo un'autenticazione di sviluppo via header
  (`AUTH_MODE=dev-headers`), da non usare in produzione.
- Adattatori GCS e S3 per lo storage, export del bundle OKF (le funzioni di rendering di concept e index.md ci sono).
- Riscrittura automatica delle frasi rifiutate dal fact checking (oggi il concept torna draft e l'evento va
  nell'audit), cache delle risposte, reranker.
- Interfaccia per accettare le proposte di differenza dell'indicizzazione (`concept_proposal`), caricamento dei
  documenti dall'interfaccia web, risposte in streaming.
- Adattatore Gemini nativo (oggi via endpoint compatibile OpenAI), Batch API per l'indicizzazione iniziale.
- Interfaccia web per metriche, rotte e campioni shadow (oggi solo API), ritaratura automatica periodica.
- Rigenerazione degli index.md quando cambiano le ACL (oggi restano corretti per visibilità, ma si aggiornano
  solo alla prossima indicizzazione nella cartella), spostamento ed eliminazione di documenti.
