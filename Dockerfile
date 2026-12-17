# Immagine unica per API, worker, migrazioni e interfaccia web (sviluppo e prove in locale).
FROM node:22-bookworm-slim
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH NEXT_TELEMETRY_DISABLED=1
RUN corepack enable
WORKDIR /app

# dipendenze prima del codice, così cambiare il codice non reinstalla tutto
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY packages/answering/package.json packages/answering/
COPY packages/db/package.json packages/db/
COPY packages/indexing/package.json packages/indexing/
COPY packages/models/package.json packages/models/
COPY packages/permissions/package.json packages/permissions/
COPY packages/queue/package.json packages/queue/
COPY packages/shared/package.json packages/shared/
COPY packages/storage/package.json packages/storage/
# il secret facoltativo "ca" serve solo dietro un proxy che reinterpreta il TLS (certificato aggiuntivo)
RUN --mount=type=secret,id=ca,required=false NODE_EXTRA_CA_CERTS=/run/secrets/ca pnpm install --frozen-lockfile

COPY . .
RUN pnpm --filter @sb/web build
