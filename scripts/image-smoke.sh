#!/usr/bin/env bash
# Runs a built Agens image as an operator would: config and role mounted read-only,
# state on a volume, root filesystem read-only, the router key from the environment.
# It answers one synthetic DM through examples/fake-router.mjs and fails unless the
# reply was delivered. Usage: scripts/image-smoke.sh IMAGE
set -euo pipefail
image="${1:?usage: scripts/image-smoke.sh IMAGE}"
work="$(mktemp -d)"
volume="agens-smoke-$$"
node examples/fake-router.mjs >/dev/null &
router=$!
trap 'kill "$router" 2>/dev/null || true; docker volume rm -f "$volume" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT

mkdir "$work/role"
printf '%s\n' 'You are a friendly workspace assistant.' > "$work/role/role.md"
sha="$(sha256sum "$work/role/role.md" | cut -d' ' -f1)"
cat > "$work/config.json" <<JSON
{"workspace":"TEXAMPLE","app":"AEXAMPLE","bot_user":"UBOT","users":["UREADER"],"channels":[],
 "context_path":"/etc/agent/role/role.md","context_sha256":"$sha","state_path":"/var/lib/agent/state.db",
 "router":{"base_url":"http://127.0.0.1:8787/v1","key_env":"EXAMPLE_ROUTER_KEY","models":["example-model"]}}
JSON
printf '%s\n' '[{"event_id":"smoke-1","kind":"dm","text":"Hello!"}]' > "$work/events.json"
chmod -R a+rX "$work"

for _ in $(seq 50); do (: <>/dev/tcp/127.0.0.1/8787) 2>/dev/null && break; sleep 0.1; done

docker run --rm --network host --read-only -e EXAMPLE_ROUTER_KEY=smoke \
  -v "$work/config.json:/etc/agent/config.json:ro" -v "$work/role:/etc/agent/role:ro" \
  -v "$work/events.json:/etc/agent/events.json:ro" -v "$volume:/var/lib/agent" \
  "$image" script --config /etc/agent/config.json --events /etc/agent/events.json \
  --outbox /var/lib/agent/outbox.jsonl --results /var/lib/agent/results.json --deadline-seconds 20

status="$(docker run --rm -v "$volume:/var/lib/agent:ro" --entrypoint node "$image" \
  -p 'require("/var/lib/agent/results.json")[0].status')"
echo "image smoke: status=$status"
test "$status" = delivered
