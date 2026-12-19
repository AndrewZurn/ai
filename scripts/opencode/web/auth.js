export const PROOF_KEY = "swarm_session_proof";

const dialog = document.createElement("dialog");
dialog.className = "auth-dialog";
dialog.setAttribute("aria-labelledby", "auth-title");
dialog.innerHTML = `<div class="kicker">LAN access</div>
  <h2 id="auth-title">Sign in to Swarm Command</h2>
  <p class="muted">Enter the username and password for this session.</p>
  <form>
    <label>Username
      <input type="text" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required>
    </label>
    <label>Password
      <input type="password" name="password" autocomplete="current-password" required>
    </label>
    <p role="status"></p>
    <div class="toolbar">
      <button type="submit">Sign in</button>
      <button type="button" class="retry-sign-out" hidden>Retry sign-out</button>
    </div>
  </form>`;
document.body.append(dialog);

const form = dialog.querySelector("form");
const userInput = form.elements.username;
const passInput = form.elements.password;
const status = form.querySelector('[role="status"]');
const retryButton = form.querySelector(".retry-sign-out");

dialog.addEventListener("cancel", event => event.preventDefault());

let pending = null;
let sending = false;
let memoryProof = "";
let storageFailed = false;

function readProof() {
  if (storageFailed) return memoryProof;
  try {
    const stored = localStorage.getItem(PROOF_KEY);
    memoryProof = stored || "";
    return memoryProof;
  } catch {
    storageFailed = true;
    return memoryProof;
  }
}

function saveProof(value) {
  memoryProof = value || "";
  try {
    if (value) localStorage.setItem(PROOF_KEY, value);
    else localStorage.removeItem(PROOF_KEY);
    storageFailed = false;
  } catch {
    storageFailed = true;
  }
}

export function currentProof() {
  return readProof();
}

export function authHeaders(extra = {}, proof = readProof()) {
  return proof ? { "X-Swarm-Session": proof, ...extra } : { ...extra };
}

export function notifyUnauthorized(sentProof) {
  if (sentProof !== undefined && readProof() !== sentProof) return;
  window.dispatchEvent(new Event("swarm-unauthorized"));
}

export async function authFetch(url, init = {}) {
  const sentProof = readProof();
  const headers = authHeaders(init.headers, sentProof);
  const response = await fetch(url, Object.keys(headers).length ? { ...init, headers } : init);
  if (response.status === 401) notifyUnauthorized(sentProof);
  return response;
}

export async function checkAuth() {
  const sentProof = readProof();
  const response = await fetch("/auth/status", { headers: authHeaders({}, sentProof) });
  if (!response.ok) throw new Error("Could not check sign-in status.");
  const data = await response.json();
  if (readProof() !== sentProof) return { ...data, stale: true };
  if (data.required && !data.authenticated && sentProof) saveProof("");
  return { ...data, stale: false };
}

export function requireSignIn(message = "", { retrySignOut = false, statusTone = "error" } = {}) {
  passInput.value = "";
  status.className = statusTone === "info" ? "pending" : "";
  status.textContent = message;
  retryButton.hidden = !retrySignOut;
  form.inert = false;
  if (pending) {
    if (!dialog.open) dialog.showModal();
    return pending.promise;
  }
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  pending = { promise, resolve };
  if (!dialog.open) dialog.showModal();
  (userInput.value ? passInput : userInput).focus();
  return promise;
}

retryButton.addEventListener("click", async () => {
  if (sending || !pending) return;
  sending = true;
  form.inert = true;
  status.className = "pending";
  status.textContent = "Retrying sign-out…";
  try {
    await signOut();
    retryButton.hidden = true;
    status.className = "pending";
    status.textContent = "Signed out.";
  } catch (error) {
    retryButton.hidden = false;
    status.className = "";
    const detail = (error.message || "Could not confirm sign-out on the server.").replace(/([^.!?])$/, "$1.");
    status.textContent = `${detail} Reloading may restore access until sign-out succeeds.`;
  } finally {
    sending = false;
    form.inert = false;
    if (dialog.open) (retryButton.hidden ? (userInput.value.trim() ? passInput : userInput) : retryButton).focus();
  }
});

form.addEventListener("submit", async event => {
  event.preventDefault();
  if (sending || !pending) return;
  sending = true;
  form.inert = true;
  status.className = "pending";
  status.textContent = "Signing in…";
  try {
    const response = await fetch("/auth/login", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json", "X-Swarm-Action": "confirm" }),
      body: JSON.stringify({ username: userInput.value, password: passInput.value }),
    });
    const reply = await response.json().catch(() => ({}));
    if (!response.ok || typeof reply.proof !== "string") throw new Error(reply.message || "Sign-in failed.");
    saveProof(reply.proof);
    passInput.value = "";
    status.textContent = "";
    retryButton.hidden = true;
    const done = pending.resolve;
    pending = null;
    dialog.close();
    done({ username: reply.username });
  } catch (error) {
    passInput.value = "";
    status.className = "";
    status.textContent = error.message || "Could not sign in. Check the connection and retry.";
  } finally {
    sending = false;
    form.inert = false;
    if (dialog.open) (userInput.value.trim() ? passInput : userInput).focus();
  }
});

export async function signOut() {
  const sentProof = readProof();
  const response = await fetch("/auth/logout", {
    method: "POST",
    headers: authHeaders({ "X-Swarm-Action": "confirm" }, sentProof),
  });
  const reply = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(reply.message || `Sign-out failed (HTTP ${response.status}).`);
  if (readProof() === sentProof) saveProof("");
}
