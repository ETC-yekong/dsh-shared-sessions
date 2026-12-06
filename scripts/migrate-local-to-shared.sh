#!/usr/bin/env bash
#
# migrate-local-to-shared.sh
# --------------------------
# One-way, additive migration of the LOCAL dsh home (session families,
# attachments, storage projcache, workspace registry) into the SHARED volume.
#
# Guarantees:
#   * NEVER deletes or modifies anything under the local dsh home.
#   * Only copies NEWER content into the shared volume (-u), so it is idempotent
#     and safe to re-run (a session that is still being written now can simply
#     be copied again later).
#   * Runtime lock files (session.lock) are NOT copied.
#   * Every copied session data file is integrity-checked with `zstd -t`.
#   * The workspace registry is MERGED (shared wins on key collisions), written
#     to a temp file first, then moved into place.
#
# Usage: bash scripts/migrate-local-to-shared.sh
# (requires write access to the shared volume; reads the local dsh home)

set -euo pipefail

LOCAL_HOME="${DSH_HOME:-$HOME/.dsh}"
SHARED_ROOT="/run/media/yekong/Share"
SRC_SESSIONS="$LOCAL_HOME/sessions"
SRC_STORAGES="$LOCAL_HOME/storages"
SRC_ATTACHMENTS="$LOCAL_HOME/attachments"
DST_SESSIONS="$SHARED_ROOT/sessions"
DST_STORAGES="$SHARED_ROOT/storages"
DST_ATTACHMENTS="$SHARED_ROOT/attachments"

mkdir -p "$DST_SESSIONS" "$DST_STORAGES" "$DST_ATTACHMENTS"

echo "== [1/4] sessions families =="
cp_count=0
skipped_active=0
for fam_dir in "$SRC_SESSIONS"/*/; do
  fam="$(basename "$fam_dir")"
  dst_fam="$DST_SESSIONS/$fam"
  mkdir -p "$dst_fam"
  for sess_dir in "$fam_dir"*/; do
    [ -d "$sess_dir" ] || continue
    sess="$(basename "$sess_dir")"
    mkdir -p "$dst_fam/$sess"
    # Detect an ACTIVE session: its newest data file changed within the last
    # 2 minutes (it is still being written right now). Copying it would produce
    # a truncated artifact, so we skip its data files and report it instead.
    newest="$(find "$sess_dir" -maxdepth 1 -type f -name '*.zstd' -o -maxdepth 1 -type f -name '*.zst' 2>/dev/null | xargs -r stat -c '%Y %n' 2>/dev/null | sort -rn | head -1 | cut -d' ' -f1)"
    active=0
    if [ -n "$newest" ]; then
      now="$(date +%s)"
      [ $((now - newest)) -lt 120 ] && active=1
    fi
    if [ "$active" -eq 1 ]; then
      echo "  SKIP (active, still being written): $sess"
      skipped_active=$((skipped_active+1))
      continue
    fi
    # copy all files except runtime locks, only when the source is newer
    while IFS= read -r -d '' f; do
      rel="${f#"$sess_dir"}"
      [ "$rel" = "session.lock" ] && continue
      if cp -a -u "$f" "$dst_fam/$sess/$rel"; then
        cp_count=$((cp_count+1))
      fi
    done < <(find "$sess_dir" -maxdepth 1 -type f -print0)
  done
done
echo "copied/updated files: $cp_count | skipped ACTIVE sessions: $skipped_active"

echo "== [2/4] attachments =="
att_count=0
while IFS= read -r -d '' f; do
  rel="${f#"$SRC_ATTACHMENTS/"}"
  mkdir -p "$(dirname "$DST_ATTACHMENTS/$rel")"
  if cp -a -u "$f" "$DST_ATTACHMENTS/$rel"; then
    att_count=$((att_count+1))
  fi
done < <(find "$SRC_ATTACHMENTS" -type f -print0 2>/dev/null || true)
echo "attachment files copied/updated: $att_count"

echo "== [3/4] session projcache =="
mkdir -p "$DST_STORAGES/session_projcache/sessions"
pc_count=0
for f in "$SRC_STORAGES/session_projcache/sessions/"*.json; do
  [ -f "$f" ] || continue
  if cp -a -u "$f" "$DST_STORAGES/session_projcache/sessions/"; then
    pc_count=$((pc_count+1))
  fi
done
echo "projcache files copied/updated: $pc_count"

echo "== [4/4] workspace registry merge (shared wins) =="
python3 - "$SRC_STORAGES/workspace.json" "$DST_STORAGES/workspace.json" <<'PY'
import json, sys
local_path, shared_path = sys.argv[1], sys.argv[2]
with open(local_path) as f: local = json.load(f)
with open(shared_path) as f: shared = json.load(f)

def merge_lists(*lists):
    out = []
    for l in lists:
        for x in (l or []):
            if x not in out:
                out.append(x)
    return out

merged = json.loads(json.dumps(shared))  # start from shared
mg = merged.setdefault('global', {})
lg = local.get('global', {})
sg = shared.get('global', {})
mg['workspaceIds'] = merge_lists(sg.get('workspaceIds'), lg.get('workspaceIds'))
mg['archivedSessionIds'] = merge_lists(sg.get('archivedSessionIds'), lg.get('archivedSessionIds'))
mg['pinnedSessionIds'] = merge_lists(sg.get('pinnedSessionIds'), lg.get('pinnedSessionIds'))
dw = sg.get('defaultWorkspaceId')
if dw not in mg['workspaceIds']:
    dw = lg.get('defaultWorkspaceId')
mg['defaultWorkspaceId'] = dw
mg['initialized'] = True

tables = merged.setdefault('tables', {})
wt = tables.setdefault('workspaces', {})
for wid, rec in local.get('tables', {}).get('workspaces', {}).items():
    if wid in wt:
        # merge sessionIds into the existing (shared) record
        existing = wt[wid].setdefault('sessionIds', [])
        for sid in rec.get('sessionIds', []):
            if sid not in existing:
                existing.append(sid)
    else:
        wt[wid] = rec

tmp = shared_path + '.migrate-tmp'
with open(tmp, 'w') as f:
    json.dump(merged, f, ensure_ascii=False, indent=2)
    f.write('\n')
import os
os.replace(tmp, shared_path)
print('merged workspace registry written:', shared_path)
print('workspaces:', len(wt), '| workspaceIds:', len(mg.get('workspaceIds', [])))
PY

echo "== integrity check: zstd -t on every copied session data file =="
bad=0
while IFS= read -r -d '' f; do
  case "$f" in
    *.zstd|*.zst)
      if ! zstd -q -t "$f" 2>/dev/null; then
        echo "INCOMPLETE/INVALID: $f"
        bad=$((bad+1))
      fi
      ;;
  esac
done < <(find "$DST_SESSIONS" -type f -print0)
if [ "$bad" -gt 0 ]; then
  echo "WARNING: $bad session file(s) failed integrity check (usually means the"
  echo "session is STILL BEING WRITTEN on the source; the active-session skip may"
  echo "not have caught it). These files were copied from a live session and may be"
  echo "truncated — re-run this script after that conversation is idle to refresh"
  echo "them. NOT aborting: all other families are already migrated."
fi
echo "ALL OTHER session data files integrity OK."
echo "== migration done =="