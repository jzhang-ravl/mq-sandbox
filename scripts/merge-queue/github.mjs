// Minimal GitHub REST client. Paths are relative to /repos/<owner>/<repo>.

export class GitHubError extends Error {
  constructor(status, message, method, path) {
    super(`${method} ${path}: ${status} ${message}`);
    this.status = status;
  }
}

// GETs are retried on 429, 5xx and network errors (GitHub has short blips). Writes are
// not: a write that timed out may have happened, and the next run re-reads the state.
// 403 is retried only for rate limits, never for a missing permission.
const RETRYABLE = (e) => e.status === 429 || e.status >= 500 || (e.status === 403 && /rate limit/i.test(e.message));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export function github({ token, repo, api = 'https://api.github.com', fetchImpl = fetch, retryDelays = [1000, 4000, 10000] }) {
  const base = `${api}/repos/${repo}`;
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'merge-queue',
  };

  async function send(method, url, body) {
    for (let attempt = 0; ; attempt++) {
      const retry = method === 'GET' && attempt < retryDelays.length;
      try {
        return await sendOnce(method, url, body);
      } catch (e) {
        if (!retry || (e instanceof GitHubError && !RETRYABLE(e))) throw e;
        await wait(retryDelays[attempt]);
      }
    }
  }

  async function sendOnce(method, url, body) {
    const res = await fetchImpl(url, {
      method,
      headers: body ? { ...headers, 'content-type': 'application/json' } : headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      let message = res.statusText;
      try { message = (await res.json()).message ?? message; } catch { /* not JSON */ }
      throw new GitHubError(res.status, message, method, url.replace(base, ''));
    }
    const data = res.status === 204 ? null : await res.json();
    return { data, link: res.headers.get('link') };
  }

  return {
    async req(method, path, body) {
      return (await send(method, path.startsWith('http') ? path : base + path, body)).data;
    },
    get(path) {
      return this.req('GET', path);
    },
    // Follows Link headers. `key` unwraps responses like { check_runs: [...] }.
    async paginate(path, key) {
      const out = [];
      let url = base + path;
      while (url) {
        const { data, link } = await send('GET', url);
        out.push(...(key ? data[key] : data));
        url = link?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
      }
      return out;
    },
  };
}
