default:
    @just --list

install:
    npm install

ci:
    npm ci

produp:
    @: "${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD}"
    docker compose --project-name otter-production up -d --build otter

dev:
    docker compose up -d --build

up:
    docker compose up -d --build --remove-orphans

down:
    docker compose down --remove-orphans

build:
    npm run build

# Build and deploy the otter Worker and its static assets to Cloudflare.
[confirm("cf deploy can remove plain variables set only in the Cloudflare dashboard. Have you checked the Worker configuration? [y/N]")]
deploy:
    npm run build:packages
    npm run build --workspace @narumitw/otter-web
    cd apps/api && npx --no-install cf deploy --no-provision

# Delete the Cloudflare Worker, not the R2 bucket.
[confirm("Deleting the otter Worker may permanently delete accounts and ledgers in Durable Objects. Continue? [y/N]")]
undeploy:
    cd apps/api && npx --no-install cf workers delete

start:
    npm start

typecheck:
    npm run typecheck

test:
    npm test

biome:
    npm run biome:ci

check:
    npm run check
