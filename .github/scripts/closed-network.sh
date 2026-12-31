#!/usr/bin/env bash
# Runs a command in a network of its own that holds only this machine's loopback:
#   bash .github/scripts/closed-network.sh npm test
# If the closed network cannot be made, this fails and the command does not run.
#
# No program that the command starts has another network then, and none can become root to get one.
# Not closed is what is reached through a file: a program that may use the socket of Docker could ask
# Docker to go out for it. No test does that.
set -euo pipefail

fail() {
  echo "::error::The network could not be closed, so nothing was run: $1"
  exit 1
}

case "${1-}" in
  --as-root)
    # In the new network, still as root: bring loopback up, and give the rights back for good.
    user=$2 group=$3
    shift 3
    ip link set dev lo up || fail 'loopback did not come up.'
    exec setpriv --reuid="$user" --regid="$group" --init-groups --no-new-privs -- "$@"
    ;;
  --closed)
    # In the new network, as the user who asked. It is looked at before anything runs.
    shift
    [ "$(id -u)" != 0 ] || fail 'the rights of root were not given back.'
    node "$(dirname "$0")/closed-network-check.mjs" || fail 'it is still open.'
    exec "$@"
    ;;
  '')
    fail 'no command was given.'
    ;;
esac

[ "$(id -u)" != 0 ] || fail 'start it as an ordinary user.'
# sudo has a PATH and an environment of its own, so what the command needs is handed over by name.
handed=("PATH=$PATH" "HOME=$HOME" "USER=$(id -un)" "LOGNAME=$(id -un)" "LANG=${LANG:-C.UTF-8}")
for name in CI GITHUB_ACTIONS GITHUB_WORKSPACE; do
  [ -z "${!name-}" ] || handed+=("$name=${!name}")
done
sudo --non-interactive unshare --net -- \
  bash "$0" --as-root "$(id -u)" "$(id -g)" \
  env -i "${handed[@]}" bash "$0" --closed "$@"
