#!/bin/bash
set -euo pipefail

# Script: deploy-website.sh
# Purpose: Build apps/website (static export) and deploy out/ to Cloudflare Pages via wrangler
# Parameters:
#   --prod: Deploy to production (branch main)
#   --branch <name>: Preview deploy for that branch (required without --prod)
#   --dry-run: Show what would be done without building or deploying
# Environment (all required, checked before building):
#   CLOUDFLARE_API_TOKEN: Cloudflare API token (Pages edit)
#   CLOUDFLARE_ACCOUNT_ID: Cloudflare account id
#   CF_PAGES_PROJECT: Pages project name (repo variable)
# Outputs:
#   Deploy URL printed as "URL: <url>"

DRY_RUN=false
PROD=false
BRANCH=""

usage() {
  echo "Usage: $0 (--prod | --branch <name>) [--dry-run]"
}

while [[ $# -gt 0 ]]; do
  case $1 in
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    --prod)
      PROD=true
      shift
      ;;
    --branch)
      BRANCH="${2:-}"
      shift 2 || { usage; exit 1; }
      ;;
    *)
      echo "Unknown argument: $1"
      usage
      exit 1
      ;;
  esac
done

if [ "$PROD" = true ]; then
  BRANCH="main"
elif [ -z "$BRANCH" ]; then
  echo "Error: preview deploy needs --branch <name> (or use --prod)"
  usage
  exit 1
elif [ "$BRANCH" = "main" ]; then
  echo "Error: --branch main is the production branch; use --prod"
  exit 1
fi

for var in CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID CF_PAGES_PROJECT; do
  if [ -z "${!var:-}" ]; then
    echo "Error: $var is required"
    exit 1
  fi
done

echo "=== Website Deploy ==="
echo "Mode: $([ "$PROD" = true ] && echo 'production' || echo 'preview')"
echo "Branch: $BRANCH"
echo "Dry run: $DRY_RUN"

if [ ! -d "apps/website" ]; then
  echo "Error: apps/website directory not found. Run from repo root."
  exit 1
fi

if [ "$DRY_RUN" = true ]; then
  echo "[DRY RUN] Would build and deploy apps/website/out"
  echo "[DRY RUN] Command: wrangler pages deploy out --project-name $CF_PAGES_PROJECT --branch $BRANCH"
  exit 0
fi

if [ "$PROD" = false ]; then
  export NEXT_PUBLIC_SITE_URL="${NEXT_PUBLIC_SITE_URL:-https://${CF_PAGES_PROJECT}.pages.dev}"
fi

echo "Building..."
pnpm turbo run build --filter @learnn/website

echo "Deploying to Cloudflare Pages..."
set +e
DEPLOY_OUTPUT=$(cd apps/website && npx --yes wrangler@4 pages deploy out --project-name "$CF_PAGES_PROJECT" --branch "$BRANCH" 2>&1)
DEPLOY_EXIT=$?
set -e

if [ $DEPLOY_EXIT -ne 0 ]; then
  echo "Error: Deploy failed (exit code $DEPLOY_EXIT)"
  echo "Output:"
  echo "$DEPLOY_OUTPUT"
  exit $DEPLOY_EXIT
fi

DEPLOY_URL=$(echo "$DEPLOY_OUTPUT" | grep -oE 'https://[^ ]+\.pages\.dev' | tail -1)

if [ -z "$DEPLOY_URL" ]; then
  echo "Error: Deploy succeeded but no URL found in output"
  echo "Output:"
  echo "$DEPLOY_OUTPUT"
  exit 1
fi

echo "Deploy successful!"
echo "URL: $DEPLOY_URL"
