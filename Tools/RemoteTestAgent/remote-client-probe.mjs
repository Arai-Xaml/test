const baseUrl = (process.env.KAVENTRA_CONTROL_PLANE_URL
  ?? "https://remotelink-control-plane.remotelink-control.workers.dev").replace(/\/$/, "");
const controlPlaneToken = process.env.KAVENTRA_CONTROL_PLANE_TOKEN?.trim();
const clientControlPlaneToken = process.env.KAVENTRA_CLIENT_CONTROL_PLANE_TOKEN?.trim();
const accountApiUrl = (process.env.KAVENTRA_ACCOUNT_API_URL
  ?? "https://remotelink-account-api.remotelink-control.workers.dev").replace(/\/$/, "");
const accountEmail = process.env.KAVENTRA_ACCOUNT_EMAIL?.trim();
const accountPassword = process.env.KAVENTRA_ACCOUNT_PASSWORD;
const clientId = (process.env.KAVENTRA_CLIENT_ID ?? "remote-test-agent").trim();
const preferredRoomId = process.env.KAVENTRA_ROOM_ID?.trim();
const timeoutMs = Math.max(15_000, Number.parseInt(process.env.KAVENTRA_PROBE_TIMEOUT_MS ?? "90000", 10));
const pollMs = Math.max(500, Number.parseInt(process.env.KAVENTRA_PROBE_POLL_MS ?? "1500", 10));

const startedAt = Date.now();
const phases = [];
let ticket;

function phase(name, status, detail = "") {
  const item = { name, status, detail, atUtc: new Date().toISOString() };
  phases.push(item);
  console.log(`[${item.atUtc}] ${name}: ${status}${detail ? ` - ${detail}` : ""}`);
}

function authHeaders(token) {
  return token ? { authorization: `Bearer ${token}` } : {};
}

async function request(path, init = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { accept: "application/json", ...(init.headers ?? {}) }
  });
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { response, body };
}

function requireOk(result, message) {
  if (!result.response.ok) {
    throw new Error(`${message}: HTTP ${result.response.status}${result.body?.error ? ` (${result.body.error})` : ""}`);
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function liveHosts(body) {
  return Array.isArray(body) ? body : Array.isArray(body?.hosts) ? body.hosts : [];
}

async function main() {
  phase("control-plane", "checking", baseUrl);
  const health = await request("/health");
  requireOk(health, "control-plane health check failed");
  if (!health.body?.ok) throw new Error("Control plane returned ok=false.");
  phase("control-plane", "ready", `TURN=${Boolean(health.body.turnConfigured)}, TLS=${Boolean(health.body.turnTlsEnabled)}`);

  if (!controlPlaneToken) {
    throw new Error("KAVENTRA_CONTROL_PLANE_TOKEN is required for the remote probe.");
  }
  phase("ice-catalog", "checking");
  const ice = await request("/ice?subject=remote-test-agent", { headers: authHeaders(controlPlaneToken) });
  requireOk(ice, "ICE catalog request failed");
  const servers = ice.body?.servers ?? ice.body?.iceServers;
  if (!Array.isArray(servers) || servers.length === 0) throw new Error("ICE catalog is empty.");
  const urls = servers.flatMap(server => {
    const value = server.urls ?? server.url;
    return Array.isArray(value) ? value : [value];
  }).filter(Boolean).map(String);
  phase("ice-catalog", "ready", urls.join(", "));

  let sessionToken = clientControlPlaneToken;
  if (!sessionToken && accountEmail && accountPassword) {
    phase("client-authentication", "starting", accountEmail.replace(/(^.).*(@.*$)/, "$1***$2"));
    const login = await fetch(`${accountApiUrl}/v1/remotelink/auth/sessions`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({
        email: accountEmail,
        password: accountPassword,
        clientId: clientId,
        deviceName: "Remote Test Agent"
      })
    });
    const loginText = await login.text();
    let loginBody = null;
    try { loginBody = loginText ? JSON.parse(loginText) : null; } catch { loginBody = loginText; }
    if (!login.ok) throw new Error(`Client account login failed: HTTP ${login.status}${loginBody?.error ? ` (${loginBody.error})` : ""}`);
    sessionToken = loginBody?.controlPlaneAccessToken;
    if (!sessionToken) throw new Error("Client login succeeded but no Control Plane session token was returned.");
    phase("client-authentication", "ready");
  }
  if (!sessionToken) {
    phase("session-request", "blocked", "No client credentials or client Control Plane token was configured; no client session was created.");
    throw new Error("Set KAVENTRA_ACCOUNT_EMAIL and KAVENTRA_ACCOUNT_PASSWORD for a dedicated test account, or provide KAVENTRA_CLIENT_CONTROL_PLANE_TOKEN.");
  }

  phase("host-discovery", "waiting", preferredRoomId ? `room=${preferredRoomId}` : "any compatible host");
  const deadline = Date.now() + timeoutMs;
  let host;
  while (Date.now() < deadline) {
    const hostsResult = await request("/hosts");
    requireOk(hostsResult, "host discovery failed");
    host = liveHosts(hostsResult.body).find(candidate =>
      (!preferredRoomId || candidate.roomId === preferredRoomId)
      && candidate.isActive !== false
      && candidate.slotBusy !== true
      && Number(candidate.activeVmCount ?? 0) < Number(candidate.maxVmCount ?? 1)
    );
    if (host) break;
    await sleep(pollMs);
  }
  if (!host) throw new Error("No live host became available before the probe timeout.");
  phase("host-discovery", "ready", `room=${host.roomId}, capacity=${host.cpuCores}vCPU/${host.memoryGb}GB`);

  phase("session-request", "starting", `room=${host.roomId}`);
  const connect = await request("/sessions/connect", {
    method: "POST",
    headers: { ...authHeaders(sessionToken), "content-type": "application/json" },
    body: JSON.stringify({
      roomId: host.roomId,
      clientId,
      requestedCapacity: {
        cpuCores: Math.min(2, Number(host.cpuCores ?? 2)),
        memoryGb: Math.min(2, Number(host.memoryGb ?? 2)),
        gpuTier: "NONE / CPU ONLY",
        hostGrade: "STANDARD"
      }
    })
  });
  requireOk(connect, "session request failed");
  ticket = connect.body;
  if (!ticket?.requestId || !ticket?.clientToken) throw new Error("Session ticket was incomplete.");
  phase("session-request", "queued", `request=${ticket.requestId}`);

  phase("host-preparation", "waiting");
  let lastStatus = "queued";
  while (Date.now() < deadline) {
    const status = await request(`/sessions/${encodeURIComponent(ticket.roomId)}/client/status?requestId=${encodeURIComponent(ticket.requestId)}`, {
      headers: authHeaders(ticket.clientToken)
    });
    if (status.response.status === 401) throw new Error("Client ticket was rejected while polling session status.");
    if (status.response.ok) {
      const current = status.body?.status ?? "unknown";
      if (current !== lastStatus) {
        lastStatus = current;
        phase("host-preparation", current, status.body?.message ?? "");
      }
      if (current === "ready") break;
      if (["failed", "rejected", "completed", "disconnected"].includes(current)) {
        throw new Error(`Host ended the session before the remote probe could connect: ${current}.`);
      }
    }
    await sleep(pollMs);
  }
  if (lastStatus !== "ready") throw new Error(`Host did not reach ready state before timeout (last=${lastStatus}).`);

  // This probe deliberately stops before sending a fake SDP. A synthetic SDP can
  // make signaling look healthy while hiding a real ICE/WebRTC failure.
  phase("webrtc", "not-run", "The free control-plane probe reached host-ready; media requires a real WebRTC client runner.");
  await request(`/sessions/${encodeURIComponent(ticket.roomId)}/client/disconnect`, {
    method: "POST",
    headers: { ...authHeaders(ticket.clientToken), "content-type": "application/json" },
    body: JSON.stringify({ requestId: ticket.requestId })
  });

  console.log(JSON.stringify({
    ok: true,
    baseUrl,
    elapsedMs: Date.now() - startedAt,
    roomId: ticket.roomId,
    requestId: ticket.requestId,
    phases
  }, null, 2));
}

main().catch(error => {
  phase("probe", "failed", error instanceof Error ? error.message : String(error));
  console.error(JSON.stringify({ ok: false, baseUrl, elapsedMs: Date.now() - startedAt, phases }, null, 2));
  process.exitCode = 1;
});
