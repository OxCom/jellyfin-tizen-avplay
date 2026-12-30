#!/usr/bin/env bash
# Builds jellyfin-web, then prepares www/ in this repo from the resulting dist/.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Same format as scripts/_common.ps1: KEY=value, optional "export " prefix, optional
# surrounding quotes, whole-line # comments. Variables already set win over the file.
# The file is parsed, never sourced, so values with spaces or $ stay literal.
load_env() {
  local file="$1" line key value
  [ -f "$file" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      key="${BASH_REMATCH[2]}"
      value="${BASH_REMATCH[3]}"
      value="${value#"${value%%[![:space:]]*}"}"
      value="${value%"${value##*[![:space:]]}"}"
      if [[ "$value" =~ ^\"(.*)\"$ ]] || [[ "$value" =~ ^\'(.*)\'$ ]]; then
        value="${BASH_REMATCH[1]}"
      fi
      if [ -z "${!key:-}" ]; then
        export "$key=$value"
      fi
    fi
  done < "$file"
}

load_env "$repo_root/.env"

web_src="${JELLYFIN_WEB_SRC:-}"
web_branch="${JELLYFIN_WEB_BRANCH:-release-12.z}"

if [ -z "$web_src" ]; then
  echo "JELLYFIN_WEB_SRC is not set (see .env.example)" >&2
  exit 1
fi

case "$web_src" in
  /* | [A-Za-z]:*) ;;
  *) web_src="$repo_root/$web_src" ;;
esac

if [ ! -d "$web_src/.git" ]; then
  git clone -b "$web_branch" https://github.com/jellyfin/jellyfin-web.git "$web_src"
else
  git -C "$web_src" fetch origin "$web_branch"
  git -C "$web_src" checkout "$web_branch"
  git -C "$web_src" merge --ff-only "origin/$web_branch"
fi

(
  cd "$web_src"
  npm ci --no-audit
  USE_SYSTEM_FONTS=1 npm run build:production
)

cd "$repo_root"
JELLYFIN_WEB_DIR="$web_src/dist" npm ci --no-audit
echo "www/ ready at $repo_root/www"
