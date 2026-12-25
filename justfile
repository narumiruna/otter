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
deploy:
    npm run build:packages
    npm run build --workspace @narumitw/otter-web
    npx --no-install wrangler deploy --config wrangler.jsonc --keep-vars

# Delete the Cloudflare Worker, not the R2 bucket.
[confirm("Deleting the otter Worker may permanently delete accounts and ledgers in Durable Objects. Continue?")]
undeploy:
    npx --no-install wrangler delete --config wrangler.jsonc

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
