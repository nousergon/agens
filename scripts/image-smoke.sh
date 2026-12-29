#!/usr/bin/env bash
# Runs an Agens image as an operator does: read-only root, config and role mounted
# read-only, credentials as NAME_FILE files, state and health on a volume. Script mode
# must deliver one synthetic DM through examples/fake-router.mjs. Serve mode must load
# every credential and write a health file that finds the router. The fake router
# refuses any other bearer token, and the image must run as uid 1000. Everything runs in one
# network namespace with no outside network: the image itself serves the fake router, and
# Slack resolves to a local listener that never answers. krepis-agent must answer an ACP initialize. Usage:
# scripts/image-smoke.sh IMAGE
set -euo pipefail
image="${1:?usage: scripts/image-smoke.sh IMAGE}"
uid="$(docker run --rm --network none --read-only --entrypoint id "$image" -u)"
echo "image smoke: default uid=$uid"
test "$uid" = 1000
# The fixed commands are on PATH: merged-prs refuses a call without --org.
set +e; docker run --rm --network none --read-only --entrypoint merged-prs "$image" >/dev/null 2>&1; code=$?; set -e
test "$code" = 2
# A wiki remote that takes only a deploy key is pushed over SSH, so the client must be in the image.
docker run --rm --network none --read-only --entrypoint ssh "$image" -V

work="$(mktemp -d)"
volume="agens-smoke-$$"
name="agens-smoke-$$"
net="agens-smoke-net-$$"
trap 'docker rm -f "$name" "$net" >/dev/null 2>&1 || true; docker volume rm -f "$volume" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT

mkdir "$work/role" "$work/secrets"
printf '%s\n' 'You are a friendly workspace assistant.' > "$work/role/role.md"
for key in ROUTER_KEY SLACK_BOT_TOKEN SLACK_APP_TOKEN; do printf 'smoke-%s\n' "$key" > "$work/secrets/$key"; done
sha="$(sha256sum "$work/role/role.md" | cut -d' ' -f1)"
cat > "$work/config.json" <<JSON
{"workspace":"TEXAMPLE","app":"AEXAMPLE","bot_user":"UBOT","users":["UREADER"],"channels":[],
 "context_path":"/etc/agent/role/role.md","context_sha256":"$sha",
 "state_path":"/var/lib/agent/state.db","health_path":"/var/lib/agent/health.json",
 "router":{"base_url":"http://127.0.0.1:8787/v1","key_env":"ROUTER_KEY","models":["example-model"]},
 "slack":{"bot_token_env":"SLACK_BOT_TOKEN","app_token_env":"SLACK_APP_TOKEN"}}
JSON
printf '%s\n' '[{"event_id":"smoke-1","kind":"dm","text":"Hello!"}]' > "$work/events.json"
cp examples/fake-router.mjs "$work/"
chmod -R a+rX "$work"

# krepis-agent, which src/plan.ts starts through /bin/sh, is on the node user's PATH and answers an ACP initialize
# with a result. No sign-in and no network: placeholder credentials, and the fake router names example-plan as its plan model.
docker run --rm --network none --read-only --tmpfs /tmp -v "$work/fake-router.mjs:/x/fake-router.mjs:ro" \
  -e KREPIS_ROUTER_URL=http://127.0.0.1:8787 -e KREPIS_ROUTER_KEY=smoke -e CLAUDE_CODE_OAUTH_TOKEN=smoke \
  --entrypoint node "$image" --input-type=module -e "
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
await import('/x/fake-router.mjs');
const agent = spawn('/bin/sh', ['-c', 'exec krepis-agent example-plan'], { stdio: ['pipe', 'pipe', 'inherit'] });
agent.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: 1, clientCapabilities: {} } }) + '\\n');
setTimeout(() => { console.log('image smoke: krepis-agent initialize timed out'); process.exit(1); }, 30000).unref();
for await (const line of createInterface({ input: agent.stdout })) {
  const answer = JSON.parse(line);
  if (answer.id !== 1) continue;
  console.log('image smoke: krepis-agent initialize protocolVersion=' + answer.result?.protocolVersion);
  process.exit(answer.result ? 0 : 1);
}
process.exit(1);"

# Codex, which krepis-agent starts for a ChatGPT plan model, is in the image and runs read-only with only /tmp writable
# (its CODEX_HOME is a mounted folder on the server; here a tmpfs path).
docker run --rm --network none --read-only --tmpfs /tmp -e HOME=/tmp -e CODEX_HOME=/tmp/codex --entrypoint /bin/sh "$image" \
  -c 'mkdir -p "$CODEX_HOME" && test -x /opt/krepis-agent/node_modules/.bin/codex && /opt/krepis-agent/node_modules/.bin/codex --version' \
  | sed 's/^/image smoke: codex /'

docker run -d --name "$net" --network none --add-host slack.com:127.0.0.1 -e EXAMPLE_ROUTER_KEY=smoke-ROUTER_KEY -v "$work/fake-router.mjs:/x/fake-router.mjs:ro" \
  --entrypoint node "$image" --input-type=module -e \
  "await import('/x/fake-router.mjs'); (await import('node:net')).createServer(() => {}).listen(443, '127.0.0.1');" >/dev/null
for _ in $(seq 50); do docker logs "$net" 2>&1 | grep -q ready && break; sleep 0.1; done

run=(--network "container:$net" --read-only -v "$work/config.json:/etc/agent/config.json:ro" -v "$work/role:/etc/agent/role:ro"
  -v "$work/secrets:/run/secrets:ro" -v "$volume:/var/lib/agent" -e ROUTER_KEY_FILE=/run/secrets/ROUTER_KEY
  -e SLACK_BOT_TOKEN_FILE=/run/secrets/SLACK_BOT_TOKEN -e SLACK_APP_TOKEN_FILE=/run/secrets/SLACK_APP_TOKEN)

docker run --rm "${run[@]}" -v "$work/events.json:/etc/agent/events.json:ro" "$image" script \
  --config /etc/agent/config.json --events /etc/agent/events.json \
  --outbox /var/lib/agent/outbox.jsonl --results /var/lib/agent/results.json --deadline-seconds 20
status="$(docker run --rm --network none --read-only -v "$volume:/var/lib/agent:ro" --entrypoint node "$image" \
  -p 'require("/var/lib/agent/results.json")[0].status')"
echo "image smoke: script status=$status"
test "$status" = delivered

docker run -d --name "$name" "${run[@]}" "$image" >/dev/null
health=""
for _ in $(seq 60); do
  health="$(docker exec "$name" node -p 'require("/var/lib/agent/health.json").inference_available' 2>/dev/null)" && break
  sleep 0.5
done
echo "image smoke: serve inference_available=${health:-missing}"
[ "$health" = true ] || { docker logs "$name" >&2; exit 1; }
# A stop ends serve cleanly as PID 1 (the container has no init): exit 0, well before docker's kill.
started=$(date +%s)
docker stop -t 30 "$name" >/dev/null
took=$(( $(date +%s) - started ))
code="$(docker inspect -f '{{.State.ExitCode}}' "$name")"
echo "image smoke: serve stop exit=$code seconds=$took"
[ "$code" = 0 ] && [ "$took" -lt 20 ] || { docker logs "$name" >&2; exit 1; }
