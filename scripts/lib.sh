# Shared by the scripts for the local cluster.
CONTEXT=${CONTEXT:-kind-credit-desk}
# Always names the cluster, so a script can't act on whichever one kubectl happens to point at.
k() { kubectl --context "$CONTEXT" "$@"; }
step() { printf '\n== %s\n' "$*"; }

load_image() {
  local archive
  archive=$(mktemp)
  docker save "$1" -o "$archive"
  kind load image-archive "$archive" --name credit-desk
  rm "$archive"
}
