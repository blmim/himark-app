/**
 * Talks to the private GitHub repo with a read-only fine-grained token.
 * Uses the raw media type so files over 1 MB work.
 */

export const DEFAULTS = {
  owner: "himarkcomp",
  repo: "himark-propertyme-logs",
  branch: "main",
  path: "catalog/index.json",
  token: "",
  apiBase: "https://api.github.com",
  aiKey: "",
  aiBase: "https://api.openai.com/v1",
  aiModel: "gpt-4o-mini",
};

export class GitHubError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function enc(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}

function contentsUrl(s, path) {
  const base = (s.apiBase || DEFAULTS.apiBase).replace(/\/$/, "");
  return `${base}/repos/${encodeURIComponent(s.owner)}/${encodeURIComponent(s.repo)}/contents/${enc(path)}?ref=${encodeURIComponent(s.branch)}`;
}

function headers(s, extra = {}) {
  const h = {
    Accept: "application/vnd.github.raw+json",
    "X-GitHub-Api-Version": "2022-11-28",
    ...extra,
  };
  if (s.token) h.Authorization = `Bearer ${s.token}`;
  return h;
}

export function explain(status, body = "") {
  if (status === 401) return "GitHub rejected the token (wrong, revoked or expired). Create a new read-only token and paste it in Settings.";
  if (status === 403) return /rate limit/i.test(body)
    ? "GitHub rate limit reached. Wait a few minutes and try again."
    : "The token is not allowed to read this repo. It needs Contents: Read-only on the himark-propertyme-logs repository.";
  if (status === 404) return "Not found. Check the owner, repository, branch and file path, and that the token was created for the repository owner.";
  return `GitHub returned HTTP ${status}.`;
}

async function request(url, init) {
  let res;
  try {
    res = await fetch(url, init);
  } catch {
    throw new GitHubError(0, "Could not reach GitHub. Check your internet connection.");
  }
  return res;
}

/** Returns { notModified } or { text, etag }. */
export async function fetchCatalogText(s, etag) {
  if (!s.token) throw new GitHubError(401, "Add your read-only GitHub token in Settings first.");
  const res = await request(contentsUrl(s, s.path), {
    headers: headers(s, etag ? { "If-None-Match": etag } : {}),
    cache: "no-store",
  });
  if (res.status === 304) return { notModified: true };
  const text = await res.text();
  if (!res.ok) throw new GitHubError(res.status, explain(res.status, text));
  return { text, etag: res.headers.get("etag") || null };
}

export async function fetchFileBlob(s, path, mime) {
  const res = await request(contentsUrl(s, path), { headers: headers(s), cache: "no-store" });
  if (!res.ok) throw new GitHubError(res.status, explain(res.status, await res.text()));
  const buf = await res.arrayBuffer();
  return new Blob([buf], { type: mime || "application/octet-stream" });
}

/** Cheap connectivity/permission check that does not download the catalog. */
export async function testConnection(s) {
  if (!s.token) throw new GitHubError(401, "Paste your read-only token first.");
  const base = (s.apiBase || DEFAULTS.apiBase).replace(/\/$/, "");
  const res = await request(`${base}/repos/${encodeURIComponent(s.owner)}/${encodeURIComponent(s.repo)}`, {
    headers: headers(s, { Accept: "application/vnd.github+json" }),
    cache: "no-store",
  });
  const body = await res.text();
  if (!res.ok) throw new GitHubError(res.status, explain(res.status, body));
  const info = JSON.parse(body);
  return { fullName: info.full_name, private: info.private };
}

/** Optional live AI (OpenAI-compatible). Key stays on this device. */
export async function askLiveAI(s, question, context) {
  const base = (s.aiBase || DEFAULTS.aiBase).replace(/\/$/, "");
  const res = await request(`${base}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${s.aiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: s.aiModel || DEFAULTS.aiModel,
      temperature: 0.2,
      messages: [
        {
          role: "system",
          content:
            "You are HiMark's property operations copilot. Answer concisely and only from the provided JSON context about rooms, rent, maintenance and Property.me emails. If the context does not contain the answer, say so. Amounts are AUD.",
        },
        { role: "user", content: `Question: ${question}\n\nContext JSON:\n${JSON.stringify(context)}` },
      ],
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new GitHubError(res.status, data?.error?.message || `AI request failed (HTTP ${res.status})`);
  return data.choices?.[0]?.message?.content?.trim() || "No answer returned.";
}
