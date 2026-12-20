const DEFAULT_API = "https://api.github.com";

function headers(token) {
  return {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "user-agent": "tech-debt-night-crew",
    "x-github-api-version": "2022-11-28"
  };
}

async function readGithub(response, what) {
  const text = await response.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { /* non-JSON error body */ }
  if (!response.ok) throw new Error(`${what} failed (${response.status})${data.message ? `: ${String(data.message).slice(0, 200)}` : ""}`);
  return data;
}

export async function createPullRequest({ repo, token, head, base, title, body, apiUrl = DEFAULT_API, fetchImpl = fetch }) {
  const response = await fetchImpl(`${apiUrl}/repos/${repo}/pulls`, { method: "POST", headers: headers(token), body: JSON.stringify({ title, head, base, body }) });
  const data = await readGithub(response, "GitHub create pull request");
  if (!data.number) throw new Error("GitHub returned no pull request number");
  return { number: data.number, url: data.html_url };
}

/** Squash-merge, pinned to the analysed commit so a newer push can never be merged unreviewed. */
export async function mergePullRequest({ repo, token, number, sha, apiUrl = DEFAULT_API, fetchImpl = fetch }) {
  const response = await fetchImpl(`${apiUrl}/repos/${repo}/pulls/${number}/merge`, { method: "PUT", headers: headers(token), body: JSON.stringify({ sha, merge_method: "squash" }) });
  const data = await readGithub(response, "GitHub merge pull request");
  return { merged: data.merged === true, sha: data.sha };
}
